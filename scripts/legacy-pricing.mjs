import { money, tieredPrice, unpriced } from './billing-expression.mjs';

export function nonnegative(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function tokenRates(modelRatio, completionRatio, cacheRatio, multiplier, quotaPerUnit) {
  const model = nonnegative(modelRatio);
  const completion = nonnegative(completionRatio);
  const cache = nonnegative(cacheRatio);
  if (model === null || completion === null || !(quotaPerUnit > 0)) return null;
  const input = model * (1e6 / quotaPerUnit) * multiplier;
  const output = input * completion;
  const cacheRead = cache === null ? null : input * cache;
  if (!Number.isFinite(input) || !Number.isFinite(output) || (cacheRead !== null && !Number.isFinite(cacheRead))) return null;
  return { mode: 'token', input: money(input), output: money(output), cacheRead: cacheRead === null ? null : money(cacheRead) };
}

// Two published fork formats specify replacement legacy ratios per prompt length.
function segmentedPrice(row, rates) {
  if (!Array.isArray(row.segmented_model_ratio) || row.segmented_model_ratio.some((part) => !part || typeof part !== 'object')) return null;
  const entries = row.segmented_model_ratio.map((part) => ({
    maxTokens: Object.hasOwn(part, 'up_to') ? nonnegative(part.up_to) ?? NaN : null,
    price: rates(part.ratio, part.completion_ratio, part.cache_ratio),
  }));
  if (entries.slice(0, -1).some(({ maxTokens }) => maxTokens === null)) return null;
  return tieredPrice(entries);
}

function thresholdPrice(row, rates) {
  if (!Array.isArray(row.pricing_tiers) || row.pricing_tiers.some((part) => !part || typeof part !== 'object')) return null;
  const entries = [];
  let price = rates(row.model_ratio, row.completion_ratio, row.cache_ratio);
  for (const tier of row.pricing_tiers) {
    const tokens = nonnegative(tier.tokens);
    if (tokens === null || !['gt', 'gte'].includes(tier.op)) return null;
    entries.push({ maxTokens: tokens - (tier.op === 'gte' ? 1 : 0), price });
    price = rates(tier.model_ratio, tier.completion_ratio, tier.cache_ratio);
  }
  entries.push({ maxTokens: null, price });
  return tieredPrice(entries);
}

export function legacyPrice(row, multiplier, quotaPerUnit) {
  if (String(row.quota_type) === '1') {
    const call = nonnegative(row.model_price);
    if (call !== null && Number.isFinite(call * multiplier)) return { mode: 'call', perCall: money(call * multiplier) };
    return unpriced('按次单价未公布');
  }
  if (String(row.quota_type) !== '0') return unpriced('计费方式未公布');
  const rates = (model, completion, cache) => tokenRates(model, completion, cache, multiplier, quotaPerUnit);
  if (row.segmented_model_ratio?.length) {
    return segmentedPrice(row, rates) ?? unpriced('上下文阶梯规则待核实');
  }
  if (row.pricing_tiers?.length) {
    return thresholdPrice(row, rates) ?? unpriced('上下文阶梯规则待核实');
  }
  return rates(row.model_ratio, row.completion_ratio, row.cache_ratio) ?? unpriced('按量价格或额度单位未公布');
}
