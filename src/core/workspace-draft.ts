import {
  normalizeIsoTimestamp,
  type Bookmark,
  type Folder,
  type Group,
  type Tag,
  type UserPreferences,
} from "./domain.js";
import { builtInThemes } from "./presets.js";
import type { Snapshot } from "./storage.js";
import type { z } from "zod";
type WorkspaceData = z.infer<typeof Snapshot>;
import {
  generateSafeNextKey,
  isValidSortKey,
  planDissolveFolderSortKeys,
  resolveSortKey,
} from "./sort-keys.js";
import type { StorageRpcRequest } from "./storage.js";

type Command = StorageRpcRequest["command"];
export type Change = Extract<Command, { method: "commitChanges" }>["args"]["changes"][number];
type Query = Extract<Command, { method: "listBookmarks" }>["args"];
export class WorkspaceError extends Error {
  constructor(readonly code: "VERSION_CONFLICT" | "NOT_FOUND" | "INVALID_COMMAND") {
    super(code);
  }
}
export function nextSafeVersion(current: number): number {
  if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
    throw new WorkspaceError("INVALID_COMMAND");
  }
  return current + 1;
}
export function expected(row: { version: number } | undefined, value: number | null) {
  if (!row && value !== null) throw new WorkspaceError("NOT_FOUND");
  if ((row?.version ?? null) !== value) throw new WorkspaceError("VERSION_CONFLICT");
  return nextSafeVersion(value ?? 0);
}
function required<T>(row: T | undefined) {
  if (!row) throw new WorkspaceError("NOT_FOUND");
  return row;
}
const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
export function filterBookmarks(data: WorkspaceData, q: Query) {
  const names = new Map(data.tags.map((t) => [t.id, t.name]));
  const text = q.q?.trim().toLowerCase();
  const items = data.bookmarks.filter(
    (b) =>
      (!q.groupId || b.groupId === q.groupId) &&
      (!q.folderId || b.folderId === q.folderId) &&
      (!q.tagId || b.tagIds.includes(q.tagId)) &&
      (q.inNav === undefined || !!b.groupId === q.inNav) &&
      (q.hasSummary === undefined || !!b.summary.trim() === q.hasSummary) &&
      (!text ||
        [b.title + " " + b.url + " " + b.summary, ...b.tagIds.map((id) => names.get(id) ?? "")].some((s) =>
          s.toLowerCase().includes(text),
        )),
  );
  const key = (b: Bookmark) => {
    switch (q.sort) {
      case "newest":
        return -Date.parse(b.createdAt);
      case "oldest":
        return Date.parse(b.createdAt);
      case "title":
        return b.title;
      case "visits":
        return -b.clickCount;
      default:
        return b.sortKey;
    }
  };
  items.sort((a, b) => compare(key(a), key(b)) || compare(a.id, b.id));
  const offset = Number(q.cursor ?? 0),
    end = offset + (q.limit ?? 100);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new WorkspaceError("INVALID_COMMAND");
  return { items: items.slice(offset, end), nextCursor: end < items.length ? String(end) : null };
}
function upsert<T extends { id: string }>(rows: T[], row: T) {
  const i = rows.findIndex((r) => r.id === row.id);
  if (i < 0) rows.push(row);
  else rows[i] = row;
  return row;
}
// Evaluates the same atomic change set on the API and the Worker. D1 fences the
// resulting delta with a revision check before making any rows visible.
export class WorkspaceDraft {
  readonly timestamp: string;
  constructor(
    readonly data: WorkspaceData,
    timestamp = new Date().toISOString(),
  ) {
    this.timestamp = normalizeIsoTimestamp(timestamp);
  }
  nextKey() {
    const keys = [...this.data.groups, ...this.data.folders, ...this.data.bookmarks].map((b) => b.sortKey);
    return generateSafeNextKey(keys);
  }
  private assignKey<T extends { id: string; sortKey: string; version: number; updatedAt?: string }>(
    rows: T[],
    exclude: T | undefined,
    key: string,
  ) {
    const siblings = rows.filter((r) => r !== exclude);
    const resolved = resolveSortKey(siblings, key);
    for (const { item, sortKey } of resolved.rebalanced) {
      if (item.sortKey !== sortKey) nextSafeVersion(item.version);
    }
    for (const { item, sortKey } of resolved.rebalanced) {
      if (item.sortKey === sortKey) continue;
      item.sortKey = sortKey;
      item.version = nextSafeVersion(item.version);
      if ("updatedAt" in item && typeof item.updatedAt === "string") {
        item.updatedAt = this.timestamp;
      }
    }
    return resolved.sortKey;
  }
  group(g: Group, version: number | null) {
    const rows = this.data.groups,
      old = rows.find((x) => x.id === g.id);
    const nextVersion = expected(old, version);
    return upsert(rows, {
      ...g,
      version: nextVersion,
      sortKey:
        old?.sortKey === g.sortKey && isValidSortKey(g.sortKey)
          ? g.sortKey
          : this.assignKey(rows, old, g.sortKey),
    });
  }
  folder(f: Folder, version: number | null) {
    const rows = this.data.folders,
      old = rows.find((x) => x.id === f.id);
    if (!this.data.groups.some((g) => g.id === f.groupId))
      throw new WorkspaceError("INVALID_COMMAND");
    const nextVersion = expected(old, version);
    const movingGroup = Boolean(old && old.groupId !== f.groupId);
    const movedChildren = movingGroup ? this.data.bookmarks.filter((b) => b.folderId === f.id) : [];
    for (const b of movedChildren) nextSafeVersion(b.version);
    const siblings: Array<Folder | Bookmark> = [
      ...rows.filter((x) => x.groupId === f.groupId),
      ...this.data.bookmarks.filter((x) => x.groupId === f.groupId && !x.folderId),
    ];
    const sortKey =
      !movingGroup && old?.sortKey === f.sortKey && isValidSortKey(f.sortKey)
        ? f.sortKey
        : this.assignKey(siblings, old, f.sortKey);
    for (const b of movedChildren) {
      b.groupId = f.groupId;
      b.version = nextSafeVersion(b.version);
      b.updatedAt = this.timestamp;
    }
    return upsert(rows, {
      ...f,
      version: nextVersion,
      sortKey,
    });
  }
  tag(t: Tag, version: number | null) {
    const rows = this.data.tags;
    if (rows.some((x) => x.id !== t.id && x.name === t.name)) throw new WorkspaceError("VERSION_CONFLICT");
    return upsert(rows, {
      ...t,
      version: expected(
        rows.find((x) => x.id === t.id),
        version,
      ),
    });
  }
  save(b: Bookmark, version: number | null) {
    const d = this.data,
      old = d.bookmarks.find((x) => x.id === b.id);
    const n = expected(old, version);
    if (
      (b.groupId && !d.groups.some((g) => g.id === b.groupId)) ||
      (b.folderId && !d.folders.some((f) => f.id === b.folderId && f.groupId === b.groupId)) ||
      b.tagIds.some((id) => !d.tags.some((t) => t.id === id))
    )
      throw new WorkspaceError("INVALID_COMMAND");
    const siblings: Array<Bookmark | Folder> = [
      ...d.bookmarks.filter((x) => x.groupId === b.groupId && x.folderId === b.folderId),
      ...d.folders.filter((f) => f.groupId === b.groupId && !b.folderId),
    ];
    const same =
      old?.sortKey === b.sortKey &&
      old.groupId === b.groupId &&
      old.folderId === b.folderId &&
      isValidSortKey(b.sortKey);
    return upsert(d.bookmarks, {
      ...b,
      version: n,
      tagIds: [...b.tagIds].sort(),
      sortKey: same ? b.sortKey : this.assignKey(siblings, old, b.sortKey),
      createdAt: normalizeIsoTimestamp(old?.createdAt ?? b.createdAt),
      updatedAt: old ? this.timestamp : normalizeIsoTimestamp(b.updatedAt),
    });
  }
  preferences(p: UserPreferences, n: number | null) {
    return (this.data.preferences = { ...p, version: expected(this.data.preferences ?? undefined, n) });
  }
  apply(c: Change): unknown {
    const d = this.data;
    switch (c.method) {
      case "upsertGroup":
        return this.group(c.args.group, c.args.expectedVersion);
      case "upsertFolder":
        return this.folder(c.args.folder, c.args.expectedVersion);
      case "upsertTag":
        return this.tag(c.args.tag, c.args.expectedVersion);
      case "createBookmark":
        return this.save(c.args.bookmark, null);
      case "updateBookmark":
        return this.save(c.args.bookmark, c.args.expectedVersion);
      case "setPreferences":
        return this.preferences(c.args.preferences, c.args.expectedVersion);
      case "visitBookmark": {
        const b = required(d.bookmarks.find((b) => b.id === c.args.id));
        b.clickCount = nextSafeVersion(b.clickCount);
        return { clickCount: b.clickCount };
      }
      case "syncTags": {
        const b = required(d.bookmarks.find((b) => b.id === c.args.bookmarkId));
        for (const t of c.args.tags) {
          const old = d.tags.find((x) => x.id === t.id);
          if (!old || old.name !== t.name) this.tag(t, old ? t.version : null);
        }
        return this.save({ ...b, tagIds: c.args.tags.map((t) => t.id) }, c.args.expectedVersion);
      }
      case "reorderOrMove": {
        const a = c.args,
          b = required(d.bookmarks.find((x) => x.id === a.id));
        expected(b, a.expectedVersion);
        let folderId = a.folderId;
        if (a.stackWith) {
          const { bookmarkId, expectedVersion, newFolder } = a.stackWith;
          const target = required(d.bookmarks.find((x) => x.id === bookmarkId));
          expected(target, expectedVersion);
          if (
            target.id === b.id ||
            target.groupId !== a.groupId ||
            newFolder.groupId !== a.groupId ||
            target.folderId ||
            folderId
          )
            throw new WorkspaceError("INVALID_COMMAND");
          folderId = this.folder({ ...newFolder, sortKey: target.sortKey }, null).id;
          const freshTarget = required(d.bookmarks.find((x) => x.id === bookmarkId));
          this.save({ ...freshTarget, folderId, sortKey: "a0" }, freshTarget.version);
        }
        const freshSource = required(d.bookmarks.find((x) => x.id === a.id));
        return this.save(
          { ...freshSource, groupId: a.groupId, folderId, sortKey: a.stackWith ? "a1" : a.sortKey },
          freshSource.version,
        );
      }
      case "deleteFolder": {
        const { id, expectedVersion } = c.args;
        const folderIndex = d.folders.findIndex((r) => r.id === id);
        const folder = d.folders[folderIndex];
        expected(folder, expectedVersion);
        const children = d.bookmarks.filter((b) => b.folderId === id);
        const topLevelSiblings: Array<Folder | Bookmark> = [
          ...d.folders.filter((f) => f.groupId === folder!.groupId && f.id !== id),
          ...d.bookmarks.filter((b) => b.groupId === folder!.groupId && b.folderId === null),
        ];
        const plan = planDissolveFolderSortKeys(folder!.sortKey, children, topLevelSiblings);
        for (const { item, sortKey } of plan.rebalanced) {
          if (item.sortKey !== sortKey) nextSafeVersion(item.version);
        }
        for (const { item } of plan.moved) {
          nextSafeVersion(item.version);
        }
        d.folders.splice(folderIndex, 1);
        for (const { item, sortKey } of plan.rebalanced) {
          if (item.sortKey === sortKey) continue;
          item.sortKey = sortKey;
          item.version = nextSafeVersion(item.version);
          if ("updatedAt" in item) {
            item.updatedAt = this.timestamp;
          }
        }
        for (const { item, sortKey } of plan.moved) {
          item.folderId = null;
          item.sortKey = sortKey;
          item.version = nextSafeVersion(item.version);
          item.updatedAt = this.timestamp;
        }
        return;
      }
      case "deleteGroup":
      case "deleteTag":
      case "deleteBookmark": {
        const { id, expectedVersion } = c.args;
        const rows = {
          deleteGroup: d.groups,
          deleteTag: d.tags,
          deleteBookmark: d.bookmarks,
        }[c.method];
        expected(
          rows.find((r) => r.id === id),
          expectedVersion,
        );
        const affected =
          c.method === "deleteGroup"
            ? d.bookmarks.filter((b) => b.groupId === id)
            : c.method === "deleteTag"
              ? d.bookmarks.filter((b) => b.tagIds.includes(id))
              : [];
        for (const b of affected) nextSafeVersion(b.version);
        rows.splice(
          rows.findIndex((r) => r.id === id),
          1,
        );
        if (c.method === "deleteGroup") d.folders = d.folders.filter((f) => f.groupId !== id);
        for (const b of affected) {
          if (c.method === "deleteGroup") {
            b.groupId = null;
            b.folderId = null;
          } else if (c.method === "deleteTag") {
            b.tagIds = b.tagIds.filter((t) => t !== id);
          }
          b.version = nextSafeVersion(b.version);
          b.updatedAt = this.timestamp;
        }
        return;
      }
      case "upsertTheme":
      case "deleteTheme": {
        const id = c.method === "deleteTheme" ? c.args.id : c.args.theme.meta.id;
        const old = d.themes.find((t) => t.tokens.meta.id === id),
          n = expected(old, c.args.expectedVersion);
        if (builtInThemes.some((p) => p.theme.meta.id === id)) throw new WorkspaceError("INVALID_COMMAND");
        d.themes = d.themes.filter((t) => t.tokens.meta.id !== id);
        if (c.method === "deleteTheme") {
          if (d.preferences?.themeId === id)
            this.preferences({ ...d.preferences, themeId: old!.tokens.meta.mode }, d.preferences.version);
          return;
        }
        const row = { tokens: c.args.theme, version: n };
        d.themes.push(row);
        return row;
      }
    }
  }
}
