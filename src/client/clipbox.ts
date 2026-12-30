import {
  LOCAL_SERVER_ID,
  isPathWithinRoot,
  parentDir,
  type ClipboxEntry,
  type FsEntry,
} from "../shared/types";

export const CLIPBOX_STORAGE_KEY = "io:clipbox";

export function clipboxStorageKey(serverId?: string): string {
  return !serverId || serverId === LOCAL_SERVER_ID
    ? CLIPBOX_STORAGE_KEY
    : `${CLIPBOX_STORAGE_KEY}:${serverId}`;
}

export function entryNameFromPath(targetPath: string): string {
  if (targetPath === "/") return "/";
  const idx = targetPath.lastIndexOf("/");
  return idx === -1 ? targetPath : targetPath.slice(idx + 1) || "/";
}

export function normalizeClipboxPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed.startsWith("/") || trimmed === "/" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function loadStoredClipboxPaths(serverId?: string): string[] {
  try {
    const raw = localStorage.getItem(clipboxStorageKey(serverId));
    return raw ? normalizeClipboxPaths(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveStoredClipboxPaths(paths: readonly string[], serverId?: string): void {
  const key = clipboxStorageKey(serverId);
  try {
    if (paths.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(paths));
  } catch {
    // Ignore storage unavailability (e.g., private mode / tests)
  }
}

export function areClipboxEntriesEqual(
  a: readonly ClipboxEntry[],
  b: readonly ClipboxEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.path !== right.path || left.name !== right.name) return false;
    if (left.entry === right.entry) continue;
    if (!left.entry || !right.entry) return false;
    if (
      left.entry.kind !== right.entry.kind ||
      left.entry.targetKind !== right.entry.targetKind ||
      left.entry.broken !== right.entry.broken ||
      left.entry.isHidden !== right.entry.isHidden ||
      left.entry.size !== right.entry.size ||
      left.entry.mtimeMs !== right.entry.mtimeMs
    ) {
      return false;
    }
  }
  return true;
}

export function addClipboxEntries(
  current: readonly ClipboxEntry[],
  entries: readonly FsEntry[],
): ClipboxEntry[] {
  const valid = entries.filter((e) => e.path !== "/");
  if (valid.length === 0) return current as ClipboxEntry[];

  const byPath = new Map(valid.map((e) => [e.path, e]));
  let changed = false;
  const next = current.map((item) => {
    const fresh = byPath.get(item.path);
    if (!fresh) return item;
    byPath.delete(item.path);
    if (item.entry === fresh) return item;
    changed = true;
    return { path: fresh.path, name: fresh.name, entry: fresh };
  });

  for (const fresh of byPath.values()) {
    changed = true;
    next.push({ path: fresh.path, name: fresh.name, entry: fresh });
  }
  return changed ? next : (current as ClipboxEntry[]);
}

export function removeClipboxPaths(
  current: readonly ClipboxEntry[],
  paths: readonly string[],
): ClipboxEntry[] {
  if (current.length === 0 || paths.length === 0) return current as ClipboxEntry[];
  const toRemove = new Set(paths);
  const next = current.filter((item) => !toRemove.has(item.path));
  return next.length === current.length ? (current as ClipboxEntry[]) : next;
}

export function reconcileClipboxMutation(
  current: readonly ClipboxEntry[],
  { selectPath, removedPaths }: { selectPath?: string; removedPaths?: readonly string[] },
): ClipboxEntry[] {
  if (current.length === 0 || !removedPaths || removedPaths.length === 0) {
    return current as ClipboxEntry[];
  }

  // Single-item rename: update the renamed entry and any nested paths inside it.
  if (removedPaths.length === 1 && selectPath) {
    const oldRoot = removedPaths[0]!;
    let changed = false;
    const seen = new Set<string>();
    const next: ClipboxEntry[] = [];
    for (const item of current) {
      let updated = item;
      if (isPathWithinRoot(item.path, oldRoot)) {
        changed = true;
        const nextPath =
          item.path === oldRoot ? selectPath : `${selectPath}${item.path.slice(oldRoot.length)}`;
        const name = entryNameFromPath(nextPath);
        updated = {
          path: nextPath,
          name,
          entry: item.entry
            ? {
                ...item.entry,
                path: nextPath,
                name,
                isHidden: item.path === oldRoot ? name.startsWith(".") : item.entry.isHidden,
              }
            : null,
        };
      }
      if (!seen.has(updated.path)) {
        seen.add(updated.path);
        next.push(updated);
      }
    }
    return changed ? next : (current as ClipboxEntry[]);
  }

  const next = current.filter(
    (item) => !removedPaths.some((removed) => isPathWithinRoot(item.path, removed)),
  );
  return next.length === current.length ? (current as ClipboxEntry[]) : next;
}

export function syncClipboxDirEntries(
  current: readonly ClipboxEntry[],
  changedDir: string,
  entries: readonly FsEntry[],
): ClipboxEntry[] {
  if (!current.some((c) => parentDir(c.path) === changedDir)) {
    return current as ClipboxEntry[];
  }
  const byPath = new Map(entries.map((e) => [e.path, e]));
  let changed = false;
  const next = current.map((c) => {
    if (parentDir(c.path) !== changedDir) return c;
    const fresh = byPath.get(c.path);
    if (!fresh) return c;
    const candidate: ClipboxEntry = { path: fresh.path, name: fresh.name, entry: fresh };
    if (areClipboxEntriesEqual([c], [candidate])) return c;
    changed = true;
    return candidate;
  });
  return changed ? next : (current as ClipboxEntry[]);
}

export function canCopyClipboxTo(clipboxPaths: Iterable<string>, destDir: string): boolean {
  let count = 0;
  for (const p of clipboxPaths) {
    count += 1;
    if (isPathWithinRoot(destDir, p)) return false;
  }
  return count > 0;
}

export function canMoveClipboxTo(clipboxPaths: Iterable<string>, destDir: string): boolean {
  if (!canCopyClipboxTo(clipboxPaths, destDir)) return false;
  for (const p of clipboxPaths) {
    if (parentDir(p) !== destDir) return true;
  }
  return false;
}
