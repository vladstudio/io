import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "vui";
import {
  LOCAL_SERVER_ID,
  apiUrl,
  isPathWithinRoot,
  parentDir,
  type ClipboxEntry,
  type ClipboxItemRef,
  type FsEntry,
  type ServerInfo,
  type ServersResponse,
  type TransferResponse,
} from "../shared/types";
import {
  ApiError,
  fetchJson,
  isAbortError,
  postJson,
  type useActivities,
} from "./hooks/useActivities";
import { createStore, type MutationResult } from "./hooks/useColumns";

export const CLIPBOX_STORAGE_KEY = "io:clipbox";

export function clipboxItemKey(item: Pick<ClipboxItemRef, "serverId" | "path">): string {
  return `${encodeURIComponent(item.serverId)}:${item.path}`;
}

export function entryNameFromPath(targetPath: string): string {
  if (targetPath === "/") return "/";
  const idx = targetPath.lastIndexOf("/");
  return idx === -1 ? targetPath : targetPath.slice(idx + 1) || "/";
}

export function normalizeClipboxItems(raw: unknown): ClipboxItemRef[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ClipboxItemRef[] = [];

  for (const item of raw) {
    let serverId: string;
    let path: string;
    if (typeof item === "string") {
      serverId = LOCAL_SERVER_ID;
      path = item.trim();
    } else if (item && typeof item === "object") {
      const obj = item as { serverId?: unknown; path?: unknown };
      if (typeof obj.serverId !== "string" || typeof obj.path !== "string") continue;
      serverId = obj.serverId.trim();
      path = obj.path.trim();
    } else {
      continue;
    }

    if (!serverId || !path.startsWith("/") || path === "/" || path.includes("\0")) continue;
    const key = clipboxItemKey({ serverId, path });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ serverId, path });
  }
  return out;
}

export function loadStoredClipboxItems(): ClipboxItemRef[] {
  try {
    const raw = localStorage.getItem(CLIPBOX_STORAGE_KEY);
    return raw ? normalizeClipboxItems(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveStoredClipboxItems(items: readonly ClipboxItemRef[]): void {
  try {
    if (items.length === 0) {
      localStorage.removeItem(CLIPBOX_STORAGE_KEY);
    } else {
      const refs = items.map(({ serverId, path }) => ({ serverId, path }));
      localStorage.setItem(CLIPBOX_STORAGE_KEY, JSON.stringify(refs));
    }
  } catch {
    // Ignore storage unavailability (e.g., private mode / tests)
  }
}

export function buildClipboxStubs(items: readonly ClipboxItemRef[]): ClipboxEntry[] {
  return items.map(({ serverId, path }) => ({
    serverId,
    path,
    name: entryNameFromPath(path),
    entry: null,
  }));
}

export function areClipboxEntriesEqual(
  a: readonly ClipboxEntry[],
  b: readonly ClipboxEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.serverId !== right.serverId ||
      left.path !== right.path ||
      left.name !== right.name ||
      Boolean(left.missing) !== Boolean(right.missing)
    ) {
      return false;
    }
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
  serverId: string,
  entries: readonly FsEntry[],
): ClipboxEntry[] {
  const valid = entries.filter((e) => e.path !== "/");
  if (valid.length === 0) return current as ClipboxEntry[];

  const byPath = new Map(valid.map((e) => [e.path, e]));
  let changed = false;
  const next = current.map((item) => {
    if (item.serverId !== serverId) return item;
    const fresh = byPath.get(item.path);
    if (!fresh) return item;
    byPath.delete(item.path);
    if (item.entry === fresh && !item.missing) return item;
    changed = true;
    return { serverId, path: fresh.path, name: fresh.name, entry: fresh };
  });

  for (const fresh of byPath.values()) {
    changed = true;
    next.push({ serverId, path: fresh.path, name: fresh.name, entry: fresh });
  }
  return changed ? next : (current as ClipboxEntry[]);
}

export function removeClipboxItems(
  current: readonly ClipboxEntry[],
  items: readonly ClipboxItemRef[],
): ClipboxEntry[] {
  if (current.length === 0 || items.length === 0) return current as ClipboxEntry[];
  const toRemove = new Set(items.map((item) => clipboxItemKey(item)));
  const next = current.filter((item) => !toRemove.has(clipboxItemKey(item)));
  return next.length === current.length ? (current as ClipboxEntry[]) : next;
}

export function reconcileClipboxMutation(
  current: readonly ClipboxEntry[],
  serverId: string,
  { selectPath, removedPaths }: { selectPath?: string; removedPaths?: readonly string[] },
): ClipboxEntry[] {
  if (current.length === 0 || !removedPaths || removedPaths.length === 0) {
    return current as ClipboxEntry[];
  }

  // Single-item rename: update the renamed entry and any nested paths inside it on serverId.
  if (removedPaths.length === 1 && selectPath) {
    const oldRoot = removedPaths[0]!;
    let changed = false;
    const seen = new Set<string>();
    const next: ClipboxEntry[] = [];
    for (const item of current) {
      let updated = item;
      if (item.serverId === serverId && isPathWithinRoot(item.path, oldRoot)) {
        changed = true;
        const nextPath =
          item.path === oldRoot ? selectPath : `${selectPath}${item.path.slice(oldRoot.length)}`;
        const name = entryNameFromPath(nextPath);
        updated = {
          serverId,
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
      const key = clipboxItemKey(updated);
      if (!seen.has(key)) {
        seen.add(key);
        next.push(updated);
      }
    }
    return changed ? next : (current as ClipboxEntry[]);
  }

  const next = current.filter(
    (item) =>
      item.serverId !== serverId ||
      !removedPaths.some((removed) => isPathWithinRoot(item.path, removed)),
  );
  return next.length === current.length ? (current as ClipboxEntry[]) : next;
}

export function syncClipboxDirEntries(
  current: readonly ClipboxEntry[],
  serverId: string,
  changedDir: string,
  entries: readonly FsEntry[],
): ClipboxEntry[] {
  if (!current.some((c) => c.serverId === serverId && parentDir(c.path) === changedDir)) {
    return current as ClipboxEntry[];
  }
  const byPath = new Map(entries.map((e) => [e.path, e]));
  let changed = false;
  const next = current.map((c) => {
    if (c.serverId !== serverId || parentDir(c.path) !== changedDir) return c;
    const fresh = byPath.get(c.path);
    if (!fresh) return c;
    const candidate: ClipboxEntry = { serverId, path: fresh.path, name: fresh.name, entry: fresh };
    if (areClipboxEntriesEqual([c], [candidate])) return c;
    changed = true;
    return candidate;
  });
  return changed ? next : (current as ClipboxEntry[]);
}

export function clipboxPathsForServer(
  items: readonly Pick<ClipboxItemRef, "serverId" | "path">[],
  serverId: string,
): Set<string> {
  const out = new Set<string>();
  for (const item of items) {
    if (item.serverId === serverId) out.add(item.path);
  }
  return out;
}

export function canCopyClipboxTo(
  clipboxItems: Iterable<ClipboxItemRef>,
  destServerId: string,
  destDir: string,
): boolean {
  let count = 0;
  for (const item of clipboxItems) {
    count += 1;
    if (item.serverId === destServerId && isPathWithinRoot(destDir, item.path)) {
      return false;
    }
  }
  return count > 0;
}

export function canMoveClipboxTo(
  clipboxItems: Iterable<ClipboxItemRef>,
  destServerId: string,
  destDir: string,
): boolean {
  if (!canCopyClipboxTo(clipboxItems, destServerId, destDir)) return false;
  for (const item of clipboxItems) {
    if (item.serverId !== destServerId || parentDir(item.path) !== destDir) return true;
  }
  return false;
}

interface ClipboxHost {
  servers: readonly ServerInfo[];
  onRefreshServers: () => Promise<ServersResponse | null>;
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}

export interface ClipboxSyncHandle {
  refreshClipbox: (targetServerIds?: readonly string[]) => Promise<void>;
  reconcileServerMutation: (
    serverId: string,
    mutation: { selectPath?: string; removedPaths?: readonly string[] },
  ) => void;
  syncServerDir: (serverId: string, changedDir: string, entries: readonly FsEntry[]) => void;
}

function connectedServerIds(servers: readonly ServerInfo[]): Set<string> {
  const out = new Set<string>([LOCAL_SERVER_ID]);
  for (const srv of servers) {
    if (srv.kind === "local" || srv.status === "connected") out.add(srv.id);
  }
  return out;
}

function createClipboxController(hostRef: { current: ClipboxHost }) {
  const store = createStore<ClipboxEntry[]>(buildClipboxStubs(loadStoredClipboxItems()));
  let mountedAc = new AbortController();
  let refreshAc: AbortController | null = null;
  let refreshSeq = 0;

  const commitClipbox = (
    nextOrUpdater: ClipboxEntry[] | ((prev: ClipboxEntry[]) => ClipboxEntry[]),
    persist = true,
  ) => {
    const prev = store.get();
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
    if (next === prev || areClipboxEntriesEqual(prev, next)) return;
    store.set(next);
    if (persist) {
      const changed =
        prev.length !== next.length ||
        prev.some((c, i) => c.serverId !== next[i]!.serverId || c.path !== next[i]!.path);
      if (changed) saveStoredClipboxItems(next);
    }
  };

  const refreshClipbox = async (targetServerIds?: readonly string[]) => {
    const items = store.get();
    if (items.length === 0) return;

    const connected = connectedServerIds(hostRef.current.servers);
    const filterSet = targetServerIds ? new Set(targetServerIds) : null;
    const toStat = items.filter(
      (item) => connected.has(item.serverId) && (!filterSet || filterSet.has(item.serverId)),
    );
    if (toStat.length === 0) return;

    refreshAc?.abort();
    const ac = new AbortController();
    refreshAc = ac;
    const seq = ++refreshSeq;
    const signal = AbortSignal.any([mountedAc.signal, ac.signal]);

    try {
      const updates = new Map<string, ClipboxEntry>();
      let saw502 = false;

      await Promise.all(
        toStat.map(async (item) => {
          const key = clipboxItemKey(item);
          try {
            const entry = await fetchJson<FsEntry>(
              apiUrl(`/api/stat?${new URLSearchParams({ path: item.path })}`, item.serverId),
              { signal },
            );
            updates.set(key, {
              serverId: item.serverId,
              path: entry.path,
              name: entry.name,
              entry,
            });
          } catch (err) {
            if (isAbortError(err) || signal.aborted) return;
            if (err instanceof ApiError && err.status === 404) {
              updates.set(key, {
                serverId: item.serverId,
                path: item.path,
                name: entryNameFromPath(item.path),
                entry: null,
                missing: true,
              });
            } else if (err instanceof ApiError && err.status === 502) {
              saw502 = true;
            }
          }
        }),
      );

      if (signal.aborted || seq !== refreshSeq) return;
      if (saw502) void hostRef.current.onRefreshServers();
      if (updates.size === 0) return;

      commitClipbox(
        (prev) =>
          prev.map((item) => {
            const fresh = updates.get(clipboxItemKey(item));
            return fresh ?? item;
          }),
        true,
      );
    } catch {
      // Ignore abort / background refresh errors
    } finally {
      if (refreshAc === ac) refreshAc = null;
    }
  };

  const toggleClipbox = (serverId: string, entries: FsEntry[], add: boolean) => {
    const valid = entries.filter((e) => e.path !== "/");
    if (valid.length === 0) return;
    refreshAc?.abort();
    commitClipbox((prev) =>
      add
        ? addClipboxEntries(prev, serverId, valid)
        : removeClipboxItems(
            prev,
            valid.map((e) => ({ serverId, path: e.path })),
          ),
    );
    const label = valid.length === 1 ? "" : `${valid.length} `;
    toast(add ? `Added ${label}to clipbox` : `Removed ${label}from clipbox`);
  };

  const removeFromClipbox = (serverId: string, targetPath: string) => {
    refreshAc?.abort();
    commitClipbox((prev) => removeClipboxItems(prev, [{ serverId, path: targetPath }]));
  };

  const clearClipbox = () => {
    refreshAc?.abort();
    commitClipbox([]);
  };

  const reconcileServerMutation = (
    serverId: string,
    mutation: { selectPath?: string; removedPaths?: readonly string[] },
  ) => {
    if (!mutation.removedPaths?.length || store.get().length === 0) return;
    refreshAc?.abort();
    commitClipbox((prev) => reconcileClipboxMutation(prev, serverId, mutation));
  };

  const syncServerDir = (serverId: string, changedDir: string, entries: readonly FsEntry[]) => {
    if (store.get().length === 0) return;
    commitClipbox((prev) => syncClipboxDirEntries(prev, serverId, changedDir, entries));
  };

  const applyClipbox = async (
    mode: "copy" | "move",
    destServerId: string,
    destDir: string,
    onApplied?: (result: MutationResult) => Promise<void> | void,
  ) => {
    const items = store.get();
    if (items.length === 0) return;
    if (
      mode === "move"
        ? !canMoveClipboxTo(items, destServerId, destDir)
        : !canCopyClipboxTo(items, destServerId, destDir)
    ) {
      return;
    }

    const sources: ClipboxItemRef[] = items.map(({ serverId, path }) => ({ serverId, path }));
    const hasCrossServer = sources.some((s) => s.serverId !== destServerId);
    const activeVerb = mode === "move" ? "Moving" : "Copying";
    const summaryLabel =
      items.length === 1 ? entryNameFromPath(items[0]!.path) : `${items.length} items`;

    const res = await hostRef.current.runActivity({
      summary: `${activeVerb} ${summaryLabel}`,
      errorLabel: `${mode === "move" ? "Move" : "Copy"} failed`,
      run: ({ signal }) =>
        postJson<TransferResponse>(
          "/api/transfer",
          { mode, destServerId, destDir, sources },
          signal,
        ),
    });

    const commitMove = (moved: readonly ClipboxItemRef[]) => {
      if (moved.length === 0) return undefined;
      refreshAc?.abort();
      commitClipbox((prev) => removeClipboxItems(prev, moved));
      return moved
        .filter((s) => s.serverId === destServerId && parentDir(s.path) !== destDir)
        .map((s) => s.path);
    };

    const destDirsForMoved = (moved: readonly ClipboxItemRef[]) => [
      ...moved.filter((s) => s.serverId === destServerId).map((s) => parentDir(s.path)),
      destDir,
    ];

    if (res.ok) {
      if (hasCrossServer) void hostRef.current.onRefreshServers();
      const doneVerb = mode === "move" ? "Moved" : "Copied";
      toast(
        items.length === 1
          ? `${doneVerb} to ${destDir}`
          : `${doneVerb} ${items.length} items to ${destDir}`,
      );
      const moved = res.value.movedSources ?? sources;
      const removedPaths = mode === "move" ? commitMove(moved) : undefined;
      await onApplied?.({
        dirs: mode === "move" ? destDirsForMoved(moved) : [destDir],
        removedPaths,
      });
      return;
    }

    const refreshedServers = hasCrossServer ? await hostRef.current.onRefreshServers() : null;
    const isPreflight =
      !res.cancelled &&
      res.error instanceof ApiError &&
      (res.error.status === 400 || res.error.status === 409);

    let movedSources: ClipboxItemRef[] = [];
    if (mode === "move" && !isPreflight) {
      const connected = connectedServerIds(refreshedServers?.servers ?? hostRef.current.servers);
      const missing = await Promise.all(
        sources.map(async (src): Promise<ClipboxItemRef | null> => {
          if (!connected.has(src.serverId)) return null;
          try {
            await fetchJson<FsEntry>(
              apiUrl(`/api/stat?${new URLSearchParams({ path: src.path })}`, src.serverId),
              { signal: mountedAc.signal },
            );
            return null;
          } catch (err) {
            return err instanceof ApiError && err.status === 404 ? src : null;
          }
        }),
      );
      movedSources = missing.filter((item): item is ClipboxItemRef => item !== null);
    }

    const removedPaths = mode === "move" ? commitMove(movedSources) : undefined;
    if (!isPreflight) {
      await onApplied?.({
        dirs: mode === "move" ? destDirsForMoved(movedSources) : [destDir],
        removedPaths,
      });
    }
  };

  const mount = () => {
    mountedAc = new AbortController();
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== CLIPBOX_STORAGE_KEY) return;
      const refs = loadStoredClipboxItems();
      const prev = store.get();
      if (
        refs.length === prev.length &&
        refs.every((r, i) => r.serverId === prev[i]!.serverId && r.path === prev[i]!.path)
      ) {
        return;
      }
      refreshAc?.abort();
      const byKey = new Map(prev.map((c) => [clipboxItemKey(c), c]));
      const next = refs.map(
        (r) =>
          byKey.get(clipboxItemKey(r)) ?? {
            serverId: r.serverId,
            path: r.path,
            name: entryNameFromPath(r.path),
            entry: null,
          },
      );
      commitClipbox(next, false);
      if (next.some((c) => c.entry === null)) void refreshClipbox();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      mountedAc.abort();
      refreshAc?.abort();
    };
  };

  return {
    store,
    mount,
    actions: {
      refreshClipbox,
      toggleClipbox,
      removeFromClipbox,
      clearClipbox,
      reconcileServerMutation,
      syncServerDir,
      applyClipbox,
    },
  };
}

export function useClipbox({
  servers,
  onRefreshServers,
  runActivity,
}: {
  servers: readonly ServerInfo[];
  onRefreshServers: () => Promise<ServersResponse | null>;
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}) {
  const hostRef = useRef<ClipboxHost>({ servers, onRefreshServers, runActivity });
  hostRef.current = { servers, onRefreshServers, runActivity };

  const [ctrl] = useState(() => createClipboxController(hostRef));
  const clipbox = useSyncExternalStore(ctrl.store.subscribe, ctrl.store.get);

  useEffect(() => ctrl.mount(), [ctrl]);

  const connectedKey = [...connectedServerIds(servers)].sort().join("\0");
  const prevConnectedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const next = new Set(connectedKey ? connectedKey.split("\0") : []);
    const newlyConnected = [...next].filter((id) => !prevConnectedRef.current.has(id));
    prevConnectedRef.current = next;
    if (newlyConnected.length > 0) {
      void ctrl.actions.refreshClipbox();
    }
  }, [connectedKey, ctrl]);

  return {
    clipbox,
    ...ctrl.actions,
  };
}
