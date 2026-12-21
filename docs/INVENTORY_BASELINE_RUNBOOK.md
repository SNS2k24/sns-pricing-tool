# Inventory baseline runbook (owner runs this)

Nothing here runs automatically and the build never touches the live Supabase
project. These steps are yours to run, once, after the inventory PRs are reviewed.

## What it does
1. Creates the `stock_units` table (migration 001).
2. Saves a backup of `parts` and `jobs` to a JSON file.
3. Sets every part's `inventory` to 0 and sets `serialised` (true for everything
   except MISC, cables, small batteries, conduit/trunking, labour).

## Steps
1. **Check offline first (no network):**
   `node tools/baseline_zero.mjs --from-file <backup or export>.json`
   Open `serialised-review.csv`, fix anything wrong by putting it in
   `serialised-overrides.json`, e.g. `{ "EB300": true, "SOMEPN": false }`.
2. **Run the migration.** Supabase dashboard, SQL editor, paste
   `db/migrations/001_stock_units.sql`, run. Also check the RLS note in that file.
3. **Backup:**
   `SUPABASE_SERVICE_KEY=... node tools/backup_parts.mjs --url https://<project>.supabase.co`
   Keep the file it writes.
4. **Live dry run (read-only):**
   `SUPABASE_SERVICE_KEY=... node tools/baseline_zero.mjs --url https://<project>.supabase.co`
5. **Apply:**
   `SUPABASE_SERVICE_KEY=... node tools/baseline_zero.mjs --url https://<project>.supabase.co --backup <backup file> --overrides serialised-overrides.json --confirm`
6. Hard-refresh the app on every device afterwards, so a device holding old
   local data does not push old stock back to the cloud.

The service key stays in your terminal only; never put it in the repo or a chat.

## Rolling back
Restore from the backup file: upsert its `parts` rows back into the `parts` table.
Dropping `stock_units` is safe while it is empty.
