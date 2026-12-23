import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import { toast } from "vui";
import {
  LOCAL_SERVER,
  LOCAL_SERVER_ID,
  apiUrl,
  archiveDownloadUrl,
  filterEntries,
  isDirEntry,
  isPathWithinRoot,
  parentDir,
  type ClipboxEntry,
  type ColumnsResponse,
  type DirListing,
  type FavoriteEntry,
  type FavoritesResponse,
  type FsEntry,
  type PreparedArchiveResponse,
  type ServerInfo,
  type ServersResponse,
  type ServerWsMessage,
  type SortBy,
  type SortDir,
} from "../../shared/types";
import {
  addClipboxEntries,
  areClipboxEntriesEqual,
  canCopyClipboxTo,
  canMoveClipboxTo,
  clipboxStorageKey,
  entryNameFromPath,
  loadStoredClipboxPaths,
  reconcileClipboxMutation,
  removeClipboxPaths,
  saveStoredClipboxPaths,
} from "../clipbox";
import {
  getColumnFilter,
  getColumnVisibleEntries,
  pruneFiltersToColumns,
  reconcileFiltersOnLoad,
  resolveActiveColIdx,
  setColumnFilter,
  type ColumnFilters,
} from "./columnFilters";
import {
  expandShiftSelection,
  isHiddenPath,
  pruneSelectionForDir,
  pruneSelectionToFilter,
  rangeSelectToPath,
  reconcileSelectionToColumns,
  resetSelection,
  resolveHiddenToggle,
  stepFocusSelection,
  toggleSelectionPath,
  type SelectionState,
} from "./selection";
import {
  ApiError,
  isAbortError,
  triggerDownload,
  uploadWithProgress,
  useActivities,
} from "./useActivities";

export { ApiError };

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

export interface ColumnsState {
  serverId: string;
  servers: ServerInfo[];
  serversLoading: boolean;
  configError?: string;
  columns: DirListing[];
  focused: FsEntry | null;
  activePath: string;
  selection: SelectionState;
  inspectFolder: FsEntry | null;
  filters: ColumnFilters;
  prefs: ListQuery;
  loading: boolean;
  favorites: FavoriteEntry[];
  favoritesLoading: boolean;
  favoritesError: string | null;
  clipbox: ClipboxEntry[];
}

function buildClipboxStubs(paths: readonly string[]): ClipboxEntry[] {
  return paths.map((path) => ({
    path,
    name: entryNameFromPath(path),
    entry: null,
  }));
}

function emptyWorkspaceFields(serverId: string, clipPaths: readonly string[], loading: boolean) {
  return {
    serverId,
    columns: [] as DirListing[],
    focused: null as FsEntry | null,
    activePath: "",
    selection: resetSelection(null),
    inspectFolder: null as FsEntry | null,
    filters: {} as ColumnFilters,
    loading,
    favorites: [] as FavoriteEntry[],
    favoritesLoading: false,
    favoritesError: null as string | null,
    clipbox: buildClipboxStubs(clipPaths),
  };
}

export function createInitialColumnsState(
  initialClipboxPaths?: readonly string[],
  serverId = LOCAL_SERVER_ID,
): ColumnsState {
  const clipPaths = initialClipboxPaths ?? loadStoredClipboxPaths(serverId);
  return {
    servers: [LOCAL_SERVER],
    serversLoading: true,
    prefs: { showHidden: true, sortBy: "name", sortDir: "asc" },
    ...emptyWorkspaceFields(serverId, clipPaths, true),
  };
}

function resetStateForServer(
  state: ColumnsState,
  nextServerId: string,
  initialClipboxPaths: readonly string[] = loadStoredClipboxPaths(nextServerId),
): ColumnsState {
  return {
    ...state,
    ...emptyWorkspaceFields(nextServerId, initialClipboxPaths, false),
  };
}

function withColumns(
  state: ColumnsState,
  columns: DirListing[],
  filters: ColumnFilters = state.filters,
): ColumnsState {
  return {
    ...state,
    columns,
    filters: pruneFiltersToColumns(filters, columns),
  };
}

export function applyEntryUpdated(state: ColumnsState, updated: FsEntry): ColumnsState {
  const focused = state.focused?.path === updated.path ? updated : state.focused;
  const inspectFolder = state.inspectFolder?.path === updated.path ? updated : state.inspectFolder;
  const parent = parentDir(updated.path);
  let columnsChanged = false;
  const columns = state.columns.map((col) => {
    if (col.path !== parent) return col;
    let entryChanged = false;
    const entries = col.entries.map((e) => {
      if (e.path !== updated.path || e === updated) return e;
      entryChanged = true;
      return updated;
    });
    if (!entryChanged) return col;
    columnsChanged = true;
    return { ...col, entries };
  });

  if (focused === state.focused && inspectFolder === state.inspectFolder && !columnsChanged) {
    return state;
  }
  return {
    ...state,
    focused,
    inspectFolder,
    columns: columnsChanged ? columns : state.columns,
  };
}

export function beginFocusEntry(
  state: ColumnsState,
  entry: FsEntry | null,
  columnIndex: number,
  opts?: { colPath?: string; selection?: SelectionState },
): { state: ColumnsState; needsLs: boolean } {
  const base: ColumnsState = {
    ...state,
    focused: entry,
    activePath: entry ? entry.path : (opts?.colPath ?? state.activePath),
    selection: opts?.selection ?? state.selection,
    inspectFolder: null,
    loading: false,
  };

  if (!entry || !isDirEntry(entry)) {
    return {
      state: withColumns(base, state.columns.slice(0, columnIndex + 1)),
      needsLs: false,
    };
  }

  if (state.columns[columnIndex + 1]?.path === entry.path) {
    const nextCols =
      state.columns.length > columnIndex + 2
        ? state.columns.slice(0, columnIndex + 2)
        : state.columns;
    return { state: withColumns(base, nextCols), needsLs: false };
  }

  return { state: { ...base, loading: true }, needsLs: true };
}

export function finishOpenDir(
  state: ColumnsState,
  columnIndex: number,
  listing: DirListing,
): ColumnsState {
  return withColumns({ ...state, loading: false }, [
    ...state.columns.slice(0, columnIndex + 1),
    listing,
  ]);
}

export function applyLoadedChain(
  state: ColumnsState,
  res: ColumnsResponse,
  options: {
    prevFocusedNull: boolean;
    prevActivePath: string;
    query: ListQuery;
    clearFilter?: boolean;
    revealSelected?: boolean;
    resetPanel?: boolean;
    preserveSelection?: SelectionState;
  },
): {
  state: ColumnsState;
  urlPath: string;
  truncated?: {
    colIdx: number;
    colPath: string;
    fallback: FsEntry | null;
    needsLs: boolean;
  };
} {
  const resolution = reconcileFiltersOnLoad({
    filters: state.filters,
    columns: res.columns,
    selected: res.selected,
    prevFocusedNull: options.prevFocusedNull,
    prevActivePath: options.prevActivePath,
    clearFilter: options.clearFilter,
    revealSelected: options.revealSelected,
  });

  if (resolution.truncated) {
    const { columns: truncatedCols, colIdx, colPath, fallback } = resolution.truncated;
    const focusOutcome = beginFocusEntry(
      withColumns(state, truncatedCols, resolution.filters),
      fallback,
      colIdx,
      { colPath, selection: resetSelection(fallback?.path ?? null) },
    );
    return {
      state: focusOutcome.state,
      urlPath: fallback ? fallback.path : colPath,
      truncated: { colIdx, colPath, fallback, needsLs: focusOutcome.needsLs },
    };
  }

  const leafPathMatches = res.columns.length > 0 && res.columns.at(-1)?.path === res.activePath;
  const resetPanel = Boolean(options.resetPanel) && leafPathMatches;
  const keepNullFocus =
    !resetPanel &&
    !options.clearFilter &&
    !options.revealSelected &&
    options.prevFocusedNull &&
    options.prevActivePath === res.activePath &&
    leafPathMatches;

  const focused = resetPanel || keepNullFocus ? null : res.selected;
  const selection =
    resetPanel || keepNullFocus
      ? resetSelection(null)
      : options.preserveSelection
        ? reconcileSelectionToColumns(
            options.preserveSelection,
            res.columns,
            res.columns.map((c) => getColumnVisibleEntries(c, resolution.filters)),
          )
        : resetSelection(res.selected?.path ?? null);

  const prevInspect = state.inspectFolder;
  const keepInspect =
    !resetPanel &&
    !options.clearFilter &&
    prevInspect &&
    (options.query.showHidden || !isHiddenPath(prevInspect.path)) &&
    res.columns.some((c) => c.path === prevInspect.path);

  return {
    state: withColumns(
      {
        ...state,
        focused,
        activePath: res.activePath,
        selection,
        inspectFolder: keepInspect ? prevInspect : null,
        loading: false,
      },
      res.columns,
      resolution.filters,
    ),
    urlPath: res.activePath,
  };
}

export function applyWatchedDirUpdate(
  state: ColumnsState,
  changedDir: string,
  updated: DirListing,
): {
  state: ColumnsState;
  refreshInspectPath?: string;
  focusFallback?: {
    colIdx: number;
    colPath: string;
    entry: FsEntry | null;
    needsLs: boolean;
  };
} | null {
  const idx = state.columns.findIndex((c) => c.path === changedDir);
  if (idx === -1) return null;

  let nextState = withColumns(
    state,
    state.columns.map((col) => (col.path === changedDir ? updated : col)),
  );
  const visibleEntries = getColumnVisibleEntries(updated, nextState.filters);
  const validInDir = new Set(visibleEntries.map((e) => e.path));

  if (nextState.clipbox.some((c) => parentDir(c.path) === changedDir)) {
    const byPath = new Map(updated.entries.map((e) => [e.path, e]));
    let clipChanged = false;
    const nextClip = nextState.clipbox.map((c) => {
      if (parentDir(c.path) !== changedDir) return c;
      const fresh = byPath.get(c.path);
      if (!fresh) return c;
      const candidate: ClipboxEntry = { path: fresh.path, name: fresh.name, entry: fresh };
      if (areClipboxEntriesEqual([c], [candidate])) return c;
      clipChanged = true;
      return candidate;
    });
    if (clipChanged) nextState = { ...nextState, clipbox: nextClip };
  }

  // Update or reassign focused entry if it lives inside changedDir.
  if (
    nextState.focused &&
    nextState.focused.path !== changedDir &&
    parentDir(nextState.focused.path) === changedDir
  ) {
    const match = visibleEntries.find((e) => e.path === nextState.focused?.path);
    if (match) {
      nextState = { ...nextState, focused: match };
    } else {
      const oldCol = state.columns[idx];
      const oldVisible = oldCol ? getColumnVisibleEntries(oldCol, state.filters) : [];
      const oldIdx = oldVisible.findIndex((e) => e.path === nextState.focused?.path);
      const fallback =
        visibleEntries.length > 0
          ? (visibleEntries[Math.min(Math.max(oldIdx, 0), visibleEntries.length - 1)] ?? null)
          : null;
      const nextSel = pruneSelectionForDir(
        nextState.selection,
        changedDir,
        validInDir,
        fallback?.path ?? null,
        true,
      );
      const focusOutcome = beginFocusEntry(nextState, fallback, idx, {
        colPath: changedDir,
        selection: nextSel ?? undefined,
      });
      return {
        state: focusOutcome.state,
        focusFallback: {
          colIdx: idx,
          colPath: changedDir,
          entry: fallback,
          needsLs: focusOutcome.needsLs,
        },
      };
    }
  }

  // Sync open folder info inspector when its folder or parent updates.
  let refreshInspectPath: string | undefined;
  if (nextState.inspectFolder) {
    const inspected = nextState.inspectFolder;
    if (inspected.path !== changedDir && parentDir(inspected.path) === changedDir) {
      const match = updated.entries.find((e) => e.path === inspected.path);
      nextState = { ...nextState, inspectFolder: match ?? null };
    } else if (inspected.path === changedDir) {
      if (updated.error) {
        nextState = { ...nextState, inspectFolder: null };
      } else {
        refreshInspectPath = changedDir;
      }
    }
  }

  const prunedSel = pruneSelectionForDir(nextState.selection, changedDir, validInDir, null, false);
  if (prunedSel) nextState = { ...nextState, selection: prunedSel };

  return { state: nextState, refreshInspectPath };
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(res.status, body?.error || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return fetchJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

function listParams(query: ListQuery, path?: string | null): URLSearchParams {
  const params = new URLSearchParams({
    hidden: query.showHidden ? "1" : "0",
    sort: query.sortBy,
    dir: query.sortDir,
  });
  if (path) params.set("path", path);
  return params;
}

function statPath(path: string, serverId: string, signal?: AbortSignal): Promise<FsEntry> {
  return fetchJson<FsEntry>(apiUrl(`/api/stat?${new URLSearchParams({ path })}`, serverId), {
    signal,
  });
}

function lsPath(
  path: string,
  query: ListQuery,
  serverId: string,
  signal?: AbortSignal,
): Promise<DirListing> {
  return fetchJson<DirListing>(apiUrl(`/api/ls?${listParams(query, path)}`, serverId), {
    signal,
  });
}

function stepVerticalEntry(
  entries: FsEntry[],
  rowIdx: number,
  direction: "up" | "down",
): FsEntry | undefined {
  if (entries.length === 0) return undefined;
  const nextIdx =
    direction === "down"
      ? rowIdx === -1
        ? 0
        : Math.min(rowIdx + 1, entries.length - 1)
      : rowIdx <= 0
        ? 0
        : rowIdx - 1;
  return entries[nextIdx];
}

function readUrlLocation(): { serverId: string; path: string | null } {
  const params = new URLSearchParams(window.location.search);
  return {
    serverId: params.get("server")?.trim() || LOCAL_SERVER_ID,
    path: params.get("path"),
  };
}

function writeUrlLocation(path: string | null, serverId: string, replace = false) {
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
          ioPath?: string | null;
          ioServerId?: string;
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

function createColumnsController({
  runActivity,
  setWsConnected,
}: {
  runActivity: ReturnType<typeof useActivities>["runActivity"];
  setWsConnected: Dispatch<SetStateAction<boolean>>;
}) {
  const initialLoc =
    typeof window !== "undefined" ? readUrlLocation() : { serverId: LOCAL_SERVER_ID, path: null };
  const store = createStore(createInitialColumnsState(undefined, initialLoc.serverId));
  let ws: WebSocket | null = null;
  let wsCleanup: (() => void) | null = null;
  let serverSeq = 0;
  let serversSeq = 0;
  let navSeq = 0;
  let chainSeq = 0;
  let connectAbort: AbortController | null = null;
  let navAbort: AbortController | null = null;
  let favSeq = 0;
  let favAbort: AbortController | null = null;
  let clipSeq = 0;
  let clipAbort: AbortController | null = null;
  const watchSeq = new Map<string, number>();
  const lastPathByServer = new Map<string, string>();

  const patchServerInfo = (info: ServerInfo) => {
    store.set((s) => {
      const idx = s.servers.findIndex((srv) => srv.id === info.id);
      if (idx === -1) return s;
      const next = [...s.servers];
      next[idx] = info;
      return { ...s, servers: next };
    });
  };

  const setIfServer = (targetServerId: string, updater: (prev: ColumnsState) => ColumnsState) => {
    store.set((s) => (s.serverId === targetServerId ? updater(s) : s));
  };

  const refreshServers = async (): Promise<ServersResponse | null> => {
    const seq = ++serversSeq;
    store.set((s) => (s.serversLoading ? s : { ...s, serversLoading: true }));
    try {
      const res = await fetchJson<ServersResponse>("/api/servers");
      if (seq !== serversSeq) return null;
      store.set((s) => ({
        ...s,
        servers: res.servers,
        serversLoading: false,
        configError: res.configError,
      }));
      return res;
    } catch {
      if (seq === serversSeq) {
        store.set((s) => (s.serversLoading ? { ...s, serversLoading: false } : s));
      }
      return null;
    }
  };

  const setInspectFolder = (next: FsEntry | null) => {
    store.set((s) => (s.inspectFolder === next ? s : { ...s, inspectFolder: next }));
  };

  const updateEntry = (updated: FsEntry, opServerId = store.get().serverId) => {
    setIfServer(opServerId, (s) => applyEntryUpdated(s, updated));
  };

  const updateClipbox = (
    nextOrUpdater: ClipboxEntry[] | ((prev: ClipboxEntry[]) => ClipboxEntry[]),
    persist = true,
    targetServerId = store.get().serverId,
  ) => {
    const cur = store.get();
    if (cur.serverId !== targetServerId) return;
    const prev = cur.clipbox;
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
    if (next === prev || areClipboxEntriesEqual(prev, next)) return;
    setIfServer(targetServerId, (s) => ({ ...s, clipbox: next }));
    if (persist) {
      const prevPaths = prev.map((c) => c.path);
      const nextPaths = next.map((c) => c.path);
      if (prevPaths.length !== nextPaths.length || prevPaths.some((p, i) => p !== nextPaths[i])) {
        saveStoredClipboxPaths(nextPaths, targetServerId);
      }
    }
  };

  const openDirColumn = async (
    dirPath: string,
    columnIndex: number,
    seq: number,
    signal: AbortSignal,
    query: ListQuery,
    targetServerId: string,
  ) => {
    try {
      const listing = await lsPath(dirPath, query, targetServerId, signal);
      if (seq !== navSeq || store.get().serverId !== targetServerId) return;
      store.set((s) => finishOpenDir(s, columnIndex, listing));
    } catch (err) {
      if (seq !== navSeq || store.get().serverId !== targetServerId || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : "Failed to open folder");
    } finally {
      if (seq === navSeq && store.get().serverId === targetServerId) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
    }
  };

  const commitFocusTransition = (
    prevFocusedPath: string | null,
    nextState: ColumnsState,
    needsLs: boolean,
    entry: FsEntry | null,
    columnIndex: number,
    colPath: string | undefined,
    replaceUrl: boolean | undefined,
  ) => {
    const seq = ++navSeq;
    const targetServerId = nextState.serverId;
    navAbort?.abort();
    navAbort = null;

    store.set(nextState);

    if (!entry) {
      if (colPath) writeUrlLocation(colPath, targetServerId, replaceUrl);
      return Promise.resolve();
    }
    if (prevFocusedPath !== entry.path) writeUrlLocation(entry.path, targetServerId, replaceUrl);
    if (!needsLs) return Promise.resolve();

    const ac = new AbortController();
    navAbort = ac;
    return openDirColumn(entry.path, columnIndex, seq, ac.signal, nextState.prefs, targetServerId);
  };

  const focusEntryInColumn = (
    entry: FsEntry | null,
    columnIndex: number,
    opts?: {
      replaceUrl?: boolean;
      colPath?: string;
      selection?: SelectionState;
      filters?: ColumnFilters;
    },
  ) => {
    const cur = store.get();
    const base = opts?.filters ? { ...cur, filters: opts.filters } : cur;
    const transition = beginFocusEntry(base, entry, columnIndex, opts);
    return commitFocusTransition(
      cur.focused?.path ?? null,
      transition.state,
      transition.needsLs,
      entry,
      columnIndex,
      opts?.colPath,
      opts?.replaceUrl,
    );
  };

  const loadChain = async (
    targetPath: string | null,
    options?: {
      replaceUrl?: boolean;
      clearFilter?: boolean;
      revealSelected?: boolean;
      resetPanel?: boolean;
      preserveSelection?: SelectionState;
      prefsOverride?: ListQuery;
    },
  ) => {
    const start = store.get();
    const targetServerId = start.serverId;
    const query = options?.prefsOverride ?? start.prefs;
    const prevFocusedNull = start.focused === null;
    const prevActivePath = start.activePath;
    const myChainSeq = ++chainSeq;
    const seq = ++navSeq;
    navAbort?.abort();

    const ac = new AbortController();
    navAbort = ac;

    store.set((s) => ({
      ...s,
      ...(options?.prefsOverride ? { prefs: options.prefsOverride } : null),
      loading: true,
    }));

    try {
      const res = await fetchJson<ColumnsResponse>(
        apiUrl(`/api/columns?${listParams(query, targetPath)}`, targetServerId),
        { signal: ac.signal },
      );
      if (seq !== navSeq || myChainSeq !== chainSeq || store.get().serverId !== targetServerId) {
        return false;
      }

      const outcome = applyLoadedChain(store.get(), res, {
        prevFocusedNull,
        prevActivePath,
        query,
        clearFilter: options?.clearFilter,
        revealSelected: options?.revealSelected,
        resetPanel: options?.resetPanel,
        preserveSelection: options?.preserveSelection,
      });

      store.set(outcome.state);
      lastPathByServer.set(targetServerId, outcome.urlPath);
      writeUrlLocation(
        outcome.urlPath,
        targetServerId,
        outcome.truncated ? true : options?.replaceUrl,
      );

      if (outcome.truncated?.needsLs && outcome.truncated.fallback) {
        await openDirColumn(
          outcome.truncated.fallback.path,
          outcome.truncated.colIdx,
          seq,
          ac.signal,
          query,
          targetServerId,
        );
      }
      return seq === navSeq && myChainSeq === chainSeq && store.get().serverId === targetServerId;
    } catch (err) {
      if (seq !== navSeq || store.get().serverId !== targetServerId || isAbortError(err)) {
        return false;
      }
      if (err instanceof ApiError && err.status === 502) {
        void refreshServers();
      }
      toast.error(err instanceof Error ? err.message : "Failed to load directory");
      return false;
    } finally {
      if (seq === navSeq && store.get().serverId === targetServerId) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
    }
  };

  const applyPrefs = (next: ListQuery) => {
    const cur = store.get();
    const prev = cur.prefs;
    if (
      next.showHidden === prev.showHidden &&
      next.sortBy === prev.sortBy &&
      next.sortDir === prev.sortDir
    ) {
      return;
    }
    if (!cur.activePath) {
      store.set((s) => ({ ...s, prefs: next }));
      return;
    }
    if (next.showHidden !== prev.showHidden) {
      const affectedDir = !next.showHidden
        ? resolveHiddenToggle({
            columns: cur.columns,
            focused: cur.focused,
            selectedPaths: cur.selection.selectedPaths,
          })
        : null;
      void loadChain(affectedDir ?? cur.activePath, {
        replaceUrl: true,
        resetPanel: Boolean(affectedDir),
        preserveSelection: affectedDir ? undefined : cur.selection,
        prefsOverride: next,
      });
      return;
    }
    void loadChain(cur.activePath, { replaceUrl: true, prefsOverride: next });
  };

  const setShowHidden = (updater: SetStateAction<boolean>) => {
    const cur = store.get().prefs;
    const showHidden = typeof updater === "function" ? updater(cur.showHidden) : updater;
    applyPrefs({ ...cur, showHidden });
  };

  const setSortBy = (sortBy: SortBy) => {
    applyPrefs({ ...store.get().prefs, sortBy });
  };

  const setSortDir = (sortDir: SortDir) => {
    applyPrefs({ ...store.get().prefs, sortDir });
  };

  const refreshFavorites = async (targetServerId = store.get().serverId) => {
    const seq = ++favSeq;
    favAbort?.abort();
    const ac = new AbortController();
    favAbort = ac;
    setIfServer(targetServerId, (s) => ({ ...s, favoritesLoading: true, favoritesError: null }));
    try {
      const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", targetServerId), {
        signal: ac.signal,
      });
      if (seq === favSeq) {
        setIfServer(targetServerId, (s) => ({
          ...s,
          favorites: res.favorites,
          favoritesLoading: false,
          favoritesError: null,
        }));
      }
    } catch (err) {
      if (isAbortError(err) || seq !== favSeq || store.get().serverId !== targetServerId) return;
      if (err instanceof ApiError && err.status === 502) {
        void refreshServers();
      }
      setIfServer(targetServerId, (s) => ({
        ...s,
        favoritesLoading: false,
        favoritesError: err instanceof Error ? err.message : "Failed to load favorites",
      }));
    }
  };

  const toggleFavorites = async (paths: string[], add: boolean) => {
    if (paths.length === 0) return;
    const opServerId = store.get().serverId;
    const seq = ++favSeq;
    favAbort?.abort();
    try {
      const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", opServerId), {
        method: add ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths }),
      });
      if (seq === favSeq) {
        setIfServer(opServerId, (s) => ({
          ...s,
          favorites: res.favorites,
          favoritesLoading: false,
          favoritesError: null,
        }));
      }
      const verb = add ? "Added" : "Removed";
      const prep = add ? "to" : "from";
      toast(
        paths.length === 1
          ? `${verb} ${prep} favorites`
          : `${verb} ${paths.length} ${prep} favorites`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : add
            ? "Failed to add favorite"
            : "Failed to remove favorite",
      );
    }
  };

  const refreshClipbox = async (targetServerId = store.get().serverId) => {
    const cur = store.get();
    if (cur.serverId !== targetServerId) return;
    const paths = cur.clipbox.map((c) => c.path);
    if (paths.length === 0) return;
    const seq = ++clipSeq;
    clipAbort?.abort();
    const ac = new AbortController();
    clipAbort = ac;
    try {
      const resolved = await Promise.all(
        paths.map(async (p): Promise<ClipboxEntry> => {
          try {
            const entry = await statPath(p, targetServerId, ac.signal);
            return { path: entry.path, name: entry.name, entry };
          } catch (err) {
            if (isAbortError(err)) throw err;
            return { path: p, name: entryNameFromPath(p), entry: null };
          }
        }),
      );
      if (seq === clipSeq && store.get().serverId === targetServerId) {
        updateClipbox(resolved, true, targetServerId);
      }
    } catch {
      // Ignore abort / background refresh errors
    }
  };

  const toggleClipbox = (entries: FsEntry[], add: boolean) => {
    const valid = entries.filter((e) => e.path !== "/");
    if (valid.length === 0) return;
    clipSeq += 1;
    clipAbort?.abort();
    if (add) {
      updateClipbox((prev) => addClipboxEntries(prev, valid));
      toast(valid.length === 1 ? "Added to clipbox" : `Added ${valid.length} to clipbox`);
    } else {
      updateClipbox((prev) =>
        removeClipboxPaths(
          prev,
          valid.map((e) => e.path),
        ),
      );
      toast(valid.length === 1 ? "Removed from clipbox" : `Removed ${valid.length} from clipbox`);
    }
  };

  const removeFromClipbox = (targetPath: string) => {
    clipSeq += 1;
    clipAbort?.abort();
    updateClipbox((prev) => removeClipboxPaths(prev, [targetPath]));
  };

  const clearClipbox = () => {
    clipSeq += 1;
    clipAbort?.abort();
    updateClipbox([]);
  };

  const activeColIdx = (cur = store.get()) =>
    resolveActiveColIdx(cur.columns, cur.focused?.path ?? null);

  const getActiveFilter = () => {
    const cur = store.get();
    const idx = activeColIdx(cur);
    const col = idx >= 0 ? cur.columns[idx] : undefined;
    return col ? getColumnFilter(cur.filters, col.path) : "";
  };

  const changeFilter = (updater: SetStateAction<string>) => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    if (!col) return;

    const curFilter = getColumnFilter(cur.filters, col.path);
    const nextFilter = typeof updater === "function" ? updater(curFilter) : updater;
    if (nextFilter === curFilter) return;

    const nextFilters = setColumnFilter(cur.filters, col.path, nextFilter);
    const visible = filterEntries(col.entries, nextFilter);
    const curFocusInVisible =
      cur.focused && parentDir(cur.focused.path) === col.path
        ? visible.find((e) => e.path === cur.focused!.path)
        : undefined;
    const nextFocused = curFocusInVisible ?? visible[0] ?? null;
    const nextSelection = pruneSelectionToFilter(
      cur.selection,
      visible.map((e) => e.path),
      nextFocused?.path ?? null,
      nextFocused?.path !== cur.focused?.path,
    );
    void focusEntryInColumn(nextFocused, colIdx, {
      replaceUrl: true,
      colPath: col.path,
      selection: nextSelection,
      filters: nextFilters,
    });
  };

  const visiblePathsFor = (cur: ColumnsState, colPath: string): string[] | null => {
    const col = cur.columns.find((c) => c.path === colPath);
    return col ? getColumnVisibleEntries(col, cur.filters).map((e) => e.path) : null;
  };

  const setColumnFilterValue = (colPath: string, value: string) => {
    const cur = store.get();
    const col = cur.columns.find((c) => c.path === colPath);
    if (!col) return;

    const nextFilters = setColumnFilter(cur.filters, colPath, value);
    if (nextFilters === cur.filters) return;

    const visiblePaths = getColumnVisibleEntries(col, nextFilters).map((e) => e.path);
    const hasSelInCol =
      cur.selection.selectedPaths.length > 0 &&
      parentDir(cur.selection.selectedPaths[0]!) === colPath;
    const nextSelection = hasSelInCol
      ? pruneSelectionToFilter(cur.selection, visiblePaths, null, false)
      : cur.selection;
    store.set((s) => ({ ...s, filters: nextFilters, selection: nextSelection }));
  };

  const clearFilter = (targetColPath?: string) => {
    const cur = store.get();
    const activeIdx = activeColIdx(cur);
    const colPath = targetColPath ?? cur.columns[activeIdx]?.path;
    if (!colPath || !getColumnFilter(cur.filters, colPath)) return;

    const nextFilters = setColumnFilter(cur.filters, colPath, "");
    const colIdx = cur.columns.findIndex((c) => c.path === colPath);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    const keepFocus =
      colIdx === -1 ||
      colIdx !== activeIdx ||
      Boolean(
        col &&
        cur.focused &&
        parentDir(cur.focused.path) === col.path &&
        col.entries.some((e) => e.path === cur.focused!.path),
      );

    if (keepFocus) {
      store.set((s) => ({ ...s, filters: nextFilters }));
      return;
    }

    const nextFocused = col!.entries[0] ?? null;
    void focusEntryInColumn(nextFocused, colIdx, {
      replaceUrl: true,
      colPath: col!.path,
      selection: resetSelection(nextFocused?.path ?? null),
      filters: nextFilters,
    });
  };

  const openEntry = async (entry: FsEntry, columnIndex: number, mode: SelectMode = "single") => {
    const cur = store.get();
    const col = cur.columns[columnIndex];
    const visible = col ? getColumnVisibleEntries(col, cur.filters) : [];
    const visiblePaths = visible.map((e) => e.path);

    if (mode === "toggle" && visiblePaths.length > 0) {
      await focusEntryInColumn(entry, columnIndex, {
        replaceUrl: true,
        colPath: col?.path,
        selection: toggleSelectionPath(cur.selection, entry.path, visiblePaths),
      });
      return;
    }

    if (mode === "range" && visiblePaths.length > 0) {
      const fallbackAnchor =
        cur.focused && parentDir(cur.focused.path) === col?.path ? cur.focused.path : null;
      await focusEntryInColumn(entry, columnIndex, {
        replaceUrl: true,
        colPath: col?.path,
        selection: rangeSelectToPath(cur.selection, entry.path, visiblePaths, fallbackAnchor),
      });
      return;
    }

    await focusEntryInColumn(entry, columnIndex, {
      colPath: col?.path,
      selection: resetSelection(entry.path),
    });
  };

  const moveFocus = (
    direction: "up" | "down" | "left" | "right",
    expand = false,
  ): string | null => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    if (colIdx < 0 || !col) return null;
    const entries = getColumnVisibleEntries(col, cur.filters);
    const rowIdx = cur.focused ? entries.findIndex((e) => e.path === cur.focused!.path) : -1;

    if (direction === "up" || direction === "down") {
      const target = stepVerticalEntry(entries, rowIdx, direction);
      if (!target) return null;
      const nextSelection = expand
        ? expandShiftSelection(
            cur.selection,
            cur.focused?.path ?? null,
            target.path,
            entries.map((e) => e.path),
          )
        : stepFocusSelection(cur.selection, cur.focused?.path ?? null, target.path);
      if (target.path === cur.focused?.path) {
        if (nextSelection !== cur.selection) {
          store.set((s) => ({ ...s, selection: nextSelection }));
        }
        return null;
      }
      void focusEntryInColumn(target, colIdx, { colPath: col.path, selection: nextSelection });
      return target.path;
    }

    const targetColIdx = direction === "right" ? colIdx + 1 : colIdx - 1;
    const targetCol = cur.columns[targetColIdx];
    if (!targetCol) return null;

    const targetVisible = getColumnVisibleEntries(targetCol, cur.filters);
    if (direction === "right") {
      const target = targetVisible[0] ?? null;
      if (!target) {
        if (targetCol.entries.length === 0) return null;
        void focusEntryInColumn(null, targetColIdx, {
          replaceUrl: true,
          colPath: targetCol.path,
          selection: resetSelection(null),
        });
        return null;
      }
      if (target.path === cur.focused?.path) return null;
      void focusEntryInColumn(target, targetColIdx, { selection: resetSelection(target.path) });
      return target.path;
    }

    const target = targetVisible.find((e) => e.path === col.path) ?? targetVisible[0];
    if (!target || target.path === cur.focused?.path) return null;
    void focusEntryInColumn(target, targetColIdx, { selection: resetSelection(target.path) });
    return target.path;
  };

  const toggleFocusedSelection = () => {
    const cur = store.get();
    if (!cur.focused) return;
    const idx = activeColIdx(cur);
    const col = idx >= 0 ? cur.columns[idx] : undefined;
    if (!col) return;
    const visiblePaths = getColumnVisibleEntries(col, cur.filters).map((e) => e.path);
    if (!visiblePaths.includes(cur.focused.path)) return;
    const nextSelection = toggleSelectionPath(cur.selection, cur.focused.path, visiblePaths);
    store.set((s) => ({ ...s, selection: nextSelection }));
  };

  const resetSelectionToFocused = () => {
    const cur = store.get();
    const focusedPath = cur.focused?.path ?? null;
    const selected = cur.selection.selectedPaths;
    const alreadyReset = focusedPath
      ? selected.length === 1 && selected[0] === focusedPath
      : selected.length === 0;
    if (!alreadyReset) {
      store.set((s) => ({ ...s, selection: resetSelection(focusedPath) }));
    }
  };

  const toggleSelectPathInColumn = (colPath: string, entryPath: string) => {
    const cur = store.get();
    const visiblePaths = visiblePathsFor(cur, colPath);
    if (!visiblePaths) return;
    const nextSelection = toggleSelectionPath(cur.selection, entryPath, visiblePaths);
    if (nextSelection !== cur.selection) {
      store.set((s) => ({ ...s, selection: nextSelection }));
    }
  };

  const setSelection = (paths: string[], colPath?: string) => {
    const cur = store.get();
    if (paths.length === 0) {
      if (cur.selection.selectedPaths.length === 0) return;
      store.set((s) => ({ ...s, selection: resetSelection(null) }));
      return;
    }
    const visiblePaths = colPath ? visiblePathsFor(cur, colPath) : null;
    const valid = visiblePaths
      ? (() => {
          const visibleSet = new Set(visiblePaths);
          return paths.filter((p) => visibleSet.has(p));
        })()
      : paths;
    store.set((s) => ({
      ...s,
      selection:
        valid.length > 0
          ? { selectedPaths: valid, anchorPath: valid[0]!, shiftBasePaths: null }
          : resetSelection(null),
    }));
  };

  const navigateTo = (targetPath: string, opts?: { replace?: boolean }) =>
    loadChain(targetPath, { clearFilter: true, replaceUrl: opts?.replace });

  const refreshAll = () => {
    const active = store.get().activePath;
    if (active) void loadChain(active, { replaceUrl: true });
  };

  const openFolderInfo = async (dirPath: string) => {
    const opServerId = store.get().serverId;
    if (store.get().inspectFolder?.path === dirPath) {
      setInspectFolder(null);
      return;
    }
    const seqAtStart = navSeq;
    try {
      const entry = await statPath(dirPath, opServerId);
      if (navSeq === seqAtStart && store.get().serverId === opServerId) setInspectFolder(entry);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load folder info");
    }
  };

  const handleWatchedDirChange = async (
    changedDir: string,
    opServerId = store.get().serverId,
    retryOnChildChange = true,
  ): Promise<void> => {
    const start = store.get();
    if (start.serverId !== opServerId) return;
    const startIdx = start.columns.findIndex((c) => c.path === changedDir);
    if (startIdx === -1) return;

    const dirSeq = (watchSeq.get(changedDir) ?? 0) + 1;
    watchSeq.set(changedDir, dirSeq);
    const myChainSeq = chainSeq;
    const childPathAtStart = start.columns[startIdx + 1]?.path;
    const query = start.prefs;

    try {
      const updated = await lsPath(changedDir, query, opServerId);
      if (
        watchSeq.get(changedDir) !== dirSeq ||
        myChainSeq !== chainSeq ||
        store.get().serverId !== opServerId
      ) {
        return;
      }

      const latest = store.get();
      const idx = latest.columns.findIndex((c) => c.path === changedDir);
      if (idx === -1) return;

      const childCol = latest.columns[idx + 1];
      if (childCol && !updated.entries.some((e) => e.path === childCol.path && isDirEntry(e))) {
        // Re-sync if user opened a different child column while lsPath was in flight.
        if (retryOnChildChange && childCol.path !== childPathAtStart) {
          return handleWatchedDirChange(changedDir, opServerId, false);
        }
        const stillExists =
          !latest.prefs.showHidden && childCol.name.startsWith(".")
            ? await statPath(childCol.path, opServerId)
                .then((st) => isDirEntry(st))
                .catch(() => false)
            : false;
        if (
          watchSeq.get(changedDir) !== dirSeq ||
          myChainSeq !== chainSeq ||
          store.get().serverId !== opServerId
        ) {
          return;
        }
        if (!stillExists) {
          await loadChain(changedDir, { replaceUrl: true });
          return;
        }
      }

      const current = store.get();
      if (current.serverId !== opServerId) return;
      const outcome = applyWatchedDirUpdate(current, changedDir, updated);
      if (!outcome) return;

      if (outcome.focusFallback) {
        const { entry, colIdx, colPath, needsLs } = outcome.focusFallback;
        void commitFocusTransition(
          current.focused?.path ?? null,
          outcome.state,
          needsLs,
          entry,
          colIdx,
          colPath,
          true,
        );
      } else {
        store.set(outcome.state);
      }

      if (outcome.refreshInspectPath) {
        const targetPath = outcome.refreshInspectPath;
        void statPath(targetPath, opServerId)
          .then((full) => {
            if (
              watchSeq.get(changedDir) === dirSeq &&
              myChainSeq === chainSeq &&
              store.get().serverId === opServerId
            ) {
              store.set((s) => applyEntryUpdated(s, full));
            }
          })
          .catch((err) => {
            if (
              err instanceof ApiError &&
              err.status === 404 &&
              watchSeq.get(changedDir) === dirSeq &&
              myChainSeq === chainSeq &&
              store.get().serverId === opServerId
            ) {
              store.set((s) =>
                s.inspectFolder?.path === targetPath ? { ...s, inspectFolder: null } : s,
              );
            }
          });
      }
    } catch {
      if (
        watchSeq.get(changedDir) !== dirSeq ||
        myChainSeq !== chainSeq ||
        store.get().serverId !== opServerId
      ) {
        return;
      }
      const active = store.get().activePath;
      if (active) void loadChain(active, { replaceUrl: true });
    }
  };

  const applyMutation = async (
    { dirs, selectPath, removedPaths }: MutationResult,
    opServerId = store.get().serverId,
  ) => {
    if (store.get().serverId !== opServerId) return;
    if (removedPaths?.length && store.get().clipbox.length > 0) {
      clipSeq += 1;
      clipAbort?.abort();
      updateClipbox(
        (prev) => reconcileClipboxMutation(prev, { selectPath, removedPaths }),
        true,
        opServerId,
      );
    }
    if (selectPath) {
      await loadChain(selectPath, { replaceUrl: true, revealSelected: true });
      return;
    }
    const hit = removedPaths?.find((p) => isPathWithinRoot(store.get().activePath, p));
    if (hit) {
      await loadChain(parentDir(hit), { replaceUrl: true });
      return;
    }
    await Promise.all([...new Set(dirs)].map((d) => handleWatchedDirChange(d, opServerId)));
  };

  const uploadFiles = async (dirPath: string, files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const opServerId = store.get().serverId;

    const form = new FormData();
    form.set("dir", dirPath);
    for (const file of list) form.append("files", file);
    const summary =
      list.length === 1 ? `Uploading ${list[0]!.name}` : `Uploading ${list.length} files`;

    const res = await runActivity({
      summary,
      errorLabel: "Upload failed",
      run: ({ signal, setProgress }) =>
        uploadWithProgress<{ uploaded: FsEntry[] }>(apiUrl("/api/upload", opServerId), form, {
          signal,
          onProgress: setProgress,
        }),
    });

    if (res.ok) {
      toast(
        res.value.uploaded.length === 1
          ? `Uploaded ${res.value.uploaded[0]!.name}`
          : `Uploaded ${res.value.uploaded.length} files`,
      );
    }
    await applyMutation({ dirs: [dirPath] }, opServerId);
  };

  const duplicateEntries = async (entries: FsEntry[]) => {
    if (entries.length === 0) return;
    const opServerId = store.get().serverId;
    const targetPaths = entries.map((e) => e.path);
    const dirs = entries.map((e) => parentDir(e.path));
    const summary =
      entries.length === 1
        ? `Duplicating ${entries[0]!.name}`
        : `Duplicating ${entries.length} items`;

    const res = await runActivity({
      summary,
      errorLabel: "Duplicate failed",
      run: ({ signal }) =>
        postJson<{ entries: FsEntry[] }>(
          apiUrl("/api/copy", opServerId),
          { paths: targetPaths },
          signal,
        ),
    });

    if (res.ok) {
      toast(
        entries.length === 1
          ? `Duplicated as ${res.value.entries[0]?.name ?? entries[0]!.name}`
          : `Duplicated ${entries.length} items`,
      );
      const canSelect =
        store.get().serverId === opServerId &&
        entries.length === 1 &&
        store.get().focused?.path === entries[0]!.path;
      await applyMutation(
        {
          dirs,
          selectPath: canSelect ? res.value.entries[0]?.path : undefined,
        },
        opServerId,
      );
      return;
    }

    await applyMutation({ dirs }, opServerId);
  };

  const applyClipbox = async (mode: "copy" | "move", destDir: string) => {
    const opServerId = store.get().serverId;
    const paths = store.get().clipbox.map((c) => c.path);
    if (paths.length === 0) return;
    if (mode === "move" ? !canMoveClipboxTo(paths, destDir) : !canCopyClipboxTo(paths, destDir)) {
      return;
    }

    const activeVerb = mode === "move" ? "Moving" : "Copying";
    const summary =
      paths.length === 1
        ? `${activeVerb} ${entryNameFromPath(paths[0]!)}`
        : `${activeVerb} ${paths.length} items`;

    const res = await runActivity({
      summary,
      errorLabel: `${mode === "move" ? "Move" : "Copy"} failed`,
      run: ({ signal }) =>
        postJson<{ entries: FsEntry[] }>(
          apiUrl(mode === "move" ? "/api/move" : "/api/copy", opServerId),
          { paths, destDir },
          signal,
        ),
    });

    const commitMove = (moved: string[]) => {
      if (moved.length === 0) return undefined;
      if (store.get().serverId === opServerId) {
        clipSeq += 1;
        clipAbort?.abort();
        updateClipbox((prev) => removeClipboxPaths(prev, moved), true, opServerId);
      } else {
        const stored = loadStoredClipboxPaths(opServerId);
        const removeSet = new Set(moved);
        saveStoredClipboxPaths(
          stored.filter((p) => !removeSet.has(p)),
          opServerId,
        );
      }
      return moved.filter((p) => parentDir(p) !== destDir);
    };

    if (res.ok) {
      const doneVerb = mode === "move" ? "Moved" : "Copied";
      toast(
        paths.length === 1
          ? `${doneVerb} to ${destDir}`
          : `${doneVerb} ${paths.length} items to ${destDir}`,
      );
      await applyMutation(
        {
          dirs: mode === "move" ? [...paths.map(parentDir), destDir] : [destDir],
          removedPaths: mode === "move" ? commitMove(paths) : undefined,
        },
        opServerId,
      );
      return;
    }

    const isPreflight =
      !res.cancelled &&
      res.error instanceof ApiError &&
      (res.error.status === 400 || res.error.status === 409);
    let movedPaths: string[] | undefined;
    if (mode === "move" && !isPreflight) {
      const missing = (
        await Promise.all(
          paths.map(async (p) => {
            try {
              await statPath(p, opServerId);
              return null;
            } catch (err) {
              return err instanceof ApiError && err.status === 404 ? p : null;
            }
          }),
        )
      ).filter((p): p is string => p !== null);
      movedPaths = commitMove(missing);
    }

    if (!isPreflight) {
      await applyMutation(
        {
          dirs: mode === "move" ? [...paths.map(parentDir), destDir] : [destDir],
          removedPaths: movedPaths,
        },
        opServerId,
      );
    }
  };

  const downloadArchive = async (paths: string[]) => {
    const uniquePaths = [...new Set(paths)].filter((p) => p && p !== "/");
    if (uniquePaths.length === 0) return;
    const opServerId = store.get().serverId;

    const baseName =
      uniquePaths.length === 1
        ? entryNameFromPath(uniquePaths[0]!)
        : entryNameFromPath(parentDir(uniquePaths[0]!));
    const zipBase = baseName && baseName !== "/" ? baseName : "archive";

    const res = await runActivity({
      summary: `Preparing ${zipBase}.zip`,
      errorLabel: "Failed to prepare archive",
      run: async ({ signal }) => {
        const prepared = await postJson<PreparedArchiveResponse>(
          apiUrl("/api/archive/prepare", opServerId),
          { paths: uniquePaths },
          signal,
        );
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        return prepared;
      },
    });

    if (res.ok) {
      triggerDownload(archiveDownloadUrl(res.value.id, opServerId), res.value.filename);
    }
  };

  const deleteEntries = async (entries: FsEntry[]) => {
    if (entries.length === 0) return;
    const opServerId = store.get().serverId;
    const targetPaths = entries.map((e) => e.path);
    const parentDirs = entries.map((e) => parentDir(e.path));
    const summary =
      entries.length === 1 ? `Deleting ${entries[0]!.name}` : `Deleting ${entries.length} items`;

    const res = await runActivity({
      summary,
      errorLabel: "Delete failed",
      run: ({ signal }) =>
        postJson<{ ok: boolean }>(
          apiUrl("/api/delete", opServerId),
          { paths: targetPaths },
          signal,
        ),
    });

    if (res.ok) {
      toast(
        entries.length === 1 ? `Deleted ${entries[0]!.name}` : `Deleted ${entries.length} items`,
      );
      await applyMutation({ dirs: parentDirs, removedPaths: targetPaths }, opServerId);
      return;
    }

    const openTargets =
      store.get().serverId === opServerId
        ? store
            .get()
            .columns.filter((c) => targetPaths.some((t) => isPathWithinRoot(c.path, t)))
            .map((c) => c.path)
        : [];
    await applyMutation({ dirs: [...parentDirs, ...openTargets] }, opServerId);
  };

  const compressEntries = async (entries: FsEntry[]) => {
    if (entries.length === 0) return;
    const opServerId = store.get().serverId;
    const targetPaths = entries.map((e) => e.path);
    const dirs = entries.map((e) => parentDir(e.path));
    const summary =
      entries.length === 1
        ? `Compressing ${entries[0]!.name}`
        : `Compressing ${entries.length} items`;

    const res = await runActivity({
      summary,
      errorLabel: "Compress failed",
      run: ({ signal }) =>
        postJson<FsEntry>(apiUrl("/api/compress", opServerId), { paths: targetPaths }, signal),
    });

    if (res.ok) toast(`Compressed to ${res.value.name}`);
    await applyMutation({ dirs }, opServerId);
  };

  const unzipEntries = async (entries: FsEntry[]) => {
    if (entries.length === 0) return;
    const opServerId = store.get().serverId;
    const targetPaths = entries.map((e) => e.path);
    const dirs = entries.map((e) => parentDir(e.path));
    const summary =
      entries.length === 1
        ? `Unzipping ${entries[0]!.name}`
        : `Unzipping ${entries.length} archives`;

    const res = await runActivity({
      summary,
      errorLabel: "Unzip failed",
      run: ({ signal }) =>
        postJson<{ entries: FsEntry[] }>(
          apiUrl("/api/unzip", opServerId),
          { paths: targetPaths },
          signal,
        ),
    });

    if (res.ok) {
      toast(
        res.value.entries.length === 1
          ? `Unzipped to ${res.value.entries[0]!.name}`
          : `Unzipped ${res.value.entries.length} archives`,
      );
    }
    await applyMutation({ dirs }, opServerId);
  };

  const stopWs = () => {
    wsCleanup?.();
    wsCleanup = null;
    ws = null;
  };

  const cancelInFlight = () => {
    serverSeq += 1;
    navSeq += 1;
    chainSeq += 1;
    favSeq += 1;
    clipSeq += 1;
    connectAbort?.abort();
    connectAbort = null;
    navAbort?.abort();
    navAbort = null;
    favAbort?.abort();
    favAbort = null;
    clipAbort?.abort();
    clipAbort = null;
    watchSeq.clear();
    stopWs();
  };

  const startWsFor = (targetServerId: string) => {
    stopWs();
    let closed = false;
    let hasConnectedOnce = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 400;

    const sendWatchedDirs = (socket: WebSocket) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: "watch", dirs: store.get().columns.map((c) => c.path) }));
    };

    const scheduleReconnect = () => {
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };

    const connect = () => {
      if (closed || store.get().serverId !== targetServerId) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(
        `${proto}//${window.location.host}${apiUrl("/ws", targetServerId)}`,
      );
      ws = socket;

      socket.onopen = () => {
        if (closed || store.get().serverId !== targetServerId) {
          socket.close();
          return;
        }
        retryDelay = 400;
        setWsConnected(true);
        sendWatchedDirs(socket);
        if (hasConnectedOnce) {
          const active = store.get().activePath;
          if (active) void loadChain(active, { replaceUrl: true });
          void refreshFavorites(targetServerId);
          void refreshClipbox(targetServerId);
        }
        hasConnectedOnce = true;
      };

      socket.onmessage = (ev) => {
        if (closed || store.get().serverId !== targetServerId) return;
        try {
          const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
          if (msg.type === "changed") void handleWatchedDirChange(msg.dir, targetServerId);
          else if (msg.type === "favoritesChanged") void refreshFavorites(targetServerId);
        } catch {
          // ignore malformed event
        }
      };

      socket.onclose = () => {
        if (ws === socket) ws = null;
        if (closed || store.get().serverId !== targetServerId) return;
        setWsConnected(false);
        if (targetServerId === LOCAL_SERVER_ID) {
          scheduleReconnect();
          return;
        }
        void refreshServers().then((res) => {
          if (closed || store.get().serverId !== targetServerId) return;
          if (res) {
            const srv = res.servers.find((item) => item.id === targetServerId);
            if (!srv || srv.status !== "connected") return;
          }
          scheduleReconnect();
        });
      };

      socket.onerror = () => {
        if (!closed) socket.close();
      };
    };

    connect();
    wsCleanup = () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      const socket = ws;
      ws = null;
      if (!socket) return;
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else if (socket.readyState === WebSocket.CONNECTING) {
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onopen = () => socket.close();
      }
    };
  };

  const loadServerWorkspace = (
    targetServerId: string,
    targetPath: string | null,
    clearFilter = false,
  ) => {
    startWsFor(targetServerId);
    void loadChain(targetPath, { replaceUrl: true, clearFilter });
    void refreshFavorites(targetServerId);
    void refreshClipbox(targetServerId);
  };

  const connectRemoteServer = async (
    target: ServerInfo,
    myServerSeq: number,
    toastOnError = false,
  ): Promise<boolean> => {
    patchServerInfo({ ...target, status: "connecting", error: undefined });
    const ac = new AbortController();
    connectAbort = ac;
    try {
      const res = await fetchJson<{ server: ServerInfo }>(
        `/api/servers/${encodeURIComponent(target.id)}/connect`,
        { method: "POST", signal: ac.signal },
      );
      if (myServerSeq !== serverSeq) return false;
      patchServerInfo(res.server);
      if (res.server.status !== "connected") {
        if (toastOnError) {
          toast.error(res.server.error || `Unable to connect to ${res.server.name}`);
        }
        return false;
      }
      return true;
    } catch (err) {
      if (myServerSeq !== serverSeq || isAbortError(err)) return false;
      const message = err instanceof Error ? err.message : "Failed to connect";
      patchServerInfo({ ...target, status: "error", error: message });
      if (toastOnError) toast.error(message);
      return false;
    } finally {
      if (connectAbort === ac) connectAbort = null;
    }
  };

  const activateServer = async (
    nextServerId: string,
    targetPath: string | null,
    {
      replaceUrl = false,
      rememberCurrent = true,
    }: { replaceUrl?: boolean; rememberCurrent?: boolean } = {},
  ) => {
    const prev = store.get();
    if (rememberCurrent && prev.activePath) {
      lastPathByServer.set(prev.serverId, prev.activePath);
    }

    cancelInFlight();
    const myServerSeq = serverSeq;
    setWsConnected(true);

    store.set((s) => resetStateForServer(s, nextServerId));
    writeUrlLocation(targetPath, nextServerId, replaceUrl);

    if (store.get().serversLoading || !store.get().servers.some((srv) => srv.id === nextServerId)) {
      await refreshServers();
      if (myServerSeq !== serverSeq) return;
    }

    const target = store.get().servers.find((srv) => srv.id === nextServerId);
    if (!target) return;

    if (target.kind === "ssh" && target.status !== "connected") {
      if (!(await connectRemoteServer(target, myServerSeq))) return;
    }

    if (myServerSeq !== serverSeq) return;
    loadServerWorkspace(nextServerId, targetPath ?? target.defaultPath ?? null, true);
  };

  const reconnectServer = async (targetServerId = store.get().serverId) => {
    if (targetServerId !== store.get().serverId) {
      await switchServer(targetServerId);
      return;
    }
    const cur = store.get();
    if (cur.columns.length === 0) {
      const targetPath = readUrlLocation().path ?? lastPathByServer.get(targetServerId) ?? null;
      await activateServer(targetServerId, targetPath, {
        replaceUrl: true,
        rememberCurrent: false,
      });
      return;
    }

    const target = cur.servers.find((srv) => srv.id === targetServerId);
    if (!target) return;
    const myServerSeq = ++serverSeq;
    connectAbort?.abort();
    if (!(await connectRemoteServer(target, myServerSeq, true))) return;
    loadServerWorkspace(targetServerId, store.get().activePath || null);
  };

  const switchServer = async (nextServerId: string) => {
    const cur = store.get();
    if (nextServerId === cur.serverId) {
      const active = cur.servers.find((s) => s.id === nextServerId);
      if (active && active.status !== "connected" && active.status !== "connecting") {
        await reconnectServer(nextServerId);
      }
      return;
    }
    const target = cur.servers.find((s) => s.id === nextServerId);
    const nextPath = lastPathByServer.get(nextServerId) ?? target?.defaultPath ?? null;
    await activateServer(nextServerId, nextPath, { replaceUrl: false, rememberCurrent: true });
  };

  const init = () => {
    const initial = readUrlLocation();
    if (initial.serverId === LOCAL_SERVER_ID) {
      void refreshServers();
      loadServerWorkspace(LOCAL_SERVER_ID, initial.path);
    } else {
      void activateServer(initial.serverId, initial.path, {
        replaceUrl: true,
        rememberCurrent: false,
      });
    }
    return () => {
      serversSeq += 1;
      cancelInFlight();
    };
  };

  const bindWindowListeners = () => {
    const onStorage = (ev: StorageEvent) => {
      const sid = store.get().serverId;
      if (ev.key !== null && ev.key !== clipboxStorageKey(sid)) return;
      const paths = loadStoredClipboxPaths(sid);
      const prev = store.get().clipbox;
      if (paths.length === prev.length && paths.every((p, i) => p === prev[i]!.path)) return;
      clipSeq += 1;
      clipAbort?.abort();
      const byPath = new Map(prev.map((c) => [c.path, c]));
      const next = paths.map(
        (p) => byPath.get(p) ?? { path: p, name: entryNameFromPath(p), entry: null },
      );
      updateClipbox(next, false, sid);
      if (next.some((c) => c.entry === null)) void refreshClipbox(sid);
    };
    const onPopState = () => {
      const loc = readUrlLocation();
      if (loc.serverId !== store.get().serverId) {
        void activateServer(loc.serverId, loc.path, {
          replaceUrl: true,
          rememberCurrent: false,
        });
        return;
      }
      void loadChain(loc.path, { replaceUrl: true, clearFilter: true });
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("popstate", onPopState);
    };
  };

  const syncWatchedDirs = (dirs: string[]) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "watch", dirs }));
  };

  return {
    store,
    init,
    bindWindowListeners,
    syncWatchedDirs,
    actions: {
      refreshServers,
      switchServer,
      reconnectServer,
      setInspectFolder,
      openFolderInfo,
      refreshFavorites,
      toggleFavorites,
      refreshClipbox,
      toggleClipbox,
      removeFromClipbox,
      clearClipbox,
      applyClipbox,
      setShowHidden,
      setSortBy,
      setSortDir,
      getActiveFilter,
      setFilter: changeFilter,
      setColumnFilter: setColumnFilterValue,
      clearFilter,
      openEntry,
      moveFocus,
      toggleFocusedSelection,
      resetSelectionToFocused,
      toggleSelectPathInColumn,
      setSelection,
      navigateTo,
      refreshAll,
      updateEntry,
      applyMutation,
      uploadFiles,
      duplicateEntries,
      downloadArchive,
      deleteEntries,
      compressEntries,
      unzipEntries,
    },
  };
}

export function useColumns() {
  const { activities, runActivity, cancelActivity } = useActivities();
  const [wsConnected, setWsConnected] = useState(true);
  const [ctrl] = useState(() => createColumnsController({ runActivity, setWsConnected }));
  const state = useSyncExternalStore(ctrl.store.subscribe, ctrl.store.get);

  useEffect(() => ctrl.init(), [ctrl]);
  useEffect(() => ctrl.bindWindowListeners(), [ctrl]);

  const watchedKey = state.columns.map((c) => c.path).join("\0");
  useEffect(() => {
    ctrl.syncWatchedDirs(watchedKey ? watchedKey.split("\0") : []);
  }, [ctrl, watchedKey]);

  const {
    serverId,
    servers,
    serversLoading,
    configError,
    columns,
    focused,
    selection,
    inspectFolder,
    filters,
    prefs,
    loading,
    favorites,
    favoritesLoading,
    favoritesError,
    clipbox,
  } = state;
  const selectedPaths = selection.selectedPaths;

  const visibleEntriesByCol = useMemo(
    () => columns.map((col) => getColumnVisibleEntries(col, filters)),
    [columns, filters],
  );

  const activeContext = useMemo(() => {
    const colIdx = resolveActiveColIdx(columns, focused?.path ?? null);
    if (colIdx < 0) return { colIdx: -1, rowIdx: -1, entries: [] as FsEntry[] };
    const entries = visibleEntriesByCol[colIdx] ?? [];
    const rowIdx = focused ? entries.findIndex((e) => e.path === focused.path) : -1;
    return { colIdx, rowIdx, entries };
  }, [columns, focused, visibleEntriesByCol]);

  const activeFilter = useMemo(() => {
    const col = activeContext.colIdx >= 0 ? columns[activeContext.colIdx] : undefined;
    return col ? getColumnFilter(filters, col.path) : "";
  }, [activeContext.colIdx, columns, filters]);

  const batchSelectedEntries = useMemo(() => {
    if (selectedPaths.length === 0) return [];
    if (selectedPaths.length === 1 && focused && selectedPaths[0] === focused.path) {
      if (
        activeContext.colIdx >= 0 &&
        parentDir(focused.path) === columns[activeContext.colIdx]?.path
      ) {
        const activeVisible = visibleEntriesByCol[activeContext.colIdx] ?? [];
        return activeVisible.some((e) => e.path === focused.path) ? [focused] : [];
      }
      return [focused];
    }
    const targetDir = parentDir(selectedPaths[0]!);
    const colIdx = columns.findIndex((c) => c.path === targetDir);
    if (colIdx === -1) return [];
    const entries = visibleEntriesByCol[colIdx] ?? [];
    const set = new Set(selectedPaths);
    return entries.filter((e) => set.has(e.path));
  }, [activeContext.colIdx, columns, focused, selectedPaths, visibleEntriesByCol]);

  const favoritePaths = useMemo(() => new Set(favorites.map((f) => f.path)), [favorites]);
  const clipPathsKey = clipbox.map((c) => c.path).join("\0");
  const clipboxPaths = useMemo(
    () => new Set(clipPathsKey ? clipPathsKey.split("\0") : []),
    [clipPathsKey],
  );

  return {
    serverId,
    servers,
    serversLoading,
    configError,
    columns,
    visibleEntriesByCol,
    activeContext,
    batchSelectedEntries,
    focused,
    selectedPaths,
    inspectFolder,
    favorites,
    favoritesLoading,
    favoritesError,
    favoritePaths,
    clipbox,
    clipboxPaths,
    showHidden: prefs.showHidden,
    sortBy: prefs.sortBy,
    sortDir: prefs.sortDir,
    filters,
    filter: activeFilter,
    loading,
    wsConnected,
    activities,
    cancelActivity,
    ...ctrl.actions,
  };
}
