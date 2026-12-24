# Automatic database backup

Nightly copy of Supabase (parts, jobs, templates, suppliers, stock_units incl. serial numbers) into a **private** Cloudflare R2 bucket. This repo is public, so backups must never be stored here.

- When: daily, ~03:00 Brisbane (cron `0 17 * * *` UTC)
- Kept: last 30 daily files, plus the first backup of every month permanently
- Cost: R2 free tier (10 GB, no egress fees); a backup is well under 1 MB
- Code: `worker/sns_backup_worker.js` (separate Worker from the MCP pricing worker)

## One-time setup (Cloudflare dashboard)
1. R2 → Create bucket `sns-backups` (leave public access OFF).
2. Workers → Create Worker `sns-backup`, paste `sns_backup_worker.js`, deploy.
3. Worker → Settings → Bindings → add R2 bucket, variable name `BACKUPS`, bucket `sns-backups`.
4. Worker → Settings → Variables and Secrets: add `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` (same values as the pricing worker), and optionally `BACKUP_TOKEN` (any long random string) as secrets.
5. Worker → Settings → Triggers → Cron: `0 17 * * *`.
6. Test: with `BACKUP_TOKEN` set, open a terminal and run a GET to `/run` with header `Authorization: Bearer <token>`; the reply lists row counts. Check the file under R2 → sns-backups → `daily/`.

## Restore
Download a file from R2 (dashboard → bucket → file → Download). Each table is an array of rows exactly as stored in Supabase (`id`, `data`, ...). To restore a table, upsert those rows back (Supabase → Table editor → Import, or ask Claude to do it). Test a restore on a copy first; never replace live data blindly.

## Also
The app's **Download backup** button (top header, beside the parts and jobs counts) saves parts, jobs, templates, suppliers and stock serial numbers to a JSON file. The old Import JSON button was removed; restores are done from a backup file by Claude, not from the app.
