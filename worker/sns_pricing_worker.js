/**
 * SNS Job Pricing MCP Server — Cloudflare Worker
 * Safe Nest Solutions
 *
 * Sibling to servicem8_worker.js. Exposes the Job Pricing Tool's Supabase
 * database to Claude as MCP tools, so quoting works without any network
 * egress allowlist (egress rules don't apply to MCP connectors).
 *
 * Deploy to Cloudflare Workers, then add the worker URL as a custom MCP
 * connector in Claude → Settings → Connectors.
 *
 * v1.2: sign-in required; add_part and update_part; protected quotes.
 * v1.1: stock tools (list_stock, receive_stock, allocate_to_job, attach_parts_to_job).
 *
 * Secrets to set in Settings → Variables & Secrets:
 *   SUPABASE_URL          https://kkqrykvfoesavoeqrnhq.supabase.co
 *   SUPABASE_SERVICE_KEY  service_role key (Supabase → Settings → API)
 *   MCP_SHARED_SECRET     required, 24+ characters. Callers prove they know it by
 *                         Authorization: Bearer <value>, or by using the address
 *                         https://<worker>/<value>. Without it nothing is served.
 *
 * The service_role key bypasses RLS and must never leave the worker.
 * Putting it here is what later lets you lock down the public anon key.
 */

const LABOUR_RATE_DEFAULT = 150;   // $/hr — mirrors gs().hr
const TRAVEL_RATE = 75;            // $/hr — hardcoded in renderSum()
const GST_RATE = 0.10;

const DEFAULT_SETTINGS = {
  mp: 0.15,   // hardware markup
  rp: 0.04,   // risk markup
  id: 0,      // install discount
  th: 0,      // travel hours
  mc: 0,      // misc cost
  cc: 0,      // contractor cost
  hr: LABOUR_RATE_DEFAULT,
  act: 0,     // actual cost (post-job)
  hwa: 0      // hardware actual override
};

// ── TOOLS ─────────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "find_part",
    description: "Search the SNS parts database by part number, supplier code or description. Returns matching parts with buy price, install time and stock on hand. Use this before quoting to resolve what the user described into real part numbers.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part number fragment or description keywords" },
        limit: { type: "integer", default: 15 }
      },
      required: ["query"]
    }
  },
  {
    name: "get_part",
    description: "Fetch one part by its exact SNS part number.",
    inputSchema: {
      type: "object",
      properties: { sns_pn: { type: "string" } },
      required: ["sns_pn"]
    }
  },
  {
    name: "price_job",
    description: "Price a set of lines WITHOUT saving anything. Returns the full line-by-line breakdown and job totals using the same formulas as the Job Pricing Tool. Use this to show the customer numbers before committing.",
    inputSchema: {
      type: "object",
      properties: {
        lines: {
          type: "array",
          description: "Ordered list of lines. Part lines need sns_pn and qty. Section headers use {type:'section', name, active}.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", description: "'part' (default) or 'section'" },
              sns_pn: { type: "string" },
              qty: { type: "number" },
              bpo: { type: "number", description: "Buy price override" },
              ico: { type: "number", description: "Install cost override (whole line)" },
              mpo: { type: "number", description: "Markup override as a fraction, e.g. 0.20" },
              name: { type: "string", description: "Section name (section lines only)" },
              active: { type: "boolean", description: "Section on/off (section lines only)" }
            }
          }
        },
        settings: {
          type: "object",
          description: "Overrides for mp, rp, id, th, mc, cc, hr, hwa. Omitted keys use SNS defaults (15% markup, 4% risk, $150/hr).",
          properties: {
            mp: { type: "number" }, rp: { type: "number" }, id: { type: "number" },
            th: { type: "number" }, mc: { type: "number" }, cc: { type: "number" },
            hr: { type: "number" }, hwa: { type: "number" }
          }
        }
      },
      required: ["lines"]
    }
  },
  {
    name: "create_quote",
    description: "Price the lines and SAVE the quote to the Job Pricing Tool. Always saved with status 'Quote' and no stock deduction — accepting a quote stays a human action in the app. Refuses if a quote with the same name exists unless overwrite is true, and never overwrites one that is Accepted, Completed or Declined, or that has parts or stock recorded.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Quote name, e.g. 'SM8 1234 — 12 Test St'" },
        client: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD; defaults to today" },
        notes: { type: "string" },
        lines: { type: "array", items: { type: "object" } },
        settings: { type: "object" },
        overwrite: { type: "boolean", default: false }
      },
      required: ["name", "lines"]
    }
  },
  {
    name: "list_quotes",
    description: "List saved quotes, newest first, with totals. Optionally filter by name fragment or status.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        status: { type: "string" },
        limit: { type: "integer", default: 25 }
      }
    }
  },
  {
    name: "get_quote",
    description: "Fetch one saved quote in full by name or id, including every line and its totals.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, id: { type: "number" } }
    }
  },
  {
    name: "shopping_list",
    description: "Build a procurement list for a saved quote: qty required, stock on hand, qty to purchase, supplier, buy price and link.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, id: { type: "number" } }
    }
  },
  {
    name: "list_stock",
    description: "List parts currently in stock with each serial number, supplier, invoice and cost. Parts with 0 stock are left out unless include_zero is true.",
    inputSchema: {
      type: "object",
      properties: {
        sns_pn: { type: "string", description: "Exact SNS part number (optional)" },
        query: { type: "string", description: "Part number or description keywords (optional)" },
        include_zero: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "receive_stock",
    description: "Add received parts to stock (from a supplier invoice or a part-label photo). Matches by exact SNS part number only. Serialised parts need a serial number per unit; bulk parts (cables, batteries, conduit, MISC) take a quantity. Without confirm:true this only previews and writes nothing, so always show the user the preview and get their OK first.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sns_pn: { type: "string" },
              serial: { type: "string", description: "Required for serialised parts" },
              qty: { type: "integer", description: "Bulk parts only" },
              cost_ex_gst: { type: "number", description: "Unit cost excluding GST" }
            },
            required: ["sns_pn"]
          }
        },
        supplier: { type: "string" },
        invoice_no: { type: "string" },
        invoice_date: { type: "string", description: "YYYY-MM-DD" },
        source: { type: "string", enum: ["invoice", "label", "manual"], default: "invoice" },
        confirm: { type: "boolean", default: false }
      },
      required: ["items"]
    }
  },
  {
    name: "allocate_to_job",
    description: "Allocate in-stock units to an Accepted job: records part number, serial and supplier/invoice on the job and removes the units from stock. Serialised parts need the serial. Without confirm:true this only previews.",
    inputSchema: {
      type: "object",
      properties: {
        job: { type: "string", description: "Job name, or numeric id" },
        allocations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sns_pn: { type: "string" },
              serial: { type: "string" },
              qty: { type: "integer", description: "Bulk parts only" }
            },
            required: ["sns_pn"]
          }
        },
        confirm: { type: "boolean", default: false }
      },
      required: ["job", "allocations"]
    }
  },
  {
    name: "attach_parts_to_job",
    description: "Record parts used on a job straight from a supplier invoice (part number, serial, supplier, invoice, cost) WITHOUT changing stock. Use when the parts were bought for the job and never went into stock. Without confirm:true this only previews.",
    inputSchema: {
      type: "object",
      properties: {
        job: { type: "string", description: "Job name, or numeric id" },
        parts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sns_pn: { type: "string" },
              serial: { type: "string", description: "Required for serialised parts" },
              qty: { type: "integer" },
              supplier: { type: "string" },
              invoice_no: { type: "string" },
              invoice_date: { type: "string" },
              cost_ex_gst: { type: "number" }
            },
            required: ["sns_pn"]
          }
        },
        confirm: { type: "boolean", default: false }
      },
      required: ["job", "parts"]
    }
  },
  {
    name: "add_part",
    description: "Add a new part to the SNS parts database. Search with find_part first. Install minutes can be given, or copied from a similar part with copy_times_from. Without confirm:true this only previews and writes nothing, so show the user the preview and get their OK first. Stock starts at 0; use receive_stock for stock.",
    inputSchema: {
      type: "object",
      properties: {
        sns_pn: { type: "string", description: "New SNS part number, in the house style, e.g. 'DAHUA - 6MP(3666)'" },
        supplier_code: { type: "string" },
        description: { type: "string" },
        buy_price: { type: "number", description: "What SNS pays per unit, ex GST" },
        trade_price: { type: "number" },
        rrp: { type: "number" },
        trade_supplier: { type: "string" },
        link: { type: "string", description: "https product page" },
        packaging_min: { type: "number" },
        programming_min: { type: "number" },
        install_min: { type: "number" },
        serialised: { type: "boolean", description: "false for bulk items such as cable, connectors and batteries" },
        copy_times_from: { type: "string", description: "Exact part number of a similar part to copy install minutes from" },
        confirm: { type: "boolean", default: false }
      },
      required: ["sns_pn", "description", "buy_price"]
    }
  },
  {
    name: "update_part",
    description: "Change details of one existing part, matched by exact SNS part number. Only the fields given are changed. Cannot rename or delete a part, or change stock. Saved quotes keep the price they were made with. Without confirm:true this only previews, so show the user the before and after and get their OK first.",
    inputSchema: {
      type: "object",
      properties: {
        sns_pn: { type: "string", description: "Exact SNS part number" },
        supplier_code: { type: "string" },
        description: { type: "string" },
        buy_price: { type: "number", description: "What SNS pays per unit, ex GST" },
        trade_price: { type: "number" },
        rrp: { type: "number" },
        trade_supplier: { type: "string" },
        link: { type: "string", description: "https product page" },
        packaging_min: { type: "number" },
        programming_min: { type: "number" },
        install_min: { type: "number" },
        serialised: { type: "boolean", description: "false for bulk items such as cable, connectors and batteries" },
        confirm: { type: "boolean", default: false }
      },
      required: ["sns_pn"]
    }
  }
];

// ── SUPABASE ──────────────────────────────────────────────────────────────────

function supaHeaders(env, extra) {
  return Object.assign({
    "apikey": env.SUPABASE_SERVICE_KEY,
    "Authorization": `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    "Content-Type": "application/json"
  }, extra || {});
}

async function supaGet(env, path) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { headers: supaHeaders(env) });
  if (!res.ok) throw new Error(`Supabase GET ${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function supaUpsert(env, table, rows) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?on_conflict=id`, {
    method: "POST",
    headers: supaHeaders(env, { "Prefer": "resolution=merge-duplicates,return=representation" }),
    body: JSON.stringify(rows)
  });
  if (!res.ok) throw new Error(`Supabase upsert ${table} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// Always read fresh: a kept copy made new parts and prices show up late.
async function loadParts(env) {
  const rows = await supaGet(env, "parts?select=id,data");
  return rows.filter(r => r.data).map(r => Object.assign({}, r.data, { id: r.id }));
}

async function loadJobs(env) {
  const rows = await supaGet(env, "jobs?select=id,name,data");
  return rows.map(r => r.data).filter(Boolean)
    .sort((a, b) => new Date(b.savedAt || 0) - new Date(a.savedAt || 0));
}

// ── PRICING — mirrors calcLine() and renderSum() in index.html ─────────────────

function round2(n) { return Math.round(n * 100) / 100; }

function calcLine(l, s) {
  const bp = l.bpo != null ? l.bpo : (l.buy_price || 0);
  const qty = l.qty != null ? l.qty : 1;
  const ic_auto = round2((l.total_time_min || 0) * qty / 60 * (s.hr || LABOUR_RATE_DEFAULT));
  const ic = l.ico != null ? l.ico : ic_auto;
  const mp = l.mpo != null ? l.mpo : s.mp;
  const uwm = bp * (1 + mp);
  const twm = uwm * qty;
  return {
    bp, qty, ic, ic_auto, mp,
    uwm, twm,
    tb: bp * qty,
    twr: (twm + ic) * (1 + s.rp),
    ida: ic * s.id,
    tit: (l.total_time_min || 0) * qty
  };
}

function priceJob(lines, settings) {
  const s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  const tot = { hw: 0, q: 0, d: 0, lab: 0 };
  const breakdown = [];
  let secActive = true;

  for (const l of lines) {
    if (l.type === "section") {
      secActive = l.active !== false;
      breakdown.push({ type: "section", name: l.name || "Section", active: secActive });
      continue;
    }
    const c = calcLine(l, s);
    const counted = secActive;
    if (counted) {
      tot.hw += c.tb; tot.q += c.twr; tot.d += c.ida; tot.lab += c.tit;
    }
    breakdown.push({
      type: "part",
      sns_pn: l.sns_pn,
      description: l.description,
      qty: c.qty,
      buy_price: round2(c.bp),
      markup_pct: round2(c.mp * 100),
      unit_with_markup: round2(c.uwm),
      install_cost: round2(c.ic),
      install_minutes: c.tit,
      line_total: round2(c.twr),
      hardware_cost: round2(c.tb),
      counted
    });
  }

  const sub = tot.q + s.th * TRAVEL_RATE + (s.mc || 0) + s.cc;
  const tq = sub - tot.d;
  const hwFinal = s.hwa > 0 ? s.hwa : tot.hw;
  const gst = tq * GST_RATE;

  return {
    settings: s,
    breakdown,
    totals: {
      hw: round2(hwFinal),
      q: round2(tot.q),
      d: round2(tot.d),
      lab: tot.lab,
      tq: round2(tq),
      gst: round2(gst),
      grand: round2(tq + gst)
    },
    summary: {
      hardware_cost: round2(hwFinal),
      sns_quote: round2(tot.q),
      travel_sundries: round2(s.th * TRAVEL_RATE),
      misc: round2(s.mc || 0),
      contractor: round2(s.cc),
      subtotal: round2(sub),
      install_discount: round2(tot.d),
      total_excl_gst: round2(tq),
      gst: round2(gst),
      total_incl_gst: round2(tq + gst),
      margin: round2(tq - hwFinal - s.cc),
      labour_hours: round2(tot.lab / 60)
    }
  };
}

// ── LINE RESOLUTION ───────────────────────────────────────────────────────────

function matchParts(parts, query, limit) {
  const q = (query || "").toLowerCase().trim();
  if (!q) return [];
  const terms = q.split(/\s+/);
  const scored = [];
  for (const p of parts) {
    const pn = (p.sns_pn || "").toLowerCase();
    const sc = (p.supplier_code || "").toLowerCase();
    const de = (p.description || "").toLowerCase();
    const hay = `${pn} ${sc} ${de}`;
    if (!terms.every(t => hay.includes(t))) continue;
    let score = 0;
    if (pn === q) score += 1000;
    if (pn.includes(q)) score += 100;
    if (sc && sc === q) score += 500;
    if (de.includes(q)) score += 10;
    score -= Math.min(pn.length, 50) / 100;
    scored.push({ score, part: p });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit || 15).map(x => x.part);
}

function partSummary(p) {
  return {
    sns_pn: p.sns_pn,
    description: p.description,
    buy_price: p.buy_price,
    trade_price: p.trade_price,
    trade_supplier: p.trade_supplier,
    price_checked: p.price_checked,
    total_time_min: p.total_time_min,
    total_install_cost: p.total_install_cost,
    inventory: p.inventory || 0,
    link: p.link || ""
  };
}

/** Turn thin input lines into full job lines, or throw with candidates. */
function resolveLines(parts, inputLines) {
  const out = [];
  const problems = [];
  let seq = Date.now();

  for (const l of (inputLines || [])) {
    if (l.type === "section") {
      out.push({ id: ++seq, type: "section", name: l.name || "Section", active: l.active !== false });
      continue;
    }
    const key = l.sns_pn || l.query || "";
    let p = parts.find(x => (x.sns_pn || "").toLowerCase() === key.toLowerCase());
    if (!p) {
      const cands = matchParts(parts, key, 6);
      if (cands.length === 1) {
        p = cands[0];
      } else {
        problems.push({
          input: key,
          reason: cands.length ? "ambiguous — pick one" : "no match found",
          candidates: cands.map(partSummary)
        });
        continue;
      }
    }
    const line = {
      id: ++seq,
      type: "part",
      sns_pn: p.sns_pn,
      description: p.description,
      buy_price: p.buy_price,
      total_time_min: p.total_time_min,
      qty: l.qty != null ? l.qty : 1,
      bpo: l.bpo != null ? l.bpo : null
    };
    if (l.ico != null) line.ico = l.ico;
    if (l.mpo != null) line.mpo = l.mpo;
    out.push(line);
  }

  if (problems.length) {
    const err = new Error("Could not resolve every line");
    err.problems = problems;
    throw err;
  }
  return out;
}

function stalePriceWarnings(lines) {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 6);
  return lines
    .filter(l => l.type !== "section" && l.price_checked && new Date(l.price_checked) < cutoff)
    .map(l => `${l.sns_pn} last price-checked ${l.price_checked}`);
}

// ── STOCK (per-unit inventory) ─────────────────────────────────────────────────
// Units live in the Supabase table stock_units (see db/migrations/001_stock_units.sql).
// parts.inventory is kept equal to the number of in-stock units for the part,
// matching the app. Nothing here ever sets a job to Accepted.

const pgq = v => encodeURIComponent(v);

async function supaDelete(env, table, id) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?id=eq.${id}`, {
    method: "DELETE", headers: supaHeaders(env)
  });
  if (!res.ok) throw new Error(`Supabase delete ${table} failed: ${res.status} ${await res.text()}`);
}

function unitToRow(u) {
  const { id, sns_pn, serial, qty, status, job_id, ...data } = u;
  return { id, sns_pn, serial: serial || null, qty, status, job_id: job_id || null, data };
}
function rowToUnit(r) {
  return Object.assign({}, r.data || {}, { id: r.id, sns_pn: r.sns_pn, serial: r.serial, qty: r.qty, status: r.status, job_id: r.job_id });
}

async function loadUnits(env, filter) {
  const rows = await supaGet(env, `stock_units?select=id,sns_pn,serial,qty,status,job_id,data${filter ? "&" + filter : ""}`);
  return rows.map(rowToUnit);
}

// Fresh read of one part by exact part number (never the cache: stock moves).
async function getPartRow(env, pn) {
  const rows = await supaGet(env, `parts?select=id,data&data->>sns_pn=eq.${pgq(pn)}`);
  return rows.find(r => r.data && r.data.sns_pn === pn) || null;
}

async function recalcInventory(env, pns) {
  for (const pn of pns) {
    const units = await loadUnits(env, `sns_pn=eq.${pgq(pn)}&status=eq.in_stock`);
    const total = units.reduce((a, u) => a + (u.qty || 0), 0);
    const row = await getPartRow(env, pn);
    if (row) await supaUpsert(env, "parts", [{ id: row.id, data: Object.assign({}, row.data, { inventory: total }) }]);
  }
}

function suggest(parts, pn) {
  return matchParts(parts, pn, 5).map(p => ({ sns_pn: p.sns_pn, description: p.description }));
}

let unitSeq = 0;
function newUnitId() { unitSeq = Math.max(Date.now() * 1000, unitSeq + 1); return unitSeq; }
const byReceived = (a, b) => (a.received_date || "").localeCompare(b.received_date || "") || a.id - b.id;

async function findJob(env, ref) {
  const jobs = await loadJobs(env);
  const key = String(ref).trim();
  const exact = jobs.filter(j => String(j.id) === key || (j.name || "").toLowerCase() === key.toLowerCase());
  if (exact.length === 1) return { job: exact[0] };
  const fuzzy = jobs.filter(j => (j.name || "").toLowerCase().includes(key.toLowerCase()));
  if (exact.length > 1 || fuzzy.length !== 1) {
    const list = (exact.length > 1 ? exact : fuzzy).slice(0, 8).map(j => ({ id: j.id, name: j.name, status: j.status }));
    return { error: list.length ? "Several jobs match. Ask the user which one." : "No job found with that name or id.", candidates: list };
  }
  return { job: fuzzy[0] };
}

function out(o) { return JSON.stringify(o, null, 2); }

async function stockTool(name, args, env, parts) {
  if (name === "list_stock") {
    let units = await loadUnits(env, "status=eq.in_stock");
    if (args.sns_pn) units = units.filter(u => u.sns_pn === args.sns_pn);
    const byPn = new Map();
    units.forEach(u => { if (!byPn.has(u.sns_pn)) byPn.set(u.sns_pn, []); byPn.get(u.sns_pn).push(u); });
    let list = parts.filter(p => args.include_zero || byPn.has(p.sns_pn));
    if (args.sns_pn) list = list.filter(p => p.sns_pn === args.sns_pn);
    if (args.query) { const q = args.query.toLowerCase(); list = list.filter(p => (p.sns_pn + " " + (p.description || "")).toLowerCase().includes(q)); }
    const rows = list.map(p => {
      const us = (byPn.get(p.sns_pn) || []).sort(byReceived);
      return {
        sns_pn: p.sns_pn, description: p.description, serialised: p.serialised !== false,
        in_stock: us.reduce((a, u) => a + u.qty, 0),
        units: us.map(u => ({ serial: u.serial, qty: u.qty, supplier: u.supplier || "", invoice_no: u.invoice_no || "", invoice_date: u.invoice_date || "", cost_ex_gst: u.cost_ex_gst ?? null }))
      };
    }).sort((a, b) => a.sns_pn.localeCompare(b.sns_pn));
    return out({ count: rows.length, parts: rows });
  }

  if (name === "receive_stock") {
    const items = args.items || [];
    if (!items.length) return out({ ok: false, error: "No items given." });
    const problems = [], toAdd = [], seen = new Set(), today = new Date().toISOString().slice(0, 10);
    const existingByPn = new Map();
    for (const it of items) {
      const pn = (it.sns_pn || "").trim();
      const part = parts.find(p => p.sns_pn === pn);
      if (!part) { problems.push({ input: pn, reason: "No part with this exact part number in the Parts DB. Never create or guess a match; ask the user.", candidates: suggest(parts, pn) }); continue; }
      const serialised = part.serialised !== false;
      let unit;
      if (serialised) {
        const serial = (it.serial || "").trim();
        if (!serial) { problems.push({ input: pn, reason: "Serialised part: a serial number is required for each unit." }); continue; }
        const key = pn + "\u0000" + serial;
        if (seen.has(key)) { problems.push({ input: pn, serial, reason: "Serial appears twice in this request." }); continue; }
        seen.add(key);
        if (!existingByPn.has(pn)) existingByPn.set(pn, await loadUnits(env, `sns_pn=eq.${pgq(pn)}`));
        if (existingByPn.get(pn).some(u => u.serial === serial)) { problems.push({ input: pn, serial, reason: "This serial is already in the stock records for this part (in stock or allocated)." }); continue; }
        unit = { serial, qty: 1 };
      } else {
        const qty = parseInt(it.qty);
        if (!(qty > 0)) { problems.push({ input: pn, reason: "Bulk part: a quantity above 0 is required." }); continue; }
        unit = { serial: null, qty };
      }
      toAdd.push(Object.assign({
        id: newUnitId(), sns_pn: pn, status: "in_stock", job_id: null,
        supplier: args.supplier || "", invoice_no: args.invoice_no || "", invoice_date: args.invoice_date || "",
        cost_ex_gst: it.cost_ex_gst != null ? Number(it.cost_ex_gst) : null,
        received_date: today, source: args.source || "invoice"
      }, unit));
    }
    if (problems.length) return out({ ok: false, written: false, problems, note: "Nothing was written. Fix or drop the problem items and try again." });
    const preview = toAdd.map(u => ({ sns_pn: u.sns_pn, serial: u.serial, qty: u.qty, cost_ex_gst: u.cost_ex_gst }));
    if (!args.confirm) return out({ ok: true, written: false, would_add: preview, note: "Preview only. Show this to the user and call again with confirm:true once they agree." });
    await supaUpsert(env, "stock_units", toAdd.map(unitToRow));
    await recalcInventory(env, new Set(toAdd.map(u => u.sns_pn)));
    return out({ ok: true, written: true, added: preview, units: toAdd.length });
  }

  if (name === "allocate_to_job") {
    const f = await findJob(env, args.job);
    if (f.error) return out({ ok: false, error: f.error, candidates: f.candidates });
    const job = f.job;
    if (job.status !== "Accepted") return out({ ok: false, error: `Job "${job.name}" is ${job.status || "Quote"}. Stock is only allocated to Accepted jobs; the user accepts jobs in the app.` });
    const problems = [], changed = [], originals = new Map(), created = [], used = [], warnings = [];
    const lineQty = new Map();
    (job.lines || []).forEach(l => { if (l.type !== "section") lineQty.set(l.sns_pn, (lineQty.get(l.sns_pn) || 0) + (l.qty || 0)); });
    const unitsByPn = new Map();
    const today = new Date().toISOString().slice(0, 10);
    const entry = u => ({ sns_pn: u.sns_pn, serial: u.serial || null, qty: u.qty, supplier: u.supplier || "", invoice_no: u.invoice_no || "",
      invoice_date: u.invoice_date || "", cost: u.cost_ex_gst ?? null, from_stock: true, unit_id: u.id, allocated_date: today });
    for (const a of args.allocations || []) {
      const pn = (a.sns_pn || "").trim();
      const part = parts.find(p => p.sns_pn === pn);
      if (!part) { problems.push({ input: pn, reason: "No part with this exact part number.", candidates: suggest(parts, pn) }); continue; }
      if (!lineQty.has(pn)) warnings.push(`${pn} is not on this job's quote lines.`);
      if (!unitsByPn.has(pn)) unitsByPn.set(pn, await loadUnits(env, `sns_pn=eq.${pgq(pn)}&status=eq.in_stock`));
      const pool = unitsByPn.get(pn);
      const remember = u => { if (!originals.has(u.id) && !created.some(c => c.id === u.id)) originals.set(u.id, JSON.parse(JSON.stringify(u))); };
      if (part.serialised !== false) {
        const serial = (a.serial || "").trim();
        if (!serial) { problems.push({ input: pn, reason: "Serialised part: give the serial number to allocate." }); continue; }
        const u = pool.find(x => x.serial === serial);
        if (!u) { problems.push({ input: pn, serial, reason: "That serial is not in stock (already allocated or never received)." }); continue; }
        remember(u); u.status = "allocated"; u.job_id = job.id; pool.splice(pool.indexOf(u), 1);
        changed.push(u); used.push(entry(u));
      } else {
        let left = parseInt(a.qty);
        if (!(left > 0)) { problems.push({ input: pn, reason: "Bulk part: a quantity above 0 is required." }); continue; }
        const have = pool.reduce((s, u) => s + u.qty, 0);
        if (have < left) { problems.push({ input: pn, reason: `Only ${have} in stock, ${left} requested.` }); continue; }
        for (const u of pool.slice().sort(byReceived)) {
          if (left <= 0) break;
          const t = Math.min(left, u.qty);
          remember(u);
          if (t === u.qty) { u.status = "allocated"; u.job_id = job.id; pool.splice(pool.indexOf(u), 1); changed.push(u); used.push(entry(u)); }
          else {
            u.qty -= t; changed.push(u);
            const n = Object.assign({}, u, { id: newUnitId(), qty: t, status: "allocated", job_id: job.id });
            created.push(n); changed.push(n); used.push(entry(n));
          }
          left -= t;
        }
      }
    }
    if (problems.length) return out({ ok: false, written: false, problems, note: "Nothing was written." });
    const preview = used.map(u => ({ sns_pn: u.sns_pn, serial: u.serial, qty: u.qty, supplier: u.supplier, invoice_no: u.invoice_no }));
    if (!args.confirm) return out({ ok: true, written: false, job: job.name, would_allocate: preview, warnings, note: "Preview only. Show this to the user and call again with confirm:true once they agree." });
    const rows = [...new Map(changed.map(u => [u.id, u])).values()].map(unitToRow);
    await supaUpsert(env, "stock_units", rows);
    try {
      const data = Object.assign({}, job, { parts_used: [...(job.parts_used || []), ...used], savedAt: new Date().toISOString() });
      await supaUpsert(env, "jobs", [{ id: job.id, name: job.name, data }]);
    } catch (err) {
      // Put stock back exactly as it was if the job could not be updated.
      await supaUpsert(env, "stock_units", [...originals.values()].map(unitToRow));
      for (const c of created) await supaDelete(env, "stock_units", c.id);
      throw new Error(`Job update failed, stock was restored: ${err.message}`);
    }
    await recalcInventory(env, new Set(used.map(u => u.sns_pn)));
    return out({ ok: true, written: true, job: job.name, allocated: preview, warnings });
  }

  if (name === "attach_parts_to_job") {
    const f = await findJob(env, args.job);
    if (f.error) return out({ ok: false, error: f.error, candidates: f.candidates });
    const job = f.job, problems = [], used = [], warnings = [], today = new Date().toISOString().slice(0, 10);
    const prior = job.parts_used || [], seen = new Set();
    for (const a of args.parts || []) {
      const pn = (a.sns_pn || "").trim();
      const part = parts.find(p => p.sns_pn === pn);
      if (!part) { problems.push({ input: pn, reason: "No part with this exact part number. Do not guess; ask the user.", candidates: suggest(parts, pn) }); continue; }
      let serial = null, qty;
      if (part.serialised !== false) {
        serial = (a.serial || "").trim();
        if (!serial) { problems.push({ input: pn, reason: "Serialised part: a serial number is required for each unit." }); continue; }
        qty = 1;
        const key = pn + "\u0000" + serial;
        if (seen.has(key) || prior.some(u => u.sns_pn === pn && u.serial === serial)) { problems.push({ input: pn, serial, reason: "This serial is already recorded on this job." }); continue; }
        seen.add(key);
        const inStock = await loadUnits(env, `sns_pn=eq.${pgq(pn)}&serial=eq.${pgq(serial)}`);
        if (inStock.length) warnings.push(`${pn} serial ${serial} already exists in stock records (${inStock[0].status}). Use allocate_to_job for stock units.`);
      } else {
        qty = parseInt(a.qty);
        if (!(qty > 0)) { problems.push({ input: pn, reason: "Bulk part: a quantity above 0 is required." }); continue; }
      }
      used.push({ sns_pn: pn, serial, qty, supplier: a.supplier || "", invoice_no: a.invoice_no || "", invoice_date: a.invoice_date || "",
        cost: a.cost_ex_gst != null ? Number(a.cost_ex_gst) : null, from_stock: false, unit_id: null, allocated_date: today });
    }
    if (problems.length) return out({ ok: false, written: false, problems, note: "Nothing was written." });
    const preview = used.map(u => ({ sns_pn: u.sns_pn, serial: u.serial, qty: u.qty, supplier: u.supplier, invoice_no: u.invoice_no, cost: u.cost }));
    if (!args.confirm) return out({ ok: true, written: false, job: job.name, would_attach: preview, warnings, note: "Preview only. Show this to the user and call again with confirm:true once they agree. Stock will not change." });
    const data = Object.assign({}, job, { parts_used: [...prior, ...used], savedAt: new Date().toISOString() });
    await supaUpsert(env, "jobs", [{ id: job.id, name: job.name, data }]);
    return out({ ok: true, written: true, job: job.name, attached: preview, warnings, stock_changed: false });
  }
  return null;
}

// ── ADD / UPDATE PARTS ────────────────────────────────────────────────────────
// Same fields and sums as savePartForm() in index.html.

const TEXT_FIELDS = ["supplier_code", "description", "trade_supplier", "link"];
const PRICE_FIELDS = ["buy_price", "trade_price", "rrp"];
const TIME_FIELDS = ["packaging_min", "programming_min", "install_min"];
const brisbaneToday = () => new Date(Date.now() + 10 * 3600e3).toISOString().slice(0, 10);

function readPartFields(args) {
  const f = {}, problems = [];
  for (const k of TEXT_FIELDS) if (args[k] !== undefined) f[k] = String(args[k] ?? "").trim();
  for (const k of [...PRICE_FIELDS, ...TIME_FIELDS]) {
    if (args[k] === undefined) continue;
    const n = args[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) problems.push(`${k} must be a number, 0 or more.`);
    else f[k] = n;
  }
  if (args.serialised !== undefined) f.serialised = args.serialised !== false;
  if (f.description === "") problems.push("description cannot be empty.");
  if (f.buy_price === 0) problems.push("buy_price must be more than 0.");
  if (f.link && !/^https?:\/\//i.test(f.link)) problems.push("link must start with https://");
  return { f, problems };
}
function withInstallTotals(p) {
  const t = TIME_FIELDS.reduce((a, k) => a + (p[k] || 0), 0);
  return Object.assign({}, p, { total_time_min: t, total_install_cost: round2(t / 60 * LABOUR_RATE_DEFAULT) });
}

async function partTool(name, args, env, parts) {
  const pn = (args.sns_pn || "").trim();
  if (!pn) return out({ ok: false, written: false, error: "sns_pn is required." });
  const { f, problems } = readPartFields(args);
  const fail = extra => out(Object.assign({ ok: false, written: false, problems, note: "Nothing was written." }, extra));

  if (name === "add_part") {
    const clash = parts.find(p => (p.sns_pn || "").trim().toLowerCase() === pn.toLowerCase());
    if (clash) return fail({ error: "That part number already exists. Use update_part to change it.", existing: partSummary(clash) });
    if (!f.description) problems.push("description is required.");
    if (f.buy_price === undefined) problems.push("buy_price is required.");
    const times = {};
    if (args.copy_times_from) {
      const like = parts.find(p => p.sns_pn === args.copy_times_from);
      if (!like) return fail({ error: "copy_times_from is not an exact part number.", candidates: suggest(parts, args.copy_times_from) });
      TIME_FIELDS.forEach(k => { times[k] = like[k] || 0; });
    }
    if (problems.length) return fail();
    const part = withInstallTotals(Object.assign({
      id: Date.now(), sns_pn: pn, supplier_code: "", description: "", rrp: null, trade_price: null, buy_price: null,
      trade_supplier: "", packaging_min: 0, programming_min: 0, install_min: 0, inventory: 0, link: "",
      serialised: true, price_checked: brisbaneToday()
    }, times, f));
    const warnings = [];
    if (!part.total_time_min) warnings.push("Install time is 0 minutes, so quotes will include no install cost for this part.");
    if (part.supplier_code) {
      const same = parts.filter(p => (p.supplier_code || "").toLowerCase() === part.supplier_code.toLowerCase());
      if (same.length) warnings.push(`Supplier code already used by: ${same.map(p => p.sns_pn).join(", ")}`);
    }
    if (!args.confirm) return out({ ok: true, written: false, would_add: part, warnings, note: "Preview only. Show this to the user and call again with confirm:true once they agree." });
    // Plain insert, so an id already in use can never be overwritten
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/parts`, {
      method: "POST", headers: supaHeaders(env, { "Prefer": "return=minimal" }), body: JSON.stringify([{ id: part.id, data: part }])
    });
    if (!res.ok) throw new Error(`Adding the part failed: ${res.status} ${await res.text()}`);
    return out({ ok: true, written: true, added: part, warnings });
  }

  const row = await getPartRow(env, pn);
  if (!row) return fail({ error: "No part with this exact part number. Do not guess; ask the user.", candidates: suggest(parts, pn) });
  if (problems.length) return fail();
  const now = Object.assign({}, row.data, { id: row.id });
  let next = Object.assign({}, now, f);
  if (TIME_FIELDS.some(k => k in f)) next = withInstallTotals(next);
  if ("buy_price" in f) next.price_checked = brisbaneToday();
  const changes = {};
  for (const k of Object.keys(next)) if (next[k] !== now[k]) changes[k] = { from: now[k] ?? null, to: next[k] };
  if (!Object.keys(changes).length) return out({ ok: true, written: false, note: "Nothing to change: the part already has these details." });
  if (!args.confirm) return out({ ok: true, written: false, sns_pn: pn, would_change: changes, note: "Preview only. Show this to the user and call again with confirm:true once they agree." });
  await supaUpsert(env, "parts", [{ id: row.id, data: next }]);
  return out({ ok: true, written: true, sns_pn: pn, changed: changes });
}

// ── TOOL DISPATCH ─────────────────────────────────────────────────────────────

async function callTool(name, args, env) {
  const parts = await loadParts(env);

  if (name === "find_part") {
    const hits = matchParts(parts, args.query, args.limit || 15);
    return JSON.stringify({ count: hits.length, parts: hits.map(partSummary) }, null, 2);
  }

  if (name === "get_part") {
    const p = parts.find(x => (x.sns_pn || "").toLowerCase() === (args.sns_pn || "").toLowerCase());
    if (!p) return JSON.stringify({ found: false, sns_pn: args.sns_pn });
    return JSON.stringify({ found: true, part: partSummary(p) }, null, 2);
  }

  if (name === "price_job" || name === "create_quote") {
    let lines;
    try {
      lines = resolveLines(parts, args.lines);
    } catch (err) {
      return JSON.stringify({
        ok: false,
        error: err.message,
        problems: err.problems || [],
        hint: "Ask the user which part they meant — do not guess."
      }, null, 2);
    }

    const priced = priceJob(lines, args.settings);
    const warnings = stalePriceWarnings(
      lines.map(l => {
        const p = parts.find(x => x.sns_pn === l.sns_pn);
        return Object.assign({}, l, { price_checked: p && p.price_checked });
      })
    );

    if (name === "price_job") {
      return JSON.stringify({ ok: true, saved: false, warnings, ...priced }, null, 2);
    }

    // create_quote — check for a name clash first
    const jobs = await loadJobs(env);
    const existing = jobs.find(j => (j.name || "").toLowerCase() === args.name.toLowerCase());
    if (existing && !args.overwrite) {
      return JSON.stringify({
        ok: false,
        error: "A quote with that name already exists.",
        existing: { id: existing.id, name: existing.name, status: existing.status, savedAt: existing.savedAt, totals: existing.totals },
        hint: "Ask the user whether to update it (pass overwrite:true) or use a different name."
      }, null, 2);
    }

    // Replacing one of these would wipe its status, serials and stock record
    if (existing && ((existing.status || "Quote") !== "Quote" || existing.stockDeducted || (existing.parts_used || []).length)) {
      return JSON.stringify({
        ok: false,
        error: `"${existing.name}" is ${existing.status || "Quote"} or has parts recorded on it, so it cannot be overwritten.`,
        hint: "Save the changes as a revision with a new name, e.g. add (Rev 2)."
      }, null, 2);
    }

    const id = existing ? existing.id : Date.now();
    const today = new Date().toISOString().slice(0, 10);
    const data = {
      id,
      name: args.name,
      client: args.client || "",
      date: args.date || today,
      status: "Quote",                 // never "Accepted" from here
      notes: args.notes || "",
      settings: priced.settings,
      lines,
      totals: priced.totals,
      savedAt: new Date().toISOString(),
      stockDeducted: false,            // stock deduction stays a human action
      stockAllocated: existing ? (existing.stockAllocated || {}) : {},
      supplierOverrides: existing ? (existing.supplierOverrides || {}) : {}
    };

    await supaUpsert(env, "jobs", [{ id, name: args.name, data }]);

    return JSON.stringify({
      ok: true,
      saved: true,
      action: existing ? "updated" : "created",
      id,
      name: args.name,
      warnings,
      breakdown: priced.breakdown,
      summary: priced.summary,
      note: "Visible in the Job Pricing Tool next time it's opened or refreshed."
    }, null, 2);
  }

  if (name === "list_quotes") {
    let jobs = await loadJobs(env);
    if (args.query) {
      const q = args.query.toLowerCase();
      jobs = jobs.filter(j => (j.name || "").toLowerCase().includes(q) || (j.client || "").toLowerCase().includes(q));
    }
    if (args.status) {
      jobs = jobs.filter(j => (j.status || "").toLowerCase() === args.status.toLowerCase());
    }
    return JSON.stringify(jobs.slice(0, args.limit || 25).map(j => ({
      id: j.id, name: j.name, client: j.client, date: j.date, status: j.status,
      total_incl_gst: j.totals && j.totals.grand, savedAt: j.savedAt
    })), null, 2);
  }

  if (name === "get_quote" || name === "shopping_list") {
    const jobs = await loadJobs(env);
    const j = args.id
      ? jobs.find(x => x.id === args.id)
      : jobs.find(x => (x.name || "").toLowerCase() === (args.name || "").toLowerCase());
    if (!j) return JSON.stringify({ found: false, hint: "Use list_quotes to see available names." });

    if (name === "get_quote") return JSON.stringify(j, null, 2);

    const need = new Map();
    let secActive = true;
    for (const l of (j.lines || [])) {
      if (l.type === "section") { secActive = l.active !== false; continue; }
      if (!secActive) continue;
      need.set(l.sns_pn, (need.get(l.sns_pn) || 0) + (l.qty || 0));
    }
    const rows = [];
    for (const [sns, qty] of need) {
      const p = parts.find(x => x.sns_pn === sns) || {};
      const onHand = p.inventory || 0;
      rows.push({
        sns_pn: sns,
        description: p.description || "",
        qty_required: qty,
        qty_in_stock: onHand,
        qty_to_purchase: Math.max(0, qty - onHand),
        supplier: p.trade_supplier || "",
        buy_price: p.buy_price || null,
        line_cost: round2(Math.max(0, qty - onHand) * (p.buy_price || 0)),
        link: p.link || ""
      });
    }
    const toBuy = rows.filter(r => r.qty_to_purchase > 0);
    return JSON.stringify({
      quote: j.name,
      items: rows,
      purchase_total: round2(toBuy.reduce((a, r) => a + r.line_cost, 0))
    }, null, 2);
  }

  if (["list_stock", "receive_stock", "allocate_to_job", "attach_parts_to_job"].includes(name)) {
    return stockTool(name, args, env, parts);
  }

  if (name === "add_part" || name === "update_part") return partTool(name, args, env, parts);

  throw new Error(`Unknown tool: ${name}`);
}

// ── SIGN-IN ───────────────────────────────────────────────────────────────────

async function sameText(a, b) {
  const h = async t => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function signedIn(request, secret) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ") && await sameText(auth.slice(7).trim(), secret)) return true;
  return sameText(new URL(request.url).pathname.split("/")[1] || "", secret);
}

// ── MCP PLUMBING ──────────────────────────────────────────────────────────────

async function handleMessage(msg, env) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "sns-pricing", version: "1.2.0" }
      }
    };
  }

  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };

  if (method === "notifications/initialized") return null;

  if (method === "tools/call") {
    const { name, arguments: a } = params;
    try {
      const text = await callTool(name, a || {}, env);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
    } catch (err) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true } };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id"
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (request.method === "GET") {
      return new Response(
        JSON.stringify({ name: "SNS Pricing MCP — Safe Nest", version: "1.2.0", status: "ok" }),
        { headers: { ...CORS, "Content-Type": "application/json" } }
      );
    }

    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

    const secret = (env.MCP_SHARED_SECRET || "").trim();
    const deny = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "Content-Type": "application/json" } });
    if (!/^[A-Za-z0-9_-]{24,}$/.test(secret)) return deny(503, "MCP_SHARED_SECRET must be set in Cloudflare: 24 or more letters, numbers, - or _");
    if (!await signedIn(request, secret)) return deny(401, "Unauthorized");

    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
      return new Response(
        JSON.stringify({ error: "SUPABASE_URL / SUPABASE_SERVICE_KEY secrets not set in Worker environment" }),
        { status: 500, headers: { ...CORS, "Content-Type": "application/json" } }
      );
    }

    let msg;
    try { msg = await request.json(); }
    catch {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
        { status: 400, headers: { ...CORS, "Content-Type": "application/json" } }
      );
    }

    const batch = Array.isArray(msg);
    const messages = batch ? msg : [msg];
    const responses = [];
    for (const m of messages) {
      const r = await handleMessage(m, env);
      if (r !== null) responses.push(r);
    }
    if (responses.length === 0) return new Response(null, { status: 202, headers: CORS });

    return new Response(JSON.stringify(batch ? responses : responses[0]), {
      headers: { ...CORS, "Content-Type": "application/json" }
    });
  }
};

// Exported for testing (unused by the Worker runtime)
export { priceJob, calcLine, matchParts, resolveLines, DEFAULT_SETTINGS };
