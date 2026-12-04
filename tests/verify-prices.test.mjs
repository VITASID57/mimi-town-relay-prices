import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyPriceFeed, verifySiteSnapshot } from '../scripts/verify-prices.mjs';

const stations = [{ id: 'sample' }];
const identity = { rawGroup: 'default', group: 'default', rawModel: 'gemini-example' };
const recharge = { known: true, rate: 0.01 };
const rates = { input: 2, output: 5, cacheRead: null };
const token = { mode: 'token', input: 0.02, output: 0.05, cacheRead: null, creditRates: rates, ...identity };
const free = { mode: 'call', perCall: 0, creditRates: { perCall: 0 }, ...identity };
const unknown = { mode: 'unpriced', reason: '未公布', ...identity };

function sample(offer = token) {
  return {
    schemaVersion: 1, pricingVersion: 2, fx: { usdCny: 7 },
    sites: [{ ...stations[0], recharge, modelCount: 1, stale: false }], delisted: [],
    models: [{ key: 'gemini-example', official: null, offers: [{ ...offer, site: 'sample' }] }],
  };
}

test('a true zero and accurate very small or very large station prices can be published', () => {
  for (const price of [0, 0.000001, 20000]) {
    const offer = { ...free, perCall: price * recharge.rate, creditRates: { perCall: price } };
    verifyPriceFeed(sample(offer), stations);
  }
  verifyPriceFeed(sample(), stations);
  assert.throws(() => verifyPriceFeed(sample({ ...token, cacheRead: 0 }), stations), /缓存/);
});

test('verify raw credit conversions on every band and disallow overlapping or incomplete tiers', () => {
  const last = { input: 0.04, output: 0.08, cacheRead: 0.01, creditRates: { input: 4, output: 8, cacheRead: 1 }, maxTokens: null };
  const first = { ...token, maxTokens: 10000 };
  verifyPriceFeed(sample({ ...token, tiers: [first, last] }), stations);
  for (const tiers of [
    [first, { ...last, cacheRead: 1 }],
    [{ ...first, maxTokens: null }, last],
    [first, { ...last, maxTokens: 9999 }, last],
    [first],
    [{ ...first, perCall: 0 }, last],
    [{ ...first, input: 0.03 }, last],
  ]) assert.throws(() => verifyPriceFeed(sample({ ...token, tiers }), stations), /核验失败/);
});

test('do not publish missing or ambiguous units, uncited new rates, or numbers on an unpriced route', () => {
  const snapshot = (offer, rate = recharge) => ({ recharge: rate, offerTiers: { 'gemini-example': [offer] } });
  const pending = { rate: null, known: false };
  verifySiteSnapshot('sample', snapshot(unknown, pending));
  for (const bad of [
    { ...token, input: NaN }, { ...token, output: -1 }, { ...token, perCall: 1 },
    { ...unknown, reason: '' }, { ...unknown, perCall: 0 }, { ...free, creditRates: { perCall: null } },
  ]) assert.throws(() => verifySiteSnapshot('sample', snapshot(bad)), /核验失败/);
  assert.throws(() => verifySiteSnapshot('sample', snapshot(token, pending)), /充值/);
  assert.throws(() => verifySiteSnapshot('sample', snapshot(unknown, { known: true, rate: 0 })), /充值/);
  const { creditRates, ...legacy } = token;
  assert.throws(() => verifySiteSnapshot('sample', snapshot(legacy)), /站内额度/);
  verifySiteSnapshot('sample', snapshot(legacy), { allowLegacyCredits: true });
  assert.throws(() => verifySiteSnapshot('sample', { recharge, offerTiers: {} }), /缺少/);
});

test('a published table must account for all configured stations and have unique, usable routes', () => {
  assert.throws(() => verifyPriceFeed(sample(), [...stations, { id: 'missing' }]), /站点/);
  assert.throws(() => verifyPriceFeed({ ...sample(), models: [] }, stations), /可核算/);
  assert.throws(() => verifyPriceFeed(sample(unknown), stations), /可核算/);
  const feed = sample();
  feed.models[0].offers.push(feed.models[0].offers[0]);
  assert.throws(() => verifyPriceFeed(feed, stations), /重复/);
});

test('official dollar and yuan prices must agree at the published exchange rate', () => {
  const feed = sample();
  feed.models[0].official = { input: 21, output: 105, cacheRead: null, inputUsd: 3, outputUsd: 15 };
  verifyPriceFeed(feed, stations);
  feed.fx.usdCny = 8;
  assert.throws(() => verifyPriceFeed(feed, stations), /美元价/);
});
