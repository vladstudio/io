import {
  apiUrl,
  isPathWithinRoot,
  parentDir,
  type ColumnsResponse,
  type DirListing,
  type FsEntry,
} from "../../shared/types";
import { ApiError, fetchJson } from "../hooks/useActivities";

const MAX_CACHED_DIRS = 200;
const MAX_CACHED_STATS = 64;

interface CachedDir {
  listing: DirListing;
  stale: boolean;
}

interface InFlightDir {
  ac: AbortController;
  promise: Promise<DirListing>;
  waiters: number;
}

export function dirCacheKey(serverId: string, path: string): string {
  return `${encodeURIComponent(serverId)}:${path}`;
}

function listUrl(endpoint: "/api/columns" | "/api/ls", serverId: string, path?: string | null) {
  const params = new URLSearchParams({ hidden: "1", sort: "name", dir: "asc" });
  if (path) params.set("path", path);
  return apiUrl(`${endpoint}?${params}`, serverId);
}

function lruSet<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
  isPinned?: (key: string) => boolean,
) {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  for (const k of map.keys()) {
    if (map.size <= max) break;
    if (isPinned?.(k)) continue;
    map.delete(k);
  }
}

export function createDirCache(
  options: {
    on502?: () => void;
    isPinned?: (serverId: string, dirPath: string) => boolean;
  } = {},
) {
  const dirs = new Map<string, CachedDir>();
  const stats = new Map<string, FsEntry>();
  const inFlight = new Map<string, InFlightDir>();

  const isKeyPinned = options.isPinned
    ? (key: string) => {
        const sep = key.indexOf(":");
        return options.isPinned!(decodeURIComponent(key.slice(0, sep)), key.slice(sep + 1));
      }
    : undefined;

  const requestJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
    try {
      return await fetchJson<T>(url, init);
    } catch (err) {
      if (err instanceof ApiError && err.status === 502) options.on502?.();
      throw err;
    }
  };

  const seedDir = (serverId: string, listing: DirListing) =>
    lruSet(
      dirs,
      dirCacheKey(serverId, listing.path),
      // Never treat error listings as fresh so revisiting re-checks disk/permissions.
      { listing, stale: Boolean(listing.error) },
      MAX_CACHED_DIRS,
      isKeyPinned,
    );

  const patchParentListing = (serverId: string, updated: FsEntry): boolean => {
    if (updated.path === "/") return false;
    const parentKey = dirCacheKey(serverId, parentDir(updated.path));
    const parent = dirs.get(parentKey);
    if (!parent) return false;
    let hit = false;
    const entries = parent.listing.entries.map((e) => {
      if (e.path !== updated.path || e === updated) return e;
      hit = true;
      return updated;
    });
    if (!hit) return false;
    dirs.set(parentKey, { ...parent, listing: { ...parent.listing, entries } });
    return true;
  };

  const seedStat = (serverId: string, entry: FsEntry) => {
    lruSet(stats, dirCacheKey(serverId, entry.path), entry, MAX_CACHED_STATS);
    patchParentListing(serverId, entry);
  };

  const patchEntry = (serverId: string, updated: FsEntry): boolean => {
    const statKey = dirCacheKey(serverId, updated.path);
    const prevStat = stats.get(statKey);
    let changed = false;
    if ((prevStat !== undefined || updated.path === "/") && prevStat !== updated) {
      lruSet(stats, statKey, updated, MAX_CACHED_STATS);
      changed = true;
    }
    if (patchParentListing(serverId, updated)) changed = true;
    return changed;
  };

  const getDir = (serverId: string, dirPath: string): DirListing | undefined => {
    const key = dirCacheKey(serverId, dirPath);
    const entry = dirs.get(key);
    if (!entry) return undefined;
    dirs.delete(key);
    dirs.set(key, entry);
    return entry.listing;
  };

  const isStale = (serverId: string, dirPath: string): boolean =>
    dirs.get(dirCacheKey(serverId, dirPath))?.stale ?? true;

  const lookupEntry = (serverId: string, path: string): FsEntry | null => {
    if (path !== "/") {
      const parent = dirs.get(dirCacheKey(serverId, parentDir(path)))?.listing;
      const hit = parent?.entries.find((e) => e.path === path);
      if (hit) return hit;
    }
    return stats.get(dirCacheKey(serverId, path)) ?? null;
  };

  const joinInFlight = (item: InFlightDir, signal?: AbortSignal): Promise<DirListing> => {
    if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    item.waiters += 1;
    let released = false;
    const release = (aborted: boolean) => {
      if (released) return;
      released = true;
      item.waiters = Math.max(0, item.waiters - 1);
      if (aborted && item.waiters === 0) item.ac.abort();
    };
    if (!signal) return item.promise.finally(() => release(false));
    return new Promise<DirListing>((resolve, reject) => {
      const onAbort = () => {
        release(true);
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      item.promise.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          release(false);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          release(false);
          reject(err);
        },
      );
    });
  };

  const hydrateChain = async (
    serverId: string,
    rawPath: string | null,
    signal?: AbortSignal,
  ): Promise<ColumnsResponse> => {
    const res = await requestJson<ColumnsResponse>(listUrl("/api/columns", serverId, rawPath), {
      signal,
    });
    for (const col of res.columns) seedDir(serverId, col);
    if (res.selected) seedStat(serverId, res.selected);
    return res;
  };

  const fetchDir = (
    serverId: string,
    dirPath: string,
    { signal, force = false }: { signal?: AbortSignal; force?: boolean } = {},
  ): Promise<DirListing> => {
    const key = dirCacheKey(serverId, dirPath);
    if (!force) {
      const cached = dirs.get(key);
      if (cached && !cached.stale) return Promise.resolve(cached.listing);
      const active = inFlight.get(key);
      if (active) return joinInFlight(active, signal);
    } else {
      const prev = inFlight.get(key);
      if (prev) {
        prev.ac.abort();
        inFlight.delete(key);
      }
    }

    const ac = new AbortController();
    const promise = requestJson<DirListing>(listUrl("/api/ls", serverId, dirPath), {
      signal: ac.signal,
    })
      .then((listing) => {
        if (!ac.signal.aborted) seedDir(serverId, listing);
        return listing;
      })
      .finally(() => {
        if (inFlight.get(key)?.ac === ac) inFlight.delete(key);
      });

    const item: InFlightDir = { ac, promise, waiters: 0 };
    inFlight.set(key, item);
    promise.catch(() => {});
    return joinInFlight(item, signal);
  };

  const fetchStat = async (
    serverId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<FsEntry> => {
    const entry = await requestJson<FsEntry>(
      apiUrl(`/api/stat?${new URLSearchParams({ path })}`, serverId),
      { signal },
    );
    seedStat(serverId, entry);
    return entry;
  };

  const markStale = (serverId: string, dirPaths?: readonly string[]) => {
    if (dirPaths) {
      for (const p of dirPaths) {
        const key = dirCacheKey(serverId, p);
        const cached = dirs.get(key);
        if (cached && !cached.stale) dirs.set(key, { ...cached, stale: true });
      }
      return;
    }
    const prefix = `${encodeURIComponent(serverId)}:`;
    for (const [key, cached] of dirs) {
      if (key.startsWith(prefix) && !cached.stale) dirs.set(key, { ...cached, stale: true });
    }
  };

  const evictSubtree = (serverId: string, roots: readonly string[]) => {
    if (roots.length === 0) return;
    const prefix = `${encodeURIComponent(serverId)}:`;
    const matches = (key: string) =>
      key.startsWith(prefix) &&
      roots.some((root) => isPathWithinRoot(key.slice(prefix.length), root));
    for (const key of dirs.keys()) {
      if (matches(key)) dirs.delete(key);
    }
    for (const key of stats.keys()) {
      if (matches(key)) stats.delete(key);
    }
  };

  const abortAll = () => {
    for (const item of inFlight.values()) item.ac.abort();
    inFlight.clear();
  };

  return {
    getDir,
    isStale,
    lookupEntry,
    seedDir,
    seedStat,
    patchEntry,
    hydrateChain,
    fetchDir,
    fetchStat,
    markStale,
    evictSubtree,
    abortAll,
  };
}

export type DirCache = ReturnType<typeof createDirCache>;
