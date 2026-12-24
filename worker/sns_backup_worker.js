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
 * Optional OneDrive/SharePoint second copy (all four needed, otherwise skipped):
 *   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_SITE_ID
 *   MS_SECRET_EXPIRES     (optional) date the client secret expires, e.g. 2027-11-30, shown as a warning in the app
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

async function msUpload(env, path, body) {
  const tr = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET,
      scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials",
    }),
  });
  if (!tr.ok) throw new Error(`Microsoft sign-in failed (HTTP ${tr.status}): ${(await tr.text()).slice(0, 200)}`);
  const { access_token } = await tr.json();
  const url = `https://graph.microsoft.com/v1.0/sites/${env.MS_SITE_ID}/drive/root:/${encodeURI(path)}:/content`;
  const up = await fetch(url, { method: "PUT", headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" }, body });
  if (!up.ok) throw new Error(`OneDrive upload failed (HTTP ${up.status}): ${(await up.text()).slice(0, 200)}`);
}

async function saveStatus(env, status) {
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/backup_status?on_conflict=id`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json", Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify({ id: "backup", data: status, updated_at: new Date().toISOString() }),
    });
  } catch (_) { /* status is best effort; table may not exist yet */ }
}

async function runBackup(env) {
  const now = new Date().toISOString();
  const status = { lastRunAt: now, r2: { ok: false }, onedrive: { enabled: false }, secretExpires: env.MS_SECRET_EXPIRES || null };
  try {
    const meta = await runR2(env);
    status.r2 = { ok: true, at: now, counts: meta.counts };
    if (env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.MS_SITE_ID) {
      status.onedrive = { enabled: true, ok: false };
      try {
        await msUpload(env, `SNS Backups/daily/${now.slice(0, 10)}.json`, meta._body);
        status.onedrive = { enabled: true, ok: true, at: now };
      } catch (e) { status.onedrive = { enabled: true, ok: false, error: e.message }; }
    }
    delete meta._body;
    await saveStatus(env, status);
    return { ...meta, onedrive: status.onedrive };
  } catch (e) {
    status.r2 = { ok: false, error: e.message };
    await saveStatus(env, status);
    throw e;
  }
}

async function runR2(env) {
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
  return { ...out._meta, _body: body };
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
