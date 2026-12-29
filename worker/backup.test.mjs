// Run: node --test worker/backup.test.mjs  (never touches a real database)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = mkdtempSync(join(tmpdir(), 'bk-'));
writeFileSync(join(dir, 'w.mjs'), readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'sns_backup_worker.js'), 'utf8'));
const { default: w } = await import(join(dir, 'w.mjs'));
const rows = n => Array.from({ length: n }, (_, i) => ({ id: i + 1, data: { t: 'a, "b" ] [' + i } }));
let T, bad, kv;
const T0 = 'token-0123456789-abcdefghij';
const fresh = () => {
  T = { parts: rows(2350), jobs: rows(1000), templates: rows(3), suppliers: rows(1), stock_units: [] }; bad = null; kv = new Map();
  return { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_KEY: 'k', BACKUP_TOKEN: T0, BACKUPS: {
    put: async (k, v, o) => void kv.set(k, { v, m: o?.metadata }), get: async k => kv.get(k)?.v ?? null, delete: async k => void kv.delete(k),
    list: async ({ prefix = '' } = {}) => ({ keys: [...kv].filter(([k]) => k.startsWith(prefix)).map(([name, x]) => ({ name, metadata: x.m })) }) } };
};
globalThis.fetch = async (u, o) => {
  const t = new URL(u).pathname.split('/').pop(); if (t === bad) return new Response('no', { status: 500 });
  const [a, b] = o.headers.Range.split('-').map(Number), s = T[t].slice(a, b + 1);
  return new Response(JSON.stringify(s), { headers: { 'Content-Range': (s.length ? `${a}-${a + s.length - 1}` : '*') + '/' + T[t].length } });
};
const go = (env, path, method = 'GET', tok = T0) => w.fetch(new Request('http://b' + path, { method, headers: tok ? { Authorization: 'Bearer ' + tok } : {} }), env);

test('backs up every row and downloads the same data', async () => {
  const env = fresh(), r = await (await go(env, '/run', 'POST')).json();
  assert.deepEqual(r.counts, { parts: 2350, jobs: 1000, templates: 3, suppliers: 1, stock_units: 0 });
  const f = JSON.parse(await (await go(env, '/file?name=' + r.saved)).text());
  for (const t of Object.keys(T)) assert.deepEqual(f[t], T[t]);
  assert.equal((await (await go(env, '/list')).json()).length, 2);
});
test('a failed or empty read saves nothing and removes nothing', async () => {
  const env = fresh(); for (let i = 10; i < 50; i++) kv.set('daily/2025-01-' + i, { v: '{}' });
  bad = 'suppliers'; assert.equal((await go(env, '/run', 'POST')).status, 500); assert.equal(kv.size, 40);
  bad = null; T.jobs = []; assert.equal((await go(env, '/run', 'POST')).status, 500); assert.equal(kv.size, 40);
});
test('keeps 30 daily copies and one per month', async () => {
  const env = fresh(); for (let i = 10; i < 50; i++) kv.set('daily/2025-01-' + i, { v: '{}' });
  await go(env, '/run', 'POST'); await go(env, '/run', 'POST');
  const k = [...kv.keys()]; assert.equal(k.filter(x => x.startsWith('daily/')).length, 30); assert.equal(k.filter(x => x.startsWith('monthly/')).length, 1);
});
test('nothing without the token', async () => {
  const env = fresh(); await go(env, '/run', 'POST'); const n = [...kv.keys()][0];
  for (const [p, m] of [['/list'], ['/file?name=' + n], ['/run', 'POST']]) for (const t of [null, 'wrong']) assert.equal((await go(env, p, m, t)).status, 401);
  assert.equal((await go({ ...env, BACKUP_TOKEN: undefined }, '/list')).status, 503);
  const page = await go(env, '/', 'GET', null); assert.equal(page.status, 200); assert.ok(!(await page.text()).includes(T0));
  assert.equal((await go(env, '/file?name=../x')).status, 404);
});
test('runs on the schedule', async () => { const env = fresh(); let p; await w.scheduled({}, env, { waitUntil: x => { p = x; } }); await p; assert.equal(kv.size, 2); });
