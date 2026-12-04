// Published comparison prices from OpenRouter's maker catalog, with their exact model ID.

import { getJson, round } from './http.mjs';
import { isChatModel, modelKey, modelVersionKey, OFFICIAL_PREFIXES } from './model-key.mjs';

export function parseExchangeRate(payload) {
  const rate = payload?.rates?.CNY;
  const updated = payload?.time_last_update_unix;
  if (payload?.result !== 'success' || payload.base_code !== 'USD' || !Number.isFinite(rate) || rate <= 0
    || !Number.isSafeInteger(updated) || updated <= 0) return null;
  const asOf = new Date(updated * 1000);
  if (!Number.isFinite(asOf.getTime())) return null;
  return { usdCny: round(rate, 4), source: 'open.er-api.com', asOf: asOf.toISOString().slice(0, 10) };
}

export async function readExchangeRate() {
  const result = await getJson('https://open.er-api.com/v6/latest/USD');
  const fx = parseExchangeRate(result.value);
  if (!fx) throw new Error('缺少有日期的美元兑人民币汇率，保留上次价目表');
  return fx;
}

function perMillion(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const price = Number(value) * 1e6;
  return Number.isFinite(price) && price >= 0 ? Number(price.toPrecision(12)) : null;
}

function yuanRates(pricing, usdCny) {
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  const cache = perMillion(pricing.input_cache_read);
  if (input === null || output === null) return null;
  return {
    input: round(input * usdCny, 8), output: round(output * usdCny, 8),
    cacheRead: cache === null ? null : round(cache * usdCny, 8),
  };
}

function contextTiers(pricing, usdCny, base) {
  const overrides = pricing.overrides ?? [];
  if (!Array.isArray(overrides) || overrides.some((row) => !row || typeof row !== 'object')) return null;
  const tiers = [];
  let rates = base;
  let lastMinimum = 0;
  for (const row of [...overrides].sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens)) {
    const minimum = row.min_prompt_tokens;
    if (!Number.isSafeInteger(minimum) || minimum <= lastMinimum || row.utc_start != null || row.utc_end != null) return null;
    tiers.push({ ...rates, maxTokens: minimum - 1 });
    rates = yuanRates({ ...pricing, ...row }, usdCny);
    if (rates === null) return null;
    lastMinimum = minimum;
  }
  return tiers.length ? [...tiers, { ...rates, maxTokens: null }] : [];
}

// A dated release can have a different list price from the undated model of the same family.
export function officialComparisonKey(rawModel, family) {
  const version = modelVersionKey(rawModel);
  return /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u.test(version)
    ? version.replace(/-(\d{4})(\d{2})(\d{2})$/u, '-$1-$2-$3') : family;
}

export function parseOfficialPrices(rows, usdCny) {
  const official = {};
  for (const row of rows) {
    const id = String(row?.id ?? '');
    const maker = id.split('/')[0];
    if (!OFFICIAL_PREFIXES.has(maker) || id.includes(':') || id.startsWith('~')) continue;
    const key = officialComparisonKey(id, modelKey(id));
    const pricing = row?.pricing ?? {};
    if (pricing.request != null && perMillion(pricing.request) !== 0) continue;
    const rates = yuanRates(pricing, usdCny);
    if (!key || !isChatModel(key) || !rates || rates.input <= 0 || rates.output <= 0 || official[key] !== undefined) continue;
    const tiers = contextTiers(pricing, usdCny, rates);
    if (tiers === null) continue;
    official[key] = {
      name: String(row.name ?? id).replace(/^[^:]+:\s*/u, ''),
      sourceModel: id,
      inputUsd: perMillion(pricing.prompt), outputUsd: perMillion(pricing.completion),
      ...rates, ...(tiers.length ? { tiers } : {}),
    };
  }
  return official;
}

export async function readOfficialPrices(usdCny) {
  const result = await getJson('https://openrouter.ai/api/v1/models');
  const rows = Array.isArray(result.value?.data) ? result.value.data : [];
  const official = parseOfficialPrices(rows, usdCny);
  return { ok: Object.keys(official).length > 0, official, error: result.error };
}
