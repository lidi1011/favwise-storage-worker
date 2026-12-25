import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { SortKey } from "./domain.js";

export interface OrderedItem {
  id: string;
  sortKey: string;
}

export interface SortKeyResolution<T extends OrderedItem = OrderedItem> {
  sortKey: string;
  rebalanced: Array<{ item: T; sortKey: string }>;
  rebalancedById: Map<string, string>;
}

export interface DissolveFolderPlan<
  C extends OrderedItem = OrderedItem,
  S extends OrderedItem = OrderedItem,
> {
  moved: Array<{ item: C; sortKey: string }>;
  rebalanced: Array<{ item: S; sortKey: string }>;
  movedById: Map<string, string>;
  rebalancedById: Map<string, string>;
}

export function isValidSortKey(key: string): boolean {
  return SortKey.safeParse(key).success;
}

export function compareSortItems(a: OrderedItem, b: OrderedItem): number {
  if (a.sortKey < b.sortKey) return -1;
  if (a.sortKey > b.sortKey) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function generateSafeSortKey(lower: string | null, upper: string | null): string | null {
  if (lower !== null && !isValidSortKey(lower)) return null;
  if (upper !== null && !isValidSortKey(upper)) return null;
  if (lower !== null && upper !== null && lower >= upper) return null;
  try {
    const candidate = generateKeyBetween(lower, upper);
    if (!isValidSortKey(candidate)) return null;
    if (lower !== null && !(lower < candidate)) return null;
    if (upper !== null && !(candidate < upper)) return null;
    return candidate;
  } catch {
    return null;
  }
}

export function generateSafeNSortKeys(
  lower: string | null,
  upper: string | null,
  count: number,
): string[] | null {
  if (count <= 0) return [];
  if (lower !== null && !isValidSortKey(lower)) return null;
  if (upper !== null && !isValidSortKey(upper)) return null;
  if (lower !== null && upper !== null && lower >= upper) return null;
  try {
    const candidates = generateNKeysBetween(lower, upper, count);
    if (candidates.length !== count) return null;
    for (let i = 0; i < candidates.length; i++) {
      const key = candidates[i]!;
      if (!isValidSortKey(key)) return null;
      if (i === 0 && lower !== null && !(lower < key)) return null;
      if (i > 0 && !(candidates[i - 1]! < key)) return null;
      if (i === candidates.length - 1 && upper !== null && !(key < upper)) return null;
    }
    return candidates;
  } catch {
    return null;
  }
}

export function generateSafeNextKey(existingKeys: readonly string[]): string {
  const validKeys = existingKeys.filter(isValidSortKey).sort();
  const maxKey = validKeys.at(-1) ?? null;
  const candidate = generateSafeSortKey(maxKey, null);
  if (candidate !== null) return candidate;
  // Max key is already at the 256-char ceiling; return it as a valid placeholder so
  // resolveSortKey detects the collision and rebalances the target container.
  return maxKey ?? "a0";
}

export function rebalanceSortKeys<T extends { id: string }>(
  orderedItems: readonly T[],
): Array<{ item: T; sortKey: string }> {
  if (orderedItems.length === 0) return [];
  const keys = generateNKeysBetween(null, null, orderedItems.length);
  return orderedItems.map((item, index) => {
    const sortKey = keys[index]!;
    if (!isValidSortKey(sortKey)) {
      throw new Error("Generated rebalanced sort key failed SortKey validation");
    }
    return { item, sortKey };
  });
}

export function resolveSortKey<T extends OrderedItem>(
  siblings: readonly T[],
  desiredKey: string,
): SortKeyResolution<T> {
  const sorted = [...siblings].sort(compareSortItems);
  const desiredValid = isValidSortKey(desiredKey);
  const siblingKeys = new Set(sorted.map((s) => s.sortKey));

  if (desiredValid && !siblingKeys.has(desiredKey)) {
    return { sortKey: desiredKey, rebalanced: [], rebalancedById: new Map() };
  }

  if (desiredValid) {
    const nextSibling = sorted.find((s) => s.sortKey > desiredKey);
    const candidate = generateSafeSortKey(desiredKey, nextSibling?.sortKey ?? null);
    if (candidate !== null && !siblingKeys.has(candidate)) {
      return { sortKey: candidate, rebalanced: [], rebalancedById: new Map() };
    }
  }

  // The target interval cannot fit a valid <=256-char key; compactly rebalance the container.
  const insertAt = desiredValid ? sorted.filter((s) => s.sortKey <= desiredKey).length : sorted.length;
  const keys = generateNKeysBetween(null, null, sorted.length + 1);
  const sortKey = keys[insertAt]!;
  const rebalanced: Array<{ item: T; sortKey: string }> = [];
  const rebalancedById = new Map<string, string>();

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i]!;
    const assigned = keys[i < insertAt ? i : i + 1]!;
    if (item.sortKey !== assigned) {
      rebalanced.push({ item, sortKey: assigned });
      rebalancedById.set(item.id, assigned);
    }
  }

  return { sortKey, rebalanced, rebalancedById };
}

export function planDissolveFolderSortKeys<
  C extends OrderedItem,
  S extends OrderedItem,
>(
  folderSortKey: string,
  children: readonly C[],
  topLevelSiblings: readonly S[],
): DissolveFolderPlan<C, S> {
  if (children.length === 0) {
    return {
      moved: [],
      rebalanced: [],
      movedById: new Map(),
      rebalancedById: new Map(),
    };
  }

  const orderedChildren = [...children].sort(compareSortItems);
  const orderedSiblings = [...topLevelSiblings].sort(compareSortItems);
  const siblingKeySet = new Set(orderedSiblings.map((s) => s.sortKey));

  const before = orderedSiblings.filter((s) => s.sortKey < folderSortKey);
  const atFolder = orderedSiblings.filter((s) => s.sortKey === folderSortKey);
  const after = orderedSiblings.filter((s) => s.sortKey > folderSortKey);

  const lower = before.at(-1)?.sortKey ?? null;
  const upperAfter = after[0]?.sortKey ?? null;
  const upperStrict = (atFolder[0] ?? after[0])?.sortKey ?? null;

  let candidateKeys: string[] | null = null;

  if (atFolder.length === 0 && isValidSortKey(folderSortKey)) {
    if (orderedChildren.length === 1) {
      candidateKeys = [folderSortKey];
    } else {
      const tail = generateSafeNSortKeys(folderSortKey, upperAfter, orderedChildren.length - 1);
      if (tail !== null) {
        candidateKeys = [folderSortKey, ...tail];
      }
    }
  }

  if (candidateKeys === null) {
    candidateKeys = generateSafeNSortKeys(lower, upperStrict, orderedChildren.length);
  }

  if (
    candidateKeys !== null &&
    candidateKeys.length === orderedChildren.length &&
    candidateKeys.every((k) => isValidSortKey(k) && !siblingKeySet.has(k))
  ) {
    const moved = orderedChildren.map((item, i) => ({ item, sortKey: candidateKeys[i]! }));
    const movedById = new Map(moved.map((entry) => [entry.item.id, entry.sortKey]));
    return { moved, rebalanced: [], movedById, rebalancedById: new Map() };
  }

  // Smoothly rebalance the group's top-level items while keeping dissolved bookmarks at the folder's position.
  const combined: Array<{ kind: "child"; item: C } | { kind: "sibling"; item: S }> = [
    ...before.map((item) => ({ kind: "sibling" as const, item })),
    ...orderedChildren.map((item) => ({ kind: "child" as const, item })),
    ...atFolder.map((item) => ({ kind: "sibling" as const, item })),
    ...after.map((item) => ({ kind: "sibling" as const, item })),
  ];
  const keys = generateNKeysBetween(null, null, combined.length);
  const moved: Array<{ item: C; sortKey: string }> = [];
  const rebalanced: Array<{ item: S; sortKey: string }> = [];
  const movedById = new Map<string, string>();
  const rebalancedById = new Map<string, string>();

  for (let i = 0; i < combined.length; i++) {
    const entry = combined[i]!;
    const assigned = keys[i]!;
    if (entry.kind === "child") {
      moved.push({ item: entry.item, sortKey: assigned });
      movedById.set(entry.item.id, assigned);
    } else if (entry.item.sortKey !== assigned) {
      rebalanced.push({ item: entry.item, sortKey: assigned });
      rebalancedById.set(entry.item.id, assigned);
    }
  }

  return { moved, rebalanced, movedById, rebalancedById };
}
