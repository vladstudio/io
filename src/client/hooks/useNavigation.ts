import type { SetStateAction } from "react";
import { toast } from "vui";
import {
  apiUrl,
  isDirEntry,
  isPathWithinRoot,
  parentDir,
  type ColumnsResponse,
  type DirListing,
  type FsEntry,
  type SortBy,
  type SortDir,
} from "../../shared/types";
import {
  createAbortSlot,
  createStore,
  writeUrlLocation,
  type AbortSlot,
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
import { ApiError, fetchJson, isAbortError } from "./useActivities";

const MAX_PREVIEW_DIRS = 64;

function listUrl(endpoint: "/api/columns" | "/api/ls", serverId: string, path?: string | null) {
  const params = new URLSearchParams({ hidden: "1", sort: "name", dir: "asc" });
  if (path) params.set("path", path);
  return apiUrl(`${endpoint}?${params}`, serverId);
}

function patchEntryInListing(col: DirListing, updated: FsEntry): DirListing {
  let hit = false;
  const entries = col.entries.map((e) => {
    if (e.path !== updated.path || e === updated) return e;
    hit = true;
    return updated;
  });
  return hit ? { ...col, entries } : col;
}

function patchEntryInColumns(columns: DirListing[], updated: FsEntry): DirListing[] {
  if (updated.path === "/") return columns;
  const parent = parentDir(updated.path);
  const idx = columns.findIndex((c) => c.path === parent);
  if (idx === -1) return columns;
  const nextCol = patchEntryInListing(columns[idx]!, updated);
  if (nextCol === columns[idx]) return columns;
  const next = [...columns];
  next[idx] = nextCol;
  return next;
}

function findEntryInColumns(columns: readonly DirListing[], path: string): FsEntry | null {
  if (path === "/") return null;
  const parent = parentDir(path);
  return columns.find((c) => c.path === parent)?.entries.find((e) => e.path === path) ?? null;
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

export function createInitialNavigationState(
  loading = false,
  prefs: ListQuery = DEFAULT_PREFS,
): NavigationState {
  return {
    prefs,
    columns: [],
    focused: null,
    activePath: "",
    selection: resetSelection(null),
    inspectFolder: null,
    filters: {},
    loading,
  };
}

export interface ReconcileDirOutcome {
  state: NavigationState;
  vanishedChildPath?: string;
  refreshInspectPath?: string;
  focusFallbackColIdx?: number;
}

/**
 * Reconciles navigation state after a watched directory listing refreshes.
 * Handles vanished child columns, vanished focused entries, selection pruning,
 * and open folder-info synchronization in one pass.
 */
export function reconcileWatchedDir(
  state: NavigationState,
  changedDir: string,
  updated: DirListing,
): ReconcileDirOutcome | null {
  const idx = state.columns.findIndex((c) => c.path === changedDir);
  if (idx === -1) return null;

  const prevCol = state.columns[idx]!;
  const childPath = state.columns[idx + 1]?.path;
  const childEntry = childPath
    ? updated.entries.find((e) => e.path === childPath && isDirEntry(e))
    : undefined;
  const childVanished = Boolean(
    childPath && (!childEntry || (!state.prefs.showHidden && childEntry.isHidden)),
  );
  const vanishedChildPath = childVanished ? childPath : undefined;

  const nextColumns = childVanished
    ? [...state.columns.slice(0, idx), updated]
    : state.columns.map((c, i) => (i === idx ? updated : c));
  const nextFilters = pruneFiltersToColumns(state.filters, nextColumns);
  const visibleEntries = getColumnVisibleEntries(updated, nextFilters, state.prefs);
  const validInDir = new Set(visibleEntries.map((e) => e.path));
  const focusedPath = state.focused?.path ?? null;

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
    const oldVisible = getColumnVisibleEntries(prevCol, state.filters, state.prefs);
    const lookupPath = focusInVanishedChild ? vanishedChildPath! : focusedPath;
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
        ...state,
        columns: nextColumns,
        filters: nextFilters,
        focused: fallback,
        activePath: fallback ? fallback.path : changedDir,
        selection,
        inspectFolder: null,
        loading: false,
      },
      vanishedChildPath,
      focusFallbackColIdx: idx,
    };
  }

  const nextFocused =
    state.focused &&
    state.focused.path !== changedDir &&
    parentDir(state.focused.path) === changedDir
      ? (updated.entries.find((e) => e.path === state.focused!.path) ?? state.focused)
      : state.focused;

  let inspectFolder = state.inspectFolder;
  let refreshInspectPath: string | undefined;
  if (inspectFolder) {
    if (vanishedChildPath && isPathWithinRoot(inspectFolder.path, vanishedChildPath)) {
      inspectFolder = null;
    } else if (inspectFolder.path !== changedDir && parentDir(inspectFolder.path) === changedDir) {
      inspectFolder = updated.entries.find((e) => e.path === inspectFolder!.path) ?? null;
    } else if (inspectFolder.path === changedDir) {
      if (updated.error) inspectFolder = null;
      else refreshInspectPath = changedDir;
    }
  }

  const prunedSel = pruneSelectionForDir(state.selection, changedDir, validInDir, null, false);
  return {
    state: {
      ...state,
      columns: nextColumns,
      filters: nextFilters,
      focused: nextFocused,
      inspectFolder,
      selection: prunedSel ?? state.selection,
    },
    vanishedChildPath,
    refreshInspectPath,
  };
}

export function createNavigationController(deps: {
  initialLoading: boolean;
  getServerId: () => string;
  getSessionSignal: () => AbortSignal;
  on502: () => void;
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
  const refreshSlots = new Map<string, AbortSlot>();
  const previewCache = new Map<string, DirListing>();

  const requestNavJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
    try {
      return await fetchJson<T>(url, init);
    } catch (err) {
      if (err instanceof ApiError && err.status === 502) deps.on502();
      throw err;
    }
  };

  const fetchDir = (serverId: string, dirPath: string, signal: AbortSignal) =>
    requestNavJson<DirListing>(listUrl("/api/ls", serverId, dirPath), { signal });

  const fetchStat = (serverId: string, path: string, signal: AbortSignal) =>
    requestNavJson<FsEntry>(apiUrl(`/api/stat?${new URLSearchParams({ path })}`, serverId), {
      signal,
    });

  const rememberListing = (listing: DirListing) => {
    if (listing.error) {
      previewCache.delete(listing.path);
      return;
    }
    previewCache.delete(listing.path);
    previewCache.set(listing.path, listing);
    if (previewCache.size > MAX_PREVIEW_DIRS) {
      previewCache.delete(previewCache.keys().next().value!);
    }
  };

  const patchPreviewEntry = (entry: FsEntry) => {
    if (entry.path === "/") return;
    const parent = parentDir(entry.path);
    const cached = previewCache.get(parent);
    if (!cached) return;
    const nextCached = patchEntryInListing(cached, entry);
    if (nextCached !== cached) previewCache.set(parent, nextCached);
  };

  const evictPreviewSubtree = (roots: readonly string[]) => {
    if (roots.length === 0 || previewCache.size === 0) return;
    for (const key of previewCache.keys()) {
      if (roots.some((root) => isPathWithinRoot(key, root))) previewCache.delete(key);
    }
  };

  const abortAllRefreshes = () => {
    for (const slot of refreshSlots.values()) slot.abort();
    refreshSlots.clear();
  };

  const pruneRefreshesToColumns = (columns: readonly DirListing[]) => {
    if (refreshSlots.size === 0) return;
    const open = new Set(columns.map((c) => c.path));
    for (const [dir, slot] of refreshSlots) {
      if (!open.has(dir)) {
        slot.abort();
        refreshSlots.delete(dir);
      }
    }
  };

  const visibleEntries = (col: DirListing, state = store.get(), filters = state.filters) =>
    getColumnVisibleEntries(col, filters, state.prefs);

  const activeColIdx = (state = store.get()) =>
    resolveActiveColIdx(state.columns, state.focused?.path ?? null);

  const abortNavigation = () => {
    navSlot.abort();
    infoSlot.abort();
  };

  const abortAll = () => {
    abortNavigation();
    abortAllRefreshes();
  };

  const resetForServerSwitch = () => {
    abortAll();
    previewCache.clear();
    store.set((s) => createInitialNavigationState(false, s.prefs));
  };

  const openDirColumn = async (
    dirPath: string,
    columnIndex: number,
    req: ReturnType<typeof navSlot.start>,
    targetServerId = deps.getServerId(),
  ) => {
    try {
      const listing = await fetchDir(targetServerId, dirPath, req.signal);
      if (req.signal.aborted || deps.getServerId() !== targetServerId) return;
      rememberListing(listing);
      store.set((s) => {
        const columns = [...s.columns.slice(0, columnIndex + 1), listing];
        return {
          ...s,
          columns,
          filters: pruneFiltersToColumns(s.filters, columns),
          loading: false,
        };
      });
      pruneRefreshesToColumns(store.get().columns);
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
      baseColumns?: DirListing[];
    },
  ): Promise<void> => {
    const cur = store.get();
    const serverId = deps.getServerId();
    const baseColumns = opts?.baseColumns ?? cur.columns;
    const baseFilters = opts?.filters ?? cur.filters;
    abortNavigation();

    const urlPath = entry ? entry.path : opts?.colPath;
    if (urlPath) deps.rememberPath(serverId, urlPath);
    if (!entry) {
      if (opts?.colPath) writeUrlLocation(opts.colPath, serverId, opts.replaceUrl);
    } else if (cur.focused?.path !== entry.path) {
      writeUrlLocation(entry.path, serverId, opts?.replaceUrl);
    }

    const commit = (columns: DirListing[], loading: boolean) => {
      pruneRefreshesToColumns(columns);
      store.set((s) => ({
        ...s,
        columns,
        filters: pruneFiltersToColumns(baseFilters, columns),
        focused: entry,
        activePath: urlPath ?? s.activePath,
        selection: opts?.selection ?? s.selection,
        inspectFolder: null,
        loading,
      }));
    };

    if (!entry || !isDirEntry(entry)) {
      commit(baseColumns.slice(0, columnIndex + 1), false);
      return Promise.resolve();
    }

    if (baseColumns[columnIndex + 1]?.path === entry.path) {
      commit(
        baseColumns.length > columnIndex + 2 ? baseColumns.slice(0, columnIndex + 2) : baseColumns,
        false,
      );
      return Promise.resolve();
    }

    const preview = previewCache.get(entry.path);
    if (preview) {
      commit([...baseColumns.slice(0, columnIndex + 1), preview], false);
      void refreshWatchedDir(entry.path);
      return Promise.resolve();
    }

    commit(baseColumns, true);
    return openDirColumn(entry.path, columnIndex, navSlot.start(), serverId);
  };

  const loadChain = async (
    targetPath: string | null,
    options?: { replaceUrl?: boolean; clearFilter?: boolean; revealSelected?: boolean },
  ): Promise<boolean> => {
    const serverId = deps.getServerId();
    abortAll();
    const req = navSlot.start();
    store.set((s) => (s.loading ? s : { ...s, loading: true }));

    try {
      const res = await requestNavJson<ColumnsResponse>(
        listUrl("/api/columns", serverId, targetPath),
        { signal: req.signal },
      );
      if (req.signal.aborted || deps.getServerId() !== serverId) return false;

      for (const col of res.columns) rememberListing(col);

      const cur = store.get();
      let filters = options?.clearFilter ? {} : pruneFiltersToColumns(cur.filters, res.columns);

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
        cur.focused === null &&
        cur.activePath === res.activePath &&
        res.columns.at(-1)?.path === res.activePath;
      const focused = keepNullFocus ? null : res.selected;
      const keepInspect = Boolean(
        !options?.clearFilter &&
        cur.inspectFolder &&
        (cur.prefs.showHidden || !isHiddenPath(cur.inspectFolder.path)) &&
        res.columns.some((c) => c.path === cur.inspectFolder!.path),
      );
      const inspectFolder = keepInspect
        ? (findEntryInColumns(res.columns, cur.inspectFolder!.path) ??
          (res.selected?.path === cur.inspectFolder!.path ? res.selected : cur.inspectFolder))
        : null;

      store.set((s) => ({
        ...s,
        columns: res.columns,
        focused,
        activePath: res.activePath,
        selection: resetSelection(focused?.path ?? null),
        inspectFolder,
        filters,
        loading: false,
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

    const affectedDir = resolveHiddenToggle({
      columns: cur.columns,
      focused: cur.focused,
      selectedPaths: cur.selection.selectedPaths,
    });

    if (affectedDir) {
      const idx = cur.columns.findIndex((c) => c.path === affectedDir);
      const columns = idx >= 0 ? cur.columns.slice(0, idx + 1) : cur.columns;
      abortNavigation();
      pruneRefreshesToColumns(columns);
      store.set((s) => ({
        ...s,
        prefs: next,
        columns,
        filters: pruneFiltersToColumns(s.filters, columns),
        focused: null,
        activePath: affectedDir,
        selection: resetSelection(null),
        inspectFolder: null,
        loading: false,
      }));
      const serverId = deps.getServerId();
      deps.rememberPath(serverId, affectedDir);
      writeUrlLocation(affectedDir, serverId, true);
      return;
    }

    store.set((s) => ({
      ...s,
      prefs: next,
      inspectFolder:
        cur.inspectFolder && isHiddenPath(cur.inspectFolder.path) ? null : cur.inspectFolder,
      selection: reconcileSelectionToColumns(
        cur.selection,
        cur.columns,
        cur.columns.map((c) => getColumnVisibleEntries(c, cur.filters, next)),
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
    const focusedPath = cur.focused?.path ?? null;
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
    store.set((s) => ({ ...s, filters, selection }));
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
    const focusedPath = cur.focused?.path ?? null;
    const keepFocus =
      colIdx !== activeIdx ||
      Boolean(
        col &&
        focusedPath &&
        parentDir(focusedPath) === col.path &&
        visible.some((e) => e.path === focusedPath),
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
    const col = cur.columns[columnIndex];
    const colPath = col?.path;
    const paths = col ? visibleEntries(col, cur).map((e) => e.path) : [];
    const focusedPath = cur.focused?.path ?? null;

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
    direction: "up" | "down" | "left" | "right",
    expand = false,
  ): string | null => {
    const cur = store.get();
    const colIdx = activeColIdx(cur);
    const col = colIdx >= 0 ? cur.columns[colIdx] : undefined;
    if (!col) return null;

    const focusedPath = cur.focused?.path ?? null;
    const entries = visibleEntries(col, cur);
    if (direction === "up" || direction === "down") {
      if (entries.length === 0) return null;
      const rowIdx = focusedPath ? entries.findIndex((e) => e.path === focusedPath) : -1;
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
            focusedPath,
            target.path,
            entries.map((e) => e.path),
          )
        : stepFocusSelection(cur.selection, focusedPath, target.path);
      if (target.path === focusedPath) {
        if (selection !== cur.selection) store.set((s) => ({ ...s, selection }));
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
    if (selection !== cur.selection) store.set((s) => ({ ...s, selection }));
  };

  const toggleFocusedSelection = () => {
    const cur = store.get();
    const focusedPath = cur.focused?.path ?? null;
    const colPath = focusedPath ? cur.columns[activeColIdx(cur)]?.path : undefined;
    if (colPath && focusedPath) toggleSelectPathInColumn(colPath, focusedPath);
  };

  const resetSelectionToFocused = () => {
    const cur = store.get();
    const focusedPath = cur.focused?.path ?? null;
    const sel = cur.selection.selectedPaths;
    const alreadyReset = focusedPath
      ? sel.length === 1 && sel[0] === focusedPath
      : sel.length === 0;
    if (!alreadyReset) store.set((s) => ({ ...s, selection: resetSelection(focusedPath) }));
  };

  const setSelection = (paths: string[], colPath?: string) => {
    const cur = store.get();
    if (paths.length === 0) {
      if (cur.selection.selectedPaths.length > 0) {
        store.set((s) => ({ ...s, selection: resetSelection(null) }));
      }
      return;
    }
    const col = colPath ? cur.columns.find((c) => c.path === colPath) : undefined;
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
    if (next) patchPreviewEntry(next);
    store.set((s) => {
      const columns = next ? patchEntryInColumns(s.columns, next) : s.columns;
      const focused = next && s.focused?.path === next.path ? next : s.focused;
      if (s.inspectFolder === next && columns === s.columns && focused === s.focused) return s;
      return { ...s, columns, focused, inspectFolder: next };
    });
  };

  const openFolderInfo = async (dirPath: string) => {
    if (store.get().inspectFolder?.path === dirPath) {
      setInspectFolder(null);
      return;
    }
    const serverId = deps.getServerId();
    const req = infoSlot.start();
    try {
      const entry = await fetchStat(serverId, dirPath, req.signal);
      if (!req.signal.aborted && deps.getServerId() === serverId) setInspectFolder(entry);
    } catch (err) {
      if (!req.signal.aborted && !isAbortError(err)) {
        toast.error(err instanceof Error ? err.message : "Failed to load folder info");
      }
    } finally {
      req.done();
    }
  };

  const updateEntry = (updated: FsEntry, targetServerId = deps.getServerId()) => {
    if (deps.getSessionSignal().aborted || deps.getServerId() !== targetServerId) return;
    patchPreviewEntry(updated);
    store.set((s) => {
      const columns = patchEntryInColumns(s.columns, updated);
      const focused = s.focused?.path === updated.path ? updated : s.focused;
      const inspectFolder = s.inspectFolder?.path === updated.path ? updated : s.inspectFolder;
      if (columns === s.columns && focused === s.focused && inspectFolder === s.inspectFolder) {
        return s;
      }
      return { ...s, columns, focused, inspectFolder };
    });
  };

  const refreshWatchedDir = async (
    changedDir: string,
    retryOnChildChange = true,
  ): Promise<void> => {
    const serverId = deps.getServerId();
    const start = store.get();
    const startIdx = start.columns.findIndex((c) => c.path === changedDir);
    if (startIdx === -1) {
      previewCache.delete(changedDir);
      return;
    }

    const childPathAtStart = start.columns[startIdx + 1]?.path;
    let slot = refreshSlots.get(changedDir);
    if (!slot) {
      slot = createAbortSlot(deps.getSessionSignal);
      refreshSlots.set(changedDir, slot);
    }
    const req = slot.start();

    try {
      const updated = await fetchDir(serverId, changedDir, req.signal);
      if (req.signal.aborted || deps.getServerId() !== serverId) return;
      rememberListing(updated);

      const latest = store.get();
      const idx = latest.columns.findIndex((c) => c.path === changedDir);
      if (idx === -1) return;

      const childPath = latest.columns[idx + 1]?.path;
      if (
        retryOnChildChange &&
        childPath &&
        childPath !== childPathAtStart &&
        !updated.entries.some((e) => e.path === childPath && isDirEntry(e))
      ) {
        return refreshWatchedDir(changedDir, false);
      }

      deps.onDirSynced(serverId, changedDir, updated.entries);
      const outcome = reconcileWatchedDir(latest, changedDir, updated);
      if (!outcome) return;

      if (outcome.vanishedChildPath) {
        evictPreviewSubtree([outcome.vanishedChildPath]);
      }

      if (outcome.focusFallbackColIdx !== undefined) {
        const { focused, selection, filters, columns } = outcome.state;
        void focusEntryInColumn(focused, outcome.focusFallbackColIdx, {
          replaceUrl: true,
          colPath: changedDir,
          selection,
          filters,
          baseColumns: columns,
        });
      } else {
        pruneRefreshesToColumns(outcome.state.columns);
        store.set(outcome.state);
      }

      if (outcome.refreshInspectPath) {
        const target = outcome.refreshInspectPath;
        try {
          const entry = await fetchStat(serverId, target, req.signal);
          if (!req.signal.aborted && deps.getServerId() === serverId) updateEntry(entry, serverId);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404 && !req.signal.aborted) {
            store.set((s) =>
              s.inspectFolder?.path === target ? { ...s, inspectFolder: null } : s,
            );
          }
        }
      }
    } catch (err) {
      if (!req.signal.aborted && !isAbortError(err) && deps.getServerId() === serverId) {
        const active = store.get().activePath;
        if (active) void loadChain(active, { replaceUrl: true });
      }
    } finally {
      req.done();
      if (!slot.hasActive() && refreshSlots.get(changedDir) === slot) {
        refreshSlots.delete(changedDir);
      }
    }
  };

  const applyMutation = async (
    { dirs, selectPath, removedPaths }: MutationResult,
    targetServerId = deps.getServerId(),
  ) => {
    if (removedPaths?.length) {
      deps.onReconcileClipbox(targetServerId, { selectPath, removedPaths });
    }
    if (deps.getSessionSignal().aborted || deps.getServerId() !== targetServerId) return;

    if (removedPaths?.length) evictPreviewSubtree(removedPaths);
    const uniqueDirs = [...new Set(dirs)];
    for (const d of uniqueDirs) previewCache.delete(d);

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
    abortAll,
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
        previewCache.clear();
        const active = store.get().activePath;
        if (active) void loadChain(active, { replaceUrl: true });
      },
      updateEntry,
      applyMutation,
    },
  };
}
