import assert from "node:assert/strict";
import test from "node:test";
import {
  builtInThemes,
  defaultPreferences,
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
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get()!.n, 10);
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
  assert.equal((await put(hash, "image/png")).status, 200);
  assert.equal((await req("assets/pic")).status, 200);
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
