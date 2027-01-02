import { LOCAL_SERVER_ID, type SortBy, type SortDir } from "../shared/types";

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

export function readUrlLocation(): { serverId: string; path: string | null } {
  const params = new URLSearchParams(window.location.search);
  return {
    serverId: params.get("server")?.trim() || LOCAL_SERVER_ID,
    path: params.get("path"),
  };
}

export function writeUrlLocation(path: string | null, serverId: string, replace = false): void {
  const prev = readUrlLocation();
  const params = new URLSearchParams(window.location.search);
  if (path) params.set("path", path);
  else params.delete("path");
  if (serverId === LOCAL_SERVER_ID) params.delete("server");
  else params.set("server", serverId);
  params.delete("root");
  const qs = params.toString();
  const next = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  const curState =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as {
          ioPrevPath?: string | null;
          ioPrevServerId?: string;
        })
      : null;

  if (replace) {
    // replaceState never alters history entry i - 1, so preserve ioPrev* verbatim.
    window.history.replaceState(
      {
        ioPath: path,
        ioServerId: serverId,
        ioPrevPath: curState?.ioPrevPath ?? null,
        ioPrevServerId: curState?.ioPrevServerId ?? LOCAL_SERVER_ID,
      },
      "",
      next,
    );
  } else {
    window.history.pushState(
      {
        ioPath: path,
        ioServerId: serverId,
        ioPrevPath: prev.path,
        ioPrevServerId: prev.serverId,
      },
      "",
      next,
    );
  }
}
