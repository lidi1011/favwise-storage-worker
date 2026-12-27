import { z } from "zod";
import { Bookmark, Folder, Group, Id, IsoTimestamp, SortKey, Tag, UserPreferences, Version } from "./domain.js";
import { ThemeSchemaV1 } from "./theme.js";

export const protocolVersion = 1;
export const StorageMeta = z.strictObject({
  protocolVersion: z.literal(protocolVersion), schemaVersion: Version, capabilities: z.array(z.string()),
  storageStats: z.record(z.string(), z.int().nonnegative()),
});
const storedTheme = z.strictObject({ tokens: ThemeSchemaV1, version: Version });
export const Snapshot = z.strictObject({
  groups: z.array(Group), folders: z.array(Folder), bookmarks: z.array(Bookmark), tags: z.array(Tag),
  themes: z.array(storedTheme), preferences: UserPreferences.nullable(),
});
const page = { cursor: z.string().optional(), limit: z.int().min(1).max(500).optional() };
const removal = z.strictObject({ id: Id, expectedVersion: Version });
const empty = z.strictObject({});
function command<const M extends string, A extends z.ZodType>(method: M, args: A) {
  return z.strictObject({ method: z.literal(method), args });
}
export const BookmarkSort = z.preprocess(
  (v) => (v === "location" ? "position" : v),
  z.enum(["position", "newest", "oldest", "title", "visits"]),
);
export const bookmarkQuery = z.strictObject({
  groupId: Id.optional().describe("Filter to this navigation group"),
  folderId: Id.optional().describe("Filter to this folder"),
  tagId: Id.optional().describe("Filter by tag ID"),
  q: z.string().optional().describe("Text to match in titles, URLs, summaries or tags"),
  inNav: z.boolean().optional().describe("True for navigation bookmarks, false for the archive"),
  hasSummary: z.boolean().optional().describe("Filter by presence of a nonempty summary"),
  sort: BookmarkSort.optional().describe("Sort order: position (alias: location), newest, oldest, title, or visits"),
  cursor: page.cursor.describe("nextCursor from the previous page"),
  limit: page.limit.describe("Maximum results per page (default 100)"),
});
export const moveBookmark = z.strictObject({
  id: Id, expectedVersion: Version, groupId: Id.describe("Destination group"),
  folderId: Id.nullable().describe("Destination folder or null for the top level of the group"),
  sortKey: SortKey.describe("Fractional indexing key for the destination position"),
  stackWith: z.strictObject({ bookmarkId: Id, expectedVersion: Version, newFolder: Folder })
    .optional().describe("Optionally stack with another bookmark in a new single-level folder"),
});
const writes = [
  command("upsertTag", z.strictObject({ tag: Tag, expectedVersion: Version.nullable() })),
  command("deleteTag", removal),
  command("createBookmark", z.strictObject({ bookmark: Bookmark })),
  command("updateBookmark", z.strictObject({ bookmark: Bookmark, expectedVersion: Version })),
  command("deleteBookmark", removal),
  command("reorderOrMove", moveBookmark),
  command("upsertGroup", z.strictObject({ group: Group, expectedVersion: Version.nullable() })),
  command("deleteGroup", removal),
  command("upsertFolder", z.strictObject({ folder: Folder, expectedVersion: Version.nullable() })),
  command("deleteFolder", removal),
  command("syncTags", z.strictObject({ bookmarkId: Id, expectedVersion: Version, tags: z.array(Tag) })),
  command("upsertTheme", z.strictObject({ theme: ThemeSchemaV1, expectedVersion: Version.nullable() })),
  command("deleteTheme", removal),
  command("setPreferences", z.strictObject({ preferences: UserPreferences, expectedVersion: Version.nullable() })),
] as const;
const revision = z.int().nonnegative();
export const ExportKeysetCollection = z.enum(["groups", "folders", "tags", "bookmarks", "themes"]);
export type ExportKeysetCollection = z.infer<typeof ExportKeysetCollection>;
export const ExportKeysetCursor = z
  .strictObject({
    collection: ExportKeysetCollection,
    key: z.string().min(1).max(256),
    id: Id,
  })
  .superRefine((val, ctx) => {
    if (val.collection === "themes" && !Id.safeParse(val.key).success) {
      ctx.addIssue({ code: "custom", path: ["key"], message: "Theme cursor key must be a valid Id" });
    }
  });
export type ExportKeysetCursor = z.infer<typeof ExportKeysetCursor>;
export const AssetMeta = z.strictObject({ id: Id, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  contentType: z.enum(["image/png","image/jpeg","image/webp","image/svg+xml","image/x-icon"]), sizeBytes: z.int().nonnegative() });
export type AssetMeta = z.infer<typeof AssetMeta>;
const change = z.discriminatedUnion("method", [...writes, command("visitBookmark", z.strictObject({id: Id}))]);
const storageCommand = z.discriminatedUnion("method", [
  command("listGroups", empty), command("listFolders", z.strictObject({ groupId: Id.optional() })),
  command("listBookmarks", bookmarkQuery),
  command("listTags", empty), command("listThemes", empty), command("getPreferences", empty),
  command("getBookmarksById", z.strictObject({ids:z.array(Id).max(1000)})),
  command("exportPage",z.strictObject({offset:z.int().nonnegative(),expectedRevision:revision.optional()})),
  command("exportKeysetPage",z.strictObject({cursor:ExportKeysetCursor.optional(),expectedRevision:revision.optional()})),
  command("getRevision",empty), command("getBatchReceipt",z.strictObject({key:Id})),
  command("exportSnapshot", empty), command("readWorkspace", empty), ...writes,
  command("commitChanges", z.strictObject({expectedRevision: revision, timestamp: IsoTimestamp, receipt:z.strictObject({key:Id,digest:AssetMeta.shape.sha256}).optional(), changes: z.array(change).min(1)})),
  command("importData", z.strictObject({snapshot: Snapshot, expectedRevision: revision.optional(), append: z.boolean().optional()})),
  command("visitBookmark", z.strictObject({id: Id})),
  command("recordBookmarkVisit", z.strictObject({id: Id, expectedGroupId: Id.optional()})),
  command("applyBatchPlan", z.strictObject({ idempotencyKey: Id, operations: z.array(z.discriminatedUnion("method", writes)).min(1) })),
]);
export const StorageRpcRequest = z.strictObject({ protocolVersion: z.literal(protocolVersion), command: storageCommand });
export type StorageRpcRequest = z.infer<typeof StorageRpcRequest>;
export type BatchPlanOperation = Extract<
  StorageRpcRequest["command"],
  { method: "applyBatchPlan" }
>["args"]["operations"][number];

/**
 * Canonical receipt serialization for applyBatchPlan idempotency digests.
 * Strips default `iconBg: null`, `iconScale: 100`, and `iconTextMode: "initial"` on bookmark writes, and
 * default `dockLabelStyle: "pill"`, `dockAutoHide: false`, empty `customWallpapers: []`,
 * and default `textScale: "md"` on `setPreferences` operations so retries across upgrades
 * match their stored receipt digest while explicit non-default values stay distinct.
 */
export function serializeBatchOperationsForReceipt(
  operations: ReadonlyArray<BatchPlanOperation>,
): string {
  return JSON.stringify(
    operations.map((op) => {
      if (op.method === "createBookmark" || op.method === "updateBookmark") {
        const omitBg = op.args.bookmark.iconBg === null;
        const omitScale = op.args.bookmark.iconScale === 100;
        const omitTextMode = op.args.bookmark.iconTextMode === "initial";
        if (!omitBg && !omitScale && !omitTextMode) return op;
        const legacyBookmark: Record<string, unknown> = { ...op.args.bookmark };
        if (omitBg) delete legacyBookmark.iconBg;
        if (omitScale) delete legacyBookmark.iconScale;
        if (omitTextMode) delete legacyBookmark.iconTextMode;
        return {
          ...op,
          args: {
            ...op.args,
            bookmark: legacyBookmark,
          },
        };
      }
      if (op.method === "setPreferences") {
        const omitDock = op.args.preferences.dockLabelStyle === "pill";
        const omitDockAutoHide = op.args.preferences.dockAutoHide === false;
        const omitCustomWallpapers = op.args.preferences.customWallpapers.length === 0;
        const omitTextScale = op.args.preferences.textScale === "md";
        if (!omitDock && !omitDockAutoHide && !omitCustomWallpapers && !omitTextScale) return op;
        const legacyPreferences: Record<string, unknown> = { ...op.args.preferences };
        if (omitDock) delete legacyPreferences.dockLabelStyle;
        if (omitDockAutoHide) delete legacyPreferences.dockAutoHide;
        if (omitCustomWallpapers) delete legacyPreferences.customWallpapers;
        if (omitTextScale) delete legacyPreferences.textScale;
        return {
          ...op,
          args: {
            ...op.args,
            preferences: legacyPreferences,
          },
        };
      }
      return op;
    }),
  );
}
function result<const M extends string, T extends z.ZodType>(method: M, data: T) {
  return z.strictObject({ method: z.literal(method), data });
}
export const StorageRpcResult = z.discriminatedUnion("method", [
  result("listGroups", z.array(Group)), result("listFolders", z.array(Folder)),
  result("listBookmarks", z.strictObject({ items: z.array(Bookmark), nextCursor: z.string().nullable() })),
  result("listTags", z.array(Tag)), result("listThemes", z.array(storedTheme)),
  result("getBookmarksById",z.array(Bookmark)), result("getRevision",revision), result("getBatchReceipt",AssetMeta.shape.sha256.nullable()),
  result("exportPage", z.strictObject({revision,snapshot:Snapshot,nextOffset:z.int().nonnegative().nullable()})),
  result("exportKeysetPage", z.strictObject({revision,snapshot:Snapshot,nextCursor:ExportKeysetCursor.nullable()})),
  result("recordBookmarkVisit", z.strictObject({clickCount:z.int().nonnegative()})),
  result("readWorkspace", z.strictObject({revision, snapshot: Snapshot})),
  result("getPreferences", UserPreferences.nullable()), result("exportSnapshot", Snapshot),
  z.strictObject({ method: z.enum([...writes.map(w => w.shape.method.value), "applyBatchPlan", "commitChanges", "importData", "visitBookmark"]), data: z.strictObject({ committed: z.literal(true) }) }),
]);
export const StorageRpcResponse = z.discriminatedUnion("ok", [
  z.strictObject({ protocolVersion: z.literal(protocolVersion), ok: z.literal(true), result: StorageRpcResult }),
  z.strictObject({ protocolVersion: z.literal(protocolVersion), ok: z.literal(false),
    code: z.enum(["UNSUPPORTED_VERSION", "INVALID_COMMAND", "NOT_FOUND", "VERSION_CONFLICT", "READ_ONLY"]) }),
]);
/** Bound to one authenticated user's storage backend. */
export interface StorageAdapter {
  meta(): Promise<z.infer<typeof StorageMeta>>;
  execute(request: StorageRpcRequest): Promise<z.infer<typeof StorageRpcResponse>>;
  putAsset(assetId: string, bytes: Uint8Array, sha256: string, contentType?: string): Promise<void>;
  getAsset(assetId: string): Promise<Uint8Array>;
  deleteAsset(assetId: string): Promise<void>;
}

export interface MigrationStorage extends StorageAdapter {
  exportSnapshot(): Promise<z.infer<typeof Snapshot>>;
  importChunk(snapshot:z.infer<typeof Snapshot>, append:boolean): Promise<void>;
  listAssets(): Promise<AssetMeta[]>;
}
