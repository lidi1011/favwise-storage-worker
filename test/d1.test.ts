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
});
