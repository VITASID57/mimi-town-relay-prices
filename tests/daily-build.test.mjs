import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Run the actual scheduled entry point against an isolated copy with public API fixtures.
const runBuild = `
  const rows = JSON.parse(process.env.FIXTURE_ROWS);
  const inputs = {
    'https://open.er-api.com/v6/latest/USD': { result: 'success', base_code: 'USD', rates: { CNY: 7 }, time_last_update_unix: Math.floor(Date.now()/1000) },
    'https://openrouter.ai/api/v1/models': { data: [{ id: 'google/gemini-example', name: 'Gemini Example', pricing: { prompt: '0.000004', completion: '0.000020' } }] },
    'https://station.example/api/status': { data: { price: 0.01, quota_per_unit: 500000 } },
    'https://station.example/api/pricing': { data: rows, group_ratio: { default: 1 } },
  };
  globalThis.fetch = async url => {
    if (!Object.hasOwn(inputs, url)) throw new Error('unexpected fixture URL');
    return Response.json(inputs[url]);
  };
  await import('./scripts/build.mjs');
`;

test('a bad daily run cannot replace the last validated feed, state or site snapshot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-build-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(new URL('../scripts', import.meta.url), join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'sites.json'), JSON.stringify({ sites: [{ id: 'sample', name: 'fixture', url: 'https://station.example' }] }));
  const build = (row) => spawnSync(process.execPath, ['--input-type=module', '--eval', runBuild], {
    cwd: dir, env: { ...process.env, FIXTURE_ROWS: JSON.stringify([row]) }, encoding: 'utf8',
  });
  const good = { model_name: 'gemini-example', quota_type: 1, model_price: 0.25, enable_groups: ['default'] };
  const first = build(good);
  assert.equal(first.status, 0, first.stderr);
  const files = ['data/prices.json', 'data/state.json', 'data/sites/sample.json'];
  const contents = () => Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')));
  const before = await contents();
  assert.equal(JSON.parse(before[0]).models[0].offers[0].perCall, 0.0025);

  const invalid = build({ ...good, price_configured: false });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /没有取得可核算的线路价格/u);
  assert.deepEqual(await contents(), before);
});
