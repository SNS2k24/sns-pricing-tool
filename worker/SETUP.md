# SNS Pricing MCP Connector — Setup

Makes the Job Pricing Tool's database available to Claude as a connector, so
quoting works with no network allowlist (egress rules don't apply to MCPs) and
the Supabase service key never leaves Cloudflare.

Same pattern as `Safe Nest Group SMB/servicem8_worker.js`. Budget ~30 minutes.

---

## 1. Get the Supabase service key

Supabase dashboard → project `kkqrykvfoesavoeqrnhq` → **Settings → API Keys**.
Copy the **`service_role`** key (not `anon`).

> This key bypasses row-level security. It goes into Cloudflare as a secret and
> nowhere else — never into a page, a repo, or a chat window.

## 2. Create the Worker

Cloudflare dashboard → **Workers & Pages → Create → Create Worker**.

- Name: `sns-pricing-mcp`
- Deploy the placeholder, then **Edit code**
- Paste the whole of `sns_pricing_worker.js`, save and deploy

## 3. Add the secrets

> Cloudflare merged variables and secrets into one panel (verified in the
> dashboard 23 Sep 2026). There is no longer a separate "Secrets" section or a
> type dropdown — *secret* is a checkbox on each row.

Worker → **Settings** → **Variables and secrets** → **Add variable**. In the
dialog, leave **Production** ticked and **Previews** unticked, then:

| Key | Value | Secret? |
|---|---|---|
| `SUPABASE_URL` | `https://kkqrykvfoesavoeqrnhq.supabase.co` | no — not sensitive |
| `SUPABASE_SERVICE_KEY` | the `service_role` key from step 1 | **yes** — tick Secret |
| `MCP_SHARED_SECRET` | required, see step 5 | **yes** |

Use **+ Add** to put both rows in the same dialog, then
**Add variable and deploy**. That deploys as part of the same action — no
separate redeploy needed.

## 4. Smoke test

    curl https://sns-pricing-mcp.<your-subdomain>.workers.dev

Expect `{"name":"SNS Pricing MCP — Safe Nest","version":"1.2.0","status":"ok"}`.

Then check the tools list:

    curl -X POST https://sns-pricing-mcp.<your-subdomain>.workers.dev/<secret> \
      -H "Content-Type: application/json" \
      -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

Thirteen tools should come back (version 1.2.0). Without the secret you get `Unauthorized`.

## 5. The secret (required since 1.2.0)

`MCP_SHARED_SECRET` is a random string of 24 or more letters, numbers, `-` or `_`.
Make a 40-character one in a password manager and keep it there. Until it is set,
the worker refuses every request. Claude can send it in either of two ways:

- **Request header** (better, but in beta, so the option may not be there): add the
  connector with the plain worker address and the header
  `Authorization: Bearer <secret>`.
- **Address:** use `https://sns-pricing-mcp.<your-subdomain>.workers.dev/<secret>`
  as the connector address. Treat that whole address like a password.

To change it, set a new value here, then update the connector in Claude.

## 6. Add it to Claude

**Customize → Connectors → Add custom connector**, using step 5. Name it
`Sns-pricing-claude`, the name the SNS skills look for.
Then start a fresh conversation so the connector loads.

## 7. Verify end to end

Ask Claude:

> Find the part numbers for a Dahua 8-channel NVR and price a job with one of
> them, a 4TB HDD and 4 dome cameras, 2 hours travel. Don't save it yet.

That exercises `find_part` and `price_job` without writing anything. Compare the
total against the same job built by hand in the tool — they should match to the
cent. Then try `create_quote` and confirm the quote appears in the app.

---

## The tools

| Tool | What it does |
|---|---|
| `find_part` | Search parts by number, supplier code or description |
| `get_part` | One part by exact SNS part number |
| `price_job` | Full breakdown and totals, saves nothing |
| `create_quote` | Prices and saves; refuses to clobber an existing name |
| `list_quotes` | Saved quotes, newest first |
| `get_quote` | One quote in full |
| `shopping_list` | Qty to buy netted against stock, with suppliers and links |
| `list_stock` | Parts in stock with serials, supplier, invoice and cost (0-stock hidden) |
| `receive_stock` | Add received parts to stock from an invoice or label photo. Preview first, writes only with `confirm: true` |
| `allocate_to_job` | Allocate in-stock units (by serial, or bulk qty) to an Accepted job. Preview first |
| `attach_parts_to_job` | Record PN/SN/supplier/invoice on a job straight from an invoice, no stock change. Preview first |
| `add_part` | Add a part. Preview first. Can copy install times from a similar part |
| `update_part` | Change a part's price or details. Preview first. Cannot rename, delete or change stock |

The stock tools need the `stock_units` table (`db/migrations/001_stock_units.sql`).
To update an existing deployment, paste the new `sns_pricing_worker.js` over the
old one in Cloudflare and redeploy.

## Built-in guardrails

- Quotes always save as `status: "Quote"` with `stockDeducted: false`. The worker
  has no path to write `"Accepted"` — accepting a quote (and the inventory
  deduction that follows) stays a decision made in the app.
- An ambiguous or unmatched part returns the candidate list as an error rather
  than a guess.
- `create_quote` refuses a duplicate name unless `overwrite: true` is passed, and never
  overwrites a job that is Accepted, Completed or Declined, or that has parts recorded.
- Quoting never changes the `parts` table. Parts change only through `add_part` and
  `update_part`, and the stock tools keep `inventory` equal to the in-stock units.
  Nothing here can delete a part.
- Stock tools preview by default and write nothing without `confirm: true`. Only exact
  part-number matches are accepted, serial numbers must be unique per part, and
  `allocate_to_job` only works on jobs already Accepted in the app (the worker still
  cannot accept a job). If a job update fails after stock was changed, stock is restored.
- After the worker changes stock or a job, reload the Job Pricing Tool before editing
  in the app, so an old open copy does not push stale data back.
- Parts last price-checked over 6 months ago come back as warnings.

## Keeping it honest

The pricing maths in `priceJob()` / `calcLine()` mirrors `index.html`
(`calcLine`, `gs`, `renderSum`) exactly, verified against a worked example.
**If you change the formulas or defaults in the app, change them here too** —
otherwise Claude's quotes will silently drift from the tool's. The constants
live at the top of the worker: `LABOUR_RATE_DEFAULT`, `TRAVEL_RATE`, `GST_RATE`,
`DEFAULT_SETTINGS`.

## After it works

One follow-on worth doing:

1. **Add `get_job_by_number` to the ServiceM8 worker.** Right now `search_jobs`
   matches description and address only, so going from a job number to a job
   means fetching and filtering on `generated_job_id`. A direct lookup is a
   ten-line addition to `servicem8_worker.js`.
