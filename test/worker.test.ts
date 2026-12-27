import assert from "node:assert/strict";
import test from "node:test";
import {
  builtInThemes,
  defaultPreferences,
  generateNKeysBetween,
  StorageRpcResponse,
  type StorageRpcRequest,
} from "../src/core/index.js";
import app from "../src/index.js";
import { sha256 } from "../src/database.js";
import { localBindings } from "./bindings.js";

test("negotiated private Worker, transactional RPC, receipts and verified objects", async (t) => {
  const { env, sqlite, objects } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const req = (path: string, init: RequestInit = {}) =>
    app.request("http://worker/rpc/v1/" + path, { ...init, headers: { ...headers, ...init.headers } }, env);
  for (const authorization of ["", "Bearer invalid"])
    assert.equal((await req("meta", { headers: { Authorization: authorization } })).status, 401);
  for (const protocol of ["", "2"])
    assert.equal(
      (await (await req("meta", { headers: { "X-Difu-Storage-Protocol": protocol } })).json()).code,
      "UNSUPPORTED_VERSION",
    );
  for (let i = 0; i < 2; i++) assert.equal((await (await req("meta")).json()).schemaVersion, 1);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get()!.n, 11);
  async function rpc(command: StorageRpcRequest["command"], code?: string) {
    const res = await req("execute", {
      method: "POST",
      body: JSON.stringify({ protocolVersion: 1, command }),
    });
    const reply = StorageRpcResponse.parse(await res.json());
    if (!reply.ok) {
      assert.equal(reply.code, code);
      return;
    }
    assert.ok(!code);
    return reply.result.data;
  }
  const group = { id: "g", name: "G", version: 1, sortKey: "a0", displayStyleOverride: null };
  const tag = { id: "tag", name: "Research", version: 1 };
  await rpc({ method: "upsertGroup", args: { group, expectedVersion: null } });
  await rpc({ method: "upsertTag", args: { tag, expectedVersion: null } });
  const folder = { id: "f", name: "folder", version: 1, groupId: "g", sortKey: "a0" };
  await rpc({ method: "upsertFolder", args: { folder, expectedVersion: null } });
  const now = new Date().toISOString();
  const b = {
    id: "a",
    url: "https://example.org",
    title: "A",
    tagIds: ["tag"],
    iconAsset: null,
    iconBg: null,
    iconScale: 100,
    iconTextMode: "initial" as const,
    folderId: null,
    groupId: "g",
    sortKey: "a0",
    version: 1,
    summary: "",
    createdAt: now,
    updatedAt: now,
    clickCount: 0,
  };
  await rpc({ method: "createBookmark", args: { bookmark: b } });
  const batch = {
    method: "applyBatchPlan" as const,
    args: {
      idempotencyKey: "batch",
      operations: [{ method: "createBookmark" as const, args: { bookmark: { ...b, id: "b", title: "B" } } }],
    },
  };
  await Promise.all([rpc(batch), rpc(batch)]);
  await rpc(batch);
  await rpc(
    {
      ...batch,
      args: {
        ...batch.args,
        operations: [{ method: "deleteBookmark", args: { id: "a", expectedVersion: 1 } }],
      },
    },
    "VERSION_CONFLICT",
  );
  const move = {
    id: "a",
    groupId: "g",
    folderId: null,
    expectedVersion: 1,
    sortKey: "a1",
    stackWith: { bookmarkId: "b", expectedVersion: 1, newFolder: { ...folder, id: "stack" } },
  };
  await rpc({ method: "reorderOrMove", args: { ...move, expectedVersion: 2 } }, "VERSION_CONFLICT");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders").get()!.n, 1);
  await rpc({ method: "reorderOrMove", args: move });
  await rpc({ method: "syncTags", args: { bookmarkId: "a", expectedVersion: 2, tags: [tag] } });
  await rpc({ method: "updateBookmark", args: { bookmark: b, expectedVersion: 1 } }, "VERSION_CONFLICT");
  await rpc({ method: "visitBookmark", args: { id: "a" } });
  const page = await rpc({
    method: "listBookmarks",
    args: {
      tagId: "tag",
      folderId: "stack",
      inNav: true,
      hasSummary: false,
      q: "research",
      sort: "visits",
      limit: 1,
    },
  });
  assert.ok(page && typeof page === "object" && "items" in page);
  assert.equal(page.items[0]!.id, "a");
  assert.equal(page.nextCursor, "1");
  const theme = structuredClone(builtInThemes[0]!.theme);
  theme.meta.id = "custom";
  await rpc({ method: "upsertTheme", args: { theme, expectedVersion: null } });
  await rpc({
    method: "setPreferences",
    args: { preferences: { ...defaultPreferences, themeId: "custom" }, expectedVersion: null },
  });
  for (const method of [
    "listThemes",
    "listTags",
    "getPreferences",
    "listGroups",
    "listFolders",
    "exportSnapshot",
    "readWorkspace",
  ] as const)
    assert.ok(await rpc({ method, args: {} }));
  await rpc({ method: "deleteTheme", args: { id: "custom", expectedVersion: 1 } });
  await rpc({ method: "deleteTag", args: { id: "tag", expectedVersion: 1 } });
  await rpc({ method: "deleteBookmark", args: { id: "a", expectedVersion: 4 } });
  await rpc({ method: "deleteFolder", args: { id: "stack", expectedVersion: 1 } });
  await rpc({ method: "deleteGroup", args: { id: "g", expectedVersion: 1 } });
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 255, 128]).buffer,
    hash = await sha256(bytes);
  const put = (sum: string, type: string) =>
    req("assets/pic", {
      method: "PUT",
      body: bytes,
      headers: { "X-Difu-Sha256": sum, "Content-Type": type },
    });
  assert.equal((await put("0".repeat(64), "image/png")).status, 400);
  assert.equal((await put(hash, "text/html")).status, 400);
  assert.equal((await put(hash, "image/png")).status, 200);
  const read = await req("assets/pic");
  assert.equal(read.headers.get("X-Difu-Sha256"), hash);
  assert.equal(await sha256(await read.arrayBuffer()), hash);
  assert.deepEqual(await (await req("assets")).json(), [
    { id: "pic", sha256: hash, contentType: "image/png", sizeBytes: bytes.byteLength },
  ]);
  objects.set([...objects.keys()][0]!, new ArrayBuffer(1));
  assert.equal((await req("assets/pic")).status, 500);
  assert.equal((await req("assets/pic", { method: "HEAD" })).status, 410);
  // Repeating PUT with the valid backup heals the corrupted underlying R2 object and removes the broken object.
  assert.equal((await put(hash, "image/png")).status, 200);
  assert.equal((await req("assets/pic")).status, 200);
  assert.equal((await req("assets/pic", { method: "HEAD" })).status, 200);
  assert.equal(objects.size, 1);
  assert.equal((await req("assets/pic", { method: "DELETE" })).status, 200);
  assert.equal((await req("assets/pic")).status, 404);
  assert.equal(objects.size, 0);
});

test("snapshot pages preserve binary order and reject a cursor spanning another revision", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const call = async (command: StorageRpcRequest["command"]) =>
    StorageRpcResponse.parse(
      await (
        await app.request(
          "http://worker/rpc/v1/execute",
          {
            method: "POST",
            headers: { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET },
            body: JSON.stringify({ protocolVersion: 1, command }),
          },
          env,
        )
      ).json(),
    );
  const tags = Array.from({ length: 250 }, (_, i) => ({
    id: "t" + i,
    name: "Tag " + String(i).padStart(3, "0"),
    version: 1,
  }));
  const snapshot = { groups: [], folders: [], bookmarks: [], tags, themes: [], preferences: null };
  assert.ok((await call({ method: "importData", args: { snapshot } })).ok);
  const first = await call({ method: "exportPage", args: { offset: 0 } });
  assert.ok(first.ok && first.result.method === "exportPage");
  const { revision, nextOffset } = first.result.data;
  assert.equal(nextOffset, 200);
  const rest = await call({ method: "exportPage", args: { offset: nextOffset, expectedRevision: revision } });
  assert.ok(rest.ok && rest.result.method === "exportPage");
  assert.deepEqual([...first.result.data.snapshot.tags, ...rest.result.data.snapshot.tags], tags);
  assert.equal(rest.result.data.nextOffset, null);
  assert.ok((await call({ method: "deleteTag", args: { id: "t0", expectedVersion: 1 } })).ok);
  const stale = await call({
    method: "exportPage",
    args: { offset: nextOffset, expectedRevision: revision },
  });
  assert.ok(!stale.ok && stale.code === "VERSION_CONFLICT");
});

test("folder cross-group move advertises folder-move-v1, cascades child bookmarks, and preserves bookmark_tags", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const req = (path: string, init: RequestInit = {}) =>
    app.request("http://worker/rpc/v1/" + path, { ...init, headers: { ...headers, ...init.headers } }, env);
  const meta = (await (await req("meta")).json()) as { capabilities: string[] };
  assert.ok(meta.capabilities.includes("folder-move-v1"));

  const rpc = async (command: StorageRpcRequest["command"]) => {
    const res = await req("execute", {
      method: "POST",
      body: JSON.stringify({ protocolVersion: 1, command }),
    });
    const reply = StorageRpcResponse.parse(await res.json());
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.result.data;
  };

  const now = new Date().toISOString();
  await rpc({
    method: "upsertGroup",
    args: { group: { id: "g1", name: "G1", sortKey: "a0", version: 1, displayStyleOverride: null }, expectedVersion: null },
  });
  await rpc({
    method: "upsertGroup",
    args: { group: { id: "g2", name: "G2", sortKey: "a1", version: 1, displayStyleOverride: null }, expectedVersion: null },
  });
  await rpc({
    method: "upsertTag",
    args: { tag: { id: "t1", name: "Pinned", version: 1 }, expectedVersion: null },
  });
  await rpc({
    method: "upsertFolder",
    args: { folder: { id: "f1", name: "Bundle", groupId: "g1", sortKey: "a0", version: 1 }, expectedVersion: null },
  });
  await rpc({
    method: "createBookmark",
    args: {
      bookmark: {
        id: "b1",
        url: "https://bundle.example/",
        title: "Inside Bundle",
        summary: "",
        iconAsset: null,
        iconBg: null,
        iconScale: 100,
        iconTextMode: "initial" as const,
        groupId: "g1",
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

  await rpc({
    method: "upsertFolder",
    args: { folder: { id: "f1", name: "Bundle", groupId: "g2", sortKey: "a0", version: 1 }, expectedVersion: 1 },
  });

  const list = (await rpc({
    method: "listBookmarks",
    args: { groupId: "g2", folderId: "f1", tagId: "t1" },
  })) as { items: Array<{ id: string; groupId: string; folderId: string; version: number; tagIds: string[] }> };
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]!.id, "b1");
  assert.equal(list.items[0]!.groupId, "g2");
  assert.equal(list.items[0]!.folderId, "f1");
  assert.equal(list.items[0]!.version, 2);
  assert.deepEqual(list.items[0]!.tagIds, ["t1"]);
  const tagLinks = sqlite.prepare("SELECT bookmark_id, tag_id FROM bookmark_tags").all().map((r) => ({ ...r }));
  assert.deepEqual(tagLinks, [{ bookmark_id: "b1", tag_id: "t1" }]);
});

test("RPC createBookmark and listBookmarks support localhost, bare IPv4/IPv6, and LAN hostname URLs", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const meta = (await (
    await app.request("http://worker/rpc/v1/meta", { headers }, env)
  ).json()) as { capabilities: string[] };
  assert.ok(meta.capabilities.includes("bookmark-url-v2"));
  const rpc = async (command: StorageRpcRequest["command"]) => {
    const res = await app.request(
      "http://worker/rpc/v1/execute",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ protocolVersion: 1, command }),
      },
      env,
    );
    const reply = StorageRpcResponse.parse(await res.json());
    return reply;
  };

  const now = new Date().toISOString();
  const targets = [
    { id: "bm-localhost", url: "http://localhost:8780/", title: "Localhost", sortKey: "a0" },
    { id: "bm-lan", url: "http://192.168.100.1/cgi-bin/luci/", title: "Router", sortKey: "a1" },
    { id: "bm-pub-ip", url: "https://67.230.163.22:1478/ui", title: "VPS", sortKey: "a2" },
    { id: "bm-ipv6", url: "http://[::1]:3000/", title: "IPv6", sortKey: "a3" },
    { id: "bm-nas", url: "http://nas:5000/", title: "NAS", sortKey: "a4" },
  ];
  for (const item of targets) {
    const created = await rpc({
      method: "createBookmark",
      args: {
        bookmark: {
          ...item,
          summary: "",
          iconAsset: null,
          iconBg: null,
          iconScale: 100,
          iconTextMode: "initial" as const,
          groupId: null,
          folderId: null,
          tagIds: [],
          clickCount: 0,
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    assert.ok(created.ok, `expected createBookmark ok for ${item.url}: ${JSON.stringify(created)}`);
  }

  const bad = await rpc({
    method: "createBookmark",
    args: {
      bookmark: {
        id: "bm-bad",
        url: "http://2130706433/",
        title: "Bad",
        summary: "",
        iconAsset: null,
        iconBg: null,
        iconScale: 100,
        iconTextMode: "initial" as const,
        groupId: null,
        folderId: null,
        tagIds: [],
        sortKey: "a5",
        clickCount: 0,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.code, "INVALID_COMMAND");

  const list = await rpc({ method: "listBookmarks", args: {} });
  assert.ok(list.ok && list.result.method === "listBookmarks");
  assert.deepEqual(
    list.result.data.items.map((b) => b.url),
    targets.map((t) => t.url),
  );
});

test("RPC /rpc/v1/meta advertises preferences-v3 and round-trips dockLabelStyle", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const meta = (await (
    await app.request("http://worker/rpc/v1/meta", { headers }, env)
  ).json()) as { capabilities: string[] };
  assert.ok(meta.capabilities.includes("preferences-v3"));
  assert.ok(meta.capabilities.includes("preferences-v4"));

  const rpc = async (command: StorageRpcRequest["command"]) => {
    const res = await app.request(
      "http://worker/rpc/v1/execute",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ protocolVersion: 1, command }),
      },
      env,
    );
    return StorageRpcResponse.parse(await res.json());
  };

  const saved = await rpc({
    method: "setPreferences",
    args: {
      preferences: { ...defaultPreferences, dockLabelStyle: "bare" },
      expectedVersion: null,
    },
  });
  assert.ok(saved.ok);

  const got = await rpc({ method: "getPreferences", args: {} });
  assert.ok(got.ok && got.result.method === "getPreferences");
  assert.equal(got.result.data?.dockLabelStyle, "bare");

  const exported = await rpc({ method: "exportSnapshot", args: {} });
  assert.ok(exported.ok && exported.result.method === "exportSnapshot");
  assert.equal(exported.result.data.preferences?.dockLabelStyle, "bare");

  // Reject invalid dockLabelStyle values at RPC validation boundary.
  const badRes = await app.request(
    "http://worker/rpc/v1/execute",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        command: {
          method: "setPreferences",
          args: {
            preferences: { ...defaultPreferences, dockLabelStyle: "solid" },
            expectedVersion: 1,
          },
        },
      }),
    },
    env,
  );
  assert.equal(badRes.status, 400);

  // Finding 1 guard: default dockLabelStyle "pill" and empty customWallpapers [] (or omitted by legacy API)
  // are omitted on wire across getPreferences, exportPage, exportSnapshot, and readWorkspace so pre-v3/v4 strict APIs never 502.
  const { dockLabelStyle: _omit, dockAutoHide: _omitDah, customWallpapers: _omitCw, textScale: _omitTs, ...legacyPrefs } = defaultPreferences;
  const legacyWriteRes = await app.request(
    "http://worker/rpc/v1/execute",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        command: {
          method: "setPreferences",
          args: { preferences: { ...legacyPrefs, displayStyle: "strip" }, expectedVersion: 1 },
        },
      }),
    },
    env,
  );
  assert.equal(legacyWriteRes.status, 200);
  const rawCall = async (command: Record<string, unknown>) =>
    (await (
      await app.request(
        "http://worker/rpc/v1/execute",
        { method: "POST", headers, body: JSON.stringify({ protocolVersion: 1, command }) },
        env,
      )
    ).json()) as { ok: boolean; result?: { data: unknown }; code?: string };

  const rawGet = await rawCall({ method: "getPreferences", args: {} });
  assert.equal(rawGet.ok, true);
  assert.equal("dockLabelStyle" in (rawGet.result!.data as Record<string, unknown>), false);
  assert.equal("customWallpapers" in (rawGet.result!.data as Record<string, unknown>), false);
  const rawPage = await rawCall({ method: "exportPage", args: { offset: 0 } });
  assert.equal(
    "dockLabelStyle" in ((rawPage.result!.data as { snapshot: { preferences: Record<string, unknown> } }).snapshot.preferences),
    false,
  );
  assert.equal(
    "customWallpapers" in ((rawPage.result!.data as { snapshot: { preferences: Record<string, unknown> } }).snapshot.preferences),
    false,
  );
  const rawSnap = await rawCall({ method: "exportSnapshot", args: {} });
  assert.equal(
    "dockLabelStyle" in ((rawSnap.result!.data as { preferences: Record<string, unknown> }).preferences),
    false,
  );
  assert.equal(
    "customWallpapers" in ((rawSnap.result!.data as { preferences: Record<string, unknown> }).preferences),
    false,
  );
  const rawRead = await rawCall({ method: "readWorkspace", args: {} });
  assert.equal(
    "dockLabelStyle" in ((rawRead.result!.data as { snapshot: { preferences: Record<string, unknown> } }).snapshot.preferences),
    false,
  );
  assert.equal(
    "customWallpapers" in ((rawRead.result!.data as { snapshot: { preferences: Record<string, unknown> } }).snapshot.preferences),
    false,
  );
  // New v4 parser still sees dockLabelStyle === "pill" and customWallpapers === [] via Zod defaults.
  const parsedGet = await rpc({ method: "getPreferences", args: {} });
  assert.ok(parsedGet.ok && parsedGet.result.method === "getPreferences");
  assert.equal(parsedGet.result.data?.dockLabelStyle, "pill");
  assert.deepEqual(parsedGet.result.data?.customWallpapers, []);

  // Validate customWallpapers asset references in Worker persist (reject missing & non-wallpaper .ico, accept valid PNG + HTTPS URL).
  const missingAssetRes = await rpc({
    method: "setPreferences",
    args: {
      preferences: {
        ...defaultPreferences,
        customWallpapers: [{ id: "cw-miss", kind: "asset", assetId: "no-such-asset", name: "Missing" }],
      },
      expectedVersion: 2,
    },
  });
  assert.equal(missingAssetRes.ok, false);
  if (!missingAssetRes.ok) assert.equal(missingAssetRes.code, "INVALID_COMMAND");

  const icoBytes = Uint8Array.from([0, 0, 1, 0, 1, 0, 16, 16]).buffer;
  const icoSha = await sha256(icoBytes);
  assert.equal(
    (
      await app.request(
        "http://worker/rpc/v1/assets/wp-ico",
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "image/x-icon", "X-Difu-Sha256": icoSha },
          body: icoBytes,
        },
        env,
      )
    ).status,
    200,
  );
  const icoRejected = await rpc({
    method: "setPreferences",
    args: {
      preferences: {
        ...defaultPreferences,
        customWallpapers: [{ id: "cw-ico", kind: "asset", assetId: "wp-ico", name: "BadIco" }],
      },
      expectedVersion: 2,
    },
  });
  assert.equal(icoRejected.ok, false);
  if (!icoRejected.ok) assert.equal(icoRejected.code, "INVALID_COMMAND");

  const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 7, 8]).buffer;
  const pngSha = await sha256(pngBytes);
  assert.equal(
    (
      await app.request(
        "http://worker/rpc/v1/assets/wp-png",
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "image/png", "X-Difu-Sha256": pngSha },
          body: pngBytes,
        },
        env,
      )
    ).status,
    200,
  );
  const savedGallery = await rpc({
    method: "setPreferences",
    args: {
      preferences: {
        ...defaultPreferences,
        customWallpapers: [
          { id: "cw-png", kind: "asset", assetId: "wp-png", name: "Hill" },
          { id: "cw-url", kind: "url", url: "https://cdn.example.org/sky.webp", mediaType: "image", name: "Sky" },
        ],
      },
      expectedVersion: 2,
    },
  });
  assert.ok(savedGallery.ok);
  const gotGallery = await rpc({ method: "getPreferences", args: {} });
  assert.ok(gotGallery.ok && gotGallery.result.method === "getPreferences");
  assert.equal(gotGallery.result.data?.customWallpapers.length, 2);
  assert.equal(gotGallery.result.data?.customWallpapers[0]?.id, "cw-png");

  // Finding 10 guard: deleting an asset referenced by customWallpapers is blocked by preference_assets FK (409),
  // and concurrent asset deletion right before db.batch commits cannot leave dangling preference references!
  const blockedDelete = await app.request(
    "http://worker/rpc/v1/assets/wp-png",
    { method: "DELETE", headers },
    env,
  );
  assert.equal(blockedDelete.status, 409);
  assert.equal(
    (await app.request("http://worker/rpc/v1/assets/wp-png", { headers }, env)).status,
    200,
    "referenced wallpaper asset must remain readable",
  );

  // Concurrent delete right before db.batch commits: atomic SQLite batch must reject the save cleanly.
  const racePng = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 99, 100]).buffer;
  const raceSha = await sha256(racePng);
  assert.equal(
    (
      await app.request(
        "http://worker/rpc/v1/assets/wp-race",
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "image/png", "X-Difu-Sha256": raceSha },
          body: racePng,
        },
        env,
      )
    ).status,
    200,
  );
  const origBatch = env.DB.batch.bind(env.DB);
  let injectConcurrentDelete = true;
  env.DB.batch = async (stmts) => {
    if (injectConcurrentDelete && stmts.length > 3) {
      injectConcurrentDelete = false;
      sqlite.prepare("DELETE FROM assets WHERE id='wp-race'").run();
    }
    return origBatch(stmts);
  };
  const racedSave = await rpc({
    method: "setPreferences",
    args: {
      preferences: {
        ...defaultPreferences,
        customWallpapers: [{ id: "cw-race", kind: "asset", assetId: "wp-race", name: "Race" }],
      },
      expectedVersion: 3,
    },
  });
  env.DB.batch = origBatch;
  assert.equal(racedSave.ok, false);
  if (!racedSave.ok) assert.equal(racedSave.code, "INVALID_COMMAND");

  // Removing wp-png from customWallpapers releases preference_assets FK so DELETE succeeds cleanly.
  const clearedGallery = await rpc({
    method: "setPreferences",
    args: {
      preferences: { ...defaultPreferences, customWallpapers: [] },
      expectedVersion: 3,
    },
  });
  assert.ok(clearedGallery.ok);
  const allowedDelete = await app.request(
    "http://worker/rpc/v1/assets/wp-png",
    { method: "DELETE", headers },
    env,
  );
  assert.equal(allowedDelete.status, 200);
});

test("cross-version applyBatchPlan receipt guard: legacy setPreferences receipt matches default pill retry and rejects bare", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  await app.request("http://worker/rpc/v1/meta", { headers }, env);

  const { dockLabelStyle: _omit, dockAutoHide: _omitDah, customWallpapers: _omitCw, textScale: _omitTs, ...legacyBase } = defaultPreferences;
  const legacyOp = {
    method: "setPreferences",
    args: {
      preferences: { ...legacyBase, displayStyle: "card" },
      expectedVersion: null,
    },
  };
  const legacyDigest = await sha256(JSON.stringify([legacyOp]));

  // Seed persisted state & pre-v3 receipt as if the old Worker committed the batch and its HTTP reply was lost.
  sqlite
    .prepare("INSERT INTO user_preferences(id, doc) VALUES(?, ?)")
    .run("preferences", JSON.stringify({ ...legacyBase, version: 1, displayStyle: "card" }));
  sqlite.prepare("INSERT INTO batch_receipts(id, digest) VALUES(?, ?)").run("legacy-batch-key", legacyDigest);

  const callRaw = async (operations: unknown[]) =>
    StorageRpcResponse.parse(
      await (
        await app.request(
          "http://worker/rpc/v1/execute",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              protocolVersion: 1,
              command: {
                method: "applyBatchPlan",
                args: { idempotencyKey: "legacy-batch-key", operations },
              },
            }),
          },
          env,
        )
      ).json(),
    );

  // 1) Retrying the exact legacy payload (omitting dockLabelStyle) succeeds idempotently without re-executing.
  const retryOmitted = await callRaw([legacyOp]);
  assert.equal(retryOmitted.ok, true);

  // 2) Retrying with explicit default dockLabelStyle: "pill" also matches the legacy receipt without bumping version.
  const retryPill = await callRaw([
    {
      method: "setPreferences",
      args: {
        preferences: { ...defaultPreferences, displayStyle: "card", dockLabelStyle: "pill" },
        expectedVersion: null,
      },
    },
  ]);
  assert.equal(retryPill.ok, true);
  const storedRow = sqlite.prepare("SELECT doc FROM user_preferences WHERE id='preferences'").get() as { doc: string };
  assert.equal(JSON.parse(storedRow.doc).version, 1, "idempotent replay must not re-execute mutation");

  // 3) Changing dockLabelStyle to "bare" or adding customWallpapers under the same idempotencyKey MUST fail with VERSION_CONFLICT.
  const retryBare = await callRaw([
    {
      method: "setPreferences",
      args: {
        preferences: { ...defaultPreferences, displayStyle: "card", dockLabelStyle: "bare" },
        expectedVersion: null,
      },
    },
  ]);
  assert.equal(retryBare.ok, false);
  if (!retryBare.ok) assert.equal(retryBare.code, "VERSION_CONFLICT");

  const retryWithGallery = await callRaw([
    {
      method: "setPreferences",
      args: {
        preferences: {
          ...defaultPreferences,
          displayStyle: "card",
          customWallpapers: [{ id: "cw-diff", kind: "url", url: "https://cdn.example.org/x.png", mediaType: "image", name: "" }],
        },
        expectedVersion: null,
      },
    },
  ]);
  assert.equal(retryWithGallery.ok, false);
  if (!retryWithGallery.ok) assert.equal(retryWithGallery.code, "VERSION_CONFLICT");
});

test("PUT /rpc/v1/assets/:id fast-path skips R2 writes, validates native sha256 without get readback, and handles concurrent races", async (t) => {
  const { env, sqlite, objects } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };

  let putCalls = 0;
  let getCalls = 0;
  let deleteCalls = 0;
  const putOptions: Array<{ sha256?: string } | undefined> = [];
  let forcePutReturnNull = false;
  let corruptBeforePut = false;
  const origPut = env.ASSETS.put.bind(env.ASSETS);
  const origGet = env.ASSETS.get.bind(env.ASSETS);
  const origDelete = env.ASSETS.delete.bind(env.ASSETS);

  env.ASSETS.put = async (key, bytes, options) => {
    putCalls++;
    putOptions.push(options);
    if (forcePutReturnNull) return null;
    if (corruptBeforePut) {
      const tampered = new Uint8Array(bytes.slice(0));
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
      return origPut(key, tampered.buffer, options);
    }
    return origPut(key, bytes, options);
  };
  env.ASSETS.get = async (key) => {
    getCalls++;
    return origGet(key);
  };
  env.ASSETS.delete = async (key) => {
    deleteCalls++;
    return origDelete(key);
  };

  const req = (path: string, init: RequestInit = {}) =>
    app.request("http://worker/rpc/v1/" + path, { ...init, headers: { ...headers, ...init.headers } }, env);

  const png1 = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]).buffer;
  const sha1 = await sha256(png1);
  const png2 = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]).buffer;
  const sha2 = await sha256(png2);

  // 1) Initial PUT passes { sha256 } to ASSETS.put and performs 0 ASSETS.get readbacks.
  const firstRes = await req("assets/fast-1", {
    method: "PUT",
    body: png1,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
  });
  assert.equal(firstRes.status, 200);
  assert.equal(putCalls, 1);
  assert.equal(getCalls, 0);
  assert.deepEqual(putOptions[0], { sha256: sha1 });
  assert.equal(objects.size, 1);

  // 2) Repeated identical PUT hits D1 idempotent fast-path: 0 ASSETS.put, 0 ASSETS.get, 0 ASSETS.delete.
  const dupRes = await req("assets/fast-1", {
    method: "PUT",
    body: png1,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
  });
  assert.equal(dupRes.status, 200);
  assert.equal(putCalls, 1, "idempotent fast-path must skip R2 put");
  assert.equal(getCalls, 0);
  assert.equal(deleteCalls, 0);
  assert.equal(objects.size, 1);

  // 3) Conflicting SHA for existing ID fails fast with 409 VERSION_CONFLICT and 0 R2 puts.
  const conflictRes = await req("assets/fast-1", {
    method: "PUT",
    body: png2,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).code, "VERSION_CONFLICT");
  assert.equal(putCalls, 1, "conflict fast-path must reject before R2 put");
  assert.equal(objects.size, 1);

  // 4) Ephemeral application/json PUT also uses native { sha256 } with 0 ASSETS.get readbacks.
  const jsonBytes = new TextEncoder().encode(JSON.stringify({ items: [] })).buffer;
  const jsonSha = await sha256(jsonBytes);
  const jsonRes = await req("assets/ai-plan-fast", {
    method: "PUT",
    body: jsonBytes,
    headers: { "Content-Type": "application/json", "X-Difu-Sha256": jsonSha },
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(putCalls, 2);
  assert.equal(getCalls, 0);
  assert.deepEqual(putOptions[1], { sha256: jsonSha });

  // 5) R2 checksum mismatch (simulated via tampered bytes failing native sha256 check) rejects with 500 and writes 0 D1 rows or R2 objects.
  const objectsBeforeFailure = objects.size;
  corruptBeforePut = true;
  const corruptRes = await req("assets/fast-corrupt", {
    method: "PUT",
    body: png2,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
  });
  corruptBeforePut = false;
  assert.equal(corruptRes.status, 500);
  assert.equal(objects.size, objectsBeforeFailure);
  assert.equal(sqlite.prepare("SELECT id FROM assets WHERE id='fast-corrupt'").get(), undefined);

  // 6) Falsy R2 put return cleans up and returns 500 without inserting into D1.
  forcePutReturnNull = true;
  const nullPutRes = await req("assets/fast-null", {
    method: "PUT",
    body: png2,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
  });
  forcePutReturnNull = false;
  assert.equal(nullPutRes.status, 500);
  assert.equal(objects.size, objectsBeforeFailure);
  assert.equal(sqlite.prepare("SELECT id FROM assets WHERE id='fast-null'").get(), undefined);

  // 7) Concurrent identical PUT race: two requests both pass the initial SELECT before either inserts,
  //    both succeed 200, and the loser deletes its own unused R2 object so 0 orphans remain.
  const origPutForRace = env.ASSETS.put;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let arrived = 0;
  env.ASSETS.put = async (key, bytes, options) => {
    const res = await origPutForRace(key, bytes, options);
    arrived++;
    if (arrived === 2) releaseBarrier();
    await barrier;
    return res;
  };
  const objectsBeforeRace = objects.size;
  const [raceA, raceB] = await Promise.all([
    req("assets/race-same", {
      method: "PUT",
      body: png2,
      headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
    }),
    req("assets/race-same", {
      method: "PUT",
      body: png2,
      headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
    }),
  ]);
  env.ASSETS.put = origPutForRace;
  assert.equal(raceA.status, 200);
  assert.equal(raceB.status, 200);
  assert.equal(objects.size, objectsBeforeRace + 1, "concurrent identical PUTs must not leak orphan R2 objects");
  assert.equal((await req("assets/race-same")).status, 200);

  // 8) Concurrent conflicting PUT race: one succeeds 200, the other returns 409 and deletes its unused R2 object.
  let releaseConflictBarrier!: () => void;
  const conflictBarrier = new Promise<void>((resolve) => {
    releaseConflictBarrier = resolve;
  });
  let conflictArrived = 0;
  env.ASSETS.put = async (key, bytes, options) => {
    const res = await origPutForRace(key, bytes, options);
    conflictArrived++;
    if (conflictArrived === 2) releaseConflictBarrier();
    await conflictBarrier;
    return res;
  };
  const objectsBeforeConflictRace = objects.size;
  const [cA, cB] = await Promise.all([
    req("assets/race-conflict", {
      method: "PUT",
      body: png1,
      headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
    }),
    req("assets/race-conflict", {
      method: "PUT",
      body: png2,
      headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
    }),
  ]);
  env.ASSETS.put = origPutForRace;
  assert.deepEqual([cA.status, cB.status].sort(), [200, 409]);
  assert.equal(
    objects.size,
    objectsBeforeConflictRace + 1,
    "concurrent conflicting PUTs must clean up losing R2 object",
  );
  assert.equal((await req("assets/race-conflict")).status, 200);

  // 9) Missing or corrupted underlying R2 object is detected by HEAD (410) and healed by PUT,
  //    while healthy objects remain 0-write on HEAD and repeat PUT.
  const getsBeforeHead = getCalls;
  const healthyHeadRes = await req("assets/fast-1", { method: "HEAD" });
  assert.equal(healthyHeadRes.status, 200);
  assert.equal(healthyHeadRes.headers.get("X-Difu-Sha256"), sha1);
  assert.equal(getCalls, getsBeforeHead, "HEAD on healthy object with R2 checksums must not call ASSETS.get");

  const fast1Row = sqlite.prepare("SELECT object_key FROM assets WHERE id='fast-1'").get() as { object_key: string };
  objects.delete(fast1Row.object_key);
  const missingHeadRes = await req("assets/fast-1", { method: "HEAD" });
  assert.equal(missingHeadRes.status, 410);
  assert.equal(missingHeadRes.headers.get("X-Difu-Asset-State"), "corrupt");
  const putsBeforeHeal = putCalls;
  const healMissingRes = await req("assets/fast-1", {
    method: "PUT",
    body: png1,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
  });
  assert.equal(healMissingRes.status, 200);
  assert.equal(putCalls, putsBeforeHeal + 1, "missing underlying R2 object must be re-written to heal");
  assert.equal((await req("assets/fast-1")).status, 200);

  // 10) Lost D1 INSERT ack guard: if D1 commits the row and then throws a communication error,
  //     Worker must re-check D1 and MUST NOT delete the newly committed R2 object!
  const origPrepare = env.DB.prepare.bind(env.DB);
  let failInsertAfterCommit = true;
  env.DB.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    if (failInsertAfterCommit && sql.startsWith("INSERT INTO assets")) {
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = origBind(...values);
        const origFirst = bound.first.bind(bound);
        bound.first = async <T,>() => {
          await origFirst<T>();
          failInsertAfterCommit = false;
          throw new Error("Simulated D1 transport drop after commit");
        };
        return bound;
      };
    }
    return stmt;
  };
  const lostAckRes = await req("assets/lost-d1-ack", {
    method: "PUT",
    body: png2,
    headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha2 },
  });
  env.DB.prepare = origPrepare;
  assert.equal(lostAckRes.status, 500);
  const readAfterLostAck = await req("assets/lost-d1-ack");
  assert.equal(
    readAfterLostAck.status,
    200,
    "R2 object committed to D1 before a lost ack must remain readable (never blindly deleted)",
  );
  assert.equal(await sha256(await readAfterLostAck.arrayBuffer()), sha2);

  // 11) Keyset pagination (`after`) stays immune to lower-ID concurrent insertions.
  for (const id of ["k-b", "k-c", "k-d", "k-e"]) {
    assert.equal(
      (
        await req("assets/" + id, {
          method: "PUT",
          body: png1,
          headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
        })
      ).status,
      200,
    );
  }
  const page1 = (await (await req("assets?limit=2&after=k-a")).json()) as Array<{ id: string }>;
  assert.deepEqual(page1.map((x) => x.id), ["k-b", "k-c"]);
  // Insert an ID sorting BEFORE page1 before requesting page 2 with `after=k-c`.
  assert.equal(
    (
      await req("assets/k-a", {
        method: "PUT",
        body: png1,
        headers: { "Content-Type": "image/png", "X-Difu-Sha256": sha1 },
      })
    ).status,
    200,
  );
  const page2 = (await (await req("assets?limit=2&after=k-c")).json()) as Array<{ id: string }>;
  assert.deepEqual(page2.map((x) => x.id), ["k-d", "k-e"]);
});

test("exportKeysetPage matches exportPage across all 5 collections, handles boundaries & oversized docs, and recordBookmarkVisit avoids full reads", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const req = (path: string, init: RequestInit = {}) =>
    app.request("http://worker/rpc/v1/" + path, { ...init, headers: { ...headers, ...init.headers } }, env);
  const rpc = async (command: StorageRpcRequest["command"]) => {
    const res = await req("execute", {
      method: "POST",
      body: JSON.stringify({ protocolVersion: 1, command }),
    });
    return StorageRpcResponse.parse(await res.json());
  };

  // 1) Meta advertises export-keyset-v1 & visit-fast-v1, and capabilities-only mode skips count(*) table scans.
  const metaFull = (await (await req("meta")).json()) as { capabilities: string[] };
  assert.ok(metaFull.capabilities.includes("export-keyset-v1"));
  assert.ok(metaFull.capabilities.includes("visit-fast-v1"));

  const sqlLog: string[] = [];
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql: string) => {
    sqlLog.push(sql);
    return origPrepare(sql);
  };
  const metaCapsOnly = (await (
    await req("meta", { headers: { "X-Difu-Meta-Fields": "capabilities" } })
  ).json()) as { capabilities: string[]; storageStats: Record<string, number> };
  assert.ok(metaCapsOnly.capabilities.includes("export-keyset-v1"));
  assert.ok(metaCapsOnly.capabilities.includes("visit-fast-v1"));
  assert.equal(sqlLog.some((s) => /count\(\*\)/i.test(s)), false, "capabilities-only meta must skip count(*) scans");
  env.DB.prepare = origPrepare;

  // Verify keyset indexes were created by ensureSchema.
  const indexNames = new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  for (const idx of ["group_position", "folder_position", "tag_name_id", "bookmark_position"]) {
    assert.ok(indexNames.has(idx), `missing index ${idx}`);
  }

  // 2) Seed all 5 collections spanning multiple 200-record pages + preferences.
  const now = new Date().toISOString();
  const groupKeys = generateNKeysBetween(null, null, 12);
  const folderKeys = generateNKeysBetween(null, null, 15);
  const bookmarkKeys = generateNKeysBetween(null, null, 200);
  const groups = Array.from({ length: 12 }, (_, i) => ({
    id: `g-${String(i).padStart(3, "0")}`,
    name: `Group ${i}`,
    sortKey: groupKeys[i]!,
    version: 1,
    displayStyleOverride: null,
  }));
  const folders = Array.from({ length: 15 }, (_, i) => ({
    id: `f-${String(i).padStart(3, "0")}`,
    groupId: groups[i % groups.length]!.id,
    name: `Folder ${i}`,
    sortKey: folderKeys[i]!,
    version: 1,
  }));
  const tags = Array.from({ length: 28 }, (_, i) => ({
    id: `t-${String(i).padStart(3, "0")}`,
    name: `Tag ${String(i).padStart(3, "0")}`,
    version: 1,
  }));
  const bookmarks = Array.from({ length: 420 }, (_, i) => {
    const folder = i % 3 === 0 ? folders[i % folders.length]! : null;
    return {
      id: `b-${String(i).padStart(4, "0")}`,
      url: `https://example.org/${i}`,
      title: `Bookmark ${i}`,
      summary: i % 5 === 0 ? `Summary ${i}` : "",
      iconAsset: null,
      iconBg: null,
      iconScale: 100,
      iconTextMode: "initial" as const,
      groupId: folder ? folder.groupId : groups[i % groups.length]!.id,
      folderId: folder ? folder.id : null,
      tagIds: [tags[i % tags.length]!.id],
      sortKey: bookmarkKeys[i % 200]!, // deliberate duplicate sortKeys to test tie-breaking on id
      clickCount: i % 7,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
  });
  const themes = Array.from({ length: 4 }, (_, i) => {
    const tokens = structuredClone(builtInThemes[0]!.theme);
    tokens.meta.id = `custom-theme-${i}`;
    tokens.meta.name = `Custom Theme ${i}`;
    return { tokens, version: 1 };
  });
  const seed = {
    groups,
    folders,
    tags,
    bookmarks,
    themes,
    preferences: { ...defaultPreferences, displayStyle: "card" as const },
  };
  assert.ok((await rpc({ method: "importData", args: { snapshot: seed } })).ok);

  // Traverse with legacy exportPage
  const legacyAccum = {
    groups: [] as unknown[],
    folders: [] as unknown[],
    tags: [] as unknown[],
    bookmarks: [] as unknown[],
    themes: [] as unknown[],
    preferences: null as unknown,
  };
  let offset: number | null = 0;
  let legacyRev: number | undefined;
  while (offset !== null) {
    const res = await rpc({ method: "exportPage", args: { offset, expectedRevision: legacyRev } });
    assert.ok(res.ok && res.result.method === "exportPage");
    legacyRev = res.result.data.revision;
    legacyAccum.groups.push(...res.result.data.snapshot.groups);
    legacyAccum.folders.push(...res.result.data.snapshot.folders);
    legacyAccum.tags.push(...res.result.data.snapshot.tags);
    legacyAccum.bookmarks.push(...res.result.data.snapshot.bookmarks);
    legacyAccum.themes.push(...res.result.data.snapshot.themes);
    legacyAccum.preferences ??= res.result.data.snapshot.preferences;
    offset = res.result.data.nextOffset;
  }

  // Traverse with exportKeysetPage
  const keysetAccum = {
    groups: [] as unknown[],
    folders: [] as unknown[],
    tags: [] as unknown[],
    bookmarks: [] as unknown[],
    themes: [] as unknown[],
    preferences: null as unknown,
  };
  let cursor: { collection: "groups" | "folders" | "tags" | "bookmarks" | "themes"; key: string; id: string } | undefined;
  let keysetRev: number | undefined;
  let pageCount = 0;
  for (;;) {
    pageCount++;
    const res = await rpc({
      method: "exportKeysetPage",
      args: cursor ? { cursor, expectedRevision: keysetRev } : {},
    });
    assert.ok(res.ok && res.result.method === "exportKeysetPage");
    keysetRev = res.result.data.revision;
    const snap = res.result.data.snapshot;
    const n = snap.groups.length + snap.folders.length + snap.tags.length + snap.bookmarks.length + snap.themes.length;
    assert.ok(n <= 200, "each page must return at most 200 records");
    if (pageCount > 1) assert.equal(snap.preferences, null, "preferences only on page 1");
    keysetAccum.groups.push(...snap.groups);
    keysetAccum.folders.push(...snap.folders);
    keysetAccum.tags.push(...snap.tags);
    keysetAccum.bookmarks.push(...snap.bookmarks);
    keysetAccum.themes.push(...snap.themes);
    keysetAccum.preferences ??= snap.preferences;
    if (!res.result.data.nextCursor) break;
    cursor = res.result.data.nextCursor;
  }
  assert.equal(keysetRev, legacyRev);
  assert.deepEqual(keysetAccum, legacyAccum, "exportKeysetPage must match exportPage 100%");
  assert.equal(pageCount, 3, "479 records should take exactly 3 pages (200 + 200 + 79)");

  // 3) Expected revision conflict on exportKeysetPage
  const conflictPage = await rpc({
    method: "exportKeysetPage",
    args: { expectedRevision: keysetRev! + 99 },
  });
  assert.equal(conflictPage.ok, false);
  if (!conflictPage.ok) assert.equal(conflictPage.code, "VERSION_CONFLICT");

  // 4) Exact 200-record collection boundary (empty remaining tables -> nextCursor: null; non-empty -> advances cleanly)
  const exact200Keys = generateNKeysBetween(null, null, 200);
  const exact200Groups = Array.from({ length: 200 }, (_, i) => ({
    id: `eg-${String(i).padStart(3, "0")}`,
    name: `Exact ${i}`,
    sortKey: exact200Keys[i]!,
    version: 1,
    displayStyleOverride: null,
  }));
  assert.ok(
    (
      await rpc({
        method: "importData",
        args: {
          snapshot: { groups: exact200Groups, folders: [], tags: [], bookmarks: [], themes: [], preferences: null },
        },
      })
    ).ok,
  );
  const exactOnly = await rpc({ method: "exportKeysetPage", args: {} });
  assert.ok(exactOnly.ok && exactOnly.result.method === "exportKeysetPage");
  assert.equal(exactOnly.result.data.snapshot.groups.length, 200);
  assert.equal(exactOnly.result.data.nextCursor, null, "exact 200 records with nothing after must terminate immediately");

  // 5) Oversized >1 MiB document travels alone without deadlocking (preceded and followed by normal rows)
  const bigTheme = structuredClone(builtInThemes[0]!.theme);
  bigTheme.meta.id = "huge-theme";
  // Insert a >1 MiB doc directly into bookmarks/groups? Note Bookmark schema caps summary; test with a >1 MiB doc in SQLite
  // or multiple ~600 KB rows via valid tags/bookmarks? Wait: Group/Bookmark/Theme have schema limits, let's test the 1 MiB
  // threshold with a valid snapshot using large 1.1 MiB doc stored directly in themes or test >520KB + >520KB boundary!
  // Let's seed 2 valid groups + 1 raw >1.1 MiB bookmark row directly in SQLite (simulating oversized doc) to exercise exact byte-cap branch.
  const normalB1 = { ...bookmarks[0]!, id: "sz-1", groupId: "eg-000", folderId: null, tagIds: [], sortKey: "a0" };
  const normalB3 = { ...bookmarks[0]!, id: "sz-3", groupId: "eg-000", folderId: null, tagIds: [], sortKey: "a2" };
  const hugeRawDoc = JSON.stringify({
    ...bookmarks[0]!,
    id: "sz-2",
    groupId: "eg-000",
    folderId: null,
    tagIds: [],
    sortKey: "a1",
    summary: "x".repeat(1_100_000),
  });
  assert.ok(
    (
      await rpc({
        method: "importData",
        args: {
          snapshot: {
            groups: [exact200Groups[0]!],
            folders: [],
            tags: [],
            bookmarks: [normalB1, normalB3],
            themes: [],
            preferences: null,
          },
        },
      })
    ).ok,
  );
  sqlite.prepare("INSERT INTO bookmarks(id, doc) VALUES(?, ?)").run("sz-2", hugeRawDoc);
  // Read via database execute directly (bypasses Snapshot max-length zod check on hugeRawDoc) to verify Worker byte-cap logic.
  const { execute: execDb } = await import("../src/database.js");
  const p1 = (await execDb(env.DB, { method: "exportKeysetPage", args: {} })) as {
    revision: number;
    snapshot: { groups: Array<{ id: string }>; bookmarks: Array<{ id: string }> };
    nextCursor: { collection: "groups" | "folders" | "tags" | "bookmarks" | "themes"; key: string; id: string } | null;
  };
  assert.equal(p1.snapshot.groups.length, 1);
  assert.deepEqual(p1.snapshot.bookmarks.map((b) => b.id), ["sz-1"]);
  assert.deepEqual(p1.nextCursor, { collection: "bookmarks", key: "a0", id: "sz-1" });

  const p2 = (await execDb(env.DB, {
    method: "exportKeysetPage",
    args: { cursor: p1.nextCursor!, expectedRevision: p1.revision },
  })) as typeof p1;
  assert.deepEqual(p2.snapshot.bookmarks.map((b) => b.id), ["sz-2"], "oversized >1 MiB row must travel alone");
  assert.deepEqual(p2.nextCursor, { collection: "bookmarks", key: "a1", id: "sz-2" });

  const p3 = (await execDb(env.DB, {
    method: "exportKeysetPage",
    args: { cursor: p2.nextCursor!, expectedRevision: p1.revision },
  })) as typeof p1;
  assert.deepEqual(p3.snapshot.bookmarks.map((b) => b.id), ["sz-3"]);
  assert.equal(p3.nextCursor, null);

  // 6) recordBookmarkVisit: sequential & concurrent increments, preserves fields/version, bumps revision,
  //    NOT_FOUND does NOT bump revision, and NEVER scans other tables / never calls readWorkspace.
  sqlite.prepare("DELETE FROM bookmarks WHERE id='sz-2'").run();
  const revBeforeVisit = await rpc({ method: "getRevision", args: {} });
  assert.ok(revBeforeVisit.ok && revBeforeVisit.result.method === "getRevision");
  const startRev = revBeforeVisit.result.data;

  const visitSqlLog: string[] = [];
  env.DB.prepare = (sql: string) => {
    visitSqlLog.push(sql);
    return origPrepare(sql);
  };
  const v1 = await rpc({ method: "recordBookmarkVisit", args: { id: "sz-1" } });
  env.DB.prepare = origPrepare;
  assert.ok(v1.ok && v1.result.method === "recordBookmarkVisit");
  assert.equal(v1.result.data.clickCount, 1);
  assert.equal(
    visitSqlLog.some((s) => /FROM\s+(groups|folders|tags|themes|user_preferences)/i.test(s)),
    false,
    "recordBookmarkVisit must NEVER read other tables (no readWorkspace)",
  );
  assert.equal(
    visitSqlLog.some((s) => /SELECT\s+doc\s+FROM\s+bookmarks/i.test(s)),
    false,
    "recordBookmarkVisit must not scan bookmarks",
  );

  // Concurrent 5 visits all land cleanly with 0 lost updates.
  const concurrentVisits = await Promise.all(
    Array.from({ length: 5 }, () => rpc({ method: "recordBookmarkVisit", args: { id: "sz-1" } })),
  );
  for (const res of concurrentVisits) assert.ok(res.ok && res.result.method === "recordBookmarkVisit");
  const afterRow = sqlite.prepare("SELECT doc FROM bookmarks WHERE id='sz-1'").get() as { doc: string };
  const afterParsed = JSON.parse(afterRow.doc) as { clickCount: number; version: number; title: string };
  assert.equal(afterParsed.clickCount, 6);
  assert.equal(afterParsed.version, 1, "recordBookmarkVisit must not increment bookmark version");
  assert.equal(afterParsed.title, normalB1.title);

  const revAfterVisits = await rpc({ method: "getRevision", args: {} });
  assert.ok(revAfterVisits.ok && revAfterVisits.result.method === "getRevision");
  assert.equal(revAfterVisits.result.data, startRev + 6);

  // Missing bookmark returns NOT_FOUND and MUST NOT increment schema_meta.revision
  const missingVisit = await rpc({ method: "recordBookmarkVisit", args: { id: "no-such-bookmark" } });
  assert.equal(missingVisit.ok, false);
  if (!missingVisit.ok) assert.equal(missingVisit.code, "NOT_FOUND");
  const revAfterMissing = await rpc({ method: "getRevision", args: {} });
  assert.ok(revAfterMissing.ok && revAfterMissing.result.method === "getRevision");
  assert.equal(revAfterMissing.result.data, startRev + 6, "NOT_FOUND visit must roll back revision update");

  // 7) Finding #3 guard: recordBookmarkVisit with expectedGroupId atomically enforces group ownership.
  const wrongGroupVisit = await rpc({
    method: "recordBookmarkVisit",
    args: { id: "sz-1", expectedGroupId: "wrong-group" },
  });
  assert.equal(wrongGroupVisit.ok, false);
  if (!wrongGroupVisit.ok) assert.equal(wrongGroupVisit.code, "NOT_FOUND");
  const revAfterWrongGroup = await rpc({ method: "getRevision", args: {} });
  assert.ok(revAfterWrongGroup.ok && revAfterWrongGroup.result.method === "getRevision");
  assert.equal(revAfterWrongGroup.result.data, startRev + 6, "mismatched expectedGroupId must not bump revision");
  const rightGroupVisit = await rpc({
    method: "recordBookmarkVisit",
    args: { id: "sz-1", expectedGroupId: "eg-000" },
  });
  assert.ok(rightGroupVisit.ok && rightGroupVisit.result.method === "recordBookmarkVisit");
  assert.equal(rightGroupVisit.result.data.clickCount, 7);

  // 8) Finding #5 guard: clickCount at MAX_SAFE_INTEGER fails atomically with INVALID_COMMAND without mutating doc or revision.
  const maxBm = {
    ...normalB1,
    id: "bm-max-cc",
    sortKey: "a5",
    clickCount: Number.MAX_SAFE_INTEGER,
  };
  assert.ok((await rpc({ method: "createBookmark", args: { bookmark: maxBm } })).ok);
  const revBeforeOverflow = await rpc({ method: "getRevision", args: {} });
  assert.ok(revBeforeOverflow.ok && revBeforeOverflow.result.method === "getRevision");
  const overflowVisit = await rpc({ method: "recordBookmarkVisit", args: { id: "bm-max-cc" } });
  assert.equal(overflowVisit.ok, false);
  if (!overflowVisit.ok) assert.equal(overflowVisit.code, "INVALID_COMMAND");
  const revAfterOverflow = await rpc({ method: "getRevision", args: {} });
  assert.ok(revAfterOverflow.ok && revAfterOverflow.result.method === "getRevision");
  assert.equal(revAfterOverflow.result.data, revBeforeOverflow.result.data, "overflow must roll back revision");
  const snapAfterOverflow = await rpc({ method: "exportKeysetPage", args: {} });
  assert.ok(snapAfterOverflow.ok && snapAfterOverflow.result.method === "exportKeysetPage");
  assert.equal(
    snapAfterOverflow.result.data.snapshot.bookmarks.find((b) => b.id === "bm-max-cc")?.clickCount,
    Number.MAX_SAFE_INTEGER,
  );

  // 9) Finding #11 guard: page 1 1 MiB budget accounts for preferences + JSON wrapper overhead.
  const largeSearchEngines = Array.from({ length: 60 }, (_, i) => ({
    id: `se-${i}`,
    name: `Engine ${i} ${"n".repeat(40)}`,
    template: `https://search-${i}.example.org/search?q=%s&pad=${"p".repeat(1900)}`,
  }));
  const largePrefs = {
    ...defaultPreferences,
    searchEngines: largeSearchEngines,
    defaultSearchEngine: "se-0",
  };
  const paddedKeys = generateNKeysBetween(null, null, 165);
  const paddedBookmarks = Array.from({ length: 165 }, (_, i) => ({
    id: `pad-b-${String(i).padStart(3, "0")}`,
    url: `https://pad.example.org/${i}/${"u".repeat(3900)}`,
    title: `Pad ${i} ${"t".repeat(200)}`,
    summary: "s".repeat(2000),
    iconAsset: null,
    iconBg: null,
    iconScale: 100,
    iconTextMode: "initial" as const,
    groupId: null,
    folderId: null,
    tagIds: [],
    sortKey: paddedKeys[i]!,
    clickCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  }));
  assert.ok(
    (
      await rpc({
        method: "importData",
        args: {
          snapshot: {
            groups: [],
            folders: [],
            tags: [],
            bookmarks: paddedBookmarks,
            themes: [],
            preferences: largePrefs,
          },
        },
      })
    ).ok,
  );
  const capPage1Raw = (await (
    await app.request(
      "http://worker/rpc/v1/execute",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ protocolVersion: 1, command: { method: "exportKeysetPage", args: {} } }),
      },
      env,
    )
  ).json()) as { result: { data: { snapshot: unknown } } };
  const capPage1Bytes = Buffer.byteLength(JSON.stringify(capPage1Raw.result.data.snapshot));
  assert.ok(
    capPage1Bytes <= 1048576,
    `page 1 wire snapshot including preferences must stay <= 1 MiB, got ${capPage1Bytes} bytes`,
  );
  const capPage1 = StorageRpcResponse.parse(capPage1Raw);
  assert.ok(capPage1.ok && capPage1.result.method === "exportKeysetPage");
  assert.ok(capPage1.result.data.nextCursor !== null, "remaining bookmarks must spill to page 2");
  const capPage2 = await rpc({
    method: "exportKeysetPage",
    args: { cursor: capPage1.result.data.nextCursor!, expectedRevision: capPage1.result.data.revision },
  });
  assert.ok(capPage2.ok && capPage2.result.method === "exportKeysetPage");
  assert.equal(capPage2.result.data.nextCursor, null);
  assert.equal(
    capPage1.result.data.snapshot.bookmarks.length + capPage2.result.data.snapshot.bookmarks.length,
    165,
  );
});

test("RPC advertises bookmark-icon-style-v1, preferences-v5 & preferences-v6, omits default fields on disk/wire, and round-trips custom values", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const meta = (await (
    await app.request("http://worker/rpc/v1/meta", { headers }, env)
  ).json()) as { capabilities: string[] };
  assert.ok(meta.capabilities.includes("bookmark-icon-style-v1"));
  assert.ok(meta.capabilities.includes("preferences-v5"));
  assert.ok(meta.capabilities.includes("preferences-v6"));

  const rawCall = async (command: Record<string, unknown>) =>
    (await (
      await app.request(
        "http://worker/rpc/v1/execute",
        { method: "POST", headers, body: JSON.stringify({ protocolVersion: 1, command }) },
        env,
      )
    ).json()) as { ok: boolean; result?: { data: unknown }; code?: string };

  const now = new Date().toISOString();
  const defBm = {
    id: "bm-default-style",
    url: "https://default.example/",
    title: "Default",
    summary: "",
    iconAsset: null,
    iconBg: null,
    iconScale: 100,
    iconTextMode: "initial" as const,
    groupId: null,
    folderId: null,
    tagIds: [],
    sortKey: "a0",
    clickCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const styledBm = {
    ...defBm,
    id: "bm-custom-style",
    url: "https://styled.example/",
    title: "Styled",
    iconBg: "#B56565",
    iconScale: 72,
    sortKey: "a1",
  };
  assert.equal((await rawCall({ method: "createBookmark", args: { bookmark: defBm } })).ok, true);
  assert.equal((await rawCall({ method: "createBookmark", args: { bookmark: styledBm } })).ok, true);
  assert.equal(
    (await rawCall({ method: "setPreferences", args: { preferences: defaultPreferences, expectedVersion: null } })).ok,
    true,
  );

  // On-disk SQLite JSON omits default iconBg/iconScale and textScale: "md" (prevents old API 502)
  const storedDefRow = JSON.parse(
    (sqlite.prepare("SELECT doc FROM bookmarks WHERE id='bm-default-style'").get() as { doc: string }).doc,
  ) as Record<string, unknown>;
  assert.equal("iconBg" in storedDefRow, false);
  assert.equal("iconScale" in storedDefRow, false);
  const storedPrefRow = JSON.parse(
    (sqlite.prepare("SELECT doc FROM user_preferences WHERE id='preferences'").get() as { doc: string }).doc,
  ) as Record<string, unknown>;
  assert.equal("textScale" in storedPrefRow, false);
  assert.equal("dockAutoHide" in storedPrefRow, false);

  // Wire omission verified across readWorkspace, exportPage, exportKeysetPage, listBookmarks, getBookmarksById, getPreferences
  const checkBmPair = (items: Array<Record<string, unknown>>, label: string) => {
    const d = items.find((b) => b.id === "bm-default-style")!;
    const s = items.find((b) => b.id === "bm-custom-style")!;
    assert.equal("iconBg" in d, false, `${label}: default iconBg must be omitted`);
    assert.equal("iconScale" in d, false, `${label}: default iconScale must be omitted`);
    assert.equal(s.iconBg, "#b56565", `${label}: custom iconBg must be normalized & retained`);
    assert.equal(s.iconScale, 72, `${label}: custom iconScale must be retained`);
  };
  const rw = (await rawCall({ method: "readWorkspace", args: {} })).result!.data as {
    snapshot: { bookmarks: Array<Record<string, unknown>>; preferences: Record<string, unknown> };
  };
  checkBmPair(rw.snapshot.bookmarks, "readWorkspace");
  assert.equal("textScale" in rw.snapshot.preferences, false);
  assert.equal("dockAutoHide" in rw.snapshot.preferences, false);

  const ep = (await rawCall({ method: "exportPage", args: { offset: 0 } })).result!.data as {
    snapshot: { bookmarks: Array<Record<string, unknown>>; preferences: Record<string, unknown> };
  };
  checkBmPair(ep.snapshot.bookmarks, "exportPage");
  assert.equal("textScale" in ep.snapshot.preferences, false);
  assert.equal("dockAutoHide" in ep.snapshot.preferences, false);

  const kp = (await rawCall({ method: "exportKeysetPage", args: {} })).result!.data as {
    snapshot: { bookmarks: Array<Record<string, unknown>>; preferences: Record<string, unknown> };
  };
  checkBmPair(kp.snapshot.bookmarks, "exportKeysetPage");
  assert.equal("textScale" in kp.snapshot.preferences, false);
  assert.equal("dockAutoHide" in kp.snapshot.preferences, false);

  const lb = (await rawCall({ method: "listBookmarks", args: {} })).result!.data as {
    items: Array<Record<string, unknown>>;
  };
  checkBmPair(lb.items, "listBookmarks");

  const byId = (await rawCall({ method: "getBookmarksById", args: { ids: ["bm-default-style", "bm-custom-style"] } }))
    .result!.data as Array<Record<string, unknown>>;
  checkBmPair(byId, "getBookmarksById");

  const gp = (await rawCall({ method: "getPreferences", args: {} })).result!.data as Record<string, unknown>;
  assert.equal("textScale" in gp, false);
  assert.equal("dockAutoHide" in gp, false);

  // Non-default textScale ("xl") and dockAutoHide (true) persist and round-trip cleanly
  assert.equal(
    (
      await rawCall({
        method: "setPreferences",
        args: { preferences: { ...defaultPreferences, textScale: "xl", dockAutoHide: true }, expectedVersion: 1 },
      })
    ).ok,
    true,
  );
  const gpXl = (await rawCall({ method: "getPreferences", args: {} })).result!.data as Record<string, unknown>;
  assert.equal(gpXl.textScale, "xl");
  assert.equal(gpXl.dockAutoHide, true);

  // Reverting dockAutoHide back to false omits it on disk and wire again
  assert.equal(
    (
      await rawCall({
        method: "setPreferences",
        args: { preferences: { ...defaultPreferences, textScale: "xl", dockAutoHide: false }, expectedVersion: 2 },
      })
    ).ok,
    true,
  );
  const gpReverted = (await rawCall({ method: "getPreferences", args: {} })).result!.data as Record<string, unknown>;
  assert.equal("dockAutoHide" in gpReverted, false);

  // Reject invalid non-boolean dockAutoHide at RPC validation boundary
  const badAutoHideRes = await app.request(
    "http://worker/rpc/v1/execute",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        command: {
          method: "setPreferences",
          args: { preferences: { ...defaultPreferences, dockAutoHide: "yes" }, expectedVersion: 3 },
        },
      }),
    },
    env,
  );
  assert.equal(badAutoHideRes.status, 400);
});

test("RPC advertises bookmark-icon-style-v2, omits default iconTextMode on disk/wire, and round-trips transparent & double", async (t) => {
  const { env, sqlite } = localBindings();
  t.after(() => sqlite.close());
  const headers = { "X-Difu-Storage-Protocol": "1", Authorization: "Bearer " + env.STORAGE_WORKER_SECRET };
  const meta = (await (
    await app.request("http://worker/rpc/v1/meta", { headers }, env)
  ).json()) as { capabilities: string[] };
  assert.ok(meta.capabilities.includes("bookmark-icon-style-v1"));
  assert.ok(meta.capabilities.includes("bookmark-icon-style-v2"));

  const rawCall = async (command: Record<string, unknown>) =>
    (await (
      await app.request(
        "http://worker/rpc/v1/execute",
        { method: "POST", headers, body: JSON.stringify({ protocolVersion: 1, command }) },
        env,
      )
    ).json()) as { ok: boolean; result?: { data: unknown }; code?: string };

  const now = new Date().toISOString();
  const baseBm = {
    id: "bm-v2-default",
    url: "https://default-v2.example/",
    title: "Default",
    summary: "",
    iconAsset: null,
    iconBg: null,
    iconScale: 100,
    iconTextMode: "initial",
    groupId: null,
    folderId: null,
    tagIds: [],
    sortKey: "a0",
    clickCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const v2Bm = {
    ...baseBm,
    id: "bm-v2-custom",
    url: "https://v2.example/",
    title: "手册",
    iconBg: "transparent",
    iconScale: 70,
    iconTextMode: "double",
    sortKey: "a1",
  };
  assert.equal((await rawCall({ method: "createBookmark", args: { bookmark: baseBm } })).ok, true);
  assert.equal((await rawCall({ method: "createBookmark", args: { bookmark: v2Bm } })).ok, true);

  // On-disk SQLite JSON omits default iconTextMode: "initial", retains transparent + double
  const storedDef = JSON.parse(
    (sqlite.prepare("SELECT doc FROM bookmarks WHERE id='bm-v2-default'").get() as { doc: string }).doc,
  ) as Record<string, unknown>;
  assert.equal("iconTextMode" in storedDef, false);
  const storedV2 = JSON.parse(
    (sqlite.prepare("SELECT doc FROM bookmarks WHERE id='bm-v2-custom'").get() as { doc: string }).doc,
  ) as Record<string, unknown>;
  assert.equal(storedV2.iconBg, "transparent");
  assert.equal(storedV2.iconScale, 70);
  assert.equal(storedV2.iconTextMode, "double");

  // Parameterized wire omission & v2 retention across all 4 read RPCs BEFORE reverting
  const readRpcs: ReadonlyArray<{
    name: string;
    fetchBookmarks: () => Promise<Array<Record<string, unknown>>>;
  }> = [
    {
      name: "readWorkspace",
      fetchBookmarks: async () =>
        ((await rawCall({ method: "readWorkspace", args: {} })).result!.data as {
          snapshot: { bookmarks: Array<Record<string, unknown>> };
        }).snapshot.bookmarks,
    },
    {
      name: "exportPage",
      fetchBookmarks: async () =>
        ((await rawCall({ method: "exportPage", args: { offset: 0 } })).result!.data as {
          snapshot: { bookmarks: Array<Record<string, unknown>> };
        }).snapshot.bookmarks,
    },
    {
      name: "exportKeysetPage",
      fetchBookmarks: async () =>
        ((await rawCall({ method: "exportKeysetPage", args: {} })).result!.data as {
          snapshot: { bookmarks: Array<Record<string, unknown>> };
        }).snapshot.bookmarks,
    },
    {
      name: "listBookmarks",
      fetchBookmarks: async () =>
        ((await rawCall({ method: "listBookmarks", args: {} })).result!.data as {
          items: Array<Record<string, unknown>>;
        }).items,
    },
    {
      name: "getBookmarksById",
      fetchBookmarks: async () =>
        (await rawCall({ method: "getBookmarksById", args: { ids: ["bm-v2-default", "bm-v2-custom"] } })).result!
          .data as Array<Record<string, unknown>>,
    },
  ];
  for (const rpc of readRpcs) {
    const rows = await rpc.fetchBookmarks();
    const defRow = rows.find((b) => b.id === "bm-v2-default");
    const v2Row = rows.find((b) => b.id === "bm-v2-custom");
    assert.ok(defRow, `${rpc.name} must return bm-v2-default`);
    assert.ok(v2Row, `${rpc.name} must return bm-v2-custom`);
    assert.equal("iconTextMode" in defRow, false, `${rpc.name} must omit default iconTextMode`);
    assert.equal(v2Row.iconBg, "transparent", `${rpc.name} must retain iconBg: transparent`);
    assert.equal(v2Row.iconScale, 70, `${rpc.name} must retain iconScale: 70`);
    assert.equal(v2Row.iconTextMode, "double", `${rpc.name} must retain iconTextMode: double`);
  }

  // Reverting v2 bookmark back to initial omits iconTextMode again
  assert.equal(
    (
      await rawCall({
        method: "updateBookmark",
        args: {
          bookmark: { ...v2Bm, iconBg: null, iconScale: 100, iconTextMode: "initial" },
          expectedVersion: 1,
        },
      })
    ).ok,
    true,
  );
  const reverted = (
    (await rawCall({ method: "getBookmarksById", args: { ids: ["bm-v2-custom"] } })).result!.data as Array<
      Record<string, unknown>
    >
  )[0]!;
  assert.equal("iconBg" in reverted, false);
  assert.equal("iconScale" in reverted, false);
  assert.equal("iconTextMode" in reverted, false);

  // Invalid iconTextMode rejected at RPC boundary
  const badModeRes = await app.request(
    "http://worker/rpc/v1/execute",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        command: {
          method: "createBookmark",
          args: { bookmark: { ...baseBm, id: "bm-bad-mode", sortKey: "a2", iconTextMode: "triple" } },
        },
      }),
    },
    env,
  );
  assert.equal(badModeRes.status, 400);
});
