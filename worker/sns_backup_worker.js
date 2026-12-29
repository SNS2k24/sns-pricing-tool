/**
 * SNS nightly database backup (Cloudflare Worker, runs on a schedule).
 * Copies parts, jobs, templates, suppliers and stock_units from Supabase into
 * private Workers KV storage as one JSON file. See docs/BACKUP.md.
 *
 * Open the worker's address in a browser to list, run and download backups. The page
 * itself holds no data: everything needs BACKUP_TOKEN.
 *
 * Set in Cloudflare, never in the repo:
 *   BACKUPS               KV namespace binding
 *   SUPABASE_URL          https://kkqrykvfoesavoeqrnhq.supabase.co
 *   SUPABASE_SERVICE_KEY  service_role key (secret)
 *   BACKUP_TOKEN          24+ letters, numbers, - or _ (secret)
 */
const TABLES = ["parts", "jobs", "templates", "suppliers", "stock_units"];
const KEEP_DAILY = 30; // the first backup of each month is kept for good
const PAGE = 1000;

// Rows are copied as text, never parsed, to stay inside the free plan's CPU limit.
async function fetchTable(env, table) {
  const chunks = [];
  let total = null;
  for (let from = 0; total === null || from < total; from += PAGE) {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?select=*&order=id`, {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        Prefer: "count=exact",
        Range: `${from}-${from + PAGE - 1}`
      }
    });
    if (!res.ok) throw new Error(`${table}: HTTP ${res.status}`);
    const n = Number((res.headers.get("Content-Range") || "").split("/")[1]);
    if (!Number.isInteger(n)) throw new Error(`${table}: row count missing`);
    total = n;
    const inner = (await res.text()).trim().slice(1, -1).trim();
    if (inner) chunks.push(inner);
  }
  return { count: total, json: `[${chunks.join(",")}]` };
}

const brisbaneDay = () => new Date(Date.now() + 10 * 3600e3).toISOString().slice(0, 10);

async function runBackup(env) {
  const counts = {}, body = [];
  // Any table failing stops the backup, so a partial file never replaces a good one
  for (const t of TABLES) {
    const r = await fetchTable(env, t);
    counts[t] = r.count;
    body.push(`${JSON.stringify(t)}:${r.json}`);
  }
  if (!counts.parts || !counts.jobs) throw new Error("Stopped: parts or jobs came back empty. Nothing was saved or removed.");
  const createdAt = new Date().toISOString(), day = brisbaneDay();
  const file = `{"_meta":${JSON.stringify({ createdAt, counts })},${body.join(",")}}`;
  const metadata = { createdAt, counts, size: file.length };
  await env.BACKUPS.put(`daily/${day}`, file, { metadata });
  const month = `monthly/${day.slice(0, 7)}`;
  if (!(await env.BACKUPS.list({ prefix: month })).keys.length) await env.BACKUPS.put(month, file, { metadata });
  // Only tidy up after a good save, so old backups survive if the job ever stops working
  const daily = (await env.BACKUPS.list({ prefix: "daily/" })).keys.map(k => k.name).sort();
  for (const k of daily.slice(0, Math.max(0, daily.length - KEEP_DAILY))) await env.BACKUPS.delete(k);
  return { saved: `daily/${day}`, createdAt, counts };
}

async function sameText(a, b) {
  const h = async t => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const PAGE_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><title>SNS backups</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1B2A41;background:#fff}
h1{font-size:26px;color:#1B4F8F;margin:0 0 16px}label{display:block;font-weight:600;margin-bottom:4px}
input{width:100%;box-sizing:border-box;font:inherit;padding:10px;border:1px solid #8796AB}
button{font:inherit;padding:10px 16px;margin:10px 8px 0 0;border:1px solid #1B4F8F;background:#1B4F8F;color:#fff;cursor:pointer}
button.alt{background:#fff;color:#1B4F8F}button:disabled{opacity:.5}#msg{margin:16px 0;font-weight:600}
li{border-top:1px solid #C9D3E0;padding:10px 0;list-style:none}ul{padding:0}small{display:block;color:#374151}
</style></head><body><h1>SNS backups</h1>
<form id="f"><label for="t">Backup token</label><input id="t" type="password" autocomplete="current-password" required>
<button>Show backups</button><button type="button" class="alt" id="run">Back up now</button></form>
<p id="msg" role="status"></p><ul id="list"></ul><script>
const $=i=>document.getElementById(i),say=t=>$('msg').textContent=t;
async function api(path,method){
  const r=await fetch(path,{method:method||'GET',headers:{Authorization:'Bearer '+$('t').value.trim()}});
  if(!r.ok){const e=await r.json().catch(()=>({}));throw new Error(r.status===401?'That token is not right.':e.error||'Something went wrong ('+r.status+').');}
  return r;
}
async function show(){
  const b=await(await api('/list')).json();$('list').replaceChildren();
  if(!b.length){say('No backups yet. Choose Back up now.');return;}
  const hrs=(Date.now()-new Date(b[0].createdAt))/36e5;
  say(hrs>36?'Warning: the latest backup is '+Math.floor(hrs/24)+' days old.':'Latest backup: '+new Date(b[0].createdAt).toLocaleString());
  for(const x of b){
    const li=document.createElement('li'),s=document.createElement('small'),d=document.createElement('button');
    li.append((x.name.startsWith('monthly')?'Kept monthly copy: ':'')+x.name.split('/')[1]);
    s.textContent=Object.entries(x.counts||{}).map(([k,v])=>v+' '+k.replace('_',' ')).join(', ');
    d.className='alt';d.textContent='Download';d.onclick=()=>get(x.name,d);li.append(s,d);$('list').append(li);
  }
}
async function get(name,b){
  b.disabled=true;
  try{const u=URL.createObjectURL(await(await api('/file?name='+encodeURIComponent(name))).blob()),a=document.createElement('a');
    a.href=u;a.download='SNS_backup_'+name.replace('/','_')+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),5000);}
  catch(e){say(e.message);}b.disabled=false;
}
$('f').onsubmit=e=>{e.preventDefault();say('Loading…');show().catch(x=>say(x.message));};
$('run').onclick=async()=>{if(!$('t').value.trim()){say('Enter the token first.');return;}
  $('run').disabled=true;say('Backing up…');
  try{const r=await(await api('/run','POST')).json();await show();say('Backup saved: '+r.counts.parts+' parts and '+r.counts.jobs+' jobs.');}catch(e){say(e.message);}
  $('run').disabled=false;};
</script></body></html>`;

export default {
  async scheduled(_ev, env, ctx) { ctx.waitUntil(runBackup(env)); },
  async fetch(req, env) {
    const u = new URL(req.url), headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    const json = (o, status = 200) => Response.json(o, { status, headers });
    if (u.pathname === "/" && req.method === "GET") {
      return new Response(PAGE_HTML, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" } });
    }
    const token = (env.BACKUP_TOKEN || "").trim(), auth = req.headers.get("Authorization") || "";
    if (!/^[A-Za-z0-9_-]{24,}$/.test(token)) return json({ error: "BACKUP_TOKEN must be set in Cloudflare: 24 or more letters, numbers, - or _" }, 503);
    if (!auth.startsWith("Bearer ") || !await sameText(auth.slice(7).trim(), token)) return json({ error: "Unauthorized" }, 401);
    if (!env.BACKUPS) return json({ error: "The BACKUPS storage binding is missing in Cloudflare." }, 503);
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: "SUPABASE_URL or SUPABASE_SERVICE_KEY is missing in Cloudflare." }, 503);
    try {
      if (u.pathname === "/run" && req.method === "POST") return json(await runBackup(env));
      if (u.pathname === "/list" && req.method === "GET") {
        const keys = (await env.BACKUPS.list()).keys.filter(k => /^(daily|monthly)\//.test(k.name));
        return json(keys.map(k => ({ name: k.name, ...(k.metadata || {}) })).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "") || a.name.localeCompare(b.name)));
      }
      if (u.pathname === "/file" && req.method === "GET") {
        const name = u.searchParams.get("name") || "";
        const file = /^(daily|monthly)\/[\d-]{7,10}$/.test(name) ? await env.BACKUPS.get(name) : null;
        return file ? new Response(file, { headers: { ...headers, "Content-Type": "application/json" } }) : json({ error: "No backup with that name." }, 404);
      }
    } catch (e) { return json({ error: e.message }, 500); }
    return json({ error: "Not found" }, 404);
  }
};
