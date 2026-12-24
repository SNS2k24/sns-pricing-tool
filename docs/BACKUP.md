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

## Optional: second copy in OneDrive/SharePoint (Microsoft 365)
The worker also uploads each night's file to a SharePoint document library, which syncs to your PC like OneDrive. If the Microsoft settings are missing or fail, the Cloudflare backup still runs. The OneDrive copies are not auto-deleted (a file is under 1 MB); tidy them yearly.

Needs a Microsoft 365 admin sign-in. About 20-30 minutes.

1. **Create the site.** SharePoint admin center (admin.microsoft.com → Show all → SharePoint) → Sites → Active sites → Create → Team site (or Communication site), name `SNS Backups`, Private. Open it and note the address, e.g. `https://<company>.sharepoint.com/sites/SNSBackups`.
2. **Register the app.** entra.microsoft.com → Entra ID → App registrations → New registration. Name `SNS Backup Uploader`, single tenant, no redirect URI. On the overview page copy the **Application (client) ID** and **Directory (tenant) ID**.
3. **Give it Sites.Selected.** API permissions → Add a permission → Microsoft Graph → Application permissions → search `Sites.Selected` → Add. Then **Grant admin consent for <company>**.
4. **Create a secret.** Certificates & secrets → Client secrets → New client secret, description `backup worker`, pick the shortest duration you'll remember to renew (12 months suggested; the portal lists the allowed durations). Copy the **Value** immediately, it is shown once. Note the expiry date.
5. **Allow the app on that one site only.** Sites.Selected gives no access until a site admin grants it. Find the site ID: in a browser open `https://<company>.sharepoint.com/sites/SNSBackups/_api/site/id`. Then grant write access with a Microsoft Graph call `POST https://graph.microsoft.com/v1.0/sites/<companyhost>,<siteId>,<webId>/permissions` (Graph Explorer works) using an admin identity allowed to manage site permissions (Sites.FullControl.All), body:
   `{"roles":["write"],"grantedToIdentities":[{"application":{"id":"<client id>","displayName":"SNS Backup Uploader"}}]}`
   (Microsoft docs: learn.microsoft.com/graph/permissions-selected-overview. Permission is per site, not per folder.) The graph site ID for step 6 is the same `<companyhost>,<siteId>,<webId>` string; `GET /sites/<company>.sharepoint.com:/sites/SNSBackups` returns it.
6. **Add worker secrets** in Cloudflare (Worker → Settings → Variables and Secrets): `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_SITE_ID`, and `MS_SECRET_EXPIRES` (e.g. `2027-12-01`). Re-deploy/test with `/run`; a `SNS Backups/daily/` folder appears in the site's Documents library.
7. **Renewing:** before the expiry date create a new secret (step 4), replace `MS_CLIENT_SECRET` and `MS_SECRET_EXPIRES`. The app warns from 30 days before expiry.

## Backup warning banner (recommended)
Run `db/migrations/002_backup_status.sql` once in the Supabase SQL editor (read the RLS note inside). The worker then records each night's result and the app shows a red banner on load if no backup ran for 2 days, a copy failed, or the Microsoft secret is within 30 days of expiry. No table yet means no banner.

## Restore
Download a file from R2 (dashboard → bucket → file → Download). Each table is an array of rows exactly as stored in Supabase (`id`, `data`, ...). To restore a table, upsert those rows back (Supabase → Table editor → Import, or ask Claude to do it). Test a restore on a copy first; never replace live data blindly.

## Also
The app's **Download backup** button (top header, beside the parts and jobs counts) saves parts, jobs, templates, suppliers and stock serial numbers to a JSON file. The old Import JSON button was removed; restores are done from a backup file by Claude, not from the app.
