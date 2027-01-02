import type { SetStateAction } from "react";
import { toast } from "vui";
import {
  isDirEntry,
  isPathWithinRoot,
  parentDir,
  type DirListing,
  type FsEntry,
  type SortBy,
  type SortDir,
} from "../../shared/types";
import type { DirCache } from "../cache/dirCache";
import {
  createAbortSlot,
  createStore,
  writeUrlLocation,
  type ListQuery,
  type MutationResult,
  type SelectMode,
} from "../store";
import {
  getColumnFilter,
  getColumnVisibleEntries,
  pruneFiltersToColumns,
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
import { ApiError, isAbortError } from "./useActivities";

export interface NavigationState {
  prefs: ListQuery;
  dirPaths: string[];
  focusedPath: string | null;
  activePath: string;
  selection: SelectionState;
  inspectPath: string | null;
  filters: ColumnFilters;
  loading: boolean;
  cacheRev: number;
}

export const DEFAULT_PREFS: ListQuery = { showHidden: true, sortBy: "name", sortDir: "asc" };

export function createInitialNavigationState(
  loading = false,
  prefs: ListQuery = DEFAULT_PREFS,
): NavigationState {
  return {
    prefs,
    dirPaths: [],
    focusedPath: null,
    activePath: "",
    selection: resetSelection(null),
    inspectPath: null,
    filters: {},
    loading,
    cacheRev: 0,
  };
}

export interface ReconcileDirOutcome {
  state: NavigationState;
  vanishedChildPath?: string;
  refreshInspectPath?: string;
  focusFallback?: {
    colIdx: number;
    colPath: string;
    entry: FsEntry | null;
    selection: SelectionState;
    filters: ColumnFilters;
    dirPaths: string[];
  };
}

/**
 * Reconciles navigation state after a cached directory listing refreshes.
 * Handles vanished child columns, vanished focused entries, selection pruning,
 * and open folder-info synchronization in one pass.
 */
export function reconcileWatchedDir(
  state: NavigationState,
  changedDir: string,
  prevCol: DirListing | undefined,
  updated: DirListing,
): ReconcileDirOutcome | null {
  const idx = state.dirPaths.indexOf(changedDir);
  if (idx === -1) return null;

  const bumped = { ...state, cacheRev: state.cacheRev + 1 };
  const childPath = state.dirPaths[idx + 1];
  const childEntry = childPath
    ? updated.entries.find((e) => e.path === childPath && isDirEntry(e))
    : undefined;
  const childVanished = Boolean(
    childPath && (!childEntry || (!state.prefs.showHidden && childEntry.isHidden)),
  );
  const vanishedChildPath = childVanished ? childPath : undefined;

  const nextDirPaths = childVanished ? state.dirPaths.slice(0, idx + 1) : state.dirPaths;
  const nextFilters = pruneFiltersToColumns(state.filters, nextDirPaths);
  const visibleEntries = getColumnVisibleEntries(updated, nextFilters, state.prefs);
  const validInDir = new Set(visibleEntries.map((e) => e.path));

  const focusInVanishedChild = Boolean(
    vanishedChildPath &&
    state.focusedPath &&
    (state.focusedPath === vanishedChildPath ||
      isPathWithinRoot(state.focusedPath, vanishedChildPath)),
  );
  const focusMissingInDir = Boolean(
    state.focusedPath &&
    state.focusedPath !== changedDir &&
    parentDir(state.focusedPath) === changedDir &&
    !validInDir.has(state.focusedPath),
  );

  if (focusInVanishedChild || focusMissingInDir || (childVanished && !state.focusedPath)) {
    const oldVisible = prevCol ? getColumnVisibleEntries(prevCol, state.filters, state.prefs) : [];
    const lookupPath = focusInVanishedChild ? vanishedChildPath! : state.focusedPath;
    const oldIdx = lookupPath ? oldVisible.findIndex((e) => e.path === lookupPath) : 0;
    const fallback =
      visibleEntries[Math.min(Math.max(oldIdx, 0), visibleEntries.length - 1)] ?? null;
    const selection = focusInVanishedChild
      ? resetSelection(fallback?.path ?? null)
      : (pruneSelectionForDir(
          state.selection,
          changedDir,
          validInDir,
          fallback?.path ?? null,
          true,
        ) ?? state.selection);

    return {
      state: {
        ...bumped,
        dirPaths: nextDirPaths,
        filters: nextFilters,
        focusedPath: fallback?.path ?? null,
        activePath: fallback ? fallback.path : changedDir,
        selection,
        inspectPath: null,
        loading: false,
      },
      vanishedChildPath,
      focusFallback: {
        colIdx: idx,
        colPath: changedDir,
        entry: fallback,
        selection,
        filters: nextFilters,
        dirPaths: nextDirPaths,
      },
    };
  }

  let inspectPath = state.inspectPath;
  let refreshInspectPath: string | undefined;
  if (inspectPath) {
    if (vanishedChildPath && isPathWithinRoot(inspectPath, vanishedChildPath)) {
      inspectPath = null;
    } else if (inspectPath !== changedDir && parentDir(inspectPath) === changedDir) {
      if (!updated.entries.some((e) => e.path === inspectPath)) inspectPath = null;
    } else if (inspectPath === changedDir) {
      if (updated.error) inspectPath = null;
      else refreshInspectPath = changedDir;
    }
  }

  const prunedSel = pruneSelectionForDir(state.selection, changedDir, validInDir, null, false);
  return {
    state: {
      ...bumped,
      dirPaths: nextDirPaths,
      filters: nextFilters,
      inspectPath,
      selection: prunedSel ?? state.selection,
    },
    vanishedChildPath,
    refreshInspectPath,
  };
}

export function createNavigationController(deps: {
  dirCache: DirCache;
  initialLoading: boolean;
  getServerId: () => string;
  getSessionSignal: () => AbortSignal;
  rememberPath: (serverId: string, path: string) => void;
  onDirSynced: (serverId: string, dir: string, entries: readonly FsEntry[]) => void;
  onReconcileClipbox: (
    serverId: string,
    mutation: { selectPath?: string; removedPaths?: readonly string[] },
  ) => void;
}) {
  const store = createStore<NavigationState>(createInitialNavigationState(deps.initialLoading));
  const navSlot = createAbortSlot(deps.getSessionSignal);
  const infoSlot = createAbortSlot(deps.getSessionSignal);

  const getColumns = (serverId = deps.getServerId(), dirPaths = store.get().dirPaths) =>
    dirPaths
      .map((p) => deps.dirCache.getDir(serverId, p))
      .filter((c): c is DirListing => Boolean(c));

  const visibleEntries = (col: DirListing, state = store.get(), filters = state.filters) =>
    getColumnVisibleEntries(col, filters, state.prefs);

  const activeColIdx = (state = store.get()) =>
    resolveActiveColIdx(getColumns(deps.getServerId(), state.dirPaths), state.focusedPath);

  const abortNavigation = () => {
    navSlot.abort();
    infoSlot.abort();
  };

  const resetForServerSwitch = () => {
    abortNavigation();
    store.set((s) => createInitialNavigationState(false, s.prefs));
  };

  const openDirColumn = async (
    dirPath: string,
    columnIndex: number,
    req: ReturnType<typeof navSlot.start>,
    targetServerId = deps.getServerId(),
  ) => {
    try {
      await deps.dirCache.fetchDir(targetServerId, dirPath, { signal: req.signal });
      if (req.signal.aborted || deps.getServerId() !== targetServerId) return;
      store.set((s) => {
        const dirPaths = [...s.dirPaths.slice(0, columnIndex + 1), dirPath];
        return {
          ...s,
          dirPaths,
          filters: pruneFiltersToColumns(s.filters, dirPaths),
          loading: false,
          cacheRev: s.cacheRev + 1,
        };
      });
    } catch (err) {
      if (!req.signal.aborted && !isAbortError(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to open folder");
      }
    } finally {
      if (!req.signal.aborted && deps.getServerId() === targetServerId) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
      req.done();
    }
  };

  const focusEntryInColumn = (
    entry: FsEntry | null,
    columnIndex: number,
    opts?: {
      replaceUrl?: boolean;
      colPath?: string;
      selection?: SelectionState;
      filters?: ColumnFilters;
      baseDirPaths?: string[];
      bumpCacheRev?: boolean;
    },
  ): Promise<void> => {
    const cur = store.get();
    const serverId = deps.getServerId();
    const baseDirPaths = opts?.baseDirPaths ?? cur.dirPaths;
    const baseFilters = opts?.filters ?? cur.filters;
    abortNavigation();

    const urlPath = entry ? entry.path : opts?.colPath;
    if (urlPath) deps.rememberPath(serverId, urlPath);
    if (!entry) {
      if (opts?.colPath) writeUrlLocation(opts.colPath, serverId, opts.replaceUrl);
    } else if (cur.focusedPath !== entry.path) {
      writeUrlLocation(entry.path, serverId, opts?.replaceUrl);
    }

    const commit = (dirPaths: string[], loading: boolean) =>
      store.set((s) => ({
        ...s,
        dirPaths,
        filters: pruneFiltersToColumns(baseFilters, dirPaths),
        focusedPath: entry?.path ?? null,
        activePath: urlPath ?? s.activePath,
        selection: opts?.selection ?? s.selection,
        inspectPath: null,
        loading,
        cacheRev: opts?.bumpCacheRev ? s.cacheRev + 1 : s.cacheRev,
      }));

    if (!entry || !isDirEntry(entry)) {
      commit(baseDirPaths.slice(0, columnIndex + 1), false);
      return Promise.resolve();
    }

    if (baseDirPaths[columnIndex + 1] === entry.path) {
      commit(
        baseDirPaths.length > columnIndex + 2
          ? baseDirPaths.slice(0, columnIndex + 2)
          : baseDirPaths,
        false,
      );
      return Promise.resolve();
    }

    if (deps.dirCache.getDir(serverId, entry.path)) {
      commit([...baseDirPaths.slice(0, columnIndex + 1), entry.path], false);
      if (deps.dirCache.isStale(serverId, entry.path)) void refreshWatchedDir(entry.path);
      return Promise.resolve();
    }

    commit(baseDirPaths, true);
    return openDirColumn(entry.path, columnIndex, navSlot.start(), serverId);
  };

  const loadChain = async (
    targetPath: string | null,
    options?: { replaceUrl?: boolean; clearFilter?: boolean; revealSelected?: boolean },
  ): Promise<boolean> => {
    const serverId = deps.getServerId();
    abortNavigation();
    const req = navSlot.start();
    store.set((s) => (s.loading ? s : { ...s, loading: true }));

    try {
      const res = await deps.dirCache.hydrateChain(serverId, targetPath, req.signal);
      if (req.signal.aborted || deps.getServerId() !== serverId) return false;

      const cur = store.get();
      const dirPaths = res.columns.map((c) => c.path);
      let filters = options?.clearFilter ? {} : pruneFiltersToColumns(cur.filters, dirPaths);

      // Clear any filter that would hide an open ancestor branch or explicitly revealed target.
      const clearBlockingFilter = (col: DirListing | undefined, mustShowPath: string) => {
        if (
          col &&
          getColumnFilter(filters, col.path) &&
          !visibleEntries(col, cur, filters).some((e) => e.path === mustShowPath)
        ) {
          filters = setColumnFilter(filters, col.path, "");
        }
      };
      for (let i = 0; i < res.columns.length - 1; i += 1) {
        clearBlockingFilter(res.columns[i], res.columns[i + 1]!.path);
      }
      if (options?.revealSelected && res.selected) {
        clearBlockingFilter(
          res.columns[resolveActiveColIdx(res.columns, res.selected.path)],
          res.selected.path,
        );
      }

      const keepNullFocus =
        !options?.clearFilter &&
        !options?.revealSelected &&
        cur.focusedPath === null &&
        cur.activePath === res.activePath &&
        dirPaths.at(-1) === res.activePath;
      const focusedPath = keepNullFocus ? null : (res.selected?.path ?? null);
      const keepInspect =
        !options?.clearFilter &&
        cur.inspectPath &&
        (cur.prefs.showHidden || !isHiddenPath(cur.inspectPath)) &&
        dirPaths.includes(cur.inspectPath);

      store.set((s) => ({
        ...s,
        dirPaths,
        focusedPath,
        activePath: res.activePath,
        selection: resetSelection(focusedPath),
        inspectPath: keepInspect ? cur.inspectPath : null,
        filters,
        loading: false,
        cacheRev: s.cacheRev + 1,
      }));
      deps.rememberPath(serverId, res.activePath);
      writeUrlLocation(res.activePath, serverId, options?.replaceUrl);
      return true;
    } catch (err) {
      if (!req.signal.aborted && !isAbortError(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to load directory");
      }
      return false;
    } finally {
      if (!req.signal.aborted && deps.getServerId() === serverId) {
        store.set((s) => (s.loading ? { ...s, loading: false } : s));
      }
      req.done();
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
    if (next.showHidden === prev.showHidden || next.showHidden) {
      store.set((s) => ({ ...s, prefs: next }));
      return;
    }

    const serverId = deps.getServerId();
    const cols = getColumns(serverId, cur.dirPaths);
    const focused = cur.focusedPath ? deps.dirCache.lookupEntry(serverId, cur.focusedPath) : null;
    const affectedDir = resolveHiddenToggle({
      columns: cols,
      focused,
      selectedPaths: cur.selection.selectedPaths,
    });

    if (affectedDir) {
      const idx = cur.dirPaths.indexOf(affectedDir);
      const dirPaths = idx >= 0 ? cur.dirPaths.slice(0, idx + 1) : cur.dirPaths;
      abortNavigation();
      store.set((s) => ({
        ...s,
        prefs: next,
        dirPaths,
        filters: pruneFiltersToColumns(s.filters, dirPaths),
        focusedPath: null,
        activePath: affectedDir,
        selection: resetSelection(null),
        inspectPath: null,
        loading: false,
      }));
      deps.rememberPath(serverId, affectedDir);
      writeUrlLocation(affectedDir, serverId, true);
      return;
    }

    store.set((s) => ({
      ...s,
      prefs: next,
      inspectPath: cur.inspectPath && isHiddenPath(cur.inspectPath) ? null : cur.inspectPath,
      selection: reconcileSelectionToColumns(
        cur.selection,
        cols,
        cols.map((c) => getColumnVisibleEntries(c, cur.filters, next)),
      ),
    }));
  };

  const setShowHidden = (updater: SetStateAction<boolean>) => {
    const cur = store.get().prefs;
    applyPrefs({
      ...cur,
      showHidden: typeof updater === "function" ? updater(cur.showHidden) : updater,
    });
  };

  const getActiveFilter = () => {
    const cur = store.get();
    const colPath = cur.dirPaths[activeColIdx(cur)];
    return colPath ? getColumnFilter(cur.filters, colPath) : "";
  };

  const setFilter = (updater: SetStateAction<string>) => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col =
      colIdx >= 0 ? deps.dirCache.getDir(deps.getServerId(), cur.dirPaths[colIdx]!) : undefined;
    if (!col) return;

    const curFilter = getColumnFilter(cur.filters, col.path);
    const nextFilter = typeof updater === "function" ? updater(curFilter) : updater;
    if (nextFilter === curFilter) return;

    const filters = setColumnFilter(cur.filters, col.path, nextFilter);
    const visible = visibleEntries(col, cur, filters);
    const keepFocused =
      cur.focusedPath && parentDir(cur.focusedPath) === col.path
        ? visible.find((e) => e.path === cur.focusedPath)
        : undefined;
    const nextFocused = keepFocused ?? visible[0] ?? null;
    const selection = pruneSelectionToFilter(
      cur.selection,
      visible.map((e) => e.path),
      nextFocused?.path ?? null,
      nextFocused?.path !== cur.focusedPath,
    );
    void focusEntryInColumn(nextFocused, colIdx, {
      replaceUrl: true,
      colPath: col.path,
      selection,
      filters,
    });
  };

  const setColumnFilterValue = (colPath: string, value: string) => {
    const cur = store.get();
    const col = deps.dirCache.getDir(deps.getServerId(), colPath);
    if (!col) return;
    const filters = setColumnFilter(cur.filters, colPath, value);
    if (filters === cur.filters) return;
    const hasSelInCol =
      cur.selection.selectedPaths.length > 0 &&
      parentDir(cur.selection.selectedPaths[0]!) === colPath;
    const selection = hasSelInCol
      ? pruneSelectionToFilter(
          cur.selection,
          visibleEntries(col, cur, filters).map((e) => e.path),
          null,
          false,
        )
      : cur.selection;
    store.set((s) => ({ ...s, filters, selection }));
  };

  const clearFilter = (targetColPath?: string) => {
    const cur = store.get();
    const activeIdx = activeColIdx(cur);
    const colPath = targetColPath ?? cur.dirPaths[activeIdx];
    if (!colPath || !getColumnFilter(cur.filters, colPath)) return;

    const filters = setColumnFilter(cur.filters, colPath, "");
    const colIdx = cur.dirPaths.indexOf(colPath);
    const col = colIdx >= 0 ? deps.dirCache.getDir(deps.getServerId(), colPath) : undefined;
    const visible = col ? visibleEntries(col, cur, filters) : [];
    const keepFocus =
      colIdx !== activeIdx ||
      Boolean(
        col &&
        cur.focusedPath &&
        parentDir(cur.focusedPath) === col.path &&
        visible.some((e) => e.path === cur.focusedPath),
      );
    if (keepFocus || !col) {
      store.set((s) => ({ ...s, filters }));
      return;
    }
    const nextFocused = visible[0] ?? null;
    void focusEntryInColumn(nextFocused, colIdx, {
      replaceUrl: true,
      colPath: col.path,
      selection: resetSelection(nextFocused?.path ?? null),
      filters,
    });
  };

  const openEntry = async (entry: FsEntry, columnIndex: number, mode: SelectMode = "single") => {
    const cur = store.get();
    const colPath = cur.dirPaths[columnIndex];
    const col = colPath ? deps.dirCache.getDir(deps.getServerId(), colPath) : undefined;
    const paths = col ? visibleEntries(col, cur).map((e) => e.path) : [];

    if ((mode === "toggle" || mode === "range") && paths.length > 0) {
      const selection =
        mode === "toggle"
          ? toggleSelectionPath(cur.selection, entry.path, paths)
          : rangeSelectToPath(
              cur.selection,
              entry.path,
              paths,
              cur.focusedPath && parentDir(cur.focusedPath) === colPath ? cur.focusedPath : null,
            );
      await focusEntryInColumn(entry, columnIndex, { replaceUrl: true, colPath, selection });
      return;
    }
    await focusEntryInColumn(entry, columnIndex, {
      colPath,
      selection: resetSelection(entry.path),
    });
  };

  const moveFocus = (
    direction: "up" | "down" | "left" | "right",
    expand = false,
  ): string | null => {
    const cur = store.get();
    const serverId = deps.getServerId();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? deps.dirCache.getDir(serverId, cur.dirPaths[colIdx]!) : undefined;
    if (!col) return null;

    const entries = visibleEntries(col, cur);
    if (direction === "up" || direction === "down") {
      if (entries.length === 0) return null;
      const rowIdx = cur.focusedPath ? entries.findIndex((e) => e.path === cur.focusedPath) : -1;
      const nextIdx =
        direction === "down"
          ? rowIdx === -1
            ? 0
            : Math.min(rowIdx + 1, entries.length - 1)
          : Math.max(rowIdx - 1, 0);
      const target = entries[nextIdx]!;
      const selection = expand
        ? expandShiftSelection(
            cur.selection,
            cur.focusedPath,
            target.path,
            entries.map((e) => e.path),
          )
        : stepFocusSelection(cur.selection, cur.focusedPath, target.path);
      if (target.path === cur.focusedPath) {
        if (selection !== cur.selection) store.set((s) => ({ ...s, selection }));
        return null;
      }
      void focusEntryInColumn(target, colIdx, { colPath: col.path, selection });
      return target.path;
    }

    const targetColIdx = direction === "right" ? colIdx + 1 : colIdx - 1;
    const targetColPath = cur.dirPaths[targetColIdx];
    const targetCol = targetColPath ? deps.dirCache.getDir(serverId, targetColPath) : undefined;
    if (!targetCol) return null;

    const targetVisible = visibleEntries(targetCol, cur);
    const target =
      direction === "right"
        ? (targetVisible[0] ?? null)
        : (targetVisible.find((e) => e.path === col.path) ?? targetVisible[0] ?? null);

    if (!target) {
      if (direction === "right" && targetCol.entries.length > 0) {
        void focusEntryInColumn(null, targetColIdx, {
          replaceUrl: true,
          colPath: targetCol.path,
          selection: resetSelection(null),
        });
      }
      return null;
    }
    if (target.path === cur.focusedPath) return null;
    void focusEntryInColumn(target, targetColIdx, { selection: resetSelection(target.path) });
    return target.path;
  };

  const toggleSelectPathInColumn = (colPath: string, entryPath: string) => {
    const cur = store.get();
    const col = deps.dirCache.getDir(deps.getServerId(), colPath);
    if (!col) return;
    const selection = toggleSelectionPath(
      cur.selection,
      entryPath,
      visibleEntries(col, cur).map((e) => e.path),
    );
    if (selection !== cur.selection) store.set((s) => ({ ...s, selection }));
  };

  const toggleFocusedSelection = () => {
    const cur = store.get();
    const colPath = cur.focusedPath ? cur.dirPaths[activeColIdx(cur)] : undefined;
    if (colPath && cur.focusedPath) toggleSelectPathInColumn(colPath, cur.focusedPath);
  };

  const resetSelectionToFocused = () => {
    const cur = store.get();
    const sel = cur.selection.selectedPaths;
    const alreadyReset = cur.focusedPath
      ? sel.length === 1 && sel[0] === cur.focusedPath
      : sel.length === 0;
    if (!alreadyReset) store.set((s) => ({ ...s, selection: resetSelection(cur.focusedPath) }));
  };

  const setSelection = (paths: string[], colPath?: string) => {
    const cur = store.get();
    if (paths.length === 0) {
      if (cur.selection.selectedPaths.length > 0) {
        store.set((s) => ({ ...s, selection: resetSelection(null) }));
      }
      return;
    }
    const col = colPath ? deps.dirCache.getDir(deps.getServerId(), colPath) : undefined;
    const valid = col
      ? (() => {
          const set = new Set(visibleEntries(col, cur).map((e) => e.path));
          return paths.filter((p) => set.has(p));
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

  const setInspectFolder = (next: FsEntry | null) => {
    const inspectPath = next?.path ?? null;
    if (next) deps.dirCache.seedStat(deps.getServerId(), next);
    store.set((s) =>
      s.inspectPath === inspectPath ? s : { ...s, inspectPath, cacheRev: s.cacheRev + 1 },
    );
  };

  const openFolderInfo = async (dirPath: string) => {
    if (store.get().inspectPath === dirPath) {
      setInspectFolder(null);
      return;
    }
    const serverId = deps.getServerId();
    const req = infoSlot.start();
    try {
      const entry = await deps.dirCache.fetchStat(serverId, dirPath, req.signal);
      if (!req.signal.aborted && deps.getServerId() === serverId) setInspectFolder(entry);
    } catch (err) {
      if (!req.signal.aborted && !isAbortError(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to load folder info");
      }
    } finally {
      req.done();
    }
  };

  const updateEntry = (updated: FsEntry) => {
    if (deps.dirCache.patchEntry(deps.getServerId(), updated)) {
      store.set((s) => ({ ...s, cacheRev: s.cacheRev + 1 }));
    }
  };

  const refreshWatchedDir = async (
    changedDir: string,
    retryOnChildChange = true,
  ): Promise<void> => {
    const serverId = deps.getServerId();
    const signal = deps.getSessionSignal();
    const start = store.get();
    const startIdx = start.dirPaths.indexOf(changedDir);
    if (startIdx === -1) {
      deps.dirCache.markStale(serverId, [changedDir]);
      return;
    }

    const prevCol = deps.dirCache.getDir(serverId, changedDir);
    const childPathAtStart = start.dirPaths[startIdx + 1];

    try {
      const updated = await deps.dirCache.fetchDir(serverId, changedDir, { signal, force: true });
      if (signal.aborted || deps.getServerId() !== serverId) return;

      const latest = store.get();
      const idx = latest.dirPaths.indexOf(changedDir);
      if (idx === -1) return;

      const childPath = latest.dirPaths[idx + 1];
      if (
        retryOnChildChange &&
        childPath &&
        childPath !== childPathAtStart &&
        !updated.entries.some((e) => e.path === childPath && isDirEntry(e))
      ) {
        return refreshWatchedDir(changedDir, false);
      }

      deps.onDirSynced(serverId, changedDir, updated.entries);
      const outcome = reconcileWatchedDir(latest, changedDir, prevCol, updated);
      if (!outcome) return;

      if (outcome.vanishedChildPath) {
        deps.dirCache.evictSubtree(serverId, [outcome.vanishedChildPath]);
      }

      if (outcome.focusFallback) {
        const { entry, colIdx, colPath, selection, filters, dirPaths } = outcome.focusFallback;
        void focusEntryInColumn(entry, colIdx, {
          replaceUrl: true,
          colPath,
          selection,
          filters,
          baseDirPaths: dirPaths,
          bumpCacheRev: true,
        });
      } else {
        store.set(outcome.state);
      }

      if (outcome.refreshInspectPath) {
        const target = outcome.refreshInspectPath;
        try {
          await deps.dirCache.fetchStat(serverId, target, signal);
          if (!signal.aborted && deps.getServerId() === serverId) {
            store.set((s) => ({ ...s, cacheRev: s.cacheRev + 1 }));
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 404 && !signal.aborted) {
            store.set((s) => (s.inspectPath === target ? { ...s, inspectPath: null } : s));
          }
        }
      }
    } catch (err) {
      if (!signal.aborted && !isAbortError(err) && deps.getServerId() === serverId) {
        const active = store.get().activePath;
        if (active) void loadChain(active, { replaceUrl: true });
      }
    }
  };

  const applyMutation = async (
    { dirs, selectPath, removedPaths }: MutationResult,
    targetServerId = deps.getServerId(),
  ) => {
    if (removedPaths?.length) {
      deps.onReconcileClipbox(targetServerId, { selectPath, removedPaths });
      deps.dirCache.evictSubtree(targetServerId, removedPaths);
    }
    const uniqueDirs = [...new Set(dirs)];
    deps.dirCache.markStale(targetServerId, uniqueDirs);

    if (deps.getSessionSignal().aborted || deps.getServerId() !== targetServerId) return;
    if (selectPath) {
      await loadChain(selectPath, { replaceUrl: true, revealSelected: true });
      return;
    }
    const hit = removedPaths?.find((p) => isPathWithinRoot(store.get().activePath, p));
    if (hit) {
      await loadChain(parentDir(hit), { replaceUrl: true });
      return;
    }
    await Promise.all(uniqueDirs.map((d) => refreshWatchedDir(d)));
  };

  return {
    store,
    abortNavigation,
    resetForServerSwitch,
    loadChain,
    refreshWatchedDir,
    actions: {
      setInspectFolder,
      openFolderInfo,
      setShowHidden,
      setSortBy: (sortBy: SortBy) => applyPrefs({ ...store.get().prefs, sortBy }),
      setSortDir: (sortDir: SortDir) => applyPrefs({ ...store.get().prefs, sortDir }),
      getActiveFilter,
      setFilter,
      setColumnFilter: setColumnFilterValue,
      clearFilter,
      openEntry,
      moveFocus,
      toggleFocusedSelection,
      resetSelectionToFocused,
      toggleSelectPathInColumn,
      setSelection,
      navigateTo: (targetPath: string, opts?: { replace?: boolean }) =>
        loadChain(targetPath, { clearFilter: true, replaceUrl: opts?.replace }),
      refreshAll: () => {
        const active = store.get().activePath;
        if (active) {
          deps.dirCache.markStale(deps.getServerId());
          void loadChain(active, { replaceUrl: true });
        }
      },
      updateEntry,
      applyMutation,
    },
  };
}
