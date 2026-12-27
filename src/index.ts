import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { AssetMeta, Id, StorageRpcRequest, WorkspaceError } from "./core/index.js";
import { ensureSchema, execute, sha256, type Bindings } from "./database.js";

const app = new Hono<{ Bindings: Bindings }>();
const failed = (code: string) => ({ protocolVersion: 1, ok: false, code });
const payloadTooLarge = (c: { json: (body: unknown, status: 413) => Response }) =>
  c.json(failed("PAYLOAD_TOO_LARGE"), 413);
const sha256Pattern = /^[a-f0-9]{64}$/;
const ephemeralKey = (id: string) => "ephemeral/" + id;
let signingKey: Promise<CryptoKey> | undefined;
async function authorized(header: string | undefined, secret: string) {
  if (!secret || !header?.startsWith("Bearer ")) return false;
  signingKey ??= crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const key = await signingKey,
    encode = (s: string) => new TextEncoder().encode(s);
  const mac = await crypto.subtle.sign("HMAC", key, encode(secret));
  return crypto.subtle.verify("HMAC", key, mac, encode(header.slice(7)));
}
app.use("*", async (c, next) => {
  if (c.req.header("X-Difu-Storage-Protocol") !== "1") return c.json(failed("UNSUPPORTED_VERSION"), 400);
  if (!(await authorized(c.req.header("Authorization"), c.env.STORAGE_WORKER_SECRET)))
    return c.json(failed("READ_ONLY"), 401);
  await ensureSchema(c.env.DB);
  await next();
});
app.onError((e, c) => {
  if (e instanceof HTTPException) {
    if (e.status === 413) return c.json(failed("PAYLOAD_TOO_LARGE"), 413);
    return c.json(failed("INVALID_COMMAND"), e.status);
  }
  if (e instanceof WorkspaceError)
    return c.json(failed(e.code), e.code === "VERSION_CONFLICT" ? 409 : e.code === "NOT_FOUND" ? 404 : 400);
  if (e instanceof SyntaxError) return c.json(failed("INVALID_COMMAND"), 400);
  return c.json({ code: "STORAGE_ERROR" }, 500);
});
const WORKER_CAPABILITIES = [
  "bookmarks",
  "assets",
  "batch",
  "migration-v1",
  "json-assets-v1",
  "preferences-v2",
  "preferences-v3",
  "preferences-v4",
  "preferences-v5",
  "preferences-v6",
  "folder-move-v1",
  "bookmark-url-v2",
  "bookmark-icon-style-v1",
  "bookmark-icon-style-v2",
  "export-keyset-v1",
  "visit-fast-v1",
];
app.get("/rpc/v1/meta", async (c) => {
  if (c.req.header("X-Difu-Meta-Fields") === "capabilities") {
    const row = await c.env.DB.prepare("SELECT schema_version AS n FROM schema_meta WHERE id=1").first<{ n: number }>();
    return c.json({
      protocolVersion: 1,
      schemaVersion: row!.n,
      capabilities: WORKER_CAPABILITIES,
      storageStats: {},
    });
  }
  const tables = ["bookmarks", "groups", "folders", "tags", "assets"];
  const results = await c.env.DB.batch<{ n: number }>([
    ...tables.map((t) => c.env.DB.prepare("SELECT count(*) AS n FROM " + t)),
    c.env.DB.prepare("SELECT schema_version AS n FROM schema_meta WHERE id=1"),
  ]);
  return c.json({
    protocolVersion: 1,
    schemaVersion: results[tables.length]!.results[0]!.n,
    capabilities: WORKER_CAPABILITIES,
    storageStats: Object.fromEntries(tables.map((t, i) => [t, results[i]!.results[0]!.n])),
  });
});
app.post("/rpc/v1/execute", bodyLimit({ maxSize: 64 * 1024 * 1024, onError: payloadTooLarge }), async (c) => {
  const body = await c.req.json();
  if (body?.protocolVersion !== 1) return c.json(failed("UNSUPPORTED_VERSION"), 400);
  const input = StorageRpcRequest.safeParse(body);
  if (!input.success) return c.json(failed("INVALID_COMMAND"), 400);
  const { command } = input.data;
  return c.json({
    protocolVersion: 1,
    ok: true,
    result: { method: command.method, data: await execute(c.env.DB, command) },
  });
});
const columns = "id,sha256,content_type AS contentType,size_bytes AS sizeBytes";
app.get("/rpc/v1/assets", async (c) => {
  const base = "SELECT " + columns + " FROM assets";
  if (c.req.query("limit") === undefined)
    return c.json((await c.env.DB.prepare(base + " ORDER BY id").all<AssetMeta>()).results);
  const limit = Number(c.req.query("limit"));
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    return c.json(failed("INVALID_COMMAND"), 400);
  const after = c.req.query("after");
  if (after !== undefined) {
    if (!Id.safeParse(after).success) return c.json(failed("INVALID_COMMAND"), 400);
    return c.json(
      (
        await c.env.DB.prepare(base + " WHERE id > ? ORDER BY id LIMIT ?")
          .bind(after, limit)
          .all<AssetMeta>()
      ).results,
    );
  }
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0)
    return c.json(failed("INVALID_COMMAND"), 400);
  return c.json(
    (
      await c.env.DB.prepare(base + " ORDER BY id LIMIT ? OFFSET ?")
        .bind(limit, offset)
        .all<AssetMeta>()
    ).results,
  );
});
app.use("/rpc/v1/assets/:id", async (c, next) => {
  if (!Id.safeParse(c.req.param("id")).success) return c.json(failed("INVALID_COMMAND"), 400);
  await next();
});
function r2Sha256Hex(checksums?: { sha256?: ArrayBuffer | Uint8Array | string }): string | null {
  const value = checksums?.sha256;
  if (!value) return null;
  if (typeof value === "string") return value.toLowerCase();
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function verifyR2Object(
  assets: Bindings["ASSETS"],
  key: string,
  expectedSize: number,
  expectedSha: string,
): Promise<boolean> {
  if (assets.head) {
    const headObj = await assets.head(key);
    if (!headObj || headObj.size !== expectedSize) return false;
    const headSha = r2Sha256Hex(headObj.checksums);
    if (headSha !== null) return headSha === expectedSha;
  }
  const obj = await assets.get(key);
  const storedBytes = await obj?.arrayBuffer();
  if (!storedBytes || storedBytes.byteLength !== expectedSize) return false;
  return (await sha256(storedBytes)) === expectedSha;
}
async function deleteR2KeyWithRetry(assets: Bindings["ASSETS"], key: string, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await assets.delete(key);
      return true;
    } catch {
      if (attempt === maxAttempts) {
        console.warn(`[storage-worker] failed to delete unreferenced R2 object key after ${maxAttempts} attempts`);
      }
    }
  }
  return false;
}
function assetType(bytes: ArrayBuffer) {
  const b = new Uint8Array(bytes);
  const starts = (pattern: number[]) => pattern.every((v, i) => b[i] === v);
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (starts([255, 216, 255])) return "image/jpeg";
  if (starts([0, 0, 1, 0])) return "image/x-icon";
  const prefix = new TextDecoder().decode(b.subarray(0, 1024)).trimStart();
  if (prefix.startsWith("RIFF") && new TextDecoder().decode(b.subarray(8, 12)) === "WEBP")
    return "image/webp";
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s/>]/i.test(prefix)) return "image/svg+xml";
  return null;
}
app.put("/rpc/v1/assets/:id", bodyLimit({ maxSize: 2 * 1024 * 1024, onError: payloadTooLarge }), async (c) => {
  const id = c.req.param("id"),
    bytes = await c.req.arrayBuffer();
  const contentType = c.req.header("Content-Type");
  const expectedSha = c.req.header("X-Difu-Sha256") ?? "";
  if (contentType === "application/json") {
    if (!sha256Pattern.test(expectedSha) || (await sha256(bytes)) !== expectedSha)
      return c.json(failed("INVALID_COMMAND"), 400);
    try {
      JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return c.json(failed("INVALID_COMMAND"), 400);
    }
    const key = ephemeralKey(id);
    const putResult = await c.env.ASSETS.put(key, bytes, { sha256: expectedSha });
    if (!putResult) {
      await deleteR2KeyWithRetry(c.env.ASSETS, key);
      throw new Error("Checksum mismatch");
    }
    return c.json({ committed: true });
  }
  const meta = AssetMeta.safeParse({
    id,
    contentType,
    sha256: expectedSha,
    sizeBytes: bytes.byteLength,
  });
  if (
    !meta.success ||
    assetType(bytes) !== meta.data.contentType ||
    (await sha256(bytes)) !== meta.data.sha256
  )
    return c.json(failed("INVALID_COMMAND"), 400);
  const { DB, ASSETS } = c.env;
  const existing = await DB.prepare(
    "SELECT object_key, sha256, content_type AS contentType, size_bytes AS sizeBytes FROM assets WHERE id=?",
  )
    .bind(id)
    .first<{ object_key: string; sha256: string; contentType: string; sizeBytes: number }>();
  let needsHeal = false;
  if (existing) {
    if (existing.sha256 !== meta.data.sha256 || existing.contentType !== meta.data.contentType) {
      throw new WorkspaceError("VERSION_CONFLICT");
    }
    if (await verifyR2Object(ASSETS, existing.object_key, existing.sizeBytes, existing.sha256)) {
      return c.json({ committed: true });
    }
    needsHeal = true;
  }
  const key = crypto.randomUUID();
  const putResult = await ASSETS.put(key, bytes, { sha256: meta.data.sha256 });
  if (!putResult) {
    await deleteR2KeyWithRetry(ASSETS, key);
    throw new Error("Checksum mismatch");
  }
  let stored: { object_key: string } | null;
  let previousObjectKey: string | null = null;
  try {
    if (needsHeal) {
      const [old, updated] = await DB.batch<{ object_key: string }>([
        DB.prepare("SELECT object_key FROM assets WHERE id=?").bind(id),
        DB.prepare(
          "INSERT INTO assets(id,object_key,sha256,content_type,size_bytes) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET object_key=excluded.object_key,size_bytes=excluded.size_bytes WHERE assets.sha256=excluded.sha256 AND assets.content_type=excluded.content_type RETURNING object_key",
        ).bind(id, key, meta.data.sha256, meta.data.contentType, bytes.byteLength),
      ]);
      previousObjectKey = old!.results[0]?.object_key ?? null;
      stored = updated!.results[0] ?? null;
    } else {
      stored = await DB.prepare(
        "INSERT INTO assets(id,object_key,sha256,content_type,size_bytes) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET size_bytes=assets.size_bytes WHERE assets.sha256=excluded.sha256 AND assets.content_type=excluded.content_type RETURNING object_key",
      )
        .bind(id, key, meta.data.sha256, meta.data.contentType, bytes.byteLength)
        .first<{ object_key: string }>();
    }
  } catch (err) {
    // D1 write outcome is uncertain (COMMIT may have succeeded before the transport error).
    // Only delete `key` if an independent read confirms no `assets` row references it.
    try {
      const committed = await DB.prepare("SELECT object_key FROM assets WHERE object_key=?")
        .bind(key)
        .first<{ object_key: string }>();
      if (!committed) {
        await deleteR2KeyWithRetry(ASSETS, key);
      }
    } catch {
      // Cannot confirm D1 state; keep R2 object to prevent dangling DB references.
    }
    throw err;
  }
  if (!stored) {
    await deleteR2KeyWithRetry(ASSETS, key);
    throw new WorkspaceError("VERSION_CONFLICT");
  }
  if (previousObjectKey && previousObjectKey !== stored.object_key) {
    await deleteR2KeyWithRetry(ASSETS, previousObjectKey);
  } else if (stored.object_key !== key) {
    await deleteR2KeyWithRetry(ASSETS, key);
  }
  return c.json({ committed: true });
});
app.get("/rpc/v1/assets/:id", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT " + columns + ",object_key FROM assets WHERE id=?")
    .bind(id)
    .first<AssetMeta & { object_key: string }>();
  if (c.req.method === "HEAD") {
    if (!row) throw new WorkspaceError("NOT_FOUND");
    const healthy = await verifyR2Object(c.env.ASSETS, row.object_key, row.sizeBytes, row.sha256);
    if (!healthy) {
      c.header("X-Difu-Asset-State", "corrupt");
      return c.body(null, 410);
    }
    return c.body(null, 200, {
      "Content-Type": row.contentType,
      "X-Difu-Sha256": row.sha256,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    });
  }
  if (!row) {
    if (c.req.header("Accept") === "application/json") {
      const obj = await c.env.ASSETS.get(ephemeralKey(id));
      const bytes = await obj?.arrayBuffer();
      if (bytes) {
        const sum = await sha256(bytes);
        return c.body(bytes, 200, {
          "Content-Type": "application/json",
          "X-Difu-Sha256": sum,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
        });
      }
    }
    throw new WorkspaceError("NOT_FOUND");
  }
  const obj = await c.env.ASSETS.get(row.object_key),
    bytes = await obj?.arrayBuffer();
  if (!bytes || bytes.byteLength !== row.sizeBytes || (await sha256(bytes)) !== row.sha256)
    throw new Error("Checksum mismatch");
  return c.body(bytes, 200, {
    "Content-Type": row.contentType,
    "X-Difu-Sha256": row.sha256,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
  });
});
app.delete("/rpc/v1/assets/:id", async (c) => {
  const id = c.req.param("id");
  let row: { object_key: string } | null;
  try {
    row = await c.env.DB.prepare("DELETE FROM assets WHERE id=? RETURNING object_key")
      .bind(id)
      .first<{ object_key: string }>();
  } catch (e) {
    if (/constraint/i.test(String(e))) throw new WorkspaceError("VERSION_CONFLICT");
    throw e;
  }
  if (row) await c.env.ASSETS.delete(row.object_key);
  await c.env.ASSETS.delete(ephemeralKey(id));
  return c.json({ committed: true });
});
export default app;
