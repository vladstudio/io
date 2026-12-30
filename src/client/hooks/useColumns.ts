import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import { toast } from "vui";
import {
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
  type ServerWsMessage,
  type ServersResponse,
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
  syncClipboxDirEntries,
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
  fetchJson,
  isAbortError,
  postJson,
  triggerDownload,
  uploadWithProgress,
  type useActivities,
} from "./useActivities";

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
  columns: DirListing[];
  focused: FsEntry | null;
  activePath: string;
  selection: SelectionState;
  inspectFolder: FsEntry | null;
  filters: ColumnFilters;
  loading: boolean;
}

interface FavoritesState {
  favorites: FavoriteEntry[];
  loading: boolean;
  error: string | null;
}

function buildClipboxStubs(paths: readonly string[]): ClipboxEntry[] {
  return paths.map((path) => ({
    path,
    name: entryNameFromPath(path),
    entry: null,
  }));
}

export function createInitialColumnsState(loading = false): ColumnsState {
  return {
    columns: [],
    focused: null,
    activePath: "",
    selection: resetSelection(null),
    inspectFolder: null,
    filters: {},
    loading,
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

function itemCountLabel(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : `${count} ${plural}`;
}

function createAbortSlot(parentSignal: () => AbortSignal) {
  let current: AbortController | null = null;
  return {
    abort() {
      current?.abort();
      current = null;
    },
    start() {
      current?.abort();
      const ac = new AbortController();
      current = ac;
      const signal = AbortSignal.any([parentSignal(), ac.signal]);
      return {
        signal,
        done: () => {
          if (current === ac) current = null;
        },
      };
    },
  };
}

interface WorkspaceHost {
  onPrefsChange: (next: ListQuery) => void;
  onRefreshServers: () => Promise<ServersResponse | null>;
  runActivity: ReturnType<typeof useActivities>["runActivity"];
  setWsConnected: Dispatch<SetStateAction<boolean>>;
}

function createWorkspaceController(
  serverId: string,
  initialPrefs: ListQuery,
  hostRef: { current: WorkspaceHost },
) {
  const store = createStore(createInitialColumnsState(true));
  const favoritesStore = createStore<FavoritesState>({
    favorites: [],
    loading: false,
    error: null,
  });
  const clipboxStore = createStore<ClipboxEntry[]>(
    buildClipboxStubs(loadStoredClipboxPaths(serverId)),
  );

  let prefs = initialPrefs;
  let sessionAc = new AbortController();
  const getSessionSignal = () => sessionAc.signal;
  const navSlot = createAbortSlot(getSessionSignal);
  const infoSlot = createAbortSlot(getSessionSignal);
  const favSlot = createAbortSlot(getSessionSignal);
  const clipSlot = createAbortSlot(getSessionSignal);
  let favOpSeq = 0;
  let favAppliedSeq = 0;
  const watchAcs = new Map<string, AbortController>();
  let ws: WebSocket | null = null;
  let wsCleanup: (() => void) | null = null;

  const setPrefs = (next: ListQuery) => {
    prefs = next;
  };

  const abortWatches = () => {
    for (const ac of watchAcs.values()) ac.abort();
    watchAcs.clear();
  };

  const abortNavigation = () => {
    navSlot.abort();
    infoSlot.abort();
  };

  const stopWs = () => {
    wsCleanup?.();
    wsCleanup = null;
    ws = null;
  };

  const setInspectFolder = (next: FsEntry | null) => {
    store.set((s) => (s.inspectFolder === next ? s : { ...s, inspectFolder: next }));
  };

  const updateEntry = (updated: FsEntry) => {
    store.set((s) => applyEntryUpdated(s, updated));
  };

  const commitClipbox = (
    nextOrUpdater: ClipboxEntry[] | ((prev: ClipboxEntry[]) => ClipboxEntry[]),
    persist = true,
  ) => {
    const prev = clipboxStore.get();
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
    if (next === prev || areClipboxEntriesEqual(prev, next)) return;
    clipboxStore.set(next);
    if (persist) {
      const prevPaths = prev.map((c) => c.path);
      const nextPaths = next.map((c) => c.path);
      if (prevPaths.length !== nextPaths.length || prevPaths.some((p, i) => p !== nextPaths[i])) {
        saveStoredClipboxPaths(nextPaths, serverId);
      }
    }
  };

  const refreshFavorites = async () => {
    const req = favSlot.start();
    const seq = ++favOpSeq;

    favoritesStore.set((s) => ({ ...s, loading: true, error: null }));
    try {
      const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", serverId), {
        signal: req.signal,
      });
      if (req.signal.aborted || seq < favAppliedSeq) return;
      favAppliedSeq = seq;
      favoritesStore.set({ favorites: res.favorites, loading: false, error: null });
    } catch (err) {
      if (isAbortError(err) || req.signal.aborted || seq < favAppliedSeq) return;
      if (err instanceof ApiError && err.status === 502) {
        void hostRef.current.onRefreshServers();
      }
      favoritesStore.set((s) => ({
        ...s,
        loading: false,
        error: err instanceof Error ? err.message : "Failed to load favorites",
      }));
    } finally {
      req.done();
    }
  };

  const toggleFavorites = async (paths: string[], add: boolean) => {
    if (paths.length === 0) return;
    favSlot.abort();
    const seq = ++favOpSeq;
    const signal = sessionAc.signal;

    try {
      const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", serverId), {
        method: add ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths }),
        signal,
      });
      if (!signal.aborted && seq >= favAppliedSeq) {
        favAppliedSeq = seq;
        favoritesStore.set({ favorites: res.favorites, loading: false, error: null });
      }
      const verb = add ? "Added" : "Removed";
      const prep = add ? "to" : "from";
      toast(`${verb} ${paths.length === 1 ? "" : `${paths.length} `}${prep} favorites`);
    } catch (err) {
      if (isAbortError(err)) return;
      toast.error(
        err instanceof Error
          ? err.message
          : add
            ? "Failed to add favorite"
            : "Failed to remove favorite",
      );
    }
  };

  const refreshClipbox = async () => {
    const paths = clipboxStore.get().map((c) => c.path);
    if (paths.length === 0) return;

    const req = clipSlot.start();
    try {
      const resolved = await Promise.all(
        paths.map(async (p): Promise<ClipboxEntry> => {
          try {
            const entry = await statPath(p, serverId, req.signal);
            return { path: entry.path, name: entry.name, entry };
          } catch (err) {
            if (isAbortError(err)) throw err;
            return { path: p, name: entryNameFromPath(p), entry: null };
          }
        }),
      );
      if (!req.signal.aborted) commitClipbox(resolved, true);
    } catch {
      // Ignore abort / background refresh errors
    } finally {
      req.done();
    }
  };

  const toggleClipbox = (entries: FsEntry[], add: boolean) => {
    const valid = entries.filter((e) => e.path !== "/");
    if (valid.length === 0) return;
    clipSlot.abort();
    commitClipbox((prev) =>
      add
        ? addClipboxEntries(prev, valid)
        : removeClipboxPaths(
            prev,
            valid.map((e) => e.path),
          ),
    );
    const label = valid.length === 1 ? "" : `${valid.length} `;
    toast(add ? `Added ${label}to clipbox` : `Removed ${label}from clipbox`);
  };

  const removeFromClipbox = (targetPath: string) => {
    clipSlot.abort();
    commitClipbox((prev) => removeClipboxPaths(prev, [targetPath]));
  };

  const clearClipbox = () => {
    clipSlot.abort();
    commitClipbox([]);
  };

  const openDirColumn = async (
    dirPath: string,
    columnIndex: number,
    req: ReturnType<typeof navSlot.start>,
    query: ListQuery,
  ) => {
    try {
      const listing = await lsPath(dirPath, query, serverId, req.signal);
      if (req.signal.aborted) return;
      store.set((s) => finishOpenDir(s, columnIndex, listing));
    } catch (err) {
      if (req.signal.aborted || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : "Failed to open folder");
    } finally {
      if (!req.signal.aborted) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
      req.done();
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
    abortNavigation();
    store.set(nextState);

    if (!entry) {
      if (colPath) writeUrlLocation(colPath, serverId, replaceUrl);
      return Promise.resolve();
    }
    if (prevFocusedPath !== entry.path) writeUrlLocation(entry.path, serverId, replaceUrl);
    if (!needsLs) return Promise.resolve();

    return openDirColumn(entry.path, columnIndex, navSlot.start(), prefs);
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
    const query = options?.prefsOverride ?? prefs;
    const prevFocusedNull = start.focused === null;
    const prevActivePath = start.activePath;

    abortNavigation();
    abortWatches();
    const req = navSlot.start();

    store.set((s) => (s.loading ? s : { ...s, loading: true }));

    try {
      const res = await fetchJson<ColumnsResponse>(
        apiUrl(`/api/columns?${listParams(query, targetPath)}`, serverId),
        { signal: req.signal },
      );
      if (req.signal.aborted) return false;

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
      writeUrlLocation(outcome.urlPath, serverId, outcome.truncated ? true : options?.replaceUrl);

      if (outcome.truncated?.needsLs && outcome.truncated.fallback) {
        await openDirColumn(outcome.truncated.fallback.path, outcome.truncated.colIdx, req, query);
      }
      return !req.signal.aborted;
    } catch (err) {
      if (req.signal.aborted || isAbortError(err)) return false;
      if (err instanceof ApiError && err.status === 502) {
        void hostRef.current.onRefreshServers();
      }
      toast.error(err instanceof Error ? err.message : "Failed to load directory");
      return false;
    } finally {
      if (!req.signal.aborted) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
      req.done();
    }
  };

  const applyPrefs = (next: ListQuery) => {
    const prev = prefs;
    if (
      next.showHidden === prev.showHidden &&
      next.sortBy === prev.sortBy &&
      next.sortDir === prev.sortDir
    ) {
      return;
    }
    prefs = next;
    hostRef.current.onPrefsChange(next);

    const cur = store.get();
    if (!cur.activePath) return;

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
    const showHidden = typeof updater === "function" ? updater(prefs.showHidden) : updater;
    applyPrefs({ ...prefs, showHidden });
  };

  const setSortBy = (sortBy: SortBy) => applyPrefs({ ...prefs, sortBy });
  const setSortDir = (sortDir: SortDir) => applyPrefs({ ...prefs, sortDir });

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
    store.set((s) => ({
      ...s,
      selection: toggleSelectionPath(cur.selection, cur.focused!.path, visiblePaths),
    }));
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
    if (store.get().inspectFolder?.path === dirPath) {
      setInspectFolder(null);
      return;
    }
    const req = infoSlot.start();
    try {
      const entry = await statPath(dirPath, serverId, req.signal);
      if (!req.signal.aborted) setInspectFolder(entry);
    } catch (err) {
      if (req.signal.aborted || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : "Failed to load folder info");
    } finally {
      req.done();
    }
  };

  const handleWatchedDirChange = async (
    changedDir: string,
    retryOnChildChange = true,
  ): Promise<void> => {
    const start = store.get();
    const startIdx = start.columns.findIndex((c) => c.path === changedDir);
    if (startIdx === -1) return;

    watchAcs.get(changedDir)?.abort();
    const ac = new AbortController();
    watchAcs.set(changedDir, ac);
    const signal = AbortSignal.any([sessionAc.signal, ac.signal]);
    const childPathAtStart = start.columns[startIdx + 1]?.path;

    try {
      const updated = await lsPath(changedDir, prefs, serverId, signal);
      if (signal.aborted) return;

      const latest = store.get();
      const idx = latest.columns.findIndex((c) => c.path === changedDir);
      if (idx === -1) return;

      const childCol = latest.columns[idx + 1];
      if (childCol && !updated.entries.some((e) => e.path === childCol.path && isDirEntry(e))) {
        // Re-sync if user opened a different child column while lsPath was in flight.
        if (retryOnChildChange && childCol.path !== childPathAtStart) {
          return handleWatchedDirChange(changedDir, false);
        }
        const stillExists =
          !prefs.showHidden && childCol.name.startsWith(".")
            ? await statPath(childCol.path, serverId, signal)
                .then((st) => isDirEntry(st))
                .catch((err) => {
                  if (isAbortError(err)) throw err;
                  return false;
                })
            : false;
        if (signal.aborted) return;
        if (!stillExists) {
          await loadChain(changedDir, { replaceUrl: true });
          return;
        }
      }

      commitClipbox((prev) => syncClipboxDirEntries(prev, changedDir, updated.entries));

      const current = store.get();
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
        try {
          const full = await statPath(targetPath, serverId, signal);
          if (!signal.aborted) store.set((s) => applyEntryUpdated(s, full));
        } catch (err) {
          if (isAbortError(err) || signal.aborted) return;
          if (err instanceof ApiError && err.status === 404) {
            store.set((s) =>
              s.inspectFolder?.path === targetPath ? { ...s, inspectFolder: null } : s,
            );
          }
        }
      }
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return;
      const active = store.get().activePath;
      if (active) void loadChain(active, { replaceUrl: true });
    } finally {
      if (watchAcs.get(changedDir) === ac) watchAcs.delete(changedDir);
    }
  };

  const applyMutation = async ({ dirs, selectPath, removedPaths }: MutationResult) => {
    if (sessionAc.signal.aborted) return;
    if (removedPaths?.length && clipboxStore.get().length > 0) {
      clipSlot.abort();
      commitClipbox((prev) => reconcileClipboxMutation(prev, { selectPath, removedPaths }));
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
    await Promise.all([...new Set(dirs)].map((d) => handleWatchedDirChange(d)));
  };

  const runEntryOp = async <T>({
    entries,
    summary,
    errorLabel,
    endpoint,
    onSuccess,
    extraFailureDirs,
  }: {
    entries: readonly FsEntry[];
    summary: string;
    errorLabel: string;
    endpoint: string;
    onSuccess: (
      value: T,
      targetPaths: string[],
    ) => { toastMessage: string; selectPath?: string; removedPaths?: string[] };
    extraFailureDirs?: (targetPaths: string[]) => string[];
  }) => {
    if (entries.length === 0) return;
    const targetPaths = entries.map((e) => e.path);
    const dirs = entries.map((e) => parentDir(e.path));

    const res = await hostRef.current.runActivity({
      summary,
      errorLabel,
      run: ({ signal }) => postJson<T>(apiUrl(endpoint, serverId), { paths: targetPaths }, signal),
    });

    if (res.ok) {
      const outcome = onSuccess(res.value, targetPaths);
      toast(outcome.toastMessage);
      if (!sessionAc.signal.aborted) {
        await applyMutation({
          dirs,
          selectPath: outcome.selectPath,
          removedPaths: outcome.removedPaths,
        });
      }
      return;
    }

    if (!sessionAc.signal.aborted) {
      const extraDirs = extraFailureDirs?.(targetPaths) ?? [];
      await applyMutation({ dirs: [...dirs, ...extraDirs] });
    }
  };

  const uploadFiles = async (dirPath: string, files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const form = new FormData();
    form.set("dir", dirPath);
    for (const file of list) form.append("files", file);

    const res = await hostRef.current.runActivity({
      summary: list.length === 1 ? `Uploading ${list[0]!.name}` : `Uploading ${list.length} files`,
      errorLabel: "Upload failed",
      run: ({ signal, setProgress }) =>
        uploadWithProgress<{ uploaded: FsEntry[] }>(apiUrl("/api/upload", serverId), form, {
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
    if (!sessionAc.signal.aborted) await applyMutation({ dirs: [dirPath] });
  };

  const duplicateEntries = (entries: FsEntry[]) =>
    runEntryOp<{ entries: FsEntry[] }>({
      entries,
      summary: `Duplicating ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
      errorLabel: "Duplicate failed",
      endpoint: "/api/copy",
      onSuccess: (val) => ({
        toastMessage:
          entries.length === 1
            ? `Duplicated as ${val.entries[0]?.name ?? entries[0]!.name}`
            : `Duplicated ${entries.length} items`,
        selectPath:
          entries.length === 1 && store.get().focused?.path === entries[0]!.path
            ? val.entries[0]?.path
            : undefined,
      }),
    });

  const deleteEntries = (entries: FsEntry[]) =>
    runEntryOp<{ ok: boolean }>({
      entries,
      summary: `Deleting ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
      errorLabel: "Delete failed",
      endpoint: "/api/delete",
      onSuccess: (_, targetPaths) => ({
        toastMessage: `Deleted ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
        removedPaths: targetPaths,
      }),
      extraFailureDirs: (targetPaths) =>
        store
          .get()
          .columns.filter((c) => targetPaths.some((t) => isPathWithinRoot(c.path, t)))
          .map((c) => c.path),
    });

  const compressEntries = (entries: FsEntry[]) =>
    runEntryOp<FsEntry>({
      entries,
      summary: `Compressing ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
      errorLabel: "Compress failed",
      endpoint: "/api/compress",
      onSuccess: (val) => ({ toastMessage: `Compressed to ${val.name}` }),
    });

  const unzipEntries = (entries: FsEntry[]) =>
    runEntryOp<{ entries: FsEntry[] }>({
      entries,
      summary: `Unzipping ${itemCountLabel(entries.length, entries[0]?.name ?? "", "archives")}`,
      errorLabel: "Unzip failed",
      endpoint: "/api/unzip",
      onSuccess: (val) => ({
        toastMessage:
          val.entries.length === 1
            ? `Unzipped to ${val.entries[0]!.name}`
            : `Unzipped ${val.entries.length} archives`,
      }),
    });

  const applyClipbox = async (mode: "copy" | "move", destDir: string) => {
    const paths = clipboxStore.get().map((c) => c.path);
    if (paths.length === 0) return;
    if (mode === "move" ? !canMoveClipboxTo(paths, destDir) : !canCopyClipboxTo(paths, destDir)) {
      return;
    }

    const activeVerb = mode === "move" ? "Moving" : "Copying";
    const res = await hostRef.current.runActivity({
      summary: `${activeVerb} ${itemCountLabel(paths.length, entryNameFromPath(paths[0]!), "items")}`,
      errorLabel: `${mode === "move" ? "Move" : "Copy"} failed`,
      run: ({ signal }) =>
        postJson<{ entries: FsEntry[] }>(
          apiUrl(mode === "move" ? "/api/move" : "/api/copy", serverId),
          { paths, destDir },
          signal,
        ),
    });

    const commitMove = (moved: string[]) => {
      if (moved.length === 0) return undefined;
      if (!sessionAc.signal.aborted) {
        clipSlot.abort();
        commitClipbox((prev) => removeClipboxPaths(prev, moved));
      } else {
        const removeSet = new Set(moved);
        saveStoredClipboxPaths(
          loadStoredClipboxPaths(serverId).filter((p) => !removeSet.has(p)),
          serverId,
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
      const removedPaths = mode === "move" ? commitMove(paths) : undefined;
      if (!sessionAc.signal.aborted) {
        await applyMutation({
          dirs: mode === "move" ? [...paths.map(parentDir), destDir] : [destDir],
          removedPaths,
        });
      }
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
              await statPath(p, serverId);
              return null;
            } catch (err) {
              return err instanceof ApiError && err.status === 404 ? p : null;
            }
          }),
        )
      ).filter((p): p is string => p !== null);
      movedPaths = commitMove(missing);
    }

    if (!isPreflight && !sessionAc.signal.aborted) {
      await applyMutation({
        dirs: mode === "move" ? [...paths.map(parentDir), destDir] : [destDir],
        removedPaths: movedPaths,
      });
    }
  };

  const downloadArchive = async (paths: string[]) => {
    const uniquePaths = [...new Set(paths)].filter((p) => p && p !== "/");
    if (uniquePaths.length === 0) return;

    const baseName =
      uniquePaths.length === 1
        ? entryNameFromPath(uniquePaths[0]!)
        : entryNameFromPath(parentDir(uniquePaths[0]!));
    const zipBase = baseName && baseName !== "/" ? baseName : "archive";

    const res = await hostRef.current.runActivity({
      summary: `Preparing ${zipBase}.zip`,
      errorLabel: "Failed to prepare archive",
      run: async ({ signal }) => {
        const prepared = await postJson<PreparedArchiveResponse>(
          apiUrl("/api/archive/prepare", serverId),
          { paths: uniquePaths },
          signal,
        );
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        return prepared;
      },
    });

    if (res.ok) {
      triggerDownload(archiveDownloadUrl(res.value.id, serverId), res.value.filename);
    }
  };

  const startWs = () => {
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
      if (closed || sessionAc.signal.aborted) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${proto}//${window.location.host}${apiUrl("/ws", serverId)}`);
      ws = socket;

      socket.onopen = () => {
        if (closed || sessionAc.signal.aborted) {
          socket.close();
          return;
        }
        retryDelay = 400;
        hostRef.current.setWsConnected(true);
        sendWatchedDirs(socket);
        if (hasConnectedOnce) {
          const active = store.get().activePath;
          if (active) void loadChain(active, { replaceUrl: true });
          void refreshFavorites();
          void refreshClipbox();
        }
        hasConnectedOnce = true;
      };

      socket.onmessage = (ev) => {
        if (closed || sessionAc.signal.aborted) return;
        try {
          const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
          if (msg.type === "changed") void handleWatchedDirChange(msg.dir);
          else if (msg.type === "favoritesChanged") void refreshFavorites();
        } catch {
          // ignore malformed event
        }
      };

      socket.onclose = () => {
        if (ws === socket) ws = null;
        if (closed || sessionAc.signal.aborted) return;
        hostRef.current.setWsConnected(false);
        if (serverId === LOCAL_SERVER_ID) {
          scheduleReconnect();
          return;
        }
        void hostRef.current.onRefreshServers().then((res) => {
          if (closed || sessionAc.signal.aborted) return;
          if (res) {
            const srv = res.servers.find((item) => item.id === serverId);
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

  const syncConnection = ({
    serverReady,
    initialPath,
    clearFilterOnInit,
  }: {
    serverReady: boolean;
    initialPath: string | null;
    clearFilterOnInit: boolean;
  }) => {
    if (!serverReady) {
      stopWs();
      abortNavigation();
      abortWatches();
      favSlot.abort();
      clipSlot.abort();
      store.set((s) => (s.loading ? { ...s, loading: false } : s));
      return () => {};
    }

    startWs();
    const active = store.get().activePath;
    void loadChain(active || initialPath, {
      replaceUrl: true,
      clearFilter: active ? false : clearFilterOnInit,
    });
    void refreshFavorites();
    void refreshClipbox();

    return () => {
      stopWs();
      abortNavigation();
      abortWatches();
      favSlot.abort();
      clipSlot.abort();
    };
  };

  const startSession = () => {
    sessionAc = new AbortController();
    const onPopState = () => {
      const loc = readUrlLocation();
      if (loc.serverId !== serverId) return;
      void loadChain(loc.path, { replaceUrl: true, clearFilter: true });
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== clipboxStorageKey(serverId)) return;
      const paths = loadStoredClipboxPaths(serverId);
      const prev = clipboxStore.get();
      if (paths.length === prev.length && paths.every((p, i) => p === prev[i]!.path)) return;
      clipSlot.abort();
      const byPath = new Map(prev.map((c) => [c.path, c]));
      const next = paths.map(
        (p) => byPath.get(p) ?? { path: p, name: entryNameFromPath(p), entry: null },
      );
      commitClipbox(next, false);
      if (next.some((c) => c.entry === null)) void refreshClipbox();
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("storage", onStorage);
      sessionAc.abort();
      abortNavigation();
      abortWatches();
      favSlot.abort();
      clipSlot.abort();
      stopWs();
    };
  };

  const syncWatchedDirs = (dirs: string[]) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "watch", dirs }));
  };

  return {
    store,
    favoritesStore,
    clipboxStore,
    setPrefs,
    startSession,
    syncConnection,
    syncWatchedDirs,
    actions: {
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

export function useColumns({
  serverId,
  serverReady,
  initialPath,
  clearFilterOnInit,
  prefs,
  onPrefsChange,
  onRefreshServers,
  onActivePathChange,
  runActivity,
}: {
  serverId: string;
  serverReady: boolean;
  initialPath: string | null;
  clearFilterOnInit: boolean;
  prefs: ListQuery;
  onPrefsChange: (next: ListQuery) => void;
  onRefreshServers: () => Promise<ServersResponse | null>;
  onActivePathChange: (activePath: string, hasColumns: boolean) => void;
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}) {
  const [wsConnected, setWsConnected] = useState(true);
  const host: WorkspaceHost = { onPrefsChange, onRefreshServers, runActivity, setWsConnected };
  const hostRef = useRef(host);
  hostRef.current = host;

  const [ctrl] = useState(() => createWorkspaceController(serverId, prefs, hostRef));
  ctrl.setPrefs(prefs);

  const state = useSyncExternalStore(ctrl.store.subscribe, ctrl.store.get);
  const favState = useSyncExternalStore(ctrl.favoritesStore.subscribe, ctrl.favoritesStore.get);
  const clipbox = useSyncExternalStore(ctrl.clipboxStore.subscribe, ctrl.clipboxStore.get);

  useEffect(() => ctrl.startSession(), [ctrl]);

  const initialPathRef = useRef(initialPath);
  initialPathRef.current = initialPath;
  const clearFilterRef = useRef(clearFilterOnInit);
  clearFilterRef.current = clearFilterOnInit;

  useEffect(
    () =>
      ctrl.syncConnection({
        serverReady,
        initialPath: initialPathRef.current,
        clearFilterOnInit: clearFilterRef.current,
      }),
    [ctrl, serverReady],
  );

  const watchedKey = state.columns.map((c) => c.path).join("\0");
  useEffect(() => {
    ctrl.syncWatchedDirs(watchedKey ? watchedKey.split("\0") : []);
  }, [ctrl, watchedKey]);

  const hasColumns = state.columns.length > 0;
  useEffect(() => {
    onActivePathChange(state.activePath, hasColumns);
  }, [hasColumns, onActivePathChange, state.activePath]);

  const { columns, focused, selection, inspectFolder, filters, loading } = state;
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

  const favoritePaths = useMemo(
    () => new Set(favState.favorites.map((f) => f.path)),
    [favState.favorites],
  );
  const clipPathsKey = clipbox.map((c) => c.path).join("\0");
  const clipboxPaths = useMemo(
    () => new Set(clipPathsKey ? clipPathsKey.split("\0") : []),
    [clipPathsKey],
  );

  return {
    columns,
    visibleEntriesByCol,
    activeContext,
    batchSelectedEntries,
    focused,
    selectedPaths,
    inspectFolder,
    favorites: favState.favorites,
    favoritesLoading: favState.loading,
    favoritesError: favState.error,
    favoritePaths,
    clipbox,
    clipboxPaths,
    filters,
    filter: activeFilter,
    loading,
    wsConnected,
    ...ctrl.actions,
  };
}
