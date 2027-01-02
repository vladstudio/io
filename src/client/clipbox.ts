import { useQueries, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "vui";
import {
  LOCAL_SERVER_ID,
  isPathWithinRoot,
  parentDir,
  type ClipboxEntry,
  type ClipboxItemRef,
  type DirListing,
  type FsEntry,
  type ServerInfo,
  type ServersResponse,
  type TransferResponse,
} from "../shared/types";
import { ApiError, postJson, type useActivities } from "./hooks/useActivities";
import { queryKeys, resolveCachedEntry, seedCachedEntry, statQuery } from "./query";
import type { MutationResult } from "./store";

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
    let serverId = "";
    let path = "";
    if (typeof item === "string") {
      serverId = LOCAL_SERVER_ID;
      path = item.trim();
    } else if (item && typeof item === "object") {
      const obj = item as { serverId?: unknown; path?: unknown };
      if (typeof obj.serverId !== "string" || typeof obj.path !== "string") continue;
      serverId = obj.serverId.trim();
      path = obj.path.trim();
    }
    if (!serverId || !path.startsWith("/") || path === "/" || path.includes("\0")) continue;
    const key = clipboxItemKey({ serverId, path });
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ serverId, path });
    }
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
    if (items.length === 0) localStorage.removeItem(CLIPBOX_STORAGE_KEY);
    else {
      localStorage.setItem(
        CLIPBOX_STORAGE_KEY,
        JSON.stringify(items.map(({ serverId, path }) => ({ serverId, path }))),
      );
    }
  } catch {
    // Ignore storage unavailability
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
    const l = a[i]!;
    const r = b[i]!;
    if (
      l.serverId !== r.serverId ||
      l.path !== r.path ||
      l.name !== r.name ||
      Boolean(l.missing) !== Boolean(r.missing)
    ) {
      return false;
    }
    if (l.entry === r.entry) continue;
    if (
      !l.entry ||
      !r.entry ||
      l.entry.kind !== r.entry.kind ||
      l.entry.targetKind !== r.entry.targetKind ||
      l.entry.broken !== r.entry.broken ||
      l.entry.isHidden !== r.entry.isHidden ||
      l.entry.size !== r.entry.size ||
      l.entry.mtimeMs !== r.entry.mtimeMs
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
  const toRemove = new Set(items.map(clipboxItemKey));
  const next = current.filter((item) => !toRemove.has(clipboxItemKey(item)));
  return next.length === current.length ? (current as ClipboxEntry[]) : next;
}

export function reconcileClipboxMutation(
  current: readonly ClipboxEntry[],
  serverId: string,
  { selectPath, removedPaths }: { selectPath?: string; removedPaths?: readonly string[] },
): ClipboxEntry[] {
  if (current.length === 0 || !removedPaths?.length) return current as ClipboxEntry[];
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
    if (item.serverId === destServerId && isPathWithinRoot(destDir, item.path)) return false;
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

function connectedServerIds(servers: readonly ServerInfo[]): Set<string> {
  const out = new Set<string>([LOCAL_SERVER_ID]);
  for (const srv of servers) {
    if (srv.kind === "local" || srv.status === "connected") out.add(srv.id);
  }
  return out;
}

export function useClipbox({
  queryClient,
  currentServerId,
  openColumns,
  servers,
  refreshServers,
  runActivity,
}: {
  queryClient: QueryClient;
  currentServerId: string;
  openColumns: readonly DirListing[];
  servers: readonly ServerInfo[];
  refreshServers: () => Promise<ServersResponse | null>;
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}) {
  const [refs, setRefs] = useState<ClipboxItemRef[]>(loadStoredClipboxItems);
  const ctxRef = useRef({ refs, servers, refreshServers, runActivity });
  ctxRef.current = { refs, servers, refreshServers, runActivity };

  const commitRefs = (
    updater: ClipboxItemRef[] | ((prev: ClipboxItemRef[]) => ClipboxItemRef[]),
    persist = true,
  ) => {
    setRefs((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      if (
        prev.length === next.length &&
        prev.every((item, i) => item.serverId === next[i]!.serverId && item.path === next[i]!.path)
      ) {
        return prev;
      }
      ctxRef.current.refs = next;
      if (persist) saveStoredClipboxItems(next);
      return next;
    });
  };
  const commitRef = useRef(commitRefs);
  commitRef.current = commitRefs;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === null || ev.key === CLIPBOX_STORAGE_KEY) {
        commitRef.current(loadStoredClipboxItems(), false);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const connected = connectedServerIds(servers);
  const openColsByPath = useMemo(
    () => new Map(openColumns.filter((c) => !c.error).map((c) => [c.path, c])),
    [openColumns],
  );
  const statResults = useQueries(
    {
      queries: refs.map((item) => ({
        ...statQuery(item.serverId, item.path),
        staleTime: 30_000,
        enabled:
          connected.has(item.serverId) &&
          !(item.serverId === currentServerId && openColsByPath.has(parentDir(item.path))),
      })),
    },
    queryClient,
  );

  const items = useMemo<ClipboxEntry[]>(
    () =>
      refs.map((ref, idx) => {
        const openCol =
          ref.serverId === currentServerId ? openColsByPath.get(parentDir(ref.path)) : undefined;
        if (openCol) {
          const hit = openCol.entries.find((e) => e.path === ref.path);
          return hit
            ? { serverId: ref.serverId, path: hit.path, name: hit.name, entry: hit }
            : {
                serverId: ref.serverId,
                path: ref.path,
                name: entryNameFromPath(ref.path),
                entry: null,
                missing: true,
              };
        }
        const res = statResults[idx];
        if (res?.isError && res.error instanceof ApiError && res.error.status === 404) {
          return {
            serverId: ref.serverId,
            path: ref.path,
            name: entryNameFromPath(ref.path),
            entry: null,
            missing: true,
          };
        }
        const entry = res?.data ?? resolveCachedEntry(queryClient, ref.serverId, ref.path);
        return {
          serverId: ref.serverId,
          path: entry?.path ?? ref.path,
          name: entry?.name ?? entryNameFromPath(ref.path),
          entry: entry ?? null,
        };
      }),
    [currentServerId, openColsByPath, queryClient, refs, statResults],
  );

  const [actions] = useState(() => ({
    refreshClipbox: async (targetServerIds?: readonly string[]) => {
      const { refs: cur, servers: srvs } = ctxRef.current;
      if (cur.length === 0) return;
      const conn = connectedServerIds(srvs);
      const filterSet = targetServerIds ? new Set(targetServerIds) : null;
      await Promise.all(
        cur
          .filter((item) => conn.has(item.serverId) && (!filterSet || filterSet.has(item.serverId)))
          .map((item) =>
            queryClient
              .invalidateQueries({
                queryKey: queryKeys.stat(item.serverId, item.path),
                exact: true,
              })
              .catch(() => {}),
          ),
      );
    },

    toggleClipbox: (serverId: string, entries: FsEntry[], add: boolean) => {
      const valid = entries.filter((e) => e.path !== "/");
      if (valid.length === 0) return;
      if (add) {
        for (const entry of valid) seedCachedEntry(queryClient, serverId, entry);
      }
      commitRef.current((prev) => {
        const stubs = buildClipboxStubs(prev);
        const next = add
          ? addClipboxEntries(stubs, serverId, valid)
          : removeClipboxItems(
              stubs,
              valid.map((e) => ({ serverId, path: e.path })),
            );
        return next.map(({ serverId: sid, path }) => ({ serverId: sid, path }));
      });
      const label = valid.length === 1 ? "" : `${valid.length} `;
      toast(add ? `Added ${label}to clipbox` : `Removed ${label}from clipbox`);
    },

    removeFromClipbox: (serverId: string, targetPath: string) =>
      commitRef.current((prev) =>
        prev.filter((item) => !(item.serverId === serverId && item.path === targetPath)),
      ),

    clearClipbox: () => commitRef.current([]),

    reconcileServerMutation: (
      serverId: string,
      mutation: { selectPath?: string; removedPaths?: readonly string[] },
    ) => {
      if (!mutation.removedPaths?.length || ctxRef.current.refs.length === 0) return;
      commitRef.current((prev) =>
        reconcileClipboxMutation(buildClipboxStubs(prev), serverId, mutation).map(
          ({ serverId: sid, path }) => ({ serverId: sid, path }),
        ),
      );
    },

    applyClipbox: async (
      mode: "copy" | "move",
      destServerId: string,
      destDir: string,
      onApplied?: (result: MutationResult) => Promise<void> | void,
    ) => {
      const { refs: curRefs, refreshServers: refreshSrvs, runActivity: runAct } = ctxRef.current;
      if (
        curRefs.length === 0 ||
        (mode === "move"
          ? !canMoveClipboxTo(curRefs, destServerId, destDir)
          : !canCopyClipboxTo(curRefs, destServerId, destDir))
      ) {
        return;
      }

      const sources = curRefs.map(({ serverId, path }) => ({ serverId, path }));
      const hasCrossServer = sources.some((s) => s.serverId !== destServerId);
      const summaryLabel =
        sources.length === 1 ? entryNameFromPath(sources[0]!.path) : `${sources.length} items`;

      const res = await runAct({
        summary: `${mode === "move" ? "Moving" : "Copying"} ${summaryLabel}`,
        errorLabel: `${mode === "move" ? "Move" : "Copy"} failed`,
        run: ({ signal }) =>
          postJson<TransferResponse>(
            "/api/transfer",
            { mode, destServerId, destDir, sources },
            signal,
          ),
      });

      const dropClipboxItems = (items: readonly ClipboxItemRef[]) => {
        if (items.length === 0) return;
        const drop = new Set(items.map(clipboxItemKey));
        commitRef.current((prev) => prev.filter((item) => !drop.has(clipboxItemKey(item))));
      };
      const removedPathsFor = (applied: readonly ClipboxItemRef[]) =>
        applied
          .filter((s) => s.serverId === destServerId && parentDir(s.path) !== destDir)
          .map((s) => s.path);
      const destDirsFor = (applied: readonly ClipboxItemRef[]) => [
        ...applied.filter((s) => s.serverId === destServerId).map((s) => parentDir(s.path)),
        destDir,
      ];

      if (res.ok) {
        if (hasCrossServer) void refreshSrvs();
        const verb = mode === "move" ? "Moved" : "Copied";
        toast(
          sources.length === 1
            ? `${verb} to ${destDir}`
            : `${verb} ${sources.length} items to ${destDir}`,
        );
        dropClipboxItems(sources);
        const moved = res.value.movedSources ?? sources;
        await onApplied?.({
          dirs: mode === "move" ? destDirsFor(moved) : [destDir],
          removedPaths: mode === "move" ? removedPathsFor(moved) : undefined,
          entries: res.value.entries,
        });
        return;
      }

      const refreshed = hasCrossServer ? await refreshSrvs() : null;
      const isPreflight =
        !res.cancelled &&
        res.error instanceof ApiError &&
        (res.error.status === 400 || res.error.status === 409);
      if (isPreflight) return;

      let movedSources: ClipboxItemRef[] = [];
      if (mode === "move") {
        const conn = connectedServerIds(refreshed?.servers ?? ctxRef.current.servers);
        const missing = await Promise.all(
          sources.map(async (src) => {
            if (!conn.has(src.serverId)) return null;
            try {
              await queryClient.fetchQuery(statQuery(src.serverId, src.path));
              return null;
            } catch (err) {
              return err instanceof ApiError && err.status === 404 ? src : null;
            }
          }),
        );
        movedSources = missing.filter((item): item is ClipboxItemRef => item !== null);
      }
      dropClipboxItems(movedSources);
      await onApplied?.({
        dirs: mode === "move" ? destDirsFor(movedSources) : [destDir],
        removedPaths: mode === "move" ? removedPathsFor(movedSources) : undefined,
      });
    },
  }));

  return { items, actions };
}
