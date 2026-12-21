#!/usr/bin/env node
// Inventory baseline: set parts[].inventory = 0 and parts[].serialised.
//
// DRY RUN BY DEFAULT. Nothing is written unless you pass --confirm.
//
//  Offline check (no network, reads a backup/export):
//    node tools/baseline_zero.mjs --from-file parts-backup.json
//  Live dry run (read-only):
//    SUPABASE_SERVICE_KEY=... node tools/baseline_zero.mjs --url https://xxxx.supabase.co
//  Apply (requires a backup file made first, passed with --backup):
//    SUPABASE_SERVICE_KEY=... node tools/baseline_zero.mjs --url https://xxxx.supabase.co \
//        --backup parts-backup.json --confirm [--overrides serialised-overrides.json]
//
// Always writes serialised-review.csv so you can correct the serialised guess.
// overrides file format: { "<sns_pn>": true|false }  (true = serialised)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { classifyPart, csvCell } from './lib_inventory.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => {
  if (x.startsWith('--')) a.push([x.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return a;
}, []));

const confirm = args.confirm === true;
const key = process.env.SUPABASE_SERVICE_KEY;
const overrides = args.overrides ? JSON.parse(readFileSync(args.overrides, 'utf8')) : {};

if (confirm) {
  if (!args.url || !key) fail('--confirm needs --url and SUPABASE_SERVICE_KEY.');
  if (!args.backup || !existsSync(args.backup)) fail('--confirm needs --backup <existing backup file> (run tools/backup_parts.mjs first).');
  if (args['from-file']) fail('--confirm cannot be combined with --from-file.');
}

const headers = key ? { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } : {};
const rest = async (path, opts = {}) => {
  const r = await fetch(`${args.url}/rest/v1/${path}`, { headers, ...opts });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
  return opts.method === 'POST' && !opts.expectBody ? null : r.json();
};

// 1. Load parts as [{id, data}]
let rows;
if (args['from-file']) {
  const j = JSON.parse(readFileSync(args['from-file'], 'utf8'));
  rows = j.parts || j;
} else {
  if (!args.url || !key) fail('Give --from-file <backup.json>, or --url and SUPABASE_SERVICE_KEY.');
  rows = await rest('parts?select=id,data');
}

// 2. Refuse to run if per-unit stock already exists (baseline is a one-off).
if (!args['from-file']) {
  try {
    const existing = await rest('stock_units?select=id&limit=1');
    if (existing.length) fail('stock_units already has rows. Baseline is for first-time setup only; aborting.');
  } catch (e) {
    fail(`Could not read stock_units (has migration 001 been run?): ${e.message}`);
  }
}

// 3. Plan
let withStock = 0, totalUnits = 0;
const review = [['sns_pn', 'description', 'current_inventory', 'serialised', 'reason']];
const updated = rows.map((r) => {
  const p = { ...r.data };
  const cls = classifyPart(p);
  const serialised = Object.hasOwn(overrides, p.sns_pn) ? !!overrides[p.sns_pn] : cls.serialised;
  const inv = Number(p.inventory) || 0;
  if (inv > 0) { withStock++; totalUnits += inv; }
  review.push([p.sns_pn, p.description, inv, serialised, Object.hasOwn(overrides, p.sns_pn) ? 'override' : cls.reason]);
  return { id: r.id, data: { ...p, inventory: 0, serialised } };
});
writeFileSync('serialised-review.csv', review.map((l) => l.map(csvCell).join(',')).join('\n'));

const bulk = updated.filter((u) => !u.data.serialised).length;
console.log(`Parts: ${rows.length}`);
console.log(`Currently holding stock: ${withStock} parts, ${totalUnits} units (all will be set to 0)`);
console.log(`Serialised: ${rows.length - bulk}   Bulk (quantity only): ${bulk}`);
console.log('Review file written: serialised-review.csv');

if (!confirm) {
  console.log('\nDRY RUN: nothing was changed. Re-run with --confirm (and --backup) to apply.');
  process.exit(0);
}

// 4. Apply in batches
for (let i = 0; i < updated.length; i += 200) {
  await rest('parts?on_conflict=id', {
    method: 'POST',
    headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(updated.slice(i, i + 200)),
  });
}
console.log(`Applied: ${updated.length} parts updated (inventory=0, serialised set).`);
console.log('Note: open the app once and let it sync, or hard-refresh any open devices, so they do not push old stock back.');

function fail(msg) { console.error(msg); process.exit(1); }
