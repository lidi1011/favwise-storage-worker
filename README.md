# Favwise Storage Worker (Cloudflare D1 + R2)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lidi1011/favwise-storage-worker)

Self-hosted Cloudflare Worker storage backend for [Favwise](https://favwise.com) Pro **compute-storage separation (BYOS)**.

All of your bookmarks, groups, folders, tags, custom themes, and workspace preferences live in your own **Cloudflare D1** database, and uploaded icons / wallpaper images live in your own private **Cloudflare R2** bucket. Favwise retains only account authentication, billing, AI proxy, and your encrypted Worker credentials.

- **1 Worker = 1 Favwise account**: use a dedicated Worker, D1 database, R2 bucket, and secret per account.
- **Zero lock-in**: migrate bidirectionally (`default <-> cloudflare`) anytime. Even if Pro expires, you keep read-only browsing, full JSON/HTML export, and one-click migration back.
- **Full docs**: https://favwise.com/docs/cloudflare (Agent Markdown: https://favwise.com/docs/cloudflare.md · Agent Skill: https://favwise.com/skill.md)

---

## Option 1: One-Click Deploy (Browser)

Click the **Deploy to Cloudflare** button above. Cloudflare automatically provisions a dedicated D1 database (`DB`) and R2 bucket (`ASSETS`) and prompts you to set `STORAGE_WORKER_SECRET` (generate a 32-byte hex secret with `openssl rand -hex 32` and save it in your password manager).

Once deployed, open **https://favwise.com/settings?tab=storage**, paste your Worker HTTPS URL and `STORAGE_WORKER_SECRET`, click **Test handshake** → **Save connection** → **Migrate to Cloudflare**.

---

## Option 2: Deploy via CLI (or AI Agent)

Prerequisites: Node.js `22.19+` or `24`, and a Cloudflare account with Workers, D1, and R2 enabled.

```bash
# 1. Clone and install dependencies
git clone https://github.com/lidi1011/favwise-storage-worker.git
cd favwise-storage-worker
npm install

# 2. Authenticate Wrangler with your Cloudflare account
npx wrangler login
npx wrangler whoami

# 3. Create dedicated D1 database & R2 bucket (choose "no" if asked to edit wrangler.jsonc)
npx wrangler d1 create favwise-byos-db
npx wrangler r2 bucket create favwise-byos-assets
```

Create `wrangler.local.jsonc` (gitignored) with the returned `database_id`:

```jsonc
{
  "name": "favwise-storage",
  "main": "dist/index.js",
  "compatibility_date": "2025-09-01",
  "build": {
    "command": "npm run build"
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "favwise-byos-db",
      "database_id": "<YOUR_D1_DATABASE_ID>"
    }
  ],
  "r2_buckets": [
    {
      "binding": "ASSETS",
      "bucket_name": "favwise-byos-assets"
    }
  ]
}
```

Generate a high-entropy secret, deploy, and verify the handshake:

```bash
# 4. Generate secret (save a copy in your password manager)
SECRET=$(openssl rand -hex 32)
printf 'STORAGE_WORKER_SECRET=%s\n' "$SECRET" > .dev.vars
chmod 600 .dev.vars

# 5. Build & deploy Worker (prepend NODE_USE_ENV_PROXY=1 if behind an HTTP proxy)
npx wrangler deploy --config wrangler.local.jsonc --secrets-file .dev.vars

# 6. Verify handshake (also initializes D1 tables idempotently)
SECRET=$(sed -n 's/^STORAGE_WORKER_SECRET=//p' .dev.vars)
curl -fsS \
  -H "Authorization: Bearer ${SECRET}" \
  -H "X-Difu-Storage-Protocol: 1" \
  "https://favwise-storage.<your-subdomain>.workers.dev/rpc/v1/meta"
```

Expected `200 OK` response includes `"protocolVersion": 1` and capabilities `["bookmarks", "assets", "batch", "migration-v1", "json-assets-v1", "preferences-v2"]`.

Then connect and migrate inside your browser at **https://favwise.com/settings?tab=storage**.

---

## Upgrading an Existing Worker

If Favwise reports `409 WORKER_UPGRADE_REQUIRED` (for example when enabling `preferences-v2` features such as auto locale or custom gradients):

```bash
git pull --ff-only
npm install
npx wrangler deploy --config wrangler.local.jsonc
```

Verify `GET /rpc/v1/meta` lists `json-assets-v1` and `preferences-v2`.

## Secret Rotation & Moving Back

- **Rotate secret**: Run `npx wrangler secret put STORAGE_WORKER_SECRET --config wrangler.local.jsonc`, then save the new secret in **https://favwise.com/settings?tab=storage** (leave the URL blank to keep your existing endpoint).
- **Replace URL or stop using BYOS**: Always click **Move back to system storage** in Favwise first before removing or replacing the Worker URL.

## Storage Protocol v1

Every request from Favwise includes `Authorization: Bearer <STORAGE_WORKER_SECRET>` (constant-time HMAC verified) and `X-Difu-Storage-Protocol: 1`. Bindings must be named `DB` (D1) and `ASSETS` (R2).

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/rpc/v1/meta` | Handshake returning `protocolVersion`, `schemaVersion`, `capabilities`, and `storageStats` |
| `POST` | `/rpc/v1/execute` | Execute versioned domain commands, atomic batches, and migration snapshots (up to 64 MB) |
| `GET` | `/rpc/v1/assets` | List stored assets with SHA-256 and MIME metadata (`limit` 1..500, `offset`) |
| `PUT / GET / DELETE` | `/rpc/v1/assets/:id` | Store, verify-read, or delete R2 assets (≤ 2 MB; binary images or ephemeral `application/json` with `X-Difu-Sha256`) |

## Local Verification

```bash
npm run typecheck
npm run build
npm test
```

Tests run against real SQLite constraints and Cloudflare Wrangler local D1 emulation.

## License

[MIT](LICENSE)
