import type { QueryClient } from "@tanstack/react-query";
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
import {
  columnsQuery,
  dirQuery,
  evictCachedSubtree,
  fetchFresh,
  isQueryCancelled,
  patchCachedEntry,
  queryKeys,
  resolveCachedEntry,
  seedCachedEntry,
  seedColumns,
  statQuery,
} from "../query";
import {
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
  selectAllPaths,
  stepFocusSelection,
  toggleSelectionPath,
  type SelectionState,
} from "./selection";
import { ApiError } from "./useActivities";

export interface NavigationCursor {
  prefs: ListQuery;
  dirPaths: string[];
  focusedPath: string | null;
  activePath: string;
  selection: SelectionState;
  inspectPath: string | null;
  filters: ColumnFilters;
  loading: boolean;
}

export interface NavigationState {
  prefs: ListQuery;
  columns: DirListing[];
  focused: FsEntry | null;
  activePath: string;
  selection: SelectionState;
  inspectFolder: FsEntry | null;
  filters: ColumnFilters;
  loading: boolean;
}

export const DEFAULT_PREFS: ListQuery = { showHidden: true, sortBy: "name", sortDir: "asc" };

export function createInitialCursor(
  loading = false,
  prefs: ListQuery = DEFAULT_PREFS,
): NavigationCursor {
  return {
    prefs,
    dirPaths: [],
    focusedPath: null,
    activePath: "",
    selection: resetSelection(null),
    inspectPath: null,
    filters: {},
    loading,
  };
}

export interface ReconcileDirOutcome {
  cursor: NavigationCursor;
  vanishedChildPath?: string;
  refreshInspectPath?: string;
  focusFallback?: { colIdx: number; entry: FsEntry | null };
}

/** Reconciles path-only navigation state after a watched directory listing refreshes. */
export function reconcileWatchedDir(
  cursor: NavigationCursor,
  changedDir: string,
  prevCol: DirListing | undefined,
  updated: DirListing,
): ReconcileDirOutcome | null {
  const idx = cursor.dirPaths.indexOf(changedDir);
  if (idx === -1) return null;

  const childPath = cursor.dirPaths[idx + 1];
  const childEntry = childPath
    ? updated.entries.find((e) => e.path === childPath && isDirEntry(e))
    : undefined;
  const childVanished = Boolean(
    childPath && (!childEntry || (!cursor.prefs.showHidden && childEntry.isHidden)),
  );
  const vanishedChildPath = childVanished ? childPath : undefined;

  const nextDirPaths = childVanished ? cursor.dirPaths.slice(0, idx + 1) : cursor.dirPaths;
  const nextFilters = pruneFiltersToColumns(cursor.filters, nextDirPaths);
  const visibleEntries = getColumnVisibleEntries(updated, nextFilters, cursor.prefs);
  const validInDir = new Set(visibleEntries.map((e) => e.path));
  const focusedPath = cursor.focusedPath;

  const focusInVanishedChild = Boolean(
    vanishedChildPath &&
    focusedPath &&
    (focusedPath === vanishedChildPath || isPathWithinRoot(focusedPath, vanishedChildPath)),
  );
  const focusMissingInDir = Boolean(
    focusedPath &&
    focusedPath !== changedDir &&
    parentDir(focusedPath) === changedDir &&
    !validInDir.has(focusedPath),
  );

  if (focusInVanishedChild || focusMissingInDir || (childVanished && !focusedPath)) {
    const oldVisible = prevCol
      ? getColumnVisibleEntries(prevCol, cursor.filters, cursor.prefs)
      : [];
    const lookupPath = focusInVanishedChild ? vanishedChildPath! : focusedPath;
    const oldIdx = lookupPath ? oldVisible.findIndex((e) => e.path === lookupPath) : 0;
    const fallback =
      visibleEntries[Math.min(Math.max(oldIdx, 0), visibleEntries.length - 1)] ?? null;
    const selection = focusInVanishedChild
      ? resetSelection(fallback?.path ?? null)
      : (pruneSelectionForDir(
          cursor.selection,
          changedDir,
          validInDir,
          fallback?.path ?? null,
          true,
        ) ?? cursor.selection);

    return {
      cursor: {
        ...cursor,
        dirPaths: nextDirPaths,
        filters: nextFilters,
        focusedPath: fallback?.path ?? null,
        activePath: fallback ? fallback.path : changedDir,
        selection,
        inspectPath: null,
        loading: false,
      },
      vanishedChildPath,
      focusFallback: { colIdx: idx, entry: fallback },
    };
  }

  let inspectPath = cursor.inspectPath;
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

  const prunedSel = pruneSelectionForDir(cursor.selection, changedDir, validInDir, null, false);
  return {
    cursor: {
      ...cursor,
      dirPaths: nextDirPaths,
      filters: nextFilters,
      inspectPath,
      selection: prunedSel ?? cursor.selection,
    },
    vanishedChildPath,
    refreshInspectPath,
  };
}

function deriveSnapshot(
  prev: NavigationState | null,
  cursor: NavigationCursor,
  queryClient: QueryClient,
  serverId: string,
): NavigationState {
  const columns: DirListing[] = [];
  for (const dirPath of cursor.dirPaths) {
    const col = queryClient.getQueryData<DirListing>(queryKeys.ls(serverId, dirPath));
    if (col) columns.push(col);
  }
  const sameCols =
    prev !== null &&
    prev.columns.length === columns.length &&
    prev.columns.every((c, i) => c === columns[i]);
  const finalCols = sameCols ? prev.columns : columns;
  const focused = cursor.focusedPath
    ? resolveCachedEntry(queryClient, serverId, cursor.focusedPath)
    : null;
  const inspectFolder = cursor.inspectPath
    ? resolveCachedEntry(queryClient, serverId, cursor.inspectPath)
    : null;

  if (
    prev &&
    prev.prefs === cursor.prefs &&
    prev.columns === finalCols &&
    prev.focused === focused &&
    prev.activePath === cursor.activePath &&
    prev.selection === cursor.selection &&
    prev.inspectFolder === inspectFolder &&
    prev.filters === cursor.filters &&
    prev.loading === cursor.loading
  ) {
    return prev;
  }

  return {
    prefs: cursor.prefs,
    columns: finalCols,
    focused,
    activePath: cursor.activePath,
    selection: cursor.selection,
    inspectFolder,
    filters: cursor.filters,
    loading: cursor.loading,
  };
}

type HistoryMode = "none" | "push" | "replace";

export function createNavigationController(deps: {
  queryClient: QueryClient;
  initialLoading: boolean;
  getServerId: () => string;
  getSessionSignal: () => AbortSignal;
  rememberPath: (serverId: string, path: string) => void;
  onReconcileClipbox: (
    serverId: string,
    mutation: { selectPath?: string; removedPaths?: readonly string[] },
  ) => void;
}) {
  const { queryClient } = deps;
  let cursor = createInitialCursor(deps.initialLoading);
  const store = createStore<NavigationState>(
    deriveSnapshot(null, cursor, queryClient, deps.getServerId()),
  );
  let navSeq = 0;
  let inspectSeq = 0;
  let pendingOpen: { serverId: string; dirPath: string } | null = null;
  let pendingInspect: { serverId: string; path: string } | null = null;

  const syncSnapshot = () =>
    store.set((prev) => deriveSnapshot(prev, cursor, queryClient, deps.getServerId()));

  const commitCursor = (
    updater: (prev: NavigationCursor) => NavigationCursor,
    history: HistoryMode = "none",
    forceUrl = false,
  ) => {
    const prev = cursor;
    cursor = updater(prev);
    syncSnapshot();
    if (history !== "none" && cursor.activePath) {
      const serverId = deps.getServerId();
      deps.rememberPath(serverId, cursor.activePath);
      if (forceUrl || history === "replace" || prev.activePath !== cursor.activePath) {
        writeUrlLocation(cursor.activePath, serverId, history === "replace");
      }
    }
  };

  const cancelPendingInspect = () => {
    inspectSeq += 1;
    if (!pendingInspect) return;
    const { serverId, path } = pendingInspect;
    pendingInspect = null;
    void queryClient.cancelQueries({ queryKey: queryKeys.stat(serverId, path), exact: true });
  };

  const abortNavigation = (serverId = deps.getServerId()) => {
    navSeq += 1;
    cancelPendingInspect();
    void queryClient.cancelQueries({ queryKey: queryKeys.columns(serverId), exact: true });
    if (pendingOpen) {
      const { serverId: openServer, dirPath } = pendingOpen;
      pendingOpen = null;
      void queryClient.cancelQueries({ queryKey: queryKeys.ls(openServer, dirPath), exact: true });
    }
  };

  const abortAll = (serverId = deps.getServerId()) => {
    abortNavigation(serverId);
    for (const dirPath of cursor.dirPaths) {
      void queryClient.cancelQueries({ queryKey: queryKeys.ls(serverId, dirPath), exact: true });
    }
  };

  const resetForServerSwitch = (prevServerId = deps.getServerId()) => {
    abortAll(prevServerId);
    cursor = createInitialCursor(false, cursor.prefs);
    syncSnapshot();
  };

  const visibleEntries = (col: DirListing, state = store.get(), filters = state.filters) =>
    getColumnVisibleEntries(col, filters, state.prefs);

  const activeColIdx = (state = store.get()) =>
    resolveActiveColIdx(state.columns, state.focused?.path ?? null);

  const openDirColumn = async (dirPath: string, columnIndex: number, serverId: string) => {
    const seq = ++navSeq;
    pendingOpen = { serverId, dirPath };
    try {
      await queryClient.fetchQuery(dirQuery(serverId, dirPath));
      if (seq !== navSeq || deps.getServerId() !== serverId) return;
      pendingOpen = null;
      commitCursor((c) => {
        const dirPaths = [...c.dirPaths.slice(0, columnIndex + 1), dirPath];
        return {
          ...c,
          dirPaths,
          filters: pruneFiltersToColumns(c.filters, dirPaths),
          loading: false,
        };
      });
    } catch (err) {
      if (seq === navSeq && !isQueryCancelled(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to open folder");
      }
    } finally {
      if (seq === navSeq) {
        pendingOpen = null;
        if (deps.getServerId() === serverId && cursor.loading) {
          commitCursor((c) => (c.loading ? { ...c, loading: false } : c));
        }
      }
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
    },
  ): Promise<void> => {
    const serverId = deps.getServerId();
    const baseDirPaths = opts?.baseDirPaths ?? cursor.dirPaths;
    const baseFilters = opts?.filters ?? cursor.filters;
    abortNavigation(serverId);
    if (entry && !resolveCachedEntry(queryClient, serverId, entry.path)) {
      seedCachedEntry(queryClient, serverId, entry);
    }

    const activePath = entry ? entry.path : (opts?.colPath ?? cursor.activePath);
    const history: HistoryMode =
      !entry && !opts?.colPath ? "none" : opts?.replaceUrl ? "replace" : "push";
    const forceUrl = !entry && Boolean(opts?.colPath);

    const commit = (dirPaths: string[], loading: boolean) =>
      commitCursor(
        (c) => ({
          ...c,
          dirPaths,
          filters: pruneFiltersToColumns(baseFilters, dirPaths),
          focusedPath: entry?.path ?? null,
          activePath,
          selection: opts?.selection ?? c.selection,
          inspectPath: null,
          loading,
        }),
        history,
        forceUrl,
      );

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

    const cached = queryClient.getQueryData<DirListing>(queryKeys.ls(serverId, entry.path));
    if (cached && !cached.error) {
      commit([...baseDirPaths.slice(0, columnIndex + 1), entry.path], false);
      void refreshWatchedDir(entry.path);
      return Promise.resolve();
    }

    commit(baseDirPaths, true);
    return openDirColumn(entry.path, columnIndex, serverId);
  };

  const loadChain = async (
    targetPath: string | null,
    options?: { replaceUrl?: boolean; clearFilter?: boolean; revealSelected?: boolean },
  ): Promise<boolean> => {
    const serverId = deps.getServerId();
    abortAll(serverId);
    const seq = ++navSeq;
    if (!cursor.loading) commitCursor((c) => ({ ...c, loading: true }));

    try {
      const res = await fetchFresh(queryClient, columnsQuery(serverId, targetPath));
      if (seq !== navSeq || deps.getServerId() !== serverId) return false;

      seedColumns(queryClient, serverId, res);
      const dirPaths = res.columns.map((c) => c.path);
      const curState = store.get();
      let filters = options?.clearFilter ? {} : pruneFiltersToColumns(cursor.filters, dirPaths);

      // Clear any filter that would hide an open ancestor branch or explicitly revealed target.
      const clearBlockingFilter = (col: DirListing | undefined, mustShowPath: string) => {
        if (
          col &&
          getColumnFilter(filters, col.path) &&
          !visibleEntries(col, curState, filters).some((e) => e.path === mustShowPath)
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
        cursor.focusedPath === null &&
        cursor.activePath === res.activePath &&
        dirPaths.at(-1) === res.activePath;
      const focusedPath = keepNullFocus ? null : (res.selected?.path ?? null);
      const keepInspect = Boolean(
        !options?.clearFilter &&
        cursor.inspectPath &&
        (cursor.prefs.showHidden || !isHiddenPath(cursor.inspectPath)) &&
        dirPaths.includes(cursor.inspectPath),
      );

      commitCursor(
        (c) => ({
          ...c,
          dirPaths,
          focusedPath,
          activePath: res.activePath,
          selection: resetSelection(focusedPath),
          inspectPath: keepInspect ? c.inspectPath : null,
          filters,
          loading: false,
        }),
        options?.replaceUrl ? "replace" : "push",
        true,
      );
      return true;
    } catch (err) {
      if (seq === navSeq && !isQueryCancelled(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to load directory");
      }
      return false;
    } finally {
      if (seq === navSeq && deps.getServerId() === serverId && cursor.loading) {
        commitCursor((c) => (c.loading ? { ...c, loading: false } : c));
      }
    }
  };

  const applyPrefs = (next: ListQuery) => {
    const prev = cursor.prefs;
    if (
      next.showHidden === prev.showHidden &&
      next.sortBy === prev.sortBy &&
      next.sortDir === prev.sortDir
    ) {
      return;
    }
    if (next.showHidden === prev.showHidden || next.showHidden) {
      commitCursor((c) => ({ ...c, prefs: next }));
      return;
    }

    const cur = store.get();
    const affectedDir = resolveHiddenToggle({
      columns: cur.columns,
      focused: cur.focused,
      selectedPaths: cur.selection.selectedPaths,
    });

    if (affectedDir) {
      const idx = cursor.dirPaths.indexOf(affectedDir);
      const dirPaths = idx >= 0 ? cursor.dirPaths.slice(0, idx + 1) : cursor.dirPaths;
      abortNavigation();
      commitCursor(
        (c) => ({
          ...c,
          prefs: next,
          dirPaths,
          filters: pruneFiltersToColumns(c.filters, dirPaths),
          focusedPath: null,
          activePath: affectedDir,
          selection: resetSelection(null),
          inspectPath: null,
          loading: false,
        }),
        "replace",
      );
      return;
    }

    commitCursor((c) => ({
      ...c,
      prefs: next,
      inspectPath: c.inspectPath && isHiddenPath(c.inspectPath) ? null : c.inspectPath,
      selection: reconcileSelectionToColumns(
        c.selection,
        cur.columns,
        cur.columns.map((col) => getColumnVisibleEntries(col, c.filters, next)),
      ),
    }));
  };

  const setShowHidden = (updater: SetStateAction<boolean>) => {
    const cur = cursor.prefs;
    applyPrefs({
      ...cur,
      showHidden: typeof updater === "function" ? updater(cur.showHidden) : updater,
    });
  };

  const getActiveFilter = () => {
    const cur = store.get();
    const col = cur.columns[activeColIdx(cur)];
    return col ? getColumnFilter(cur.filters, col.path) : "";
  };

  const setFilter = (updater: SetStateAction<string>) => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    if (!col) return;

    const curFilter = getColumnFilter(cur.filters, col.path);
    const nextFilter = typeof updater === "function" ? updater(curFilter) : updater;
    if (nextFilter === curFilter) return;

    const filters = setColumnFilter(cur.filters, col.path, nextFilter);
    const visible = visibleEntries(col, cur, filters);
    const focusedPath = cursor.focusedPath;
    const keepFocused =
      focusedPath && parentDir(focusedPath) === col.path
        ? visible.find((e) => e.path === focusedPath)
        : undefined;
    const nextFocused = keepFocused ?? visible[0] ?? null;
    const selection = pruneSelectionToFilter(
      cur.selection,
      visible.map((e) => e.path),
      nextFocused?.path ?? null,
      nextFocused?.path !== focusedPath,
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
    const col = cur.columns.find((c) => c.path === colPath);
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
    commitCursor((c) => ({ ...c, filters, selection }));
  };

  const clearFilter = (targetColPath?: string) => {
    const cur = store.get();
    const activeIdx = activeColIdx(cur);
    const colPath = targetColPath ?? cur.columns[activeIdx]?.path;
    if (!colPath || !getColumnFilter(cur.filters, colPath)) return;

    const filters = setColumnFilter(cur.filters, colPath, "");
    const colIdx = cur.columns.findIndex((c) => c.path === colPath);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    const visible = col ? visibleEntries(col, cur, filters) : [];
    const focusedPath = cursor.focusedPath;
    const keepFocus =
      colIdx !== activeIdx ||
      Boolean(
        col &&
        focusedPath &&
        parentDir(focusedPath) === col.path &&
        visible.some((e) => e.path === focusedPath),
      );
    if (keepFocus || !col) {
      commitCursor((c) => ({ ...c, filters }));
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
    const col = cur.columns[columnIndex];
    const colPath = col?.path;
    const paths = col ? visibleEntries(col, cur).map((e) => e.path) : [];
    const focusedPath = cursor.focusedPath;

    if ((mode === "toggle" || mode === "range") && paths.length > 0) {
      const selection =
        mode === "toggle"
          ? toggleSelectionPath(cur.selection, entry.path, paths)
          : rangeSelectToPath(
              cur.selection,
              entry.path,
              paths,
              focusedPath && parentDir(focusedPath) === colPath ? focusedPath : null,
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
    direction: "up" | "down" | "left" | "right" | "first" | "last",
    expand = false,
    step = 1,
  ): string | null => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    if (!col) return null;

    const focusedPath = cursor.focusedPath;
    const entries = visibleEntries(col, cur);
    if (
      direction === "up" ||
      direction === "down" ||
      direction === "first" ||
      direction === "last"
    ) {
      if (entries.length === 0) return null;
      const rowIdx = focusedPath ? entries.findIndex((e) => e.path === focusedPath) : -1;
      const nextIdx =
        direction === "first"
          ? 0
          : direction === "last"
            ? entries.length - 1
            : direction === "down"
              ? rowIdx === -1
                ? 0
                : Math.min(rowIdx + step, entries.length - 1)
              : rowIdx === -1
                ? 0
                : Math.max(rowIdx - step, 0);
      const target = entries[nextIdx]!;
      const selection = expand
        ? expandShiftSelection(
            cur.selection,
            focusedPath,
            target.path,
            entries.map((e) => e.path),
          )
        : stepFocusSelection(cur.selection, focusedPath, target.path);
      if (target.path === focusedPath) {
        if (selection !== cur.selection) commitCursor((c) => ({ ...c, selection }));
        return null;
      }
      void focusEntryInColumn(target, colIdx, { colPath: col.path, selection });
      return target.path;
    }

    const targetColIdx = direction === "right" ? colIdx + 1 : colIdx - 1;
    const targetCol = cur.columns[targetColIdx];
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
    if (target.path === focusedPath) return null;
    void focusEntryInColumn(target, targetColIdx, { selection: resetSelection(target.path) });
    return target.path;
  };

  const toggleSelectPathInColumn = (colPath: string, entryPath: string) => {
    const cur = store.get();
    const col = cur.columns.find((c) => c.path === colPath);
    if (!col) return;
    const selection = toggleSelectionPath(
      cur.selection,
      entryPath,
      visibleEntries(col, cur).map((e) => e.path),
    );
    if (selection !== cur.selection) commitCursor((c) => ({ ...c, selection }));
  };

  const toggleFocusedSelection = () => {
    const cur = store.get();
    const focusedPath = cursor.focusedPath;
    const colPath = focusedPath ? cur.columns[activeColIdx(cur)]?.path : undefined;
    if (colPath && focusedPath) toggleSelectPathInColumn(colPath, focusedPath);
  };

  const resetSelectionToFocused = () => {
    const focusedPath = cursor.focusedPath;
    const sel = cursor.selection.selectedPaths;
    const alreadyReset = focusedPath
      ? sel.length === 1 && sel[0] === focusedPath
      : sel.length === 0;
    if (!alreadyReset) commitCursor((c) => ({ ...c, selection: resetSelection(focusedPath) }));
  };

  const setSelection = (paths: string[], colPath?: string) => {
    if (paths.length === 0) {
      if (cursor.selection.selectedPaths.length > 0) {
        commitCursor((c) => ({ ...c, selection: resetSelection(null) }));
      }
      return;
    }
    const cur = store.get();
    const col = colPath ? cur.columns.find((c) => c.path === colPath) : undefined;
    const valid = col
      ? (() => {
          const set = new Set(visibleEntries(col, cur).map((e) => e.path));
          return paths.filter((p) => set.has(p));
        })()
      : paths;
    commitCursor((c) => ({
      ...c,
      selection:
        valid.length > 0
          ? { selectedPaths: valid, anchorPath: valid[0]!, shiftBasePaths: null }
          : resetSelection(null),
    }));
  };

  const selectAll = (colPath?: string) => {
    const cur = store.get();
    const col = colPath
      ? cur.columns.find((c) => c.path === colPath)
      : cur.columns[activeColIdx(cur)];
    if (!col || col.error) return;
    if (getColumnFilter(cur.filters, col.path).length > 0) return;
    const paths = visibleEntries(col, cur).map((e) => e.path);
    if (paths.length === 0) return;
    const selection = selectAllPaths(cur.selection, paths, cursor.focusedPath);
    if (selection !== cur.selection) commitCursor((c) => ({ ...c, selection }));
  };

  const setInspectFolder = (next: FsEntry | null) => {
    if (next) seedCachedEntry(queryClient, deps.getServerId(), next);
    const nextPath = next?.path ?? null;
    commitCursor((c) => (c.inspectPath === nextPath ? c : { ...c, inspectPath: nextPath }));
  };

  const openFolderInfo = async (dirPath: string) => {
    if (cursor.inspectPath === dirPath) return setInspectFolder(null);
    const serverId = deps.getServerId();
    cancelPendingInspect();
    const seq = inspectSeq;
    pendingInspect = { serverId, path: dirPath };
    try {
      const entry = await fetchFresh(queryClient, statQuery(serverId, dirPath));
      if (seq === inspectSeq && deps.getServerId() === serverId) setInspectFolder(entry);
    } catch (err) {
      if (seq === inspectSeq && !isQueryCancelled(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to load folder info");
      }
    } finally {
      if (seq === inspectSeq) pendingInspect = null;
    }
  };

  const updateEntry = (updated: FsEntry, targetServerId = deps.getServerId()) => {
    patchCachedEntry(queryClient, targetServerId, updated);
  };

  const refreshWatchedDir = async (changedDir: string): Promise<void> => {
    const serverId = deps.getServerId();
    const key = queryKeys.ls(serverId, changedDir);
    if (!cursor.dirPaths.includes(changedDir)) {
      queryClient.removeQueries({ queryKey: key, exact: true });
      return;
    }

    const prevCol = queryClient.getQueryData<DirListing>(key);
    try {
      const updated = await fetchFresh(queryClient, dirQuery(serverId, changedDir));
      if (deps.getServerId() !== serverId) return;

      const outcome = reconcileWatchedDir(cursor, changedDir, prevCol, updated);
      if (!outcome) return;
      if (outcome.vanishedChildPath) {
        evictCachedSubtree(queryClient, serverId, [outcome.vanishedChildPath]);
      }

      if (outcome.focusFallback) {
        const { selection, filters, dirPaths } = outcome.cursor;
        void focusEntryInColumn(outcome.focusFallback.entry, outcome.focusFallback.colIdx, {
          replaceUrl: true,
          colPath: changedDir,
          selection,
          filters,
          baseDirPaths: dirPaths,
        });
      } else {
        commitCursor(() => outcome.cursor);
      }

      if (outcome.refreshInspectPath) {
        const target = outcome.refreshInspectPath;
        try {
          const entry = await fetchFresh(queryClient, statQuery(serverId, target));
          if (deps.getServerId() === serverId) seedCachedEntry(queryClient, serverId, entry);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404 && deps.getServerId() === serverId) {
            commitCursor((c) => (c.inspectPath === target ? { ...c, inspectPath: null } : c));
          }
        }
      }
    } catch (err) {
      if (!isQueryCancelled(err) && deps.getServerId() === serverId && cursor.activePath) {
        void loadChain(cursor.activePath, { replaceUrl: true });
      }
    }
  };

  const applyMutation = async (
    { dirs, selectPath, removedPaths }: MutationResult,
    targetServerId = deps.getServerId(),
  ) => {
    if (removedPaths?.length) {
      deps.onReconcileClipbox(targetServerId, { selectPath, removedPaths });
      evictCachedSubtree(queryClient, targetServerId, removedPaths);
    }
    const uniqueDirs = [...new Set(dirs)];
    if (deps.getSessionSignal().aborted || deps.getServerId() !== targetServerId) {
      for (const d of uniqueDirs) {
        queryClient.removeQueries({ queryKey: queryKeys.ls(targetServerId, d), exact: true });
      }
      return;
    }

    if (selectPath) {
      await loadChain(selectPath, { replaceUrl: true, revealSelected: true });
      return;
    }
    const hit = removedPaths?.find((p) => isPathWithinRoot(cursor.activePath, p));
    if (hit) {
      await loadChain(parentDir(hit), { replaceUrl: true });
      return;
    }
    await Promise.all(uniqueDirs.map((d) => refreshWatchedDir(d)));
  };

  const mount = () =>
    queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type !== "removed" &&
        !(event.type === "updated" && event.action.type === "success")
      ) {
        return;
      }
      const [prefix, sid, kind, path] = event.query.queryKey;
      if (prefix !== "s" || sid !== deps.getServerId() || typeof path !== "string") return;
      if (
        (kind === "ls" && cursor.dirPaths.includes(path)) ||
        (kind === "stat" && (cursor.focusedPath === path || cursor.inspectPath === path))
      ) {
        syncSnapshot();
      }
    });

  return {
    store,
    mount,
    abortAll,
    resetForServerSwitch,
    loadChain,
    refreshWatchedDir,
    actions: {
      setInspectFolder,
      openFolderInfo,
      setShowHidden,
      setSortBy: (sortBy: SortBy) => applyPrefs({ ...cursor.prefs, sortBy }),
      setSortDir: (sortDir: SortDir) => applyPrefs({ ...cursor.prefs, sortDir }),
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
      selectAll,
      navigateTo: (targetPath: string, opts?: { replace?: boolean }) =>
        loadChain(targetPath, { clearFilter: true, replaceUrl: opts?.replace }),
      refreshAll: () => {
        const serverId = deps.getServerId();
        queryClient.removeQueries({
          predicate: ({ queryKey: [prefix, sid, kind] }) =>
            prefix === "s" &&
            sid === serverId &&
            (kind === "ls" || kind === "stat" || kind === "text"),
        });
        if (cursor.activePath) void loadChain(cursor.activePath, { replaceUrl: true });
      },
      updateEntry,
      applyMutation,
    },
  };
}
