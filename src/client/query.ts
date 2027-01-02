import { isCancelledError, QueryCache, QueryClient, type QueryKey } from "@tanstack/react-query";
import { searchFilterToParams } from "../shared/search";
import {
  apiUrl,
  isPathWithinRoot,
  parentDir,
  sortEntries,
  type ColumnsResponse,
  type DirListing,
  type FavoritesResponse,
  type FsEntry,
  type SearchFilter,
  type SearchResponse,
  type SearchesResponse,
  type ServersResponse,
  type TextPreviewResponse,
} from "../shared/types";
import { ApiError, fetchJson, isAbortError } from "./hooks/useActivities";

export interface SearchQueryOpts {
  regex: boolean;
  showHidden: boolean;
  includeIgnored: boolean;
}

export interface CachedAiAnswer {
  prompt: string;
  answer: string;
  entries: FsEntry[];
}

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
  favoritesMutation: (serverId: string) => ["s", serverId, "favorites", "mutate"] as const,
  search: (serverId: string, rootPath: string, query: string, opts: SearchQueryOpts) =>
    [
      "s",
      serverId,
      "search",
      rootPath,
      query,
      opts.regex,
      opts.showHidden,
      opts.includeIgnored,
    ] as const,
  ai: (
    serverId: string,
    rootPath: string,
    prompt: string,
    opts: Pick<SearchQueryOpts, "showHidden" | "includeIgnored">,
  ) => ["s", serverId, "ai", rootPath, prompt, opts.showHidden, opts.includeIgnored] as const,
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
  staleTime: Infinity,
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

export const searchQuery = (
  serverId: string,
  rootPath: string,
  filter: SearchFilter,
  query: string,
  opts: SearchQueryOpts,
) => ({
  queryKey: queryKeys.search(serverId, rootPath, query, opts),
  queryFn: ({ signal }: { signal: AbortSignal }) => {
    const params = searchFilterToParams(opts.regex ? { ...filter, regex: true } : filter, {
      showHidden: opts.showHidden,
      includeIgnored: opts.includeIgnored,
    });
    params.set("path", rootPath);
    return fetchJson<SearchResponse>(apiUrl(`/api/search?${params}`, serverId), { signal });
  },
  staleTime: 30_000,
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
  return qc.fetchQuery({ ...options, staleTime: 0 });
}

export function createIoQueryClient(on502?: () => void, gcTime = 5 * 60_000): QueryClient {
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
        gcTime,
        structuralSharing: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
}

function patchParentDirEntry(qc: QueryClient, serverId: string, updated: FsEntry): void {
  if (updated.path === "/") return;
  const parentKey = queryKeys.ls(serverId, parentDir(updated.path));
  const prev = qc.getQueryData<DirListing>(parentKey);
  if (!prev || !prev.entries.some((e) => e.path === updated.path && e !== updated)) return;
  qc.setQueryData<DirListing>(parentKey, {
    ...prev,
    entries: prev.entries.map((e) => (e.path === updated.path ? updated : e)),
  });
}

export function patchCachedEntry(qc: QueryClient, serverId: string, updated: FsEntry): void {
  patchParentDirEntry(qc, serverId, updated);
  const statKey = queryKeys.stat(serverId, updated.path);
  const prevStat = qc.getQueryData<FsEntry>(statKey);
  if ((prevStat !== undefined || updated.path === "/") && prevStat !== updated) {
    qc.setQueryData(statKey, updated);
  }
  qc.setQueriesData<SearchResponse>(
    {
      predicate: ({ queryKey: [p, sid, kind] }) =>
        p === "s" && sid === serverId && kind === "search",
    },
    (prev) =>
      prev?.results.some((e) => e.path === updated.path && e !== updated)
        ? { ...prev, results: prev.results.map((e) => (e.path === updated.path ? updated : e)) }
        : prev,
  );
  qc.setQueriesData<CachedAiAnswer>(
    {
      predicate: ({ queryKey: [p, sid, kind] }) => p === "s" && sid === serverId && kind === "ai",
    },
    (prev) =>
      prev?.entries.some((e) => e.path === updated.path && e !== updated)
        ? { ...prev, entries: prev.entries.map((e) => (e.path === updated.path ? updated : e)) }
        : prev,
  );
}

export function seedCachedEntry(qc: QueryClient, serverId: string, entry: FsEntry): void {
  const statKey = queryKeys.stat(serverId, entry.path);
  if (qc.getQueryData<FsEntry>(statKey) !== entry) qc.setQueryData(statKey, entry);
  patchParentDirEntry(qc, serverId, entry);
}

export function upsertCachedDirEntries(
  qc: QueryClient,
  serverId: string,
  dirPath: string,
  added: readonly FsEntry[],
  removedPaths?: readonly string[],
): void {
  for (const entry of added) seedCachedEntry(qc, serverId, entry);
  const parentKey = queryKeys.ls(serverId, dirPath);
  const prev = qc.getQueryData<DirListing>(parentKey);
  if (!prev || prev.error) return;
  const addedForDir = added.filter((e) => parentDir(e.path) === dirPath);
  const drop = new Set<string>([...(removedPaths ?? []), ...addedForDir.map((e) => e.path)]);
  if (drop.size === 0 && addedForDir.length === 0) return;
  const kept = prev.entries.filter((e) => !drop.has(e.path));
  if (addedForDir.length === 0 && kept.length === prev.entries.length) return;
  qc.setQueryData<DirListing>(parentKey, {
    ...prev,
    entries: sortEntries([...kept, ...addedForDir], "name", "asc"),
  });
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
    const hit = qc
      .getQueryData<DirListing>(queryKeys.ls(serverId, parentDir(path)))
      ?.entries.find((e) => e.path === path);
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
      (kind === "ls" || kind === "stat" || kind === "text" || kind === "search" || kind === "ai") &&
      roots.some((root) => isPathWithinRoot(path, root)),
  });
}

export function invalidateSearchUnder(
  qc: QueryClient,
  serverId: string,
  dirs: readonly string[],
  removedPaths?: readonly string[],
): void {
  if (dirs.length === 0 && !removedPaths?.length) return;
  if (removedPaths?.length) {
    qc.setQueriesData<CachedAiAnswer>(
      {
        predicate: ({ queryKey: [p, sid, kind] }) => p === "s" && sid === serverId && kind === "ai",
      },
      (prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.filter(
                (e) => !removedPaths.some((rp) => isPathWithinRoot(e.path, rp)),
              ),
            }
          : prev,
    );
  }
  void qc.invalidateQueries({
    predicate: ({ queryKey: [p, sid, kind, root] }) =>
      p === "s" &&
      sid === serverId &&
      kind === "search" &&
      typeof root === "string" &&
      (dirs.some((d) => isPathWithinRoot(d, root)) ||
        Boolean(removedPaths?.some((rp) => isPathWithinRoot(rp, root)))),
  });
}

export function isQueryCancelled(err: unknown): boolean {
  return isCancelledError(err) || isAbortError(err);
}
