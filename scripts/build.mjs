// Daily run: read every listed site and the official prices, then write data/prices.json for the town.
// A site that fails keeps its last good prices (marked with that date) for up to 2 more days; after the
// third failed day in a row it is delisted until it answers again.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { DIRECT_PLATFORMS } from './direct-platforms.mjs';
import { mapLimit } from './http.mjs';
import { vendorOf } from './model-key.mjs';
import { readSite } from './new-api.mjs';
import { officialComparisonKey, readExchangeRate, readOfficialPrices } from './official.mjs';
import { verifyPriceFeed, verifySiteSnapshot } from './verify-prices.mjs';

const DELIST_AFTER = 3;
const PRICING_VERSION = 2;
const modeOrder = { token: 0, call: 1, unpriced: 2 };
const root = new URL('../', import.meta.url);
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(new URL(path, root), 'utf8')); } catch { return fallback; }
}
async function writeJson(path, value) {
  const temporary = new URL(`${path}.${randomUUID()}.tmp`, root);
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`);
    await rename(temporary, new URL(path, root));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function refreshSites(sites, state) {
  return mapLimit(sites, 6, async (site) => {
    const previous = state.sites?.[site.id] ?? {};
    const result = await readSite(site);
    let error = result.error;
    if (result.ok) {
      const snapshot = { pricingVersion: PRICING_VERSION, checkedAt: today, recharge: result.recharge, offers: result.offers, offerTiers: result.offerTiers };
      try {
        verifySiteSnapshot(site.id, snapshot);
        return { site, snapshot, record: { lastOkAt: today, failStreak: 0 } };
      } catch (invalid) {
        error = invalid.message;
      }
    }
    const failStreak = (previous.failStreak ?? 0) + (previous.lastFailureAt === today ? 0 : 1);
    const record = { lastOkAt: previous.lastOkAt ?? null, lastFailureAt: today, failStreak, lastError: error };
    const cached = failStreak < DELIST_AFTER ? await readJson(`data/sites/${site.id}.json`, null) : null;
    if (cached?.pricingVersion === PRICING_VERSION) {
      try {
        verifySiteSnapshot(site.id, cached, { allowLegacyCredits: true });
        return { site, snapshot: cached, record };
      } catch { /* A corrupt historical snapshot must not stand in for today's missing rates. */ }
    }
    return { site, snapshot: null, record };
  });
}

function collectModels(results, official) {
  const knownBySite = new Map(results.filter((r) => r.snapshot !== null).map((r) => [r.site.id, r.snapshot.recharge?.known === true]));
  const byKey = new Map();
  const siteCounts = new Map();
  for (const { site, snapshot } of results) {
    if (snapshot === null) continue;
    const source = snapshot.offerTiers;
    const siteKeys = new Set();
    for (const [key, tierList] of Object.entries(source)) {
      for (const offer of tierList) {
        const comparisonKey = officialComparisonKey(offer.rawModel, key);
        siteKeys.add(comparisonKey);
        const list = byKey.get(comparisonKey) ?? [];
        list.push({ site: site.id, ...offer });
        byKey.set(comparisonKey, list);
      }
    }
    siteCounts.set(site.id, siteKeys.size);
  }
  const models = [];
  for (const [key, offers] of byKey) {
    const price = official[key] ?? null;
    offers.sort((left, right) => {
      if (left.mode !== right.mode) return modeOrder[left.mode] - modeOrder[right.mode];
      const leftKnown = knownBySite.get(left.site) ? 0 : 1;
      const rightKnown = knownBySite.get(right.site) ? 0 : 1;
      if (leftKnown !== rightKnown) return leftKnown - rightKnown;
      return (left.input ?? left.perCall ?? 0) - (right.input ?? right.perCall ?? 0)
        || left.site.localeCompare(right.site) || left.rawModel.localeCompare(right.rawModel) || left.rawGroup.localeCompare(right.rawGroup);
    });
    const vendor = vendorOf(key);
    models.push({
      key, vendor: vendor?.label ?? '', name: price?.name ?? key, official: price,
      offers: offers.map((offer) => price?.input > 0 && offer.mode === 'token' && knownBySite.get(offer.site)
        ? { ...offer, ratio: Math.round((offer.input / price.input) * 100) / 100 } : offer),
    });
  }
  const vendorOrder = ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'Grok', 'Kimi', 'GLM', 'Qwen'];
  models.sort((left, right) => vendorOrder.indexOf(left.vendor) - vendorOrder.indexOf(right.vendor)
    || right.offers.length - left.offers.length || left.key.localeCompare(right.key));
  return { models, siteCounts };
}

async function main() {
  const { sites } = JSON.parse(await readFile(new URL('sites.json', root), 'utf8'));
  const state = await readJson('data/state.json', { sites: {} });
  const fx = await readExchangeRate();
  const officialResult = await readOfficialPrices(fx.usdCny);
  if (!officialResult.ok || !Object.keys(officialResult.official).length) throw new Error('官方价格源暂不可用，保留上次价目表');
  const results = await refreshSites(sites, state);
  if (!results.some(({ record }) => record.failStreak === 0)) throw new Error('本次未读到任何站点，保留上次价目表');
  const nextState = { updatedAt: today, sites: Object.fromEntries(results.map(({ site, record }) => [site.id, record])) };
  const { models, siteCounts } = collectModels(results, officialResult.official);
  const feed = {
    schemaVersion: 1,
    pricingVersion: PRICING_VERSION,
    generatedAt: new Date().toISOString(),
    unit: '元 / 百万 token；按次模型为元 / 次',
    fx,
    officialSource: 'OpenRouter 厂商模型目录（美元参考标价）',
    directSites: DIRECT_PLATFORMS,
    sites: results.filter(({ snapshot }) => snapshot !== null).map(({ site, snapshot, record }) => ({
      id: site.id, name: site.name, url: site.url, checkedAt: snapshot.checkedAt,
      stale: record.failStreak > 0, recharge: snapshot.recharge, modelCount: siteCounts.get(site.id),
    })),
    delisted: results.filter(({ snapshot }) => snapshot === null)
      .map(({ site, record }) => ({ id: site.id, name: site.name, lastOkAt: record.lastOkAt, reason: record.lastError })),
    models,
  };
  verifyPriceFeed(feed, sites);
  await mkdir(new URL('data/sites/', root), { recursive: true });
  for (const { site, snapshot, record } of results) {
    if (record.failStreak === 0) await writeJson(`data/sites/${site.id}.json`, snapshot);
  }
  await writeJson('data/state.json', nextState);
  await writeJson('data/prices.json', feed);
  const listed = results.filter(({ snapshot }) => snapshot !== null).length;
  console.log(`sites listed ${listed}/${sites.length}; direct ${DIRECT_PLATFORMS.length}; official ${Object.keys(officialResult.official).length}; fx ${fx.usdCny}`);
}

await main();
