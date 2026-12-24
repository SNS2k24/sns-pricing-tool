/**
 * SNS nightly database backup (Cloudflare Worker, cron-triggered).
 * Copies parts, jobs, templates, suppliers and stock_units from Supabase into a
 * PRIVATE R2 bucket as one JSON file. See docs/BACKUP.md for setup and restore.
 *
 * Bindings / secrets (set in Cloudflare, never in the repo):
 *   BACKUPS               R2 bucket binding
 *   SUPABASE_URL          https://kkqrykvfoesavoeqrnhq.supabase.co
 *   SUPABASE_SERVICE_KEY  service_role key
 *   BACKUP_TOKEN          (optional) secret for manual run: GET /run with Authorization: Bearer <token>
 */
const TABLES = ["parts", "jobs", "templates", "suppliers", "stock_units"];
const KEEP_DAILY = 30; // daily files kept; the first backup of each month is kept for good

async function fetchTable(env, table) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?select=*&order=id`, {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        Range: `${from}-${from + 999}`,
      },
    });
    if (!res.ok) throw new Error(`${table}: HTTP ${res.status} ${await res.text()}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function runBackup(env) {
  const out = { _meta: { createdAt: new Date().toISOString(), counts: {} } };
  for (const t of TABLES) {
    try { out[t] = await fetchTable(env, t); out._meta.counts[t] = out[t].length; }
    catch (e) {
      // a missing optional table must not stop the rest being saved
      out[t] = []; out._meta.counts[t] = `ERROR: ${e.message}`;
    }
  }
  if (!out.parts.length) throw new Error("Backup aborted: parts came back empty, not overwriting anything");
  const day = out._meta.createdAt.slice(0, 10);
  const body = JSON.stringify(out);
  await env.BACKUPS.put(`daily/${day}.json`, body);
  const month = day.slice(0, 7);
  if (!(await env.BACKUPS.head(`monthly/${month}.json`))) await env.BACKUPS.put(`monthly/${month}.json`, body);
  const list = (await env.BACKUPS.list({ prefix: "daily/" })).objects.map(o => o.key).sort();
  const old = list.slice(0, Math.max(0, list.length - KEEP_DAILY));
  if (old.length) await env.BACKUPS.delete(old);
  return out._meta;
}

export default {
  async scheduled(_ev, env, ctx) { ctx.waitUntil(runBackup(env)); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/run" && env.BACKUP_TOKEN && req.headers.get("Authorization") === `Bearer ${env.BACKUP_TOKEN}`) {
      try { return Response.json(await runBackup(env)); }
      catch (e) { return Response.json({ error: e.message }, { status: 500 }); }
    }
    return new Response("Not found", { status: 404 });
  },
};
