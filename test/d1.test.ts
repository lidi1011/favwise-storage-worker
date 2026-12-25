import assert from "node:assert/strict";
import test from "node:test";
import { getPlatformProxy } from "wrangler";
import { defaultPreferences } from "../src/core/index.js";
import { ensureSchema, execute, type Bindings } from "../src/database.js";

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
  assert.deepEqual(await execute(db, { method: "exportPage", args: { offset: 0 } }), {
    snapshot,
    revision: 1,
    nextOffset: null,
  });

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
});
