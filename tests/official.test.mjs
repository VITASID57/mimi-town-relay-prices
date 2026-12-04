import assert from 'node:assert/strict';
import test from 'node:test';
import { officialComparisonKey, parseExchangeRate, parseOfficialPrices } from '../scripts/official.mjs';

test('official cache costs distinguish a published discount from free and unknown', () => {
  const base = { prompt: '0.000004', completion: '0.000020' };
  const rows = [
    { id: 'google/gemini-4-argon', pricing: { ...base, input_cache_read: '0.0000002' } },
    { id: 'openai/gpt-free-cache', pricing: { ...base, input_cache_read: '0' } },
    { id: 'openai/gpt-unknown-cache', pricing: base },
  ];
  const prices = parseOfficialPrices(rows, 6.6735);
  assert.equal(prices['gemini-4-argon'].input, 26.694);
  assert.equal(prices['gemini-4-argon'].cacheRead, 1.3347);
  assert.equal(prices['gpt-free-cache'].cacheRead, 0);
  assert.equal(prices['gpt-unknown-cache'].cacheRead, null);
});

test('published context thresholds and tier cache prices use the same RMB scale', () => {
  const pricing = {
    prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001',
    overrides: [{ min_prompt_tokens: 200000, prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' }],
  };
  const price = parseOfficialPrices([{ id: 'google/gemini-tiered', pricing }], 7)['gemini-tiered'];
  assert.deepEqual(price.tiers, [
    { maxTokens: 199999, input: 14, output: 70, cacheRead: 0.7 },
    { maxTokens: null, input: 28, output: 140, cacheRead: 1.4 },
  ]);
});

test('dated GPT-4o releases keep their own price in either catalog order', () => {
  const base = { id: 'openai/gpt-4o', pricing: { prompt: '0.0000025', completion: '0.00001' } };
  const dated = { id: 'openai/gpt-4o-2024-05-13', pricing: { prompt: '0.000005', completion: '0.000015' } };
  for (const rows of [[base, dated], [dated, base], [dated]]) {
    const prices = parseOfficialPrices(rows, 7);
    assert.equal(prices['gpt-4o-2024-05-13'].output, 105);
    assert.equal(prices['gpt-4o-2024-05-13'].sourceModel, dated.id);
    assert.equal(prices['gpt-4o']?.output, rows.includes(base) ? 70 : undefined);
  }
  assert.equal(officialComparisonKey('[特惠]gpt-4o-20240513', 'gpt-4o'), 'gpt-4o-2024-05-13');
});

test('unsupported extra request fees and malformed overrides do not become standard reference quotes', () => {
  const base = { prompt: '0.000004', completion: '0.00002' };
  for (const extra of [{ request: '0.08' }, { overrides: [null] }, { overrides: [{ utc_start: 2000 }] }]) {
    assert.deepEqual(parseOfficialPrices([{ id: 'google/gemini-x', pricing: { ...base, ...extra } }], 7), {});
  }
});

test('use a dated USD exchange quote with an explicit base currency', () => {
  const raw = { result: 'success', base_code: 'USD', time_last_update_unix: 1796342552, rates: { CNY: 6.673478 } };
  assert.deepEqual(parseExchangeRate(raw), { usdCny: 6.6735, source: 'open.er-api.com', asOf: '2026-12-04' });
  for (const invalid of [null, { ...raw, base_code: 'EUR' }, { ...raw, time_last_update_unix: null }, { ...raw, rates: {} }]) {
    assert.equal(parseExchangeRate(invalid), null);
  }
});
