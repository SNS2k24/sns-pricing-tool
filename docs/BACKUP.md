# Automatic database backup

Nightly copy of Supabase (parts, jobs, templates, suppliers and stock_units, including serial numbers) into **private** Cloudflare Workers KV storage. This repo is public, so backups must never be stored here.

- When: daily, about 3 am Brisbane (cron `0 17 * * *`, which is UTC)
- Kept: the last 30 daily copies, plus the first backup of every month
- Cost: Workers KV free plan (1 GB, 25 MiB a file, no payment card)
- Code: `worker/sns_backup_worker.js`, a separate Worker from the pricing connector
- If any table can't be read, nothing is saved and no old copy is removed

## One-time setup (Cloudflare dashboard)
1. Storage & databases → KV → create a namespace called `sns-backups`.
2. Workers & Pages → create a Worker called `sns-backup`, paste in `sns_backup_worker.js` and deploy.
3. Worker → Bindings → add a KV namespace. Variable name `BACKUPS`, namespace `sns-backups`.
4. Worker → Settings → Variables and secrets: `SUPABASE_URL`, plus `SUPABASE_SERVICE_KEY` and `BACKUP_TOKEN` as secrets. The token is 24 or more letters, numbers, `-` or `_`.
5. Worker → Settings → Trigger events → Cron: `0 17 * * *`.
6. Open the worker's address, enter the token and choose **Back up now**.

## Check and download
Open the worker's address and enter the token. It lists every backup with row counts and warns if the latest is over 36 hours old. Keep a downloaded copy somewhere else once a month.

## Restore
Each table is an array of rows exactly as stored in Supabase (`id`, `data`, ...). To restore a table, upsert those rows back. Test on a copy first; never replace live data blindly.

## Also
The app's **Download backup** button saves parts, jobs, templates, suppliers and stock serial numbers to a JSON file.
