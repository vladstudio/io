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
  type UrlSearchState,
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

export interface SearchSession {
  rootPath: string;
  query: string;
  kind: "filter" | "ai";
  regex: boolean;
  ignored: boolean;
  aiRunSeq: number;
}

export type SearchSessionPatch = Partial<
  Pick<SearchSession, "query" | "kind" | "regex" | "ignored">
>;

export function getSearchPrefixEnd(
  columns: readonly (string | Pick<DirListing, "path">)[],
  searchRootPath: string | null,
): number {
  if (!searchRootPath) return -1;
  const parentColPath = searchRootPath === "/" ? "/" : parentDir(searchRootPath);
  return columns.findIndex((c) => (typeof c === "string" ? c : c.path) === parentColPath);
}

export function toUrlSearch(
  search: SearchSession | null,
  columns?: readonly (string | Pick<DirListing, "path">)[],
  activePath?: string,
): UrlSearchState | null {
  if (!search) return null;
  const prefixEnd = columns ? getSearchPrefixEnd(columns, search.rootPath) : -1;
  const next = prefixEnd >= 0 ? columns![prefixEnd + 1] : undefined;
  const firstSuffix = typeof next === "string" ? next : next?.path;
  const open = firstSuffix && firstSuffix !== activePath ? firstSuffix : undefined;
  return {
    root: search.rootPath,
    ...(open && { open }),
    query: search.query,
    kind: search.kind,
    ...(search.kind === "filter" && search.regex && { regex: true }),
    ...(search.ignored && { ignored: true }),
  };
}

function sameUrlSearch(a: UrlSearchState | null, b: UrlSearchState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.root === b.root &&
    a.open === b.open &&
    a.query === b.query &&
    a.kind === b.kind &&
    Boolean(a.regex) === Boolean(b.regex) &&
    Boolean(a.ignored) === Boolean(b.ignored)
  );
}

export interface NavigationCursor {
  prefs: ListQuery;
  dirPaths: string[];
  focusedPath: string | null;
  activePath: string;
  selection: SelectionState;
  inspectPath: string | null;
  filters: ColumnFilters;
  loading: boolean;
  search: SearchSession | null;
  searchEntries: FsEntry[];
  searchFocusSeq: number;
  searchRefreshSeq: number;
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
  search: SearchSession | null;
  searchRootPath: string | null;
  searchEntries: FsEntry[];
  searchFocusSeq: number;
  searchRefreshSeq: number;
}

export const DEFAULT_PREFS: ListQuery = { showHidden: true, sortBy: "name", sortDir: "asc" };

export function searchRootFallback(
  cursor: Pick<NavigationCursor, "search" | "dirPaths">,
): string | null {
  const rootPath = cursor.search?.rootPath;
  return rootPath && rootPath !== "/" && cursor.dirPaths.includes(parentDir(rootPath))
    ? rootPath
    : null;
}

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
    search: null,
    searchEntries: [],
    searchFocusSeq: 0,
    searchRefreshSeq: 0,
  };
}

export interface ReconcileDirOutcome {
  cursor: NavigationCursor;
  searchLost: boolean;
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
  const searchRoot = cursor.search?.rootPath ?? null;
  const searchRootEntry =
    searchRoot && searchRoot !== "/" && parentDir(searchRoot) === changedDir
      ? updated.entries.find((e) => e.path === searchRoot && isDirEntry(e))
      : undefined;
  const searchRootVanished = Boolean(
    searchRoot &&
    searchRoot !== "/" &&
    parentDir(searchRoot) === changedDir &&
    (!searchRootEntry || (!cursor.prefs.showHidden && searchRootEntry.isHidden)),
  );
  const searchLost = Boolean(
    searchRoot &&
    (searchRootVanished ||
      (vanishedChildPath && isPathWithinRoot(searchRoot, vanishedChildPath)) ||
      (searchRoot === changedDir && updated.error)),
  );
  const nextSearch = searchLost ? null : cursor.search;
  const nextSearchEntries = searchLost ? [] : cursor.searchEntries;
  const nextFilters = pruneFiltersToColumns(cursor.filters, nextDirPaths);
  const visibleEntries = getColumnVisibleEntries(updated, nextFilters, cursor.prefs);
  const validInDir = new Set(visibleEntries.map((e) => e.path));
  const focusedPath = cursor.focusedPath;

  const focusInVanishedChild = Boolean(
    vanishedChildPath &&
    focusedPath &&
    (focusedPath === vanishedChildPath || isPathWithinRoot(focusedPath, vanishedChildPath)),
  );
  const focusInVanishedSearch = Boolean(
    searchRootVanished && focusedPath && isPathWithinRoot(focusedPath, searchRoot!),
  );
  const focusMissingInDir = Boolean(
    focusedPath &&
    focusedPath !== changedDir &&
    parentDir(focusedPath) === changedDir &&
    !validInDir.has(focusedPath),
  );

  if (
    focusInVanishedChild ||
    focusInVanishedSearch ||
    focusMissingInDir ||
    ((childVanished || searchRootVanished) && !focusedPath)
  ) {
    const oldVisible = prevCol
      ? getColumnVisibleEntries(prevCol, cursor.filters, cursor.prefs)
      : [];
    const lookupPath = focusInVanishedChild
      ? vanishedChildPath!
      : focusInVanishedSearch || searchRootVanished
        ? searchRoot!
        : focusedPath;
    const oldIdx = lookupPath ? oldVisible.findIndex((e) => e.path === lookupPath) : 0;
    const fallback =
      visibleEntries[Math.min(Math.max(oldIdx, 0), visibleEntries.length - 1)] ?? null;
    const selection =
      focusInVanishedChild || focusInVanishedSearch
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
        search: nextSearch,
        searchEntries: nextSearchEntries,
      },
      searchLost,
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
      search: nextSearch,
      searchEntries: nextSearchEntries,
    },
    searchLost,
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
  const searchRootPath = cursor.search?.rootPath ?? null;

  if (
    prev &&
    prev.prefs === cursor.prefs &&
    prev.columns === finalCols &&
    prev.focused === focused &&
    prev.activePath === cursor.activePath &&
    prev.selection === cursor.selection &&
    prev.inspectFolder === inspectFolder &&
    prev.filters === cursor.filters &&
    prev.loading === cursor.loading &&
    prev.search === cursor.search &&
    prev.searchEntries === cursor.searchEntries &&
    prev.searchFocusSeq === cursor.searchFocusSeq &&
    prev.searchRefreshSeq === cursor.searchRefreshSeq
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
    search: cursor.search,
    searchRootPath,
    searchEntries: cursor.searchEntries,
    searchFocusSeq: cursor.searchFocusSeq,
    searchRefreshSeq: cursor.searchRefreshSeq,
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
  let aiRunSeq = 0;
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
      const prevUrlSearch = toUrlSearch(prev.search, prev.dirPaths, prev.activePath);
      const nextUrlSearch = toUrlSearch(cursor.search, cursor.dirPaths, cursor.activePath);
      if (
        forceUrl ||
        history === "replace" ||
        prev.activePath !== cursor.activePath ||
        !sameUrlSearch(prevUrlSearch, nextUrlSearch)
      ) {
        writeUrlLocation(cursor.activePath, serverId, history === "replace", nextUrlSearch);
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
      preserveSearch?: boolean;
    },
  ): Promise<void> => {
    const serverId = deps.getServerId();
    const baseDirPaths = opts?.baseDirPaths ?? cursor.dirPaths;
    const baseFilters = opts?.filters ?? cursor.filters;
    const curPrefixEnd = getSearchPrefixEnd(baseDirPaths, cursor.search?.rootPath ?? null);
    const keepSearch = opts?.preserveSearch ?? (curPrefixEnd >= 0 && columnIndex > curPrefixEnd);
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
          search: keepSearch ? c.search : null,
          searchEntries: keepSearch ? c.searchEntries : [],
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
    options?: {
      replaceUrl?: boolean;
      clearFilter?: boolean;
      revealSelected?: boolean;
      search?: UrlSearchState | null;
      refreshSearch?: boolean;
    },
  ): Promise<boolean> => {
    const serverId = deps.getServerId();
    abortAll(serverId);
    const seq = ++navSeq;
    if (!cursor.loading) commitCursor((c) => ({ ...c, loading: true }));

    try {
      const urlSearch = options?.search ?? null;
      const searchRoot = urlSearch?.root ?? null;
      const wantsResult = Boolean(
        searchRoot &&
        targetPath &&
        targetPath !== searchRoot &&
        isPathWithinRoot(targetPath, searchRoot),
      );
      const wantsBranchChain = Boolean(
        urlSearch?.open &&
        wantsResult &&
        isPathWithinRoot(urlSearch.open, searchRoot!) &&
        isPathWithinRoot(targetPath!, urlSearch.open),
      );
      const chainTarget = wantsBranchChain ? targetPath : (searchRoot ?? targetPath);
      const [res, statEntry] = await Promise.all([
        fetchFresh(queryClient, columnsQuery(serverId, chainTarget)),
        wantsResult && !wantsBranchChain
          ? fetchFresh(queryClient, statQuery(serverId, targetPath!)).catch(() => null)
          : Promise.resolve(null),
      ]);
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

      if (urlSearch && searchRoot) {
        const parentColPath = searchRoot === "/" ? "/" : parentDir(searchRoot);
        const parentIdx = dirPaths.indexOf(parentColPath);
        const parentCol = parentIdx >= 0 ? res.columns[parentIdx] : undefined;
        const searchRootEntry =
          searchRoot === "/"
            ? null
            : (parentCol?.entries.find((e) => e.path === searchRoot && isDirEntry(e)) ??
              (res.selected?.path === searchRoot && isDirEntry(res.selected)
                ? res.selected
                : undefined));
        const searchValid =
          searchRoot === "/"
            ? parentIdx >= 0
            : Boolean(
                parentCol &&
                searchRootEntry &&
                (cursor.prefs.showHidden || !isHiddenPath(searchRoot)),
              );

        if (searchValid) {
          const prefixCols = dirPaths.slice(0, parentIdx + 1);
          if (searchRoot !== "/" && parentCol) clearBlockingFilter(parentCol, searchRoot);
          const resultEntry = wantsBranchChain ? res.selected : statEntry;
          const validResult =
            resultEntry && (cursor.prefs.showHidden || !isHiddenPath(resultEntry.path))
              ? resultEntry
              : null;
          if (validResult) seedCachedEntry(queryClient, serverId, validResult);

          let searchDirPaths = prefixCols;
          let focusedPath = validResult ? validResult.path : searchRoot === "/" ? null : searchRoot;
          let activePath = validResult ? validResult.path : searchRoot;

          if (wantsBranchChain) {
            const branchIdx = dirPaths.indexOf(urlSearch.open!);
            const branchOk =
              branchIdx > parentIdx && (cursor.prefs.showHidden || !isHiddenPath(urlSearch.open!));
            if (branchOk) {
              const branchCols = dirPaths.slice(branchIdx);
              searchDirPaths = [...prefixCols, ...branchCols];
              if (validResult) {
                clearBlockingFilter(res.columns[res.columns.length - 1], validResult.path);
              } else {
                const leafPath = branchCols[branchCols.length - 1]!;
                focusedPath = null;
                activePath = leafPath;
              }
            }
          } else if (validResult && isDirEntry(validResult)) {
            const branchCol = await fetchFresh(
              queryClient,
              dirQuery(serverId, validResult.path),
            ).catch(() => null);
            if (seq !== navSeq || deps.getServerId() !== serverId) return false;
            if (branchCol) {
              searchDirPaths = [...prefixCols, branchCol.path];
            }
          }

          filters = pruneFiltersToColumns(filters, searchDirPaths);
          const sameSearchRoot = cursor.search?.rootPath === searchRoot;
          const nextKind = urlSearch.kind;
          const nextAiRunSeq =
            nextKind === "ai" && urlSearch.query.trim()
              ? ++aiRunSeq
              : (cursor.search?.aiRunSeq ?? 0);

          commitCursor(
            (c) => ({
              ...c,
              dirPaths: searchDirPaths,
              focusedPath,
              activePath,
              selection: resetSelection(focusedPath),
              inspectPath: null,
              filters,
              loading: false,
              search: {
                rootPath: searchRoot,
                query: urlSearch.query,
                kind: nextKind,
                regex: nextKind === "filter" && Boolean(urlSearch.regex),
                ignored: Boolean(urlSearch.ignored),
                aiRunSeq: nextAiRunSeq,
              },
              searchEntries: sameSearchRoot ? c.searchEntries : [],
              searchFocusSeq: wantsResult ? c.searchFocusSeq : c.searchFocusSeq + 1,
              searchRefreshSeq:
                options?.refreshSearch && sameSearchRoot
                  ? c.searchRefreshSeq + 1
                  : c.searchRefreshSeq,
            }),
            options?.replaceUrl ? "replace" : "push",
            true,
          );
          return true;
        }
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
          search: null,
          searchEntries: [],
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
      const curRoot = cursor.search?.rootPath;
      const searchCollapsed = Boolean(
        curRoot &&
        curRoot !== "/" &&
        (!dirPaths.includes(parentDir(curRoot)) || isHiddenPath(curRoot)),
      );
      const keptSearch = !searchCollapsed ? cursor.search : null;
      const fallbackFocus =
        keptSearch && dirPaths.length <= getSearchPrefixEnd(dirPaths, keptSearch.rootPath) + 1
          ? searchRootFallback({ search: keptSearch, dirPaths })
          : null;
      abortNavigation();
      commitCursor(
        (c) => ({
          ...c,
          prefs: next,
          dirPaths,
          filters: pruneFiltersToColumns(c.filters, dirPaths),
          focusedPath: fallbackFocus,
          activePath: fallbackFocus ? keptSearch!.rootPath : affectedDir,
          selection: resetSelection(fallbackFocus),
          inspectPath: null,
          loading: false,
          ...(searchCollapsed && {
            search: null,
            searchEntries: [],
          }),
        }),
        "replace",
      );
      return;
    }

    commitCursor((c) => {
      if (c.search) {
        const searchFallback = searchRootFallback(c);
        const focusHidden = Boolean(
          c.focusedPath &&
          isPathWithinRoot(c.focusedPath, c.search.rootPath) &&
          isHiddenPath(c.focusedPath),
        );
        const keptSel = c.selection.selectedPaths.filter((p) => !isHiddenPath(p));
        const nextFocus = focusHidden ? searchFallback : c.focusedPath;
        const selection =
          keptSel.length > 0 && !focusHidden ? c.selection : resetSelection(nextFocus);
        return {
          ...c,
          prefs: next,
          focusedPath: nextFocus,
          ...(focusHidden && { activePath: c.search.rootPath }),
          selection,
          inspectPath: c.inspectPath && isHiddenPath(c.inspectPath) ? null : c.inspectPath,
        };
      }
      return {
        ...c,
        prefs: next,
        inspectPath: c.inspectPath && isHiddenPath(c.inspectPath) ? null : c.inspectPath,
        selection: reconcileSelectionToColumns(
          c.selection,
          cur.columns,
          cur.columns.map((col) => getColumnVisibleEntries(col, c.filters, next)),
        ),
      };
    }, "replace");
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

    const prefixEnd = cur.search ? getSearchPrefixEnd(cursor.dirPaths, cur.search.rootPath) : -1;
    if (direction === "left" && prefixEnd >= 0 && colIdx === prefixEnd + 1) {
      const suffixCol = cur.columns[colIdx]!;
      const serverId = deps.getServerId();
      const target: FsEntry = resolveCachedEntry(queryClient, serverId, suffixCol.path) ??
        cur.searchEntries.find((e) => e.path === suffixCol.path) ?? {
          name: suffixCol.name,
          path: suffixCol.path,
          kind: "dir",
          size: 0,
          mtimeMs: 0,
          mode: 0o755,
          isHidden: suffixCol.name.startsWith("."),
        };
      void focusEntryInColumn(target, prefixEnd, {
        selection: resetSelection(target.path),
        preserveSearch: true,
      });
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

  const stepIntoSearchFolder = (): string | null => {
    const cur = store.get();
    const prefixEnd = getSearchPrefixEnd(cur.columns, cur.searchRootPath);
    if (prefixEnd < 0) return null;
    const targetColIdx = prefixEnd + 1;
    const targetCol = cur.columns[targetColIdx];
    if (!targetCol) return null;
    const target = visibleEntries(targetCol, cur)[0] ?? null;
    if (!target) {
      if (targetCol.entries.length > 0) {
        void focusEntryInColumn(null, targetColIdx, {
          replaceUrl: true,
          colPath: targetCol.path,
          selection: resetSelection(null),
        });
      }
      return null;
    }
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
    if (!colPath && cur.search && cur.searchEntries.length > 0) {
      const paths = cur.searchEntries.map((e) => e.path);
      const selection = selectAllPaths(cur.selection, paths, cursor.focusedPath);
      if (selection !== cur.selection) commitCursor((c) => ({ ...c, selection }));
      return;
    }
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

  const openSearch = (
    dirPath: string,
    preset?: { kind: "filter" | "ai"; query: string; regex?: boolean },
  ) => {
    const serverId = deps.getServerId();
    const parentColPath = dirPath === "/" ? "/" : parentDir(dirPath);
    const parentIdx = cursor.dirPaths.indexOf(parentColPath);
    const curPrefixEnd = getSearchPrefixEnd(cursor.dirPaths, cursor.search?.rootPath ?? null);
    const sameRoot = cursor.search?.rootPath === dirPath;
    if (parentIdx >= 0 && (sameRoot || curPrefixEnd < 0 || parentIdx <= curPrefixEnd)) {
      abortNavigation(serverId);
      const dirPaths = cursor.dirPaths.slice(0, parentIdx + 1);
      let filters = pruneFiltersToColumns(cursor.filters, dirPaths);
      const parentCol = queryClient.getQueryData<DirListing>(queryKeys.ls(serverId, parentColPath));
      if (
        dirPath !== "/" &&
        parentCol &&
        getColumnFilter(filters, parentColPath) &&
        !visibleEntries(parentCol, store.get(), filters).some((e) => e.path === dirPath)
      ) {
        filters = setColumnFilter(filters, parentColPath, "");
      }
      const hasResultFocus =
        sameRoot &&
        !preset &&
        cursor.focusedPath !== null &&
        cursor.focusedPath !== dirPath &&
        isPathWithinRoot(cursor.focusedPath, dirPath);
      const defaultFocused = dirPath === "/" ? null : dirPath;
      const nextKind = preset ? preset.kind : sameRoot ? cursor.search!.kind : "filter";
      const nextAiRunSeq =
        preset?.kind === "ai" ? ++aiRunSeq : sameRoot ? cursor.search!.aiRunSeq : 0;
      const nextSearch: SearchSession = {
        rootPath: dirPath,
        query: preset ? preset.query : sameRoot ? cursor.search!.query : "",
        kind: nextKind,
        regex: preset
          ? nextKind === "filter" && Boolean(preset.regex)
          : sameRoot && nextKind === "filter"
            ? cursor.search!.regex
            : false,
        ignored: sameRoot ? cursor.search!.ignored : false,
        aiRunSeq: nextAiRunSeq,
      };
      const historyMode: HistoryMode = !sameRoot || preset ? "push" : "none";
      commitCursor(
        (c) => ({
          ...c,
          dirPaths,
          filters,
          search: nextSearch,
          ...(hasResultFocus
            ? {}
            : {
                focusedPath: defaultFocused,
                activePath: dirPath,
                selection: resetSelection(defaultFocused),
                ...(sameRoot && !preset ? {} : { searchEntries: [] }),
              }),
          inspectPath: null,
          searchFocusSeq: c.searchFocusSeq + 1,
          loading: false,
        }),
        historyMode,
        historyMode === "push",
      );
      return;
    }
    void loadChain(parentColPath, { clearFilter: false, replaceUrl: true }).then((ok) => {
      if (ok && deps.getServerId() === serverId && cursor.dirPaths.includes(parentColPath)) {
        openSearch(dirPath, preset);
      }
    });
  };

  const updateSearch = (
    patch: SearchSessionPatch,
    opts?: { replaceUrl?: boolean; clearSelection?: boolean },
  ) => {
    if (!cursor.search) return;
    const history: HistoryMode = opts?.replaceUrl === false ? "push" : "replace";
    commitCursor((c) => {
      if (!c.search) return c;
      const kind = patch.kind ?? c.search.kind;
      const nextSearch: SearchSession = {
        ...c.search,
        ...patch,
        kind,
        regex: kind === "ai" ? false : (patch.regex ?? c.search.regex),
      };
      const fallback = opts?.clearSelection ? searchRootFallback(c) : undefined;
      const prefixEnd = opts?.clearSelection
        ? getSearchPrefixEnd(c.dirPaths, c.search.rootPath)
        : -1;
      const dirPaths = prefixEnd >= 0 ? c.dirPaths.slice(0, prefixEnd + 1) : c.dirPaths;
      return {
        ...c,
        search: nextSearch,
        ...(opts?.clearSelection && {
          dirPaths,
          filters: pruneFiltersToColumns(c.filters, dirPaths),
          focusedPath: fallback ?? null,
          activePath: c.search.rootPath,
          selection: resetSelection(fallback ?? null),
          inspectPath: null,
        }),
      };
    }, history);
  };

  const closeSearch = () => {
    const rootPath = cursor.search?.rootPath;
    if (!rootPath) return;
    const serverId = deps.getServerId();
    const parentPath = parentDir(rootPath);
    const parentIdx = rootPath === "/" ? -1 : cursor.dirPaths.indexOf(parentPath);
    const rootEntry = rootPath === "/" ? null : resolveCachedEntry(queryClient, serverId, rootPath);
    if (parentIdx >= 0 && rootEntry && isDirEntry(rootEntry)) {
      void focusEntryInColumn(rootEntry, parentIdx, {
        colPath: parentPath,
        selection: resetSelection(rootPath),
      });
      return;
    }
    commitCursor(
      (c) => ({
        ...c,
        search: null,
        searchEntries: [],
        focusedPath: null,
        activePath: rootPath === "/" ? "/" : parentPath,
        selection: resetSelection(null),
        inspectPath: null,
      }),
      "push",
      true,
    );
  };

  const setSearchEntries = (entries: FsEntry[]) => {
    const serverId = deps.getServerId();
    for (const entry of entries) {
      if (!resolveCachedEntry(queryClient, serverId, entry.path)) {
        seedCachedEntry(queryClient, serverId, entry);
      }
    }
    commitCursor((c) => {
      if (c.searchEntries === entries) return c;
      return { ...c, searchEntries: entries };
    });
  };

  const selectSearchEntry = (entry: FsEntry, mode: SelectMode = "single") => {
    const searchRoot = cursor.search?.rootPath ?? null;
    if (!searchRoot) return;
    const serverId = deps.getServerId();
    if (!resolveCachedEntry(queryClient, serverId, entry.path)) {
      seedCachedEntry(queryClient, serverId, entry);
    }
    const paths = cursor.searchEntries.map((e) => e.path);
    const curSel = cursor.selection;
    const focusedPath = cursor.focusedPath;
    let selection: SelectionState;
    if (mode === "toggle" && paths.includes(entry.path)) {
      selection = toggleSelectionPath(curSel, entry.path, paths);
    } else if (mode === "range" && paths.includes(entry.path)) {
      selection = rangeSelectToPath(curSel, entry.path, paths, focusedPath);
    } else {
      selection = resetSelection(entry.path);
    }
    const prefixEnd = getSearchPrefixEnd(cursor.dirPaths, searchRoot);
    if (prefixEnd < 0) return;
    const baseDirPaths =
      cursor.dirPaths[prefixEnd + 1] === entry.path
        ? cursor.dirPaths
        : cursor.dirPaths.slice(0, prefixEnd + 1);
    void focusEntryInColumn(entry, prefixEnd, {
      replaceUrl: mode !== "single",
      selection,
      baseDirPaths,
      preserveSearch: true,
    });
  };

  const clearSearchSelection = () => {
    commitCursor((c) => {
      const fallback = searchRootFallback(c);
      const prefixEnd = getSearchPrefixEnd(c.dirPaths, c.search?.rootPath ?? null);
      const dirPaths = prefixEnd >= 0 ? c.dirPaths.slice(0, prefixEnd + 1) : c.dirPaths;
      return {
        ...c,
        dirPaths,
        filters: pruneFiltersToColumns(c.filters, dirPaths),
        focusedPath: fallback,
        activePath: c.search?.rootPath ?? c.activePath,
        selection: resetSelection(fallback),
        inspectPath: null,
      };
    }, "replace");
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
        commitCursor(() => outcome.cursor, outcome.searchLost ? "replace" : "none");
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

    if (cursor.search) {
      const searchRoot = cursor.search.rootPath;
      if (removedPaths?.some((p) => isPathWithinRoot(searchRoot, p))) {
        await loadChain(selectPath ?? parentDir(searchRoot), {
          replaceUrl: true,
          revealSelected: Boolean(selectPath),
        });
        return;
      }
      const nextEntries = cursor.searchEntries.filter(
        (e) => !removedPaths?.some((p) => isPathWithinRoot(e.path, p)),
      );
      const nextFocus =
        selectPath && isPathWithinRoot(selectPath, searchRoot)
          ? selectPath
          : cursor.focusedPath &&
              !removedPaths?.some((p) => isPathWithinRoot(cursor.focusedPath!, p))
            ? cursor.focusedPath
            : searchRootFallback(cursor);
      const openDirs = uniqueDirs.filter((d) => cursor.dirPaths.includes(d));
      await Promise.all(openDirs.map((d) => refreshWatchedDir(d)));
      if (
        selectPath &&
        isPathWithinRoot(selectPath, searchRoot) &&
        !resolveCachedEntry(queryClient, targetServerId, selectPath)
      ) {
        await fetchFresh(queryClient, statQuery(targetServerId, selectPath)).catch(() => {});
      }
      if (deps.getServerId() === targetServerId && cursor.search?.rootPath === searchRoot) {
        const prefixEnd = getSearchPrefixEnd(cursor.dirPaths, searchRoot);
        const removedSuffixIdx =
          prefixEnd >= 0
            ? cursor.dirPaths.findIndex(
                (p, i) => i > prefixEnd && removedPaths?.some((rp) => isPathWithinRoot(p, rp)),
              )
            : -1;
        commitCursor((c) => {
          const dirPaths =
            removedSuffixIdx >= 0 ? c.dirPaths.slice(0, removedSuffixIdx) : c.dirPaths;
          return {
            ...c,
            dirPaths,
            filters: removedSuffixIdx >= 0 ? pruneFiltersToColumns(c.filters, dirPaths) : c.filters,
            searchEntries: nextEntries,
            focusedPath: nextFocus,
            activePath: nextFocus ?? searchRoot,
            selection:
              selectPath && isPathWithinRoot(selectPath, searchRoot)
                ? resetSelection(selectPath)
                : nextFocus && c.selection.selectedPaths.includes(nextFocus)
                  ? c.selection
                  : resetSelection(nextFocus),
            inspectPath:
              c.inspectPath && removedPaths?.some((p) => isPathWithinRoot(c.inspectPath!, p))
                ? null
                : c.inspectPath,
            searchRefreshSeq: c.searchRefreshSeq + 1,
          };
        }, "replace");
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
      navigateTo: (targetPath: string, opts?: { replace?: boolean; preserveSearch?: boolean }) =>
        loadChain(targetPath, {
          clearFilter: true,
          replaceUrl: opts?.replace,
          ...(opts?.preserveSearch &&
            cursor.search && {
              search: toUrlSearch(cursor.search, cursor.dirPaths, targetPath),
            }),
        }),
      refreshAll: () => {
        const serverId = deps.getServerId();
        queryClient.removeQueries({
          predicate: ({ queryKey: [prefix, sid, kind] }) =>
            prefix === "s" &&
            sid === serverId &&
            (kind === "ls" || kind === "stat" || kind === "text"),
        });
        if (cursor.activePath) {
          void loadChain(cursor.activePath, {
            replaceUrl: true,
            search: toUrlSearch(cursor.search, cursor.dirPaths, cursor.activePath),
            refreshSearch: Boolean(cursor.search),
          });
        }
      },
      updateEntry,
      applyMutation,
      openSearch,
      updateSearch,
      closeSearch,
      setSearchEntries,
      selectSearchEntry,
      stepIntoSearchFolder,
      clearSearchSelection,
    },
  };
}
