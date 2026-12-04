import assert from 'node:assert/strict';
import test from 'node:test';
import { expressionPrice } from '../scripts/billing-expression.mjs';
import { parsePricingTiers } from '../scripts/new-api.mjs';

function argonOffers(rows, groupRatio = { default: 1 }, quotaPerUnit = 500000) {
  return parsePricingTiers({
    data: rows.map((row) => ({ model_name: 'gemini-4-argon', enable_groups: ['default'], ...row })),
    group_ratio: groupRatio,
  }, { rate: 1, known: true }, quotaPerUnit)['gemini-4-argon'];
}

test('New API expression overrides both legacy ratios and quota_type; group applied once', () => {
  const old = { billing_mode: 'tiered_expr', quota_type: 0, model_ratio: 37.5, completion_ratio: 1 };
  const offers = argonOffers([
    { ...old, model_name: '[按量]gemini-4-argon', billing_expr: 'tier("base", p * 4 + c * 20 + cr * 0.2)', enable_groups: ['按量'] },
    { ...old, model_name: '[ais]gemini-4-argon', billing_expr: 'tier("base", fixed(0.08))' },
    { ...old, model_name: '[抗截断][ais]gemini-4-argon', billing_expr: 'tier("base", fixed(0.08))' },
  ], { default: 1, 按量: 3 });
  assert.deepEqual(offers.map(({ mode, input, output, cacheRead, perCall }) => [mode, input, output, cacheRead, perCall]), [
    ['token', 12, 60, 0.6, undefined], ['call', undefined, undefined, undefined, 0.08], ['call', undefined, undefined, undefined, 0.08],
  ]);
  assert.equal(new Set(offers.map((o) => o.rawModel)).size, 3);
});

test('full expression must match: unsupported variables/conditions and malformed defaults stay unpriced', () => {
  const legacy = { quota_type: 1, model_price: 7, billing_mode: 'tiered_expr' };
  for (const expr of ['', 'tier("base", fixed(0.08)) * img', 'tier("base", fixed(0.08)) || anything',
    'tier("base", p * 1 + c * 2 + xxx * 1)', 'hour("UTC") > 12 ? tier("a", fixed(2)) : tier("b", fixed(1))',
    'len <= 2 ? tier("a", fixed(2)) : len <= 1 ? tier("b", fixed(1)) : tier("c", fixed(5))',
    'tier("base", p * 1 + c * 1e400)', 'tier("base", max(p * 3 + c * 6, 1000))']) {
    assert.equal(argonOffers([{ ...legacy, billing_expr: expr }])[0].mode, 'unpriced', expr);
  }
});

test('explicit and implicit cache charging, sub-cent calls and whole-prompt length boundaries', () => {
  assert.deepEqual(expressionPrice('v1:tier("a", p * 1 + cr * 0 + c * 3 + ai * 1)', 3), { mode: 'token', input: 3, output: 9, cacheRead: 0 });
  assert.deepEqual(expressionPrice('tier("a", p * 1 + c * 3)', 3), { mode: 'token', input: 3, output: 9, cacheRead: 3 });
  assert.deepEqual(expressionPrice('tier("base", fixed(0.00001))', 0.01), { mode: 'call', perCall: 0.0000001 });
  assert.deepEqual(expressionPrice('len < 100 ? tier("a", fixed(1)) : len <= 200 ? tier("b", fixed(2)) : tier("c", fixed(3))', 2).tiers,
    [{ maxTokens: 99, perCall: 2 }, { maxTokens: 200, perCall: 4 }, { maxTokens: null, perCall: 6 }]);
  assert.deepEqual(expressionPrice('len <= 272000 ? tier("a", p * 2 + c * 5) : tier("b", p * 3 + c * 15 + cr * 0.2)', 2).tiers,
    [{ maxTokens: 272000, input: 4, output: 10, cacheRead: 4 }, { maxTokens: null, input: 6, output: 30, cacheRead: 0.4 }]);
});

test('legacy format distinguishes zero prices, missing values, timed and unconfigured rows', () => {
  const legacy = { model_ratio: 1, completion_ratio: 2, quota_type: 0 };
  const run = (changes, unit = 1e6) => argonOffers([{ ...legacy, ...changes }], { default: 1, free: 0 }, unit)[0];
  assert.equal(run({}).input, 1);
  assert.equal(run({}).cacheRead, null);
  assert.equal(run({ cache_ratio: 0 }).cacheRead, 0);
  assert.equal(run({ enable_groups: ['free'] }).output, 0);
  assert.equal(run({ model_price: 0, quota_type: 1 }).perCall, 0);
  for (const change of [{ price_configured: false }, { completion_ratio: null }, { time_based_rules: [{}] }, { peak_pricing_rules: [{}] }, { billing_mode: 'new-mode' }]) {
    assert.equal(run(change).mode, 'unpriced');
  }
  assert.equal(run({}, null).mode, 'unpriced');
  const unknown = parsePricingTiers({ data: [{ model_name: 'gemini-4-argon', ...legacy }], group_ratio: { default: 1 } }, { known: false, rate: null })['gemini-4-argon'][0];
  assert.equal(unknown.mode, 'unpriced');
  assert.equal(unknown.input, undefined);
});

test('legacy fork price tiers include the standard band and replace its ratios in the long band', () => {
  const base = { model_ratio: 2, completion_ratio: 2, quota_type: 0 };
  const run = (row) => argonOffers([{ ...base, ...row }])[0];
  assert.deepEqual(run({ segmented_model_ratio: [{ up_to: 200000, ratio: 1, completion_ratio: 5, cache_ratio: 0.05 }, { ratio: 3, completion_ratio: 4, cache_ratio: 0.1 }] }).tiers,
    [{ maxTokens: 200000, input: 2, output: 10, cacheRead: 0.1, creditRates: { input: 2, output: 10, cacheRead: 0.1 } },
      { maxTokens: null, input: 6, output: 24, cacheRead: 0.6, creditRates: { input: 6, output: 24, cacheRead: 0.6 } }]);
  assert.deepEqual(run({ pricing_tiers: [{ tokens: 272000, op: 'gte', model_ratio: 4, completion_ratio: 3 }] }).tiers,
    [{ maxTokens: 271999, input: 4, output: 8, cacheRead: null, creditRates: { input: 4, output: 8, cacheRead: null } },
      { maxTokens: null, input: 8, output: 24, cacheRead: null, creditRates: { input: 8, output: 24, cacheRead: null } }]);
});

test('published Hajimi Neon ratios and CKF Wild-1 Opus expression retain native credits before RMB conversion', () => {
  const group_ratio = { default: 1 };
  const neon = { model_name: 'gemini-4-neon', quota_type: 0, model_ratio: 2010, completion_ratio: 5, cache_ratio: 0.05 };
  const opus = { model_name: '[野1] claude-opus-4-7', quota_type: 0, model_ratio: 0.1, completion_ratio: 5,
    billing_mode: 'tiered_expr', billing_expr: 'tier("base", p * 0.3 + c * 0.3 + cr * 0.15)' };
  const [hajimi] = parsePricingTiers({ data: [neon], group_ratio }, { known: true, rate: 0.01 })['gemini-4-neon'];
  assert.deepEqual(hajimi.creditRates, { input: 4020, output: 20100, cacheRead: 201 });
  assert.deepEqual([hajimi.input, hajimi.output, hajimi.cacheRead], [40.2, 201, 2.01]);
  const [wild] = parsePricingTiers({ data: [opus], group_ratio }, { known: true, rate: 1 })['claude-opus-4-7'];
  assert.deepEqual(wild.creditRates, { input: 0.3, output: 0.3, cacheRead: 0.15 });
  assert.deepEqual([wild.input, wild.output, wild.cacheRead], [0.3, 0.3, 0.15]);
});

test('a published free window cannot become an unconditional zero quote', () => {
  const data = [{ model_name: '[公益]gemini-4-hydrogen', enable_groups: ['free'], quota_type: 1, model_price: 0 }];
  const parse = (label) => parsePricingTiers({ data, group_ratio: { free: 1 }, usable_group: { free: label } },
    { known: true, rate: 1 })['gemini-4-hydrogen'][0];
  const limited = parse('福利模型[免费时间13:30-15:30]');
  assert.equal(limited.mode, 'unpriced');
  assert.match(limited.reason, /13:30-15:30/u);
  assert.equal(parse('此分组所有模型免费').perCall, 0);
});
