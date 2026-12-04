import assert from 'node:assert/strict';
import test from 'node:test';
import { isChatModel, modelKey, modelVersionKey } from '../scripts/model-key.mjs';
import { parsePricing, parsePricingTiers, rechargeRate } from '../scripts/new-api.mjs';

test('model names from different sites meet on one key', () => {
  assert.equal(modelKey('anthropic/claude-opus-4.8'), 'claude-opus-4-8');
  assert.equal(modelKey('[限时]claude-opus-4-8-20260901'), 'claude-opus-4-8');
  assert.equal(modelKey('限时/GPT-5.6-Sol'), 'gpt-5-6-sol');
  assert.equal(modelKey('[量7][贵] claude-opus-4-7[不补]'), 'claude-opus-4-7');
  assert.equal(modelVersionKey('openai/[特价]GPT-4o-2024-05-13[不补]'), 'gpt-4o-2024-05-13');
  assert.equal(modelKey('openai/[特价]GPT-4o-2024-05-13[不补]'), 'gpt-4o');
  assert.equal(modelKey('google/[抗截断][特价纯血]gemini-4-argon'), 'gemini-4-argon');
  assert.equal(modelKey('deepseek/deepseek-v4-flash:free'), 'deepseek-v4-flash');
  assert.equal(isChatModel('gpt-image-2'), false);
  assert.equal(isChatModel('kimi-k3'), true);
});

test('dedicated image, video, OCR, transcription and search ranking endpoints stay out of text-chat estimates', () => {
  for (const name of ['gemini-nano-banana-2.1', 'grok-imagine-video', 'qwen3.7-text-rerank', 'Qwen/Qwen3-Reranker-0.6B', 'deepseek-ocr', 'deepseek-asr', 'gpt-4-dalle']) {
    assert.equal(isChatModel(modelKey(name)), false, name);
  }
  assert.equal(isChatModel('qwen-vl-max'), true);
});

test('recharge rate only trusts believable site values', () => {
  assert.deepEqual(rechargeRate({ data: { price: 1 } }, {}), { rate: 1, known: true });
  assert.deepEqual(rechargeRate({ data: { price: 0.01 } }, {}), { rate: 0.01, known: true });
  assert.deepEqual(rechargeRate({ data: { price: null } }, {}), { rate: null, known: false });
  assert.deepEqual(rechargeRate({ data: { price: -1 } }, { rechargeRate: 0.7 }), { rate: 0.7, known: true });
});

test('cheapest usable group wins, priced in yuan per million tokens', () => {
  const offers = parsePricing({
    data: [
      { model_name: 'claude-opus-4-8', quota_type: 0, model_ratio: 7.5, completion_ratio: 5, enable_groups: ['default', 'cheap', '测试'] },
      { model_name: 'gpt-image-2', quota_type: 1, model_price: 0.1, enable_groups: ['default'] },
      { model_name: 'kimi-k3', quota_type: 1, model_price: 0.02, enable_groups: ['default'] },
    ],
    group_ratio: { default: 1, cheap: 0.5, 测试: 0.01 },
    usable_group: { cheap: '特价' },
  }, { rate: 2, known: true });
  assert.deepEqual(offers['claude-opus-4-8'], { mode: 'token', input: 15, output: 75, cacheRead: null, creditRates: { input: 7.5, output: 37.5, cacheRead: null }, rawGroup: 'cheap', rawModel: 'claude-opus-4-8', group: 'cheap（特价）' });
  assert.equal(offers['gpt-image-2'], undefined);
  assert.deepEqual(offers['kimi-k3'], { mode: 'call', perCall: 0.04, creditRates: { perCall: 0.02 }, rawModel: 'kimi-k3', rawGroup: 'default', group: 'default' });
});

test('parsePricingTiers keeps public groups including equal-priced named routes', () => {
  const tiers = parsePricingTiers({
    data: [
      { model_name: 'claude-opus-4-8', quota_type: 0, model_ratio: 7.5, completion_ratio: 5, enable_groups: ['default', 'cheap', 'another', 'hidden'] },
    ],
    group_ratio: { default: 1, cheap: 0.5, another: 1 },
    usable_group: { cheap: '特价逆向', default: '默认稳定' },
  }, { rate: 2, known: true });
  assert.deepEqual(tiers['claude-opus-4-8'].map(({ group, input }) => [group, input]), [
    ['cheap（特价逆向）', 15], ['default（默认稳定）', 30], ['another', 30],
  ]);
});
