import { LOCAL_SERVER_ID, isPathWithinRoot, type SortBy, type SortDir } from "../shared/types";

export interface ListQuery {
  showHidden: boolean;
  sortBy: SortBy;
  sortDir: SortDir;
}

export interface MutationResult {
  dirs: string[];
  selectPath?: string;
  removedPaths?: string[];
}

export type SelectMode = "single" | "toggle" | "range";

export interface Store<T> {
  get: () => T;
  set: (updater: T | ((prev: T) => T)) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => state,
    set: (updater) => {
      const next = typeof updater === "function" ? (updater as (prev: T) => T)(state) : updater;
      if (Object.is(next, state)) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface AbortSlot {
  abort: () => void;
  hasActive: () => boolean;
  start: () => {
    signal: AbortSignal;
    isCurrent: () => boolean;
    done: () => void;
  };
}

export function createAbortSlot(parentSignal: () => AbortSignal): AbortSlot {
  let current: AbortController | null = null;
  return {
    abort() {
      current?.abort();
      current = null;
    },
    hasActive: () => current !== null,
    start() {
      current?.abort();
      const ac = new AbortController();
      current = ac;
      const signal = AbortSignal.any([parentSignal(), ac.signal]);
      return {
        signal,
        isCurrent: () => current === ac,
        done: () => {
          if (current === ac) current = null;
        },
      };
    },
  };
}

export interface UrlSearchState {
  root: string;
  open?: string;
  query: string;
  kind: "filter" | "ai";
  regex?: boolean;
  ignored?: boolean;
}

export interface UrlLocation {
  serverId: string;
  path: string | null;
  search?: UrlSearchState;
}

const SEARCH_URL_KEYS = ["search", "open", "q", "regex", "ai", "ignored", "root"] as const;

export function readUrlLocation(): UrlLocation {
  const params = new URLSearchParams(window.location.search);
  const serverId = params.get("server")?.trim() || LOCAL_SERVER_ID;
  const rawPath = params.get("path");
  const rawSearch = params.get("search")?.trim();
  const rawOpen = params.get("open")?.trim();
  let path = rawPath;
  let search: UrlSearchState | undefined;
  if (rawSearch) {
    const root = rawSearch === "1" ? rawPath : rawSearch;
    if (root) {
      if (!path) path = root;
      const open =
        rawOpen &&
        isPathWithinRoot(rawOpen, root) &&
        Boolean(path) &&
        isPathWithinRoot(path!, rawOpen) &&
        rawOpen !== path
          ? rawOpen
          : undefined;
      const kind = params.get("ai") === "1" ? "ai" : "filter";
      search = {
        root,
        ...(open && { open }),
        query: params.get("q") ?? "",
        kind,
        ...(kind === "filter" && params.get("regex") === "1" && { regex: true }),
        ...(params.get("ignored") === "1" && { ignored: true }),
      };
    }
  }
  return {
    serverId,
    path,
    ...(search && { search }),
  };
}

export function writeUrlLocation(
  path: string | null,
  serverId: string,
  replace = false,
  search: UrlSearchState | null = null,
): void {
  const prev = readUrlLocation();
  const params = new URLSearchParams(window.location.search);
  if (path) params.set("path", path);
  else params.delete("path");
  if (serverId === LOCAL_SERVER_ID) params.delete("server");
  else params.set("server", serverId);
  for (const key of SEARCH_URL_KEYS) params.delete(key);
  if (search) {
    params.set("search", search.root === path ? "1" : search.root);
    if (search.open && search.open !== path) params.set("open", search.open);
    if (search.query) params.set("q", search.query);
    if (search.kind === "ai") params.set("ai", "1");
    else if (search.regex) params.set("regex", "1");
    if (search.ignored) params.set("ignored", "1");
  }
  const qs = params.toString();
  const next = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  const curState =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as {
          ioPrevPath?: string | null;
          ioPrevServerId?: string;
          ioPrevSearch?: UrlSearchState;
        })
      : null;

  if (replace) {
    // replaceState never alters history entry i - 1, so preserve ioPrev* verbatim.
    window.history.replaceState(
      {
        ioPath: path,
        ioServerId: serverId,
        ...(search && { ioSearch: search }),
        ioPrevPath: curState?.ioPrevPath ?? null,
        ioPrevServerId: curState?.ioPrevServerId ?? LOCAL_SERVER_ID,
        ...(curState?.ioPrevSearch && { ioPrevSearch: curState.ioPrevSearch }),
      },
      "",
      next,
    );
  } else {
    window.history.pushState(
      {
        ioPath: path,
        ioServerId: serverId,
        ...(search && { ioSearch: search }),
        ioPrevPath: prev.path,
        ioPrevServerId: prev.serverId,
        ...(prev.search && { ioPrevSearch: prev.search }),
      },
      "",
      next,
    );
  }
}
