#!/usr/bin/env node
// Dump the Supabase `parts` table (and jobs) to a local JSON file.
// Read-only. Usage:
//   SUPABASE_SERVICE_KEY=... node tools/backup_parts.mjs --url https://xxxx.supabase.co [--out parts-backup.json]
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => {
  if (x.startsWith('--')) a.push([x.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return a;
}, []));
const key = process.env.SUPABASE_SERVICE_KEY;
if (!args.url || !key) {
  console.error('Need --url <supabase url> and SUPABASE_SERVICE_KEY in the environment.');
  process.exit(1);
}
const out = args.out || `parts-backup-${new Date().toISOString().slice(0, 10)}.json`;
const get = async (table) => {
  const r = await fetch(`${args.url}/rest/v1/${table}?select=*`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!r.ok) throw new Error(`${table}: HTTP ${r.status} ${await r.text()}`);
  return r.json();
};
const parts = await get('parts');
const jobs = await get('jobs');
writeFileSync(out, JSON.stringify({ takenAt: new Date().toISOString(), parts, jobs }, null, 1));
console.log(`Saved ${parts.length} parts and ${jobs.length} jobs to ${out}`);
