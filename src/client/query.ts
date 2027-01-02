import { isCancelledError, QueryCache, QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  apiUrl,
  isPathWithinRoot,
  parentDir,
  type ColumnsResponse,
  type DirListing,
  type FavoritesResponse,
  type FsEntry,
  type SearchesResponse,
  type ServersResponse,
  type TextPreviewResponse,
} from "../shared/types";
import { ApiError, fetchJson, isAbortError } from "./hooks/useActivities";

export const queryKeys = {
  servers: () => ["servers"] as const,
  searches: () => ["searches"] as const,
  columns: (serverId: string) => ["s", serverId, "columns"] as const,
  ls: (serverId: string, dirPath: string) => ["s", serverId, "ls", dirPath] as const,
  stat: (serverId: string, path: string) => ["s", serverId, "stat", path] as const,
  text: (serverId: string, path: string, mtimeMs?: number) =>
    mtimeMs === undefined
      ? (["s", serverId, "text", path] as const)
      : (["s", serverId, "text", path, mtimeMs] as const),
  favorites: (serverId: string) => ["s", serverId, "favorites"] as const,
};

function listUrl(endpoint: "/api/columns" | "/api/ls", serverId: string, path?: string | null) {
  const params = new URLSearchParams({ hidden: "1", sort: "name", dir: "asc" });
  if (path) params.set("path", path);
  return apiUrl(`${endpoint}?${params}`, serverId);
}

export const serversQuery = () => ({
  queryKey: queryKeys.servers(),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<ServersResponse>("/api/servers", { signal }),
  staleTime: 0,
});

export const searchesQuery = () => ({
  queryKey: queryKeys.searches(),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<SearchesResponse>("/api/searches", { signal }),
  staleTime: 0,
});

export const favoritesQuery = (serverId: string) => ({
  queryKey: queryKeys.favorites(serverId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<FavoritesResponse>(apiUrl("/api/favorites", serverId), { signal }),
  staleTime: 0,
});

export const columnsQuery = (serverId: string, targetPath: string | null) => ({
  queryKey: queryKeys.columns(serverId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<ColumnsResponse>(listUrl("/api/columns", serverId, targetPath), { signal }),
  staleTime: 0,
  gcTime: 0,
});

export const dirQuery = (serverId: string, dirPath: string) => ({
  queryKey: queryKeys.ls(serverId, dirPath),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<DirListing>(listUrl("/api/ls", serverId, dirPath), { signal }),
  staleTime: 0,
});

export const statQuery = (serverId: string, path: string) => ({
  queryKey: queryKeys.stat(serverId, path),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<FsEntry>(apiUrl(`/api/stat?${new URLSearchParams({ path })}`, serverId), { signal }),
  staleTime: 0,
});

export const textQuery = (serverId: string, path: string, mtimeMs: number) => ({
  queryKey: queryKeys.text(serverId, path, mtimeMs),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchJson<TextPreviewResponse>(apiUrl(`/api/text?${new URLSearchParams({ path })}`, serverId), {
      signal,
    }),
  staleTime: Infinity,
});

export function fetchFresh<T>(
  qc: QueryClient,
  options: {
    queryKey: QueryKey;
    queryFn: (ctx: { signal: AbortSignal }) => Promise<T>;
    staleTime: number;
    gcTime?: number;
  },
): Promise<T> {
  void qc.cancelQueries({ queryKey: options.queryKey, exact: true });
  return qc.fetchQuery(options);
}

export function createIoQueryClient(on502?: () => void): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (err) => {
        if (err instanceof ApiError && err.status === 502) on502?.();
      },
    }),
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 0,
        gcTime: 5 * 60_000,
        structuralSharing: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
}

export function patchCachedEntry(qc: QueryClient, serverId: string, updated: FsEntry): void {
  if (updated.path !== "/") {
    const parentKey = queryKeys.ls(serverId, parentDir(updated.path));
    const prev = qc.getQueryData<DirListing>(parentKey);
    if (prev) {
      let hit = false;
      const entries = prev.entries.map((e) => {
        if (e.path !== updated.path || e === updated) return e;
        hit = true;
        return updated;
      });
      if (hit) qc.setQueryData(parentKey, { ...prev, entries });
    }
  }
  const statKey = queryKeys.stat(serverId, updated.path);
  const prevStat = qc.getQueryData<FsEntry>(statKey);
  if ((prevStat !== undefined || updated.path === "/") && prevStat !== updated) {
    qc.setQueryData(statKey, updated);
  }
}

export function seedCachedEntry(qc: QueryClient, serverId: string, entry: FsEntry): void {
  const statKey = queryKeys.stat(serverId, entry.path);
  if (qc.getQueryData<FsEntry>(statKey) !== entry) qc.setQueryData(statKey, entry);
  patchCachedEntry(qc, serverId, entry);
}

export function seedColumns(qc: QueryClient, serverId: string, res: ColumnsResponse): void {
  for (const col of res.columns) qc.setQueryData(queryKeys.ls(serverId, col.path), col);
  if (res.selected) seedCachedEntry(qc, serverId, res.selected);
}

export function resolveCachedEntry(
  qc: QueryClient,
  serverId: string,
  path: string,
): FsEntry | null {
  if (path !== "/") {
    const parent = qc.getQueryData<DirListing>(queryKeys.ls(serverId, parentDir(path)));
    const hit = parent?.entries.find((e) => e.path === path);
    if (hit) return hit;
  }
  return qc.getQueryData<FsEntry>(queryKeys.stat(serverId, path)) ?? null;
}

export function evictCachedSubtree(
  qc: QueryClient,
  serverId: string,
  roots: readonly string[],
): void {
  if (roots.length === 0) return;
  qc.removeQueries({
    predicate: ({ queryKey: [prefix, sid, kind, path] }) =>
      prefix === "s" &&
      sid === serverId &&
      typeof path === "string" &&
      (kind === "ls" || kind === "stat" || kind === "text") &&
      roots.some((root) => isPathWithinRoot(path, root)),
  });
}

export function isQueryCancelled(err: unknown): boolean {
  return isCancelledError(err) || isAbortError(err);
}
