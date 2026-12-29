// Run: node --test worker/stock_tools.test.mjs
// Exercises the stock tools against an in-memory stand-in for Supabase REST.
// It never touches a real database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'wk-'));
writeFileSync(join(dir, 'w.mjs'), readFileSync(join(here, 'sns_pricing_worker.js'), 'utf8'));

let T;
function fresh() {
  T = {
    parts: [
      { id: 1, data: { id: 1, sns_pn: 'NVR1', description: 'Dahua NVR', inventory: 0, buy_price: 500 } },
      { id: 2, data: { id: 2, sns_pn: 'CR123A', description: 'CR123A Battery Replacement', inventory: 0, serialised: false } },
    ],
    jobs: [
      { id: 10, name: 'Smith CCTV', data: { id: 10, name: 'Smith CCTV', status: 'Accepted', lines: [{ sns_pn: 'NVR1', qty: 2 }, { sns_pn: 'CR123A', qty: 4 }], parts_used: [] } },
      { id: 11, name: 'Quote Only', data: { id: 11, name: 'Quote Only', status: 'Quote', lines: [] } },
    ],
    stock_units: [],
  };
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url); const table = u.pathname.split('/rest/v1/')[1];
  const rows = T[table]; const method = opts.method || 'GET';
  const ok = b => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const getv = (r, k) => (k.startsWith('data->>') ? (r.data || {})[k.slice(7)] : r[k]);
  const match = r => [...u.searchParams].every(([k, v]) => !v.startsWith('eq.') || String(getv(r, k)) === v.slice(3));
  if (method === 'GET') return ok(rows.filter(match).map(r => JSON.parse(JSON.stringify(r))));
  if (method === 'DELETE') { T[table] = rows.filter(r => !match(r)); return ok([]); }
  const body = JSON.parse(opts.body);
  for (const b of body) { const i = rows.findIndex(r => r.id === b.id); if (i >= 0) rows[i] = b; else rows.push(b); }
  return ok(body);
};
const { default: worker } = await import(join(dir, 'w.mjs'));
const SECRET = 'test-secret-0123456789-abcdef';
const env = { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_KEY: 'k', MCP_SHARED_SECRET: SECRET };
let rid = 0;
async function call(name, args) {
  const r = await worker.fetch(new Request('http://w/' + SECRET, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } }) }), env);
  const j = await r.json(); const t = j.result.content[0].text;
  try { return JSON.parse(t); } catch { return { error: t }; }
}
const inv = pn => T.parts.find(p => p.data.sns_pn === pn).data.inventory;

test('lists 13 tools', async () => {
  const r = await worker.fetch(new Request('http://w/' + SECRET, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), env);
  assert.equal((await r.json()).result.tools.length, 13);
});

test('receive_stock previews, then writes on confirm', async () => {
  fresh();
  const args = { items: [{ sns_pn: 'NVR1', serial: 'S1', cost_ex_gst: 400 }, { sns_pn: 'NVR1', serial: 'S2' }, { sns_pn: 'CR123A', qty: 10 }], supplier: 'Seadan', invoice_no: 'INV-1' };
  const p = await call('receive_stock', args);
  assert.equal(p.written, false); assert.equal(T.stock_units.length, 0);
  const w = await call('receive_stock', { ...args, confirm: true });
  assert.equal(w.written, true); assert.equal(T.stock_units.length, 3);
  assert.equal(inv('NVR1'), 2); assert.equal(inv('CR123A'), 10);
  assert.equal(T.stock_units[0].data.supplier, 'Seadan');
});

test('receive_stock rejects unknown PN, missing serial, duplicate serial, writes nothing', async () => {
  fresh();
  await call('receive_stock', { items: [{ sns_pn: 'NVR1', serial: 'S1' }], confirm: true });
  const r = await call('receive_stock', { items: [{ sns_pn: 'NOPE' }, { sns_pn: 'NVR1' }, { sns_pn: 'NVR1', serial: 'S1' }, { sns_pn: 'CR123A' }], confirm: true });
  assert.equal(r.ok, false); assert.equal(r.problems.length, 4); assert.equal(T.stock_units.length, 1);
});

test('allocate_to_job: serial and bulk split, inventory and parts_used follow', async () => {
  fresh();
  await call('receive_stock', { items: [{ sns_pn: 'NVR1', serial: 'S1' }, { sns_pn: 'NVR1', serial: 'S2' }, { sns_pn: 'CR123A', qty: 10 }], supplier: 'Seadan', invoice_no: 'INV-1', confirm: true });
  const a = [{ sns_pn: 'NVR1', serial: 'S2' }, { sns_pn: 'CR123A', qty: 4 }];
  const p = await call('allocate_to_job', { job: 'Smith CCTV', allocations: a });
  assert.equal(p.written, false);
  const w = await call('allocate_to_job', { job: 'smith cctv', allocations: a, confirm: true });
  assert.equal(w.written, true);
  assert.equal(inv('NVR1'), 1); assert.equal(inv('CR123A'), 6);
  const used = T.jobs[0].data.parts_used;
  assert.deepEqual(used.map(u => [u.sns_pn, u.serial, u.qty, u.supplier, u.from_stock]), [['NVR1', 'S2', 1, 'Seadan', true], ['CR123A', null, 4, 'Seadan', true]]);
  const again = await call('allocate_to_job', { job: 10, allocations: [{ sns_pn: 'NVR1', serial: 'S2' }], confirm: true });
  assert.equal(again.ok, false);
});

test('allocate_to_job refuses non-Accepted jobs and over-allocation', async () => {
  fresh();
  await call('receive_stock', { items: [{ sns_pn: 'CR123A', qty: 2 }], confirm: true });
  assert.equal((await call('allocate_to_job', { job: 'Quote Only', allocations: [{ sns_pn: 'CR123A', qty: 1 }], confirm: true })).ok, false);
  const r = await call('allocate_to_job', { job: 'Smith CCTV', allocations: [{ sns_pn: 'CR123A', qty: 5 }], confirm: true });
  assert.equal(r.ok, false); assert.equal(inv('CR123A'), 2);
});

test('attach_parts_to_job records details and leaves stock alone', async () => {
  fresh();
  const parts = [{ sns_pn: 'NVR1', serial: 'X9', supplier: 'Umart', invoice_no: 'U-7', cost_ex_gst: 450 }, { sns_pn: 'CR123A', qty: 3, supplier: 'Umart' }];
  const p = await call('attach_parts_to_job', { job: 'Quote Only', parts });
  assert.equal(p.written, false); assert.equal(T.jobs[1].data.parts_used, undefined);
  const w = await call('attach_parts_to_job', { job: 'Quote Only', parts, confirm: true });
  assert.equal(w.stock_changed, false);
  assert.equal(T.jobs[1].data.parts_used.length, 2); assert.equal(T.jobs[1].data.parts_used[0].from_stock, false);
  assert.equal(T.stock_units.length, 0); assert.equal(inv('NVR1'), 0);
  const dup = await call('attach_parts_to_job', { job: 'Quote Only', parts: [parts[0]], confirm: true });
  assert.equal(dup.ok, false);
});

test('list_stock hides 0-stock parts', async () => {
  fresh();
  await call('receive_stock', { items: [{ sns_pn: 'NVR1', serial: 'S1' }], confirm: true });
  const r = await call('list_stock', {});
  assert.equal(r.count, 1); assert.equal(r.parts[0].units[0].serial, 'S1');
  assert.equal((await call('list_stock', { include_zero: true })).count, 2);
});

// ── Sign-in ──
const list = (url, headers = {}, e = env) => worker.fetch(new Request(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), e);
test('refuses callers without the secret', async () => {
  assert.equal((await list('http://w')).status, 401);
  assert.equal((await list('http://w/wrong')).status, 401);
  assert.equal((await list('http://w', { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await list('http://w/?k=' + SECRET)).status, 401);
});
test('accepts the secret in the header or the address', async () => {
  assert.equal((await list('http://w', { Authorization: 'Bearer ' + SECRET })).status, 200);
  assert.equal((await list('http://w/' + SECRET)).status, 200);
  assert.equal((await list('http://w/' + SECRET + '/')).status, 200);
});
test('serves nothing if the secret is missing or short', async () => {
  assert.equal((await list('http://w/', {}, { ...env, MCP_SHARED_SECRET: undefined })).status, 503);
  assert.equal((await list('http://w/short', {}, { ...env, MCP_SHARED_SECRET: 'short' })).status, 503);
});

// ── Parts ──
test('add_part previews, then adds once', async () => {
  fresh();
  const a = { sns_pn: 'CAM9', description: 'New camera', buy_price: 200, packaging_min: 5, programming_min: 10, install_min: 70 };
  const p = await call('add_part', a);
  assert.equal(p.written, false); assert.equal(T.parts.length, 2);
  assert.equal(p.would_add.total_time_min, 85); assert.equal(p.would_add.total_install_cost, 212.5);
  const d = await call('add_part', { ...a, confirm: true });
  assert.equal(d.written, true); assert.equal(T.parts.length, 3);
  const row = T.parts[2]; assert.equal(row.id, row.data.id); assert.equal(row.data.inventory, 0);
  assert.equal((await call('add_part', { ...a, sns_pn: 'cam9', confirm: true })).ok, false); assert.equal(T.parts.length, 3);
  assert.equal((await call('get_part', { sns_pn: 'CAM9' })).part.buy_price, 200);
});
test('add_part copies times and rejects bad input', async () => {
  fresh(); T.parts[0].data.install_min = 60;
  assert.equal((await call('add_part', { sns_pn: 'X', description: 'x', buy_price: 1, copy_times_from: 'NVR1' })).would_add.total_install_cost, 150);
  for (const bad of [{ buy_price: 0 }, { buy_price: -1 }, { buy_price: '5' }, { description: ' ' }, { link: 'javascript:x' }, { copy_times_from: 'NOPE' }])
    assert.equal((await call('add_part', { sns_pn: 'X', description: 'x', buy_price: 1, confirm: true, ...bad })).ok, false);
  assert.equal(T.parts.length, 2);
});
test('update_part changes only what is given, never stock', async () => {
  fresh(); T.parts[0].data.inventory = 3; delete T.parts[0].data.id;
  const p = await call('update_part', { sns_pn: 'NVR1', buy_price: 550, inventory: 99 });
  assert.equal(p.written, false); assert.deepEqual(p.would_change.buy_price, { from: 500, to: 550 }); assert.equal(T.parts[0].data.buy_price, 500);
  await call('update_part', { sns_pn: 'NVR1', buy_price: 550, inventory: 99, confirm: true });
  const d = T.parts[0].data;
  assert.equal(d.buy_price, 550); assert.equal(d.inventory, 3); assert.equal(d.description, 'Dahua NVR'); assert.equal(d.id, 1);
  assert.equal((await call('update_part', { sns_pn: 'NVR', buy_price: 1, confirm: true })).ok, false);
});

// ── Quotes ──
test('create_quote overwrites a quote but never an accepted job', async () => {
  fresh();
  const lines = [{ sns_pn: 'NVR1', qty: 1 }];
  assert.equal((await call('create_quote', { name: 'Quote Only', lines, overwrite: true })).ok, true);
  const r = await call('create_quote', { name: 'Smith CCTV', lines, overwrite: true });
  assert.equal(r.ok, false); assert.equal(T.jobs[0].data.status, 'Accepted');
});
