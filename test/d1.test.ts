import assert from "node:assert/strict";
import test from "node:test";
import { getPlatformProxy } from "wrangler";
import { defaultPreferences, generateNKeysBetween, Snapshot } from "../src/core/index.js";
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
  assert.equal("dockAutoHide" in (exportedPage.snapshot.preferences ?? {}), false);
  assert.equal("customWallpapers" in (exportedPage.snapshot.preferences ?? {}), false);
  assert.equal("textScale" in (exportedPage.snapshot.preferences ?? {}), false);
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
        iconBg: null,
        iconScale: 100,
        iconTextMode: "initial" as const,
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

  // Real D1 keyset indexes, EXPLAIN QUERY PLAN index seek, exportKeysetPage parity, and single-row recordBookmarkVisit.
  const idxRows = (
    await db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all<{ name: string }>()
  ).results.map((r) => r.name);
  for (const name of ["group_position", "folder_position", "tag_name_id", "bookmark_position"]) {
    assert.ok(idxRows.includes(name), `Wrangler D1 missing index ${name}`);
  }
  const planRows = (
    await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT sort_key,id,doc FROM bookmarks WHERE (sort_key,id)>(?,?) ORDER BY sort_key,id LIMIT 201",
      )
      .bind("a0", "b0")
      .all<{ detail: string }>()
  ).results;
  assert.ok(
    planRows.some((r) => /SEARCH bookmarks USING INDEX bookmark_position/i.test(r.detail)),
    `expected index seek in D1 query plan, got: ${JSON.stringify(planRows)}`,
  );

  // Seed 260 bookmarks + groups/folders/tags/themes and verify exportKeysetPage matches exportPage 100%.
  const bulkKeys = generateNKeysBetween(null, null, 260);
  const bulkBookmarks = Array.from({ length: 260 }, (_, i) => ({
    id: `d1-bm-${String(i).padStart(3, "0")}`,
    url: `https://d1.example/${i}`,
    title: `D1 BM ${i}`,
    summary: "",
    iconAsset: null,
    iconBg: null,
    iconScale: 100,
    iconTextMode: "initial" as const,
    groupId: "g",
    folderId: null,
    tagIds: ["t1"],
    sortKey: bulkKeys[i]!,
    clickCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  }));
  await execute(db, {
    method: "importData",
    args: {
      snapshot: {
        groups: [{ id: "g", name: "Work", sortKey: "a0", version: 1, displayStyleOverride: null }],
        folders: [{ id: "f1", name: "Guides", groupId: "g", sortKey: "a0", version: 1 }],
        tags: [{ id: "t1", name: "Docs", version: 1 }],
        bookmarks: bulkBookmarks,
        themes: [],
        preferences: defaultPreferences,
      },
    },
  });

  const legacyAll = { groups: [] as unknown[], folders: [] as unknown[], tags: [] as unknown[], bookmarks: [] as unknown[], themes: [] as unknown[], preferences: null as unknown };
  let off: number | null = 0;
  let rev0: number | undefined;
  while (off !== null) {
    const p = (await execute(db, { method: "exportPage", args: { offset: off, expectedRevision: rev0 } })) as {
      revision: number;
      snapshot: { groups: unknown[]; folders: unknown[]; tags: unknown[]; bookmarks: unknown[]; themes: unknown[]; preferences: unknown };
      nextOffset: number | null;
    };
    rev0 = p.revision;
    legacyAll.groups.push(...p.snapshot.groups);
    legacyAll.folders.push(...p.snapshot.folders);
    legacyAll.tags.push(...p.snapshot.tags);
    legacyAll.bookmarks.push(...p.snapshot.bookmarks);
    legacyAll.themes.push(...p.snapshot.themes);
    legacyAll.preferences ??= p.snapshot.preferences;
    off = p.nextOffset;
  }

  const keysetAll = { groups: [] as unknown[], folders: [] as unknown[], tags: [] as unknown[], bookmarks: [] as unknown[], themes: [] as unknown[], preferences: null as unknown };
  let cur: { collection: "groups" | "folders" | "tags" | "bookmarks" | "themes"; key: string; id: string } | undefined;
  let kRev: number | undefined;
  let kPages = 0;
  for (;;) {
    kPages++;
    const p = (await execute(db, {
      method: "exportKeysetPage",
      args: cur ? { cursor: cur, expectedRevision: kRev } : {},
    })) as {
      revision: number;
      snapshot: { groups: unknown[]; folders: unknown[]; tags: unknown[]; bookmarks: unknown[]; themes: unknown[]; preferences: unknown };
      nextCursor: typeof cur | null;
    };
    kRev = p.revision;
    keysetAll.groups.push(...p.snapshot.groups);
    keysetAll.folders.push(...p.snapshot.folders);
    keysetAll.tags.push(...p.snapshot.tags);
    keysetAll.bookmarks.push(...p.snapshot.bookmarks);
    keysetAll.themes.push(...p.snapshot.themes);
    keysetAll.preferences ??= p.snapshot.preferences;
    if (!p.nextCursor) break;
    cur = p.nextCursor;
  }
  assert.equal(kRev, rev0);
  assert.equal(kPages, 2);
  assert.deepEqual(keysetAll, legacyAll);

  // Real D1 recordBookmarkVisit: increments clickCount & revision without touching other tables; missing throws NOT_FOUND cleanly.
  const revBefore = (await execute(db, { method: "getRevision", args: {} })) as number;
  const visited = (await execute(db, { method: "recordBookmarkVisit", args: { id: "d1-bm-000" } })) as {
    clickCount: number;
  };
  assert.equal(visited.clickCount, 1);
  assert.equal(await execute(db, { method: "getRevision", args: {} }), revBefore + 1);
  await assert.rejects(
    () => execute(db, { method: "recordBookmarkVisit", args: { id: "does-not-exist" } }),
    /NOT_FOUND/,
  );
  assert.equal(await execute(db, { method: "getRevision", args: {} }), revBefore + 1);

  // Real D1 atomic expectedGroupId check & MAX_SAFE_INTEGER clickCount overflow guard
  await assert.rejects(
    () => execute(db, { method: "recordBookmarkVisit", args: { id: "d1-bm-000", expectedGroupId: "wrong-g" } }),
    /NOT_FOUND/,
  );
  assert.equal(await execute(db, { method: "getRevision", args: {} }), revBefore + 1);
  const sharedOk = (await execute(db, {
    method: "recordBookmarkVisit",
    args: { id: "d1-bm-000", expectedGroupId: "g" },
  })) as { clickCount: number };
  assert.equal(sharedOk.clickCount, 2);
  assert.equal(await execute(db, { method: "getRevision", args: {} }), revBefore + 2);

  await execute(db, {
    method: "createBookmark",
    args: {
      bookmark: {
        ...bulkBookmarks[0]!,
        id: "d1-bm-max",
        sortKey: "z0",
        clickCount: Number.MAX_SAFE_INTEGER,
      },
    },
  });
  const revBeforeMax = (await execute(db, { method: "getRevision", args: {} })) as number;
  await assert.rejects(
    () => execute(db, { method: "recordBookmarkVisit", args: { id: "d1-bm-max" } }),
    /INVALID_COMMAND/,
  );
  assert.equal(await execute(db, { method: "getRevision", args: {} }), revBeforeMax);

  // Real D1 bookmark-icon-style-v1/v2, preferences-v5 & preferences-v6: default omission on wire + non-default round-trip
  const d1Meta = (await (
    await app.request("http://worker/rpc/v1/meta", { headers }, env)
  ).json()) as { capabilities: string[] };
  assert.ok(d1Meta.capabilities.includes("preferences-v6"));
  assert.ok(d1Meta.capabilities.includes("bookmark-icon-style-v1"));
  assert.ok(d1Meta.capabilities.includes("bookmark-icon-style-v2"));
  await execute(db, {
    method: "createBookmark",
    args: {
      bookmark: {
        ...bulkBookmarks[0]!,
        id: "d1-bm-styled",
        sortKey: "z1",
        iconBg: "#6482ae",
        iconScale: 70,
        iconTextMode: "initial",
      },
    },
  });
  await execute(db, {
    method: "createBookmark",
    args: {
      bookmark: {
        ...bulkBookmarks[0]!,
        id: "d1-bm-v2",
        sortKey: "z2",
        iconBg: "transparent",
        iconScale: 70,
        iconTextMode: "double",
      },
    },
  });
  await execute(db, {
    method: "setPreferences",
    args: { preferences: { ...defaultPreferences, textScale: "lg", dockAutoHide: true }, expectedVersion: 1 },
  });
  const d1ById = (await execute(db, {
    method: "getBookmarksById",
    args: { ids: ["d1-bm-000", "d1-bm-styled", "d1-bm-v2"] },
  })) as Array<Record<string, unknown>>;
  const d1Def = d1ById.find((b) => b.id === "d1-bm-000")!;
  const d1Styled = d1ById.find((b) => b.id === "d1-bm-styled")!;
  const d1V2 = d1ById.find((b) => b.id === "d1-bm-v2")!;
  assert.equal("iconBg" in d1Def, false);
  assert.equal("iconScale" in d1Def, false);
  assert.equal("iconTextMode" in d1Def, false);
  assert.equal(d1Styled.iconBg, "#6482ae");
  assert.equal(d1Styled.iconScale, 70);
  assert.equal("iconTextMode" in d1Styled, false);
  assert.equal(d1V2.iconBg, "transparent");
  assert.equal(d1V2.iconScale, 70);
  assert.equal(d1V2.iconTextMode, "double");
  const d1Prefs = (await execute(db, { method: "getPreferences", args: {} })) as Record<string, unknown>;
  assert.equal(d1Prefs.textScale, "lg");
  assert.equal(d1Prefs.dockAutoHide, true);
  await execute(db, {
    method: "setPreferences",
    args: { preferences: { ...defaultPreferences, textScale: "lg", dockAutoHide: false }, expectedVersion: 2 },
  });
  const d1PrefsFalse = (await execute(db, { method: "getPreferences", args: {} })) as Record<string, unknown>;
  assert.equal("dockAutoHide" in d1PrefsFalse, false);
});
