// Compile the public New API price list into distinct routes, in yuan per million
// text tokens or yuan per request. Quote types cannot be inferred from model names.
import { expressionPrice, money, unpriced } from './billing-expression.mjs';
import { getJson } from './http.mjs';
import { legacyPrice, nonnegative } from './legacy-pricing.mjs';
import { isChatModel, modelKey } from './model-key.mjs';

const SKIPPED_GROUP = /测试|停用|禁用|废弃|勿选|(?<![a-z])test(?:ing)?(?![a-z])|deprecated|disabled/iu;
const FREE_HOURS = /免费(?:时间|时段)\s*[:：]?\s*(\d{1,2}[:：]\d{2}\s*[-–—~～至]\s*\d{1,2}[:：]\d{2})/u;
const MODE_ORDER = { token: 0, call: 1, unpriced: 2 };

function objectOf(value) { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}; }

/** Published base recharge price; individual purchase channels and promotions may differ. */
export function rechargeRate(status, site) {
  const fromSite = nonnegative(objectOf(objectOf(status).data).price);
  if (fromSite > 0) return { rate: fromSite, known: true };
  const manual = nonnegative(site.rechargeRate);
  if (manual > 0) return { rate: manual, known: true };
  return { rate: null, known: false };
}

function groupsOf(row, ratios, labels) {
  const listed = row.enable_groups ?? row.enable_group ?? ['default'];
  if (!Array.isArray(listed)) return [];
  // Some sites list private groups on the row. Only offer groups exposed in the public price list.
  return [...new Set(listed)].filter((group) => typeof group === 'string' && !SKIPPED_GROUP.test(group)
    && (Object.hasOwn(ratios, group) || Object.hasOwn(labels, group) || group === 'default'));
}

function groupedCreditPrice(row, ratio, quotaPerUnit) {
  if (row.price_configured === false) return unpriced('站方未配置价格');
  if (ratio === null) return unpriced('分组倍率未公布');
  if (row.time_based_rules?.length || row.time_based_active || row.peak_pricing_rules?.length) return unpriced('价格随时段变化');
  if (row.billing_plugin_variants?.length || row.billing_usage_schema) return unpriced('按工具或专用用量计费');
  if (row.billing_mode === 'tiered_expr' || (!row.billing_mode && row.billing_expr)) {
    return expressionPrice(row.billing_expr, ratio);
  }
  if (row.billing_mode) return unpriced('站方使用其他计费方式');
  return legacyPrice(row, ratio, quotaPerUnit);
}

function convertRates(mode, row, rechargeRate) {
  const keys = mode === 'call' ? ['perCall'] : ['input', 'output', 'cacheRead'];
  const creditRates = {};
  const yuanRates = {};
  for (const key of keys) {
    const amount = row[key];
    const yuan = amount === null ? null : money(amount * rechargeRate);
    if (amount !== null && (!Number.isFinite(yuan) || (amount > 0 && yuan === 0))) return null;
    creditRates[key] = amount;
    yuanRates[key] = yuan;
  }
  return { ...yuanRates, creditRates };
}

function rowPrice(row, ratio, recharge, quotaPerUnit, group) {
  if (recharge.known !== true || !(recharge.rate > 0)) return unpriced('充值价未公布');
  const freeHours = FREE_HOURS.exec(group);
  if (freeHours) return unpriced('站方注明免费时段 ' + freeHours[1] + '，其他时段待核');
  const credits = groupedCreditPrice(row, ratio, quotaPerUnit);
  if (credits.mode === 'unpriced') return credits;
  const converted = convertRates(credits.mode, credits, recharge.rate);
  if (!converted) return unpriced('充值换算超出数值范围');
  const result = { mode: credits.mode, ...converted };
  if (credits.tiers) {
    result.tiers = [];
    for (const tier of credits.tiers) {
      const band = convertRates(credits.mode, tier, recharge.rate);
      if (!band) return unpriced('充值换算超出数值范围');
      result.tiers.push({ maxTokens: tier.maxTokens, ...band });
    }
  }
  return result;
}

function compareOffers(a, b) {
  return MODE_ORDER[a.mode] - MODE_ORDER[b.mode]
    || (a.input ?? a.perCall ?? 0) - (b.input ?? b.perCall ?? 0)
    || (a.output ?? 0) - (b.output ?? 0)
    || Number(b.rawGroup === 'default') - Number(a.rawGroup === 'default')
    || a.rawModel.localeCompare(b.rawModel) || a.rawGroup.localeCompare(b.rawGroup);
}

/** Keep the named route and group even when another entry happens to have the same price. */
export function parsePricingTiers(pricing, recharge, quotaPerUnit = 500000) {
  const root = objectOf(pricing);
  const rows = Array.isArray(root.data) ? root.data : [];
  const ratios = objectOf(root.group_ratio);
  const labels = objectOf(root.usable_group);
  const buckets = new Map();
  for (const raw of rows) {
    const row = objectOf(raw);
    const rawModel = row.model_name ?? row.model;
    if (typeof rawModel !== 'string') continue;
    const key = modelKey(rawModel);
    if (!isChatModel(key)) continue;
    for (const rawGroup of groupsOf(row, ratios, labels)) {
      const group = typeof labels[rawGroup] === 'string' && labels[rawGroup] ? rawGroup + '（' + labels[rawGroup] + '）' : rawGroup;
      const price = rowPrice(row, nonnegative(ratios[rawGroup]), recharge, quotaPerUnit, group);
      const list = buckets.get(key) ?? [];
      list.push({ ...price, rawModel, rawGroup, group });
      buckets.set(key, list);
    }
  }
  return Object.fromEntries(Array.from(buckets, ([key, list]) => [key, list.sort(compareOffers)]));
}

function firstOffers(tiers) {
  return Object.fromEntries(Object.entries(tiers).map(([key, list]) => [key, list[0]]));
}

export function parsePricing(pricing, recharge, quotaPerUnit) {
  return firstOffers(parsePricingTiers(pricing, recharge, quotaPerUnit));
}

export async function readSite(site) {
  const [status, pricing] = await Promise.all([getJson(site.url + '/api/status'), getJson(site.url + '/api/pricing')]);
  if (pricing.error !== undefined) return { ok: false, error: pricing.error };
  if (objectOf(pricing.value).success === false || !Array.isArray(objectOf(pricing.value).data)) {
    return { ok: false, error: '价目接口没有返回模型清单' };
  }
  const recharge = rechargeRate(status.value, site);
  const unit = nonnegative(status.value?.data?.quota_per_unit);
  const offerTiers = parsePricingTiers(pricing.value, recharge, unit);
  return { ok: true, recharge, offers: firstOffers(offerTiers), offerTiers };
}
