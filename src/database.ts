import {
  builtInThemes,
  serializeBatchOperationsForReceipt,
  WorkspaceDraft,
  WorkspaceError,
  type WorkspaceData,
  type StorageRpcRequest,
  type Bookmark,
  type ExportKeysetCursor,
} from "./core/index.js";

export interface Statement {
  bind(...values: (string | number | null)[]): Statement;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface Database {
  prepare(sql: string): Statement;
  batch<T>(statements: Statement[]): Promise<{ results: T[] }[]>;
}
export interface Bindings {
  DB: Database;
  ASSETS: {
    put(key: string, bytes: ArrayBuffer, options?: { sha256?: string }): Promise<unknown>;
    head?(
      key: string,
    ): Promise<{ size: number; checksums?: { sha256?: ArrayBuffer | Uint8Array | string } } | null>;
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
    delete(key: string): Promise<void>;
  };
  STORAGE_WORKER_SECRET: string;
}
const generated = (name: string, path: string, type = "TEXT") =>
  name + " " + type + " GENERATED ALWAYS AS (json_extract(doc,'$." + path + "')) STORED";
const version = generated("version", "version", "INTEGER"),
  sort = generated("sort_key", "sortKey") + " COLLATE BINARY";
const group = generated("group_id", "groupId"),
  folder = generated("folder_id", "folderId");
const tables = {
  groups: [version, sort],
  folders: [version, sort, group, "UNIQUE(group_id,id)", "FOREIGN KEY(group_id) REFERENCES groups(id)"],
  tags: [version, generated("name", "name") + " UNIQUE"],
  bookmarks: [
    version,
    sort,
    group,
    folder,
    generated("icon_asset", "iconAsset"),
    "CHECK (folder_id IS NULL OR group_id IS NOT NULL)",
    "FOREIGN KEY(group_id) REFERENCES groups(id)",
    "FOREIGN KEY(group_id,folder_id) REFERENCES folders(group_id,id)",
    "FOREIGN KEY(icon_asset) REFERENCES assets(id)",
  ],
  themes: [
    version,
    generated("background_asset", "tokens.background.value.assetId"),
    "FOREIGN KEY(background_asset) REFERENCES assets(id)",
  ],
  user_preferences: [version],
};
const initialized = new WeakMap<Database, Promise<unknown>>();
export async function ensureSchema(db: Database) {
  let setup = initialized.get(db);
  if (!setup) {
    const sql = [
      "CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, revision INTEGER CHECK(revision >= 0) NOT NULL)",
      "INSERT OR IGNORE INTO schema_meta VALUES(1,1,0)",
      "CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, object_key TEXT NOT NULL, sha256 TEXT NOT NULL, content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL)",
      ...Object.entries(tables).map(
        ([table, cols]) =>
          "CREATE TABLE IF NOT EXISTS " +
          table +
          " (id TEXT PRIMARY KEY, doc TEXT NOT NULL, " +
          cols.join(",") +
          ")",
      ),
      "CREATE TABLE IF NOT EXISTS bookmark_tags (bookmark_id TEXT REFERENCES bookmarks(id) ON DELETE CASCADE,tag_id TEXT REFERENCES tags(id),PRIMARY KEY(bookmark_id,tag_id))",
      "CREATE TABLE IF NOT EXISTS preference_assets (asset_id TEXT PRIMARY KEY NOT NULL REFERENCES assets(id))",
      "CREATE TABLE IF NOT EXISTS batch_receipts (id TEXT PRIMARY KEY, digest TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS group_position ON groups(sort_key,id)",
      "CREATE INDEX IF NOT EXISTS folder_position ON folders(sort_key,id)",
      "CREATE INDEX IF NOT EXISTS tag_name_id ON tags(name,id)",
      "CREATE INDEX IF NOT EXISTS bookmark_position ON bookmarks(sort_key,id)",
      "CREATE INDEX IF NOT EXISTS tag_bookmarks ON bookmark_tags(tag_id,bookmark_id)",
    ];
    setup = db.batch(sql.map((s) => db.prepare(s))).catch((e) => {
      initialized.delete(db);
      throw e;
    });
    initialized.set(db, setup);
  }
  await setup;
}
type Table = keyof typeof tables;
const order: Record<Table, string> = {
  groups: "sort_key,id",
  folders: "sort_key,id",
  bookmarks: "sort_key,id",
  tags: "name,id",
  themes: "id",
  user_preferences: "id",
};
const select = (table: Table) => "SELECT doc FROM " + table + " ORDER BY " + order[table];
function serializePreferencesDoc(prefs: NonNullable<WorkspaceData["preferences"]>): string {
  const omitDock = prefs.dockLabelStyle === "pill" || prefs.dockLabelStyle === undefined;
  const omitDockAutoHide = prefs.dockAutoHide === false || prefs.dockAutoHide === undefined;
  const omitCustomWallpapers =
    prefs.customWallpapers === undefined ||
    (Array.isArray(prefs.customWallpapers) && prefs.customWallpapers.length === 0);
  const omitTextScale = prefs.textScale === "md" || prefs.textScale === undefined;
  if (!omitDock && !omitDockAutoHide && !omitCustomWallpapers && !omitTextScale) return JSON.stringify(prefs);
  const legacy: Record<string, unknown> = { ...prefs };
  if (omitDock) delete legacy.dockLabelStyle;
  if (omitDockAutoHide) delete legacy.dockAutoHide;
  if (omitCustomWallpapers) delete legacy.customWallpapers;
  if (omitTextScale) delete legacy.textScale;
  return JSON.stringify(legacy);
}

function formatPreferencesForWire(raw: string): NonNullable<WorkspaceData["preferences"]> {
  const parsed = JSON.parse(raw) as NonNullable<WorkspaceData["preferences"]> & {
    dockLabelStyle?: string;
    dockAutoHide?: boolean;
    customWallpapers?: unknown[];
    textScale?: string;
  };
  const omitDock = parsed.dockLabelStyle === "pill";
  const omitDockAutoHide = parsed.dockAutoHide === false;
  const omitCustomWallpapers = Array.isArray(parsed.customWallpapers) && parsed.customWallpapers.length === 0;
  const omitTextScale = parsed.textScale === "md";
  if (!omitDock && !omitDockAutoHide && !omitCustomWallpapers && !omitTextScale) return parsed;
  const legacy: Record<string, unknown> = { ...parsed };
  if (omitDock) delete legacy.dockLabelStyle;
  if (omitDockAutoHide) delete legacy.dockAutoHide;
  if (omitCustomWallpapers) delete legacy.customWallpapers;
  if (omitTextScale) delete legacy.textScale;
  return legacy as NonNullable<WorkspaceData["preferences"]>;
}

function serializeBookmarkDoc(
  bookmark: Bookmark & { iconBg?: string | null; iconScale?: number; iconTextMode?: string },
): string {
  const omitBg = bookmark.iconBg === null || bookmark.iconBg === undefined;
  const omitScale = bookmark.iconScale === 100 || bookmark.iconScale === undefined;
  const omitTextMode = bookmark.iconTextMode === "initial" || bookmark.iconTextMode === undefined;
  if (!omitBg && !omitScale && !omitTextMode) return JSON.stringify(bookmark);
  const legacy: Record<string, unknown> = { ...bookmark };
  if (omitBg) delete legacy.iconBg;
  if (omitScale) delete legacy.iconScale;
  if (omitTextMode) delete legacy.iconTextMode;
  return JSON.stringify(legacy);
}

function formatBookmarkForWire(raw: string): Bookmark {
  const parsed = JSON.parse(raw) as Bookmark & {
    iconBg?: string | null;
    iconScale?: number;
    iconTextMode?: string;
  };
  const omitBg = parsed.iconBg === null;
  const omitScale = parsed.iconScale === 100;
  const omitTextMode = parsed.iconTextMode === "initial";
  if (!omitBg && !omitScale && !omitTextMode) return parsed;
  const legacy: Record<string, unknown> = { ...parsed };
  if (omitBg) delete legacy.iconBg;
  if (omitScale) delete legacy.iconScale;
  if (omitTextMode) delete legacy.iconTextMode;
  return legacy as Bookmark;
}

export async function readWorkspace(db: Database) {
  const tables = ["groups", "folders", "bookmarks", "tags", "themes", "user_preferences"] as const;
  const [groups, folders, bookmarks, tags, themes, prefs, meta] = await db.batch<{ doc: string }>([
    ...tables.map((t) => db.prepare(select(t))),
    db.prepare("SELECT revision AS doc FROM schema_meta WHERE id=1"),
  ]);
  function rows<T>(result: { results: { doc: string }[] } | undefined): T[] {
    return result!.results.map((r) => JSON.parse(r.doc));
  }
  const rawPrefs = prefs!.results[0]?.doc;
  const snapshot: WorkspaceData = {
    groups: rows(groups),
    folders: rows(folders),
    bookmarks: bookmarks!.results.map((r) => formatBookmarkForWire(r.doc)),
    tags: rows(tags),
    themes: rows(themes),
    preferences: rawPrefs ? formatPreferencesForWire(rawPrefs) : null,
  };
  return { snapshot, revision: Number(meta!.results[0]!.doc) };
}

const empty = (): WorkspaceData => ({
  groups: [],
  folders: [],
  tags: [],
  bookmarks: [],
  themes: [],
  preferences: null,
});
function documents(data: WorkspaceData, table: Table): Map<string, string> {
  if (table === "themes") return new Map(data.themes.map((t) => [t.tokens.meta.id, JSON.stringify(t)]));
  if (table === "user_preferences")
    return new Map(data.preferences ? [["preferences", serializePreferencesDoc(data.preferences)]] : []);
  if (table === "bookmarks") return new Map(data.bookmarks.map((r) => [r.id, serializeBookmarkDoc(r)]));
  return new Map(data[table].map((r) => [r.id, JSON.stringify(r)]));
}
async function persist(
  db: Database,
  revision: number,
  before: WorkspaceData,
  after: WorkspaceData,
  extra: Statement[] = [],
  resetReceipts = false,
) {
  const statements = [
    db.prepare("PRAGMA defer_foreign_keys=ON"),
    db
      .prepare("UPDATE schema_meta SET revision=CASE WHEN revision=? THEN revision+1 ELSE -1 END WHERE id=1")
      .bind(revision),
  ];
  if (resetReceipts) {
    for (const table of [
      "bookmark_tags",
      "preference_assets",
      "bookmarks",
      "folders",
      "groups",
      "tags",
      "themes",
      "user_preferences",
      "batch_receipts",
    ])
      statements.push(db.prepare("DELETE FROM " + table));
  }
  for (const table of Object.keys(tables) as Table[]) {
    const old = documents(before, table),
      next = documents(after, table);
    // Bind arrays through json_each so that a 200-bookmark migration chunk takes
    // a handful of D1 queries, including the many-to-many links.
    const changed = [...next].filter(([id, doc]) => old.get(id) !== doc);
    const removed = [...old.keys()].filter(
      (id) => !next.has(id) || (table === "tags" && old.get(id) !== next.get(id)),
    );
    if (removed.length) {
      if (table === "user_preferences") {
        statements.push(db.prepare("DELETE FROM preference_assets"));
      }
      statements.push(
        db
          .prepare("DELETE FROM " + table + " WHERE id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(removed)),
      );
    }
    for (let i = 0; i < changed.length; i += 100) {
      const batch = changed.slice(i, i + 100);
      const rows = JSON.stringify(batch);
      statements.push(
        db
          .prepare(
            "INSERT INTO " +
              table +
              "(id,doc) SELECT value->>0,value->>1 FROM json_each(?) WHERE true ON CONFLICT(id) DO UPDATE SET doc=excluded.doc",
          )
          .bind(rows),
      );
      if (table === "bookmarks") {
        statements.push(
          db
            .prepare("DELETE FROM bookmark_tags WHERE bookmark_id IN (SELECT value->>0 FROM json_each(?))")
            .bind(rows),
          db
            .prepare(
              "INSERT INTO bookmark_tags SELECT row.value->>0,tag.value FROM json_each(?) row,json_each(row.value->>1,'$.tagIds') tag",
            )
            .bind(rows),
        );
      }
      if (table === "themes") {
        const refs = batch.flatMap(([, doc]) => {
          const theme = JSON.parse(doc).tokens;
          if (builtInThemes.some((t) => t.theme.meta.id === theme.meta.id))
            throw new WorkspaceError("INVALID_COMMAND");
          return theme.background.type === "image" ? [theme.background.value.assetId] : [];
        });
        if (refs.length) {
          const n = await db
            .prepare(
              "SELECT count(*) AS n FROM assets WHERE id IN (SELECT value FROM json_each(?)) AND content_type IN ('image/png','image/webp','image/jpeg')",
            )
            .bind(JSON.stringify(refs))
            .first<{ n: number }>();
          if (n?.n !== new Set(refs).size) throw new WorkspaceError("INVALID_COMMAND");
        }
      }
      if (table === "user_preferences") {
        const refs = new Set<string>();
        for (const [, doc] of batch) {
          const parsed = JSON.parse(doc) as {
            wallpaper?: { kind?: string; assetId?: unknown };
            customWallpapers?: Array<{ kind?: string; assetId?: unknown }>;
          };
          if (parsed.wallpaper?.kind === "asset" && typeof parsed.wallpaper.assetId === "string") {
            refs.add(parsed.wallpaper.assetId);
          }
          if (Array.isArray(parsed.customWallpapers)) {
            for (const cw of parsed.customWallpapers) {
              if (cw?.kind === "asset" && typeof cw.assetId === "string") refs.add(cw.assetId);
            }
          }
        }
        statements.push(db.prepare("DELETE FROM preference_assets"));
        if (refs.size > 0) {
          // Enforce asset existence, wallpaper MIME allowlist, and FK protection atomically inside db.batch().
          statements.push(
            db
              .prepare(
                "INSERT INTO preference_assets(asset_id) SELECT CASE WHEN EXISTS (SELECT 1 FROM assets WHERE id=value AND content_type IN ('image/png','image/webp','image/jpeg','image/svg+xml')) THEN value ELSE NULL END FROM json_each(?)",
              )
              .bind(JSON.stringify([...refs])),
          );
        }
      }
    }
  }
  try {
    await db.batch([...statements, ...extra]);
  } catch (e) {
    if (/revision >= 0|UNIQUE constraint/i.test(String(e))) throw new WorkspaceError("VERSION_CONFLICT");
    if (/constraint/i.test(String(e))) throw new WorkspaceError("INVALID_COMMAND");
    throw e;
  }
}
type Command = StorageRpcRequest["command"];
async function listBookmarks(db: Database, q: Extract<Command, { method: "listBookmarks" }>["args"]) {
  const clauses: string[] = [],
    params: (number | string)[] = [];
  for (const [key, val] of [
    ["group_id", q.groupId],
    ["folder_id", q.folderId],
  ] as const)
    if (val) {
      clauses.push(key + "=?");
      params.push(val);
    }
  if (q.inNav !== undefined) clauses.push("group_id IS " + (q.inNav ? "NOT " : "") + "NULL");
  if (q.hasSummary !== undefined)
    clauses.push("length(trim(json_extract(doc,'$.summary'))) " + (q.hasSummary ? ">" : "=") + " 0");
  if (q.tagId) {
    clauses.push("id IN (SELECT bookmark_id FROM bookmark_tags WHERE tag_id=?)");
    params.push(q.tagId);
  }
  if (q.q?.trim()) {
    const term = q.q.trim().toLowerCase();
    clauses.push(
      "(instr(lower(json_extract(doc,'$.title')||' '||json_extract(doc,'$.url')||' '||json_extract(doc,'$.summary')),?)>0 OR id IN (SELECT bookmark_id FROM bookmark_tags JOIN tags ON tags.id=tag_id WHERE instr(lower(tags.name),?)>0))",
    );
    params.push(term, term);
  }
  const sort = {
    position: "sort_key",
    title: "json_extract(doc,'$.title')",
    visits: "json_extract(doc,'$.clickCount') DESC",
    newest: "json_extract(doc,'$.createdAt') DESC",
    oldest: "json_extract(doc,'$.createdAt')",
  }[q.sort ?? "position"];
  const offset = Number(q.cursor ?? 0),
    limit = q.limit ?? 100;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new WorkspaceError("INVALID_COMMAND");
  const { results } = await db
    .prepare(
      "SELECT doc FROM bookmarks" +
        (clauses.length ? " WHERE " + clauses.join(" AND ") : "") +
        " ORDER BY " +
        sort +
        ",id LIMIT ? OFFSET ?",
    )
    .bind(...params, limit + 1, offset)
    .all<{ doc: string }>();
  return {
    items: results.slice(0, limit).map((r) => formatBookmarkForWire(r.doc)),
    nextCursor: results.length > limit ? String(offset + limit) : null,
  };
}
export async function sha256(data: ArrayBuffer | string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    typeof data === "string" ? new TextEncoder().encode(data) : data,
  );
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
// The first page covers a small workspace in a single round trip. Oversized rows
// travel alone; the aggregate never materializes the full library in the isolate.
async function exportPage(db: Database, args: Extract<Command, { method: "exportPage" }>["args"]) {
  // D1 accepts five terms in a compound SELECT. The singleton preferences row
  // shares the revision query and does not consume a collection cursor position.
  const collections = ["groups", "folders", "tags", "bookmarks", "themes"] as const;
  const union = collections
    .map((table, i) => {
      const key = order[table].split(",")[0]!;
      return "SELECT " + i + " AS seq,'" + table + "' AS kind," + key + " AS sort_value,id,doc FROM " + table;
    })
    .join(" UNION ALL ");
  const rows =
    "WITH page AS (SELECT * FROM (" +
    union +
    ") ORDER BY seq,sort_value,id LIMIT 201 OFFSET ?), " +
    "sized AS (SELECT *,row_number() OVER w AS n,sum(length(CAST(doc AS BLOB))) OVER w AS bytes FROM page WINDOW w AS (ORDER BY seq,sort_value,id)) " +
    "SELECT kind,CASE WHEN n=1 OR (n<=200 AND bytes<=1048576) THEN doc END AS doc FROM sized ORDER BY n";
  const [meta, records] = await db.batch<{
    revision: number;
    kind: (typeof collections)[number];
    doc: string | null;
  }>([
    db.prepare(
      "SELECT revision,(SELECT doc FROM user_preferences LIMIT 1) AS doc FROM schema_meta WHERE id=1",
    ),
    db.prepare(rows).bind(args.offset),
  ]);
  const revision = meta!.results[0]!.revision;
  if (args.expectedRevision !== undefined && revision !== args.expectedRevision)
    throw new WorkspaceError("VERSION_CONFLICT");
  const data = empty();
  const prefs = meta!.results[0]!.doc;
  if (args.offset === 0 && prefs) data.preferences = formatPreferencesForWire(prefs);
  let count = 0;
  for (const r of records!.results) {
    if (r.doc === null) break;
    if (r.kind === "bookmarks") data.bookmarks.push(formatBookmarkForWire(r.doc));
    else data[r.kind].push(JSON.parse(r.doc));
    count++;
  }
  return {
    snapshot: data,
    revision,
    nextOffset: records!.results.length > count ? args.offset + count : null,
  };
}
const KEYSET_COLLECTIONS = ["groups", "folders", "tags", "bookmarks", "themes"] as const;
type KeysetCollection = (typeof KEYSET_COLLECTIONS)[number];
const KEYSET_PAGE_LIMIT = 200;
const KEYSET_MAX_PAGE_BYTES = 1048576;
const SNAPSHOT_BASE_OVERHEAD_BYTES = new TextEncoder().encode(JSON.stringify(empty())).byteLength;
const MAX_SAFE_CLICK_COUNT = Number.MAX_SAFE_INTEGER;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function buildKeysetQuery(
  db: Database,
  table: KeysetCollection,
  cursor: ExportKeysetCursor | undefined,
  count: number,
  remaining: number,
  totalBytes: number,
): Statement {
  const keyCol = table === "tags" ? "name" : table === "themes" ? "id" : "sort_key";
  const orderBy = table === "themes" ? "id" : `${keyCol},id`;
  const where =
    cursor && cursor.collection === table
      ? table === "themes"
        ? " WHERE id>?"
        : ` WHERE (${keyCol},id)>(?,?)`
      : "";
  const sql =
    `WITH page AS (SELECT ${keyCol} AS sort_value,id,doc,length(CAST(doc AS BLOB)) AS byte_len FROM ${table}${where} ORDER BY ${orderBy} LIMIT ?), ` +
    `sized AS (SELECT sort_value,id,doc,byte_len,row_number() OVER w AS n,sum(byte_len+1) OVER w AS cum_bytes FROM page WINDOW w AS (ORDER BY sort_value,id)) ` +
    `SELECT sort_value,id,byte_len,CASE WHEN (?=0 AND n=1) OR (n<=? AND ?+cum_bytes<=${KEYSET_MAX_PAGE_BYTES}) THEN doc END AS doc FROM sized ORDER BY n`;
  const whereParams: (string | number)[] =
    cursor && cursor.collection === table
      ? table === "themes"
        ? [cursor.id]
        : [cursor.key, cursor.id]
      : [];
  return db.prepare(sql).bind(...whereParams, remaining + 1, count, remaining, totalBytes);
}

async function exportKeysetPage(
  db: Database,
  args: Extract<Command, { method: "exportKeysetPage" }>["args"],
): Promise<{ revision: number; snapshot: WorkspaceData; nextCursor: ExportKeysetCursor | null }> {
  const startIndex = args.cursor ? KEYSET_COLLECTIONS.indexOf(args.cursor.collection) : 0;
  const data = empty();
  let revision: number | null = null;
  let count = 0;
  let totalBytes = SNAPSHOT_BASE_OVERHEAD_BYTES;
  let lastCursor: ExportKeysetCursor | null = null;
  let hasMore = false;

  for (let i = startIndex; i < KEYSET_COLLECTIONS.length; i++) {
    const table = KEYSET_COLLECTIONS[i]!;
    const remaining = KEYSET_PAGE_LIMIT - count;
    const isFirstBatch: boolean = revision === null;

    if (remaining <= 0 || (count > 0 && totalBytes >= KEYSET_MAX_PAGE_BYTES)) {
      const rest = KEYSET_COLLECTIONS.slice(i);
      const probeResults = await db.batch<{ revision?: number; has_row?: number }>([
        db.prepare("SELECT revision FROM schema_meta WHERE id=1"),
        ...rest.map((col) => db.prepare("SELECT 1 AS has_row FROM " + col + " LIMIT 1")),
      ]);
      const probeRev = probeResults[0]!.results[0]!.revision!;
      if (probeRev !== revision) throw new WorkspaceError("VERSION_CONFLICT");
      if (probeResults.slice(1).some((res) => res.results.length > 0)) {
        hasMore = true;
      }
      break;
    }

    const metaStmt: Statement =
      isFirstBatch && !args.cursor
        ? db.prepare("SELECT revision,(SELECT doc FROM user_preferences LIMIT 1) AS doc FROM schema_meta WHERE id=1")
        : db.prepare("SELECT revision FROM schema_meta WHERE id=1");
    const dataStmt: Statement = buildKeysetQuery(
      db,
      table,
      i === startIndex ? args.cursor : undefined,
      count,
      remaining,
      totalBytes,
    );
    const [metaRes, rowsRes] = await db.batch<{
      revision?: number;
      doc: string | null;
      sort_value?: string;
      id?: string;
      byte_len?: number;
    }>([metaStmt, dataStmt]);

    const batchRev: number = metaRes!.results[0]!.revision!;
    if (isFirstBatch) {
      if (args.expectedRevision !== undefined && batchRev !== args.expectedRevision) {
        throw new WorkspaceError("VERSION_CONFLICT");
      }
      revision = batchRev;
      if (!args.cursor && metaRes!.results[0]!.doc) {
        data.preferences = formatPreferencesForWire(metaRes!.results[0]!.doc);
        // Replace the 4-byte "null" placeholder in SNAPSHOT_BASE_OVERHEAD_BYTES with actual wire preferences bytes.
        totalBytes += utf8ByteLength(JSON.stringify(data.preferences)) - 4;
      }
    } else if (batchRev !== revision) {
      throw new WorkspaceError("VERSION_CONFLICT");
    }

    for (const r of rowsRes!.results) {
      if (r.doc === null) {
        hasMore = true;
        break;
      }
      const rowBytes = Number(r.byte_len ?? 0) + (data[table].length > 0 ? 1 : 0);
      if (count > 0 && totalBytes + rowBytes > KEYSET_MAX_PAGE_BYTES) {
        hasMore = true;
        break;
      }
      if (table === "bookmarks") data.bookmarks.push(formatBookmarkForWire(r.doc));
      else data[table].push(JSON.parse(r.doc));
      count++;
      totalBytes += rowBytes;
      lastCursor = { collection: table, key: r.sort_value!, id: r.id! };
    }
    if (hasMore) break;
  }

  return {
    revision: revision!,
    snapshot: data,
    nextCursor: hasMore ? lastCursor : null,
  };
}

async function recordBookmarkVisit(
  db: Database,
  id: string,
  expectedGroupId?: string,
): Promise<{ clickCount: number }> {
  const whereClause = expectedGroupId !== undefined ? "id = ? AND group_id = ?" : "id = ?";
  const whereParams = expectedGroupId !== undefined ? [id, expectedGroupId] : [id];
  try {
    const [updated] = await db.batch<{ clickCount: number }>([
      db
        .prepare(
          `UPDATE bookmarks SET doc = json_set(doc, '$.clickCount', COALESCE(json_extract(doc, '$.clickCount'), 0) + 1) WHERE ${whereClause} AND COALESCE(json_extract(doc, '$.clickCount'), 0) >= 0 AND COALESCE(json_extract(doc, '$.clickCount'), 0) < ${MAX_SAFE_CLICK_COUNT} RETURNING CAST(json_extract(doc, '$.clickCount') AS INTEGER) AS clickCount`,
        )
        .bind(...whereParams),
      db.prepare("UPDATE schema_meta SET revision = CASE WHEN changes() = 1 THEN revision + 1 ELSE -1 END WHERE id = 1"),
    ]);
    const row = updated?.results[0];
    if (!row || !Number.isSafeInteger(row.clickCount) || row.clickCount < 0) {
      throw new WorkspaceError("NOT_FOUND");
    }
    return { clickCount: row.clickCount };
  } catch (e) {
    if (e instanceof WorkspaceError) throw e;
    if (/revision >= 0/i.test(String(e))) {
      const existing = await db
        .prepare(`SELECT 1 AS hit FROM bookmarks WHERE ${whereClause}`)
        .bind(...whereParams)
        .first<{ hit: number }>();
      if (existing) throw new WorkspaceError("INVALID_COMMAND");
      throw new WorkspaceError("NOT_FOUND");
    }
    throw e;
  }
}

export async function execute(db: Database, c: Command) {
  switch (c.method) {
    case "exportPage":
      return exportPage(db, c.args);
    case "exportKeysetPage":
      return exportKeysetPage(db, c.args);
    case "recordBookmarkVisit":
      return recordBookmarkVisit(db, c.args.id, c.args.expectedGroupId);
    case "getRevision":
      return (await db.prepare("SELECT revision FROM schema_meta WHERE id=1").first<{ revision: number }>())!
        .revision;
    case "getBatchReceipt":
      return (
        (
          await db
            .prepare("SELECT digest FROM batch_receipts WHERE id=?")
            .bind(c.args.key)
            .first<{ digest: string }>()
        )?.digest ?? null
      );
    case "getBookmarksById":
      return (
        await db
          .prepare("SELECT doc FROM bookmarks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id")
          .bind(JSON.stringify(c.args.ids))
          .all<{ doc: string }>()
      ).results.map((r) => formatBookmarkForWire(r.doc));
    case "listBookmarks":
      return listBookmarks(db, c.args);
    case "listGroups":
    case "listFolders":
    case "listTags":
    case "listThemes":
    case "getPreferences": {
      const table = (
        {
          listGroups: "groups",
          listFolders: "folders",
          listTags: "tags",
          listThemes: "themes",
          getPreferences: "user_preferences",
        } as const
      )[c.method];
      const stmt =
        c.method === "listFolders" && c.args.groupId
          ? db.prepare("SELECT doc FROM folders WHERE group_id=? ORDER BY sort_key,id").bind(c.args.groupId)
          : db.prepare(select(table));
      const rawRows = (await stmt.all<{ doc: string }>()).results;
      if (c.method === "getPreferences") {
        return rawRows[0] ? formatPreferencesForWire(rawRows[0].doc) : null;
      }
      return rawRows.map((r) => JSON.parse(r.doc));
    }
  }
  const committed = { committed: true };
  if (c.method === "importData") {
    const incoming = c.args.snapshot;
    const revision =
      c.args.expectedRevision ??
      (await db.prepare("SELECT revision FROM schema_meta WHERE id=1").first<{ revision: number }>())!
        .revision;
    for (const rows of [incoming.groups, incoming.folders, incoming.bookmarks, incoming.tags]) {
      if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new WorkspaceError("INVALID_COMMAND");
    }
    if (new Set(incoming.themes.map((t) => t.tokens.meta.id)).size !== incoming.themes.length)
      throw new WorkspaceError("INVALID_COMMAND");
    if (c.args.append) {
      if (
        incoming.groups.length ||
        incoming.tags.length ||
        incoming.folders.length ||
        incoming.themes.length ||
        incoming.preferences
      )
        throw new WorkspaceError("INVALID_COMMAND");
      const overlap = await db
        .prepare("SELECT id FROM bookmarks WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1")
        .bind(JSON.stringify(incoming.bookmarks.map((b) => b.id)))
        .first();
      if (overlap) throw new WorkspaceError("VERSION_CONFLICT");
    }
    await persist(db, revision, empty(), incoming, [], !c.args.append);
    return committed;
  }
  const { snapshot, revision } = await readWorkspace(db);
  if (c.method === "exportSnapshot") return snapshot;
  if (c.method === "readWorkspace") return { snapshot, revision };
  if (c.method === "commitChanges" && revision !== c.args.expectedRevision)
    throw new WorkspaceError("VERSION_CONFLICT");
  const draft = new WorkspaceDraft(
    structuredClone(snapshot),
    c.method === "commitChanges" ? c.args.timestamp : undefined,
  );
  const extra: Statement[] = [];
  if (c.method === "commitChanges" && c.args.receipt)
    extra.push(
      db.prepare("INSERT INTO batch_receipts VALUES(?,?)").bind(c.args.receipt.key, c.args.receipt.digest),
    );
  if (c.method === "applyBatchPlan") {
    const hash = await sha256(serializeBatchOperationsForReceipt(c.args.operations)),
      key = c.args.idempotencyKey;
    const old = await db
      .prepare("SELECT digest FROM batch_receipts WHERE id=?")
      .bind(key)
      .first<{ digest: string }>();
    if (old) {
      if (old.digest !== hash) throw new WorkspaceError("VERSION_CONFLICT");
      return committed;
    }
    for (const op of c.args.operations) draft.apply(op);
    extra.push(db.prepare("INSERT INTO batch_receipts VALUES(?,?)").bind(key, hash));
  } else if (c.method === "commitChanges") for (const op of c.args.changes) draft.apply(op);
  else draft.apply(c);
  try {
    await persist(db, revision, snapshot, draft.data, extra);
  } catch (e) {
    if (c.method !== "applyBatchPlan" || !(e instanceof WorkspaceError) || e.code !== "VERSION_CONFLICT")
      throw e;
    const receipt = await db
      .prepare("SELECT digest FROM batch_receipts WHERE id=?")
      .bind(c.args.idempotencyKey)
      .first<{ digest: string }>();
    if (receipt?.digest !== (await sha256(serializeBatchOperationsForReceipt(c.args.operations)))) throw e;
  }
  return committed;
}
