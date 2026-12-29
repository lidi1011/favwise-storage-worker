# Favwise Storage Worker (Cloudflare D1 + R2)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lidi1011/favwise-storage-worker)

Self-hosted Cloudflare Worker storage backend for **[Favwise](https://favwise.com)** — a minimal, ad-free AI-native bookmark launchpad and full bookmark library ([Chrome Web Store](https://chromewebstore.google.com/detail/favwise-%E2%80%94-new-tab-bookmar/pealcgbbofdghphedjhcmmnpoconjjnj) · [Pricing](https://favwise.com/pricing) · [Remote MCP & API Docs](https://favwise.com/docs/api)).

Favwise Free includes Launchpad, Library, multi-device sync, wallpapers, and full JSON/HTML exports forever. Pro ($9.99/mo, $99.99/yr, or $199.99 lifetime) unlocks **compute-storage separation (BYOS)** so your data lives in your own Cloudflare account:

- **Active storage**: Once switched to **Your Cloudflare**, all live reads and writes for bookmarks, groups, folders, tags, custom themes, workspace preferences, uploaded icons, wallpaper images, and ephemeral AI plan JSON assets go directly to your own **Cloudflare D1** database and **R2** bucket. Favwise hosts account authentication, billing, AI proxy, and encrypted Worker credentials.
- **Pre-migration copy**: Migration copies records and assets to the destination and verifies checksums before switching `activeBackend` without automatically purging the pre-migration snapshot from the previous backend.
- **1 Worker = 1 Favwise account**: use a dedicated Worker, D1 database, R2 bucket, and secret per account.
- **Zero lock-in**: migrate bidirectionally (`default <-> cloudflare`) anytime. Even if Pro expires, browser sessions keep read-only browsing, full JSON/HTML export, and one-click migration back.
- **Full docs**: https://favwise.com/docs/cloudflare (Agent Markdown: https://favwise.com/docs/cloudflare.md · Agent Skill: https://favwise.com/skill.md)

---

## Option 1: One-Click Deploy (Browser)

Click the **Deploy to Cloudflare** button above. Cloudflare automatically provisions a dedicated D1 database (`DB`) and R2 bucket (`ASSETS`) and prompts you to set `STORAGE_WORKER_SECRET` (generate a 32-byte hex secret with `openssl rand -hex 32` and save it in your password manager).

Once deployed, open **https://favwise.com/settings?tab=storage**, paste your Worker HTTPS URL and `STORAGE_WORKER_SECRET`, click **Test handshake** -> **Save connection** -> **Migrate to Cloudflare**.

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

Expected `200 OK` response includes `"protocolVersion": 1` and capabilities `["bookmarks", "assets", "batch", "migration-v1", "json-assets-v1", "preferences-v2", "preferences-v3", "preferences-v4", "preferences-v5", "preferences-v6", "folder-move-v1", "bookmark-url-v2", "bookmark-icon-style-v1", "bookmark-icon-style-v2", "export-keyset-v1", "visit-fast-v1"]`.

Then connect and migrate inside your browser at **https://favwise.com/settings?tab=storage**.

---

## Upgrading, Secret Rotation & Moving Back

See the authoritative maintenance procedures in **https://favwise.com/docs/cloudflare.md** (Section 5):

- **Upgrade existing Worker** (`409 WORKER_UPGRADE_REQUIRED` for `preferences-v2` / `preferences-v3` / `preferences-v4` / `preferences-v5` / `preferences-v6` / `folder-move-v1` / `bookmark-url-v2` / `bookmark-icon-style-v1` / `bookmark-icon-style-v2` or async batch-organize `json-assets-v1`):
  - **Standalone CLI**: `git pull --ff-only && npm install && npx wrangler deploy --config wrangler.local.jsonc` (prepend `NODE_USE_ENV_PROXY=1` if behind a proxy).
  - **Legacy monorepo CLI** (`apps/storage-worker/wrangler.local.jsonc`): clone this repo, preserve your existing Worker `name`, D1 `database_id`, and R2 `bucket_name` in root `wrangler.local.jsonc` with `"build": { "command": "npm run build" }`, then deploy.
  - **One-Click Deploy (cloned Git repo)**: Cloudflare One-Click Deploy creates an independent cloned repo (not a GitHub fork, so there is no **Sync fork** button). Pull upstream `https://github.com/lidi1011/favwise-storage-worker.git` into your cloned repo (`git remote add upstream https://github.com/lidi1011/favwise-storage-worker.git && git fetch upstream && git merge upstream/main --allow-unrelated-histories && git push`) so Cloudflare Workers Builds redeploys the existing Worker in place — do not create a second empty Worker.
- **Rotate secret**: Open and keep **https://favwise.com/settings?tab=storage** open first (confirm **Ready** and back up the old secret), run `npx wrangler secret put STORAGE_WORKER_SECRET --config wrangler.local.jsonc` (and update local `.dev.vars` if present), then test and save the new secret in the open Settings tab. If saving fails, restore the old secret with `wrangler secret put`.
- **Move back / retire Worker**: Click **Move back to system storage**, wait for migration to finish (**System storage** active and **Ready**), verify data loads, and only then remove the connection or delete Cloudflare resources.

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
