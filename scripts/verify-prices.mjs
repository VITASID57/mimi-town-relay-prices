// Contract shared by the daily collector and its cached snapshots. A very low
// published price is valid; a missing field, ambiguous unit or unpaid conversion is not.
const tokenFields = ['input', 'output', 'cacheRead'];
const callFields = ['perCall'];
const pricedFields = [...tokenFields, ...callFields, 'tiers', 'ratio', 'creditRates'];
const amount = (n) => Number.isFinite(n) && n >= 0;
const named = (s) => typeof s === 'string' && s.trim() !== '';

function check(ok, path, problem) {
  if (!ok) throw new Error(`价目核验失败（${path}）${problem}`);
}

function verifyRecharge(recharge, path) {
  const valid = recharge?.known === true ? Number.isFinite(recharge.rate) && recharge.rate > 0
    : recharge?.known === false && recharge.rate === null;
  check(valid, path, '充值比例缺失或与核实状态冲突');
}

function verifyAmounts(price, mode, path) {
  if (mode === 'call') {
    check(amount(price.perCall) && !tokenFields.some((key) => key in price), path, '按次单价无效或混入按量单位');
  } else {
    check(amount(price.input) && amount(price.output) && (price.cacheRead === null || amount(price.cacheRead))
      && !('perCall' in price), path, '按量单价不完整或混入按次单位');
  }
}

function verifyBands(price, mode, path) {
  verifyAmounts(price, mode, path);
  if (!('tiers' in price)) return;
  const bands = price.tiers;
  check(Array.isArray(bands) && bands.length > 0, path, '上下文阶梯为空');
  let previous = -1;
  for (const [index, band] of bands.entries()) {
    check(band && typeof band === 'object', path, '阶梯价格缺失');
    const limit = band.maxTokens;
    const valid = index === bands.length - 1 ? limit === null : Number.isSafeInteger(limit) && limit > previous;
    check(valid, path, '上下文阶梯须依次覆盖到最终无上限档');
    verifyAmounts(band, mode, path);
    previous = limit;
  }
  const fields = mode === 'call' ? callFields : tokenFields;
  check(fields.every((key) => bands[0][key] === price[key]), path, '显示单价与首档不符');
}

function verifyCreditRates(row, mode, recharge, path, allowLegacyCredits) {
  const credits = row.creditRates;
  if (allowLegacyCredits && !('creditRates' in row)) return;
  check(credits && typeof credits === 'object', path, '缺少换算前的站内额度单价');
  verifyAmounts(credits, mode, path);
  for (const field of mode === 'call' ? callFields : tokenFields) {
    if (credits[field] === null || row[field] === null) {
      check(credits[field] === row[field], path, '缓存待核状态与站内报价冲突');
      continue;
    }
    const expected = credits[field] * recharge.rate;
    const tolerance = Math.abs(expected) * 1e-11; // The parser retains 12 significant figures on each side.
    check(Number.isFinite(expected) && (expected === 0) === (row[field] === 0)
      && Math.abs(row[field] - expected) <= tolerance, path, '人民币价格与站内单价乘充值价不符');
  }
}

function verifyOffer(offer, recharge, path, allowLegacyCredits) {
  check(named(offer?.rawModel) && named(offer.rawGroup) && named(offer.group), path, '缺少原始线路或分组');
  if (offer.mode === 'unpriced') {
    check(named(offer.reason) && !pricedFields.some((key) => key in offer), path, '待核线路带有金额或缺少原因');
    return;
  }
  check(offer.mode === 'call' || offer.mode === 'token', path, '计费单位未知');
  check(recharge.known, path, '未取得充值价的线路带有人民币价格');
  verifyBands(offer, offer.mode, path);
  verifyCreditRates(offer, offer.mode, recharge, path, allowLegacyCredits);
  for (const band of offer.tiers ?? []) verifyCreditRates(band, offer.mode, recharge, path, allowLegacyCredits);
}

function routeId(offer) {
  return JSON.stringify([offer.site, offer.rawModel, offer.rawGroup]);
}

export function verifySiteSnapshot(siteId, snapshot, { allowLegacyCredits = false } = {}) {
  verifyRecharge(snapshot?.recharge, siteId);
  const models = Object.entries(snapshot.offerTiers ?? {});
  check(models.length > 0, siteId, '缺少可展示的模型或待核线路');
  for (const [key, offers] of models) {
    const path = `${siteId} / ${key}`;
    check(Array.isArray(offers) && offers.length > 0, path, '模型报价为空');
    const seen = new Set();
    for (const offer of offers) {
      verifyOffer(offer, snapshot.recharge, path, allowLegacyCredits);
      const id = routeId(offer);
      check(!seen.has(id), path, '同一线路、分组出现重复报价');
      seen.add(id);
    }
  }
}

function verifyOfficial(price, fx, path) {
  verifyBands(price, 'token', path);
  for (const field of ['input', 'output']) {
    const usd = price[field + 'Usd'];
    const expected = usd * fx;
    const tolerance = 0.5e-8 + Math.abs(expected) * Number.EPSILON * 2;
    check(amount(usd) && Math.abs(price[field] - expected) <= tolerance, path, '厂商美元价与人民币折算不符');
  }
}

export function verifyPriceFeed(feed, configuredSites) {
  check(feed.schemaVersion === 1 && feed.pricingVersion === 2, '总表', '不支持的价目版本');
  check(Number.isFinite(feed.fx?.usdCny) && feed.fx.usdCny > 0, '总表', '汇率无效');
  const sites = new Map(feed.sites.map((site) => [site.id, site]));
  const expectedIds = new Set(configuredSites.map((site) => site.id));
  const allIds = new Set([...sites.keys(), ...feed.delisted.map((site) => site.id)]);
  check(sites.size > 0 && allIds.size === feed.sites.length + feed.delisted.length
    && expectedIds.size === configuredSites.length && expectedIds.size === allIds.size
    && configuredSites.every((s) => allIds.has(s.id)), '总表', '站点缺失或重复');
  for (const site of sites.values()) verifyRecharge(site.recharge, site.id);

  const models = new Set();
  const counts = new Map();
  let priced = 0;
  for (const model of feed.models) {
    const key = model.key;
    check(named(key) && !models.has(key) && model.offers.length > 0, key, '模型重复或缺少报价');
    models.add(key);
    if (model.official !== null) verifyOfficial(model.official, feed.fx.usdCny, key);
    const routes = new Set();
    const modelSites = new Set();
    for (const offer of model.offers) {
      const path = `${offer.site} / ${key}`;
      const site = sites.get(offer.site);
      check(site && !routes.has(routeId(offer)), path, '未知站点或重复线路');
      verifyOffer(offer, site.recharge, path, site.stale === true);
      if ('ratio' in offer) {
        const expected = Math.round((offer.input / model.official?.input) * 100) / 100;
        check(offer.mode === 'token' && amount(offer.ratio) && offer.ratio === expected, path, '输入单价与官方参考价的比例不符');
      }
      if (offer.mode !== 'unpriced') priced++;
      routes.add(routeId(offer));
      modelSites.add(site.id);
    }
    for (const id of modelSites) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  check(priced > 0, '总表', '没有取得可核算的线路价格');
  for (const site of sites.values()) check(counts.get(site.id) === site.modelCount, site.id, '站点模型数与实际收录不符');
}
