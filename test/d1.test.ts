import assert from "node:assert/strict";
import test from "node:test";
import { getPlatformProxy } from "wrangler";
import { defaultPreferences, Snapshot } from "../src/core/index.js";
import app from "../src/index.js";
import { ensureSchema, execute, sha256, type Bindings } from "../src/database.js";

test("Wrangler local D1 accepts snapshot imports and paginated collection queries", async (t) => {
  process.env.STORAGE_WORKER_SECRET = crypto.randomUUID();
  const runtime = await getPlatformProxy<Bindings>({ persist: false, remoteBindings: false, envFiles: [] });
  t.after(() => runtime.dispose());
  const db = runtime.env.DB;
  await ensureSchema(db);
  const snapshot = {
    groups: [{ id: "g", name: "Work", sortKey: "a0", version: 1, displayStyleOverride: null }],
    folders: [],
    tags: [],
    themes: [],
    bookmarks: [],
    preferences: defaultPreferences,
  };
  await execute(db, { method: "importData", args: { snapshot, expectedRevision: 0 } });
  const exportedPage = (await execute(db, { method: "exportPage", args: { offset: 0 } })) as {
    snapshot: { preferences: Record<string, unknown> | null };
    revision: number;
    nextOffset: number | null;
  };
  assert.equal("dockLabelStyle" in (exportedPage.snapshot.preferences ?? {}), false);
  assert.equal("customWallpapers" in (exportedPage.snapshot.preferences ?? {}), false);
  assert.deepEqual(
    { ...exportedPage, snapshot: Snapshot.parse(exportedPage.snapshot) },
    { snapshot, revision: 1, nextOffset: null },
  );

  // Real D1 cross-group folder move: cascades child bookmarks and preserves bookmark_tags.
  const now = new Date().toISOString();
  await execute(db, {
    method: "upsertGroup",
    args: { group: { id: "g2", name: "Target", sortKey: "a1", version: 1, displayStyleOverride: null }, expectedVersion: null },
  });
  await execute(db, {
    method: "upsertTag",
    args: { tag: { id: "t1", name: "Docs", version: 1 }, expectedVersion: null },
  });
  await execute(db, {
    method: "upsertFolder",
    args: { folder: { id: "f1", name: "Guides", groupId: "g", sortKey: "a0", version: 1 }, expectedVersion: null },
  });
  await execute(db, {
    method: "createBookmark",
    args: {
      bookmark: {
        id: "b1",
        url: "https://guides.example/",
        title: "Guide 1",
        summary: "",
        iconAsset: null,
        groupId: "g",
        folderId: "f1",
        tagIds: ["t1"],
        sortKey: "a0",
        clickCount: 0,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  await execute(db, {
    method: "upsertFolder",
    args: { folder: { id: "f1", name: "Guides", groupId: "g2", sortKey: "a2", version: 1 }, expectedVersion: 1 },
  });
  const listed = (await execute(db, {
    method: "listBookmarks",
    args: { groupId: "g2", folderId: "f1", tagId: "t1" },
  })) as { items: Array<{ id: string; groupId: string; folderId: string; version: number; tagIds: string[] }> };
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]!.id, "b1");
  assert.equal(listed.items[0]!.groupId, "g2");
  assert.equal(listed.items[0]!.folderId, "f1");
  assert.equal(listed.items[0]!.version, 2);
  assert.deepEqual(listed.items[0]!.tagIds, ["t1"]);
  const foldersInG2 = (await execute(db, { method: "listFolders", args: { groupId: "g2" } })) as Array<{
    id: string;
    groupId: string;
    version: number;
  }>;
  assert.equal(foldersInG2.length, 1);
  assert.equal(foldersInG2[0]!.id, "f1");
  assert.equal(foldersInG2[0]!.version, 2);

  // Real D1 + R2 PUT /rpc/v1/assets/:id with native { sha256 } and idempotent fast-path.
  const secret = process.env.STORAGE_WORKER_SECRET!;
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + secret };
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 42, 43]).buffer;
  const hash = await sha256(png);
  const env: Bindings = { ...runtime.env, STORAGE_WORKER_SECRET: secret };
  const put1 = await app.request(
    "http://worker/rpc/v1/assets/d1-icon",
    { method: "PUT", headers: { ...headers, "Content-Type": "image/png", "X-Difu-Sha256": hash }, body: png },
    env,
  );
  assert.equal(put1.status, 200);
  const put2 = await app.request(
    "http://worker/rpc/v1/assets/d1-icon",
    { method: "PUT", headers: { ...headers, "Content-Type": "image/png", "X-Difu-Sha256": hash }, body: png },
    env,
  );
  assert.equal(put2.status, 200);
  const head1 = await app.request("http://worker/rpc/v1/assets/d1-icon", { method: "HEAD", headers }, env);
  assert.equal(head1.status, 200);
  assert.equal(head1.headers.get("X-Difu-Sha256"), hash);
  const get1 = await app.request("http://worker/rpc/v1/assets/d1-icon", { headers }, env);
  assert.equal(get1.status, 200);
  assert.equal(await sha256(await get1.arrayBuffer()), hash);

  // Real D1 preferences-v4: customWallpapers asset validation, persistence, and wire round-trip.
  await assert.rejects(
    () =>
      execute(db, {
        method: "setPreferences",
        args: {
          preferences: {
            ...defaultPreferences,
            customWallpapers: [{ id: "cw-missing", kind: "asset", assetId: "does-not-exist", name: "" }],
          },
          expectedVersion: 1,
        },
      }),
    /INVALID_COMMAND/,
  );
  await execute(db, {
    method: "setPreferences",
    args: {
      preferences: {
        ...defaultPreferences,
        customWallpapers: [
          { id: "cw-d1-asset", kind: "asset", assetId: "d1-icon", name: "D1 Photo" },
          { id: "cw-d1-url", kind: "url", url: "https://cdn.example.org/d1.webp", mediaType: "image", name: "D1 URL" },
        ],
      },
      expectedVersion: 1,
    },
  });
  const d1PageAfterGallery = (await execute(db, { method: "exportPage", args: { offset: 0 } })) as {
    snapshot: { preferences: Record<string, unknown> | null };
  };
  assert.equal("customWallpapers" in (d1PageAfterGallery.snapshot.preferences ?? {}), true);
  const parsedD1Prefs = Snapshot.parse(d1PageAfterGallery.snapshot).preferences;
  assert.equal(parsedD1Prefs?.customWallpapers.length, 2);
  assert.equal(parsedD1Prefs?.customWallpapers[0]?.id, "cw-d1-asset");

  // Real D1 FK protection: referenced wallpaper asset cannot be deleted until removed from preferences.
  const delRef = await app.request("http://worker/rpc/v1/assets/d1-icon", { method: "DELETE", headers }, env);
  assert.equal(delRef.status, 409);
  await execute(db, {
    method: "setPreferences",
    args: { preferences: { ...defaultPreferences, customWallpapers: [] }, expectedVersion: 2 },
  });
  const delAfterUnref = await app.request("http://worker/rpc/v1/assets/d1-icon", { method: "DELETE", headers }, env);
  assert.equal(delAfterUnref.status, 200);
});
