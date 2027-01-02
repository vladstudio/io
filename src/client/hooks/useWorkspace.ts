import { keepPreviousData, useQueries, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { toast } from "vui";
import {
  describeSearchFilter,
  groupSearchEntriesByParent,
  hasSearchCriteria,
  parseSearchQuery,
  validateSearchRegex,
  type SearchEntryGroup,
} from "../../shared/search";
import {
  LOCAL_SERVER_ID,
  apiUrl,
  archiveDownloadUrl,
  isDirEntry,
  isPathWithinRoot,
  parentDir,
  type AiSearchResponse,
  type ColumnsResponse,
  type DirListing,
  type FsEntry,
  type PreparedArchiveResponse,
  type SavedSearch,
  type SortBy,
  type SortDir,
} from "../../shared/types";
import { entryNameFromPath, useClipbox } from "../clipbox";
import {
  columnsQuery,
  createIoQueryClient,
  dirQuery,
  evictCachedSubtree,
  fetchFresh,
  invalidateSearchUnder,
  isQueryCancelled,
  patchCachedEntry,
  queryKeys,
  resolveCachedEntry,
  searchQuery,
  seedCachedEntry,
  seedColumns,
  statQuery,
  upsertCachedDirEntries,
  type CachedAiAnswer,
} from "../query";
import {
  readUrlLocation,
  sameUrlSearch,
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
import {
  ApiError,
  isAbortError,
  postJson,
  triggerDownload,
  uploadWithProgress,
  type useActivities,
} from "./useActivities";
import { useServerSession } from "./useServerSession";

export interface SearchSession {
  rootPath: string;
  branchRoot: string | null;
  query: string;
  kind: "filter" | "ai";
  regex: boolean;
  ignored: boolean;
}

export type SearchSessionPatch = Partial<
  Pick<SearchSession, "query" | "kind" | "regex" | "ignored" | "branchRoot">
>;

export interface SearchPreset {
  kind: "filter" | "ai";
  query: string;
  regex?: boolean;
  label?: string;
}

export interface WorkspaceLocation {
  prefs: ListQuery;
  openDir: string;
  focusedPath: string | null;
  selection: SelectionState;
  inspectPath: string | null;
  filters: ColumnFilters;
  search: SearchSession | null;
}

export interface ColumnLayout {
  prefixDirs: string[];
  suffixDirs: string[];
  dirPaths: string[];
  searchPrefixEnd: number;
  searchNextColumnPath: string | undefined;
  activePath: string;
}

export interface ReconcileDirOutcome {
  location: WorkspaceLocation;
  searchLost: boolean;
  vanishedPaths: string[];
  refreshInspectPath?: string;
}

export interface SearchPanelState {
  groupedEntries: SearchEntryGroup[];
  displayedEntries: FsEntry[];
  totalResults: number;
  capped: boolean;
  searching: boolean;
  aiLoading: boolean;
  aiAnswer: CachedAiAnswer | null;
  error: string | null;
  regexError: string | null;
  filterDescription: string | null;
  hasCriteria: boolean;
  canSave: boolean;
  promptLabel: { text: string; ai: boolean } | null;
  suggestedLabel: string | null;
  setInput: (query: string) => void;
  toggleRegex: () => void;
  setIgnored: (ignored: boolean) => void;
  clear: () => void;
  runAi: (promptOverride?: string, allowPreset?: boolean) => Promise<void>;
  stopAi: () => void;
}

type HistoryMode = "none" | "push" | "replace";

interface LocationTransition {
  location: WorkspaceLocation;
  history: HistoryMode;
  forceUrl?: boolean;
  entry?: FsEntry | null;
}

const DEFAULT_PREFS: ListQuery = { showHidden: true, sortBy: "name", sortDir: "asc" };

const itemCountLabel = (count: number, singular: string, plural: string) =>
  count === 1 ? singular : `${count} ${plural}`;

const findInColumns = (cols: readonly DirListing[], target: string | null) =>
  target && target !== "/"
    ? cols.find((c) => c.path === parentDir(target))?.entries.find((e) => e.path === target)
    : undefined;

const searchRootFallback = (search: SearchSession | null) =>
  search && search.rootPath !== "/" ? search.rootPath : null;

const searchPrefixDir = (rootPath: string) => (rootPath === "/" ? "/" : parentDir(rootPath));

function buildBranchChain(startDir: string, leafDir: string): string[] {
  if (!startDir || !leafDir || !isPathWithinRoot(leafDir, startDir)) return [];
  const chain = [startDir];
  let cur = startDir === "/" ? "" : startDir;
  for (const seg of leafDir.slice(startDir === "/" ? 1 : startDir.length + 1).split("/")) {
    if (!seg) continue;
    cur = `${cur}/${seg}`;
    chain.push(cur);
  }
  return chain;
}

const buildDirChain = (targetDir: string) => (targetDir ? buildBranchChain("/", targetDir) : []);

export function createInitialLocation(prefs: ListQuery = DEFAULT_PREFS): WorkspaceLocation {
  return {
    prefs,
    openDir: "",
    focusedPath: null,
    selection: resetSelection(null),
    inspectPath: null,
    filters: {},
    search: null,
  };
}

export function deriveColumnLayout(
  loc: Pick<WorkspaceLocation, "openDir" | "focusedPath" | "search">,
): ColumnLayout {
  if (!loc.search) {
    const dirPaths = buildDirChain(loc.openDir);
    return {
      prefixDirs: dirPaths,
      suffixDirs: [],
      dirPaths,
      searchPrefixEnd: -1,
      searchNextColumnPath: undefined,
      activePath: loc.focusedPath ?? loc.openDir,
    };
  }
  const { rootPath, branchRoot } = loc.search;
  const prefixDirs = buildDirChain(searchPrefixDir(rootPath));
  const suffixDirs = branchRoot && loc.openDir ? buildBranchChain(branchRoot, loc.openDir) : [];
  return {
    prefixDirs,
    suffixDirs,
    dirPaths: [...prefixDirs, ...suffixDirs],
    searchPrefixEnd: prefixDirs.length - 1,
    searchNextColumnPath: suffixDirs[0],
    activePath: loc.focusedPath ?? (suffixDirs.length > 0 ? loc.openDir : rootPath),
  };
}

function finalizeLocation(loc: WorkspaceLocation): WorkspaceLocation {
  const filters = pruneFiltersToColumns(loc.filters, deriveColumnLayout(loc).dirPaths);
  return filters === loc.filters ? loc : { ...loc, filters };
}

function clearBlockingFilter(
  filters: ColumnFilters,
  col: DirListing | undefined,
  prefs: ListQuery,
  mustShowPath: string,
): ColumnFilters {
  return col &&
    getColumnFilter(filters, col.path) &&
    !getColumnVisibleEntries(col, filters, prefs).some((e) => e.path === mustShowPath)
    ? setColumnFilter(filters, col.path, "")
    : filters;
}

function toUrlSearch(search: SearchSession | null, activePath?: string): UrlSearchState | null {
  if (!search) return null;
  const open =
    search.branchRoot && search.branchRoot !== activePath ? search.branchRoot : undefined;
  return {
    root: search.rootPath,
    ...(open && { open }),
    query: search.query,
    kind: search.kind,
    ...(search.kind === "filter" && search.regex && { regex: true }),
    ...(search.ignored && { ignored: true }),
  };
}

export function reconcileWatchedDir(
  loc: WorkspaceLocation,
  changedDir: string,
  prevCol: DirListing | undefined,
  updated: DirListing,
): ReconcileDirOutcome | null {
  const layout = deriveColumnLayout(loc);
  const idx = layout.dirPaths.indexOf(changedDir);
  if (idx === -1) return null;

  const isVisibleDir = (target: string) => {
    const entry = updated.entries.find((e) => e.path === target && isDirEntry(e));
    return Boolean(entry && (loc.prefs.showHidden || !entry.isHidden));
  };
  const isMissingChild = (target: string | null | undefined) =>
    Boolean(target && target !== "/" && parentDir(target) === changedDir && !isVisibleDir(target));

  const nextInChain = layout.dirPaths[idx + 1];
  const directChild =
    nextInChain && parentDir(nextInChain) === changedDir ? nextInChain : undefined;
  const childVanished = isMissingChild(directChild);
  const searchRoot = loc.search?.rootPath ?? null;
  const searchRootVanished = isMissingChild(searchRoot);
  const branchRoot = loc.search?.branchRoot ?? null;
  const branchVanished = isMissingChild(branchRoot);

  const vanishedPaths = [
    childVanished ? directChild : null,
    searchRootVanished ? searchRoot : null,
    branchVanished ? branchRoot : null,
  ].filter((p): p is string => Boolean(p));

  const searchLost = Boolean(
    searchRoot &&
    (searchRootVanished ||
      (directChild && isPathWithinRoot(searchRoot, directChild)) ||
      (searchRoot === changedDir && updated.error)),
  );

  let nextSearch = searchLost ? null : loc.search;
  let nextOpenDir = childVanished ? changedDir : loc.openDir;
  if (
    nextSearch?.branchRoot &&
    (branchVanished || (directChild && isPathWithinRoot(nextSearch.branchRoot, directChild)))
  ) {
    nextSearch = { ...nextSearch, branchRoot: null };
    nextOpenDir = searchPrefixDir(nextSearch.rootPath);
  } else if (searchLost) {
    nextOpenDir = changedDir;
  }

  const nextFilters = pruneFiltersToColumns(
    loc.filters,
    deriveColumnLayout({ openDir: nextOpenDir, focusedPath: loc.focusedPath, search: nextSearch })
      .dirPaths,
  );
  const visibleEntries = getColumnVisibleEntries(updated, nextFilters, loc.prefs);
  const validInDir = new Set(visibleEntries.map((e) => e.path));
  const { focusedPath } = loc;

  const focusInVanished = Boolean(
    focusedPath && vanishedPaths.some((vp) => isPathWithinRoot(focusedPath, vp)),
  );
  const focusMissingInDir = Boolean(
    focusedPath &&
    focusedPath !== changedDir &&
    parentDir(focusedPath) === changedDir &&
    !validInDir.has(focusedPath),
  );

  if (
    focusInVanished ||
    focusMissingInDir ||
    ((childVanished || searchRootVanished) && !focusedPath)
  ) {
    const oldVisible = prevCol ? getColumnVisibleEntries(prevCol, loc.filters, loc.prefs) : [];
    const lookupPath =
      (childVanished && directChild) || (searchRootVanished && searchRoot) || focusedPath;
    const oldIdx = lookupPath ? oldVisible.findIndex((e) => e.path === lookupPath) : 0;
    const fallback =
      visibleEntries[Math.min(Math.max(oldIdx, 0), visibleEntries.length - 1)] ?? null;
    const selection = focusInVanished
      ? resetSelection(fallback?.path ?? null)
      : (pruneSelectionForDir(
          loc.selection,
          changedDir,
          validInDir,
          fallback?.path ?? null,
          true,
        ) ?? loc.selection);

    return {
      location: finalizeLocation({
        ...loc,
        openDir: !nextSearch && fallback && isDirEntry(fallback) ? fallback.path : nextOpenDir,
        focusedPath: fallback?.path ?? null,
        selection,
        inspectPath: null,
        filters: nextFilters,
        search: nextSearch,
      }),
      searchLost,
      vanishedPaths,
    };
  }

  const inspectGone = Boolean(
    loc.inspectPath &&
    (vanishedPaths.some((vp) => isPathWithinRoot(loc.inspectPath!, vp)) ||
      (loc.inspectPath !== changedDir &&
        parentDir(loc.inspectPath) === changedDir &&
        !updated.entries.some((e) => e.path === loc.inspectPath)) ||
      (loc.inspectPath === changedDir && updated.error)),
  );
  const inspectPath = inspectGone ? null : loc.inspectPath;

  return {
    location: {
      ...loc,
      openDir: nextOpenDir,
      filters: nextFilters,
      inspectPath,
      selection:
        pruneSelectionForDir(loc.selection, changedDir, validInDir, null, false) ?? loc.selection,
      search: nextSearch,
    },
    searchLost,
    vanishedPaths,
    refreshInspectPath: inspectPath === changedDir ? changedDir : undefined,
  };
}

function resolveColumnsLocation(
  prev: WorkspaceLocation,
  res: ColumnsResponse,
  options?: {
    clearFilter?: boolean;
    revealSelected?: boolean;
    urlSearch?: UrlSearchState | null;
    statEntry?: FsEntry | null;
    branchDirOk?: boolean;
  },
): WorkspaceLocation {
  const colPaths = res.columns.map((c) => c.path);
  const isVisible = (p: string) => prev.prefs.showHidden || !isHiddenPath(p);
  let filters = options?.clearFilter ? {} : pruneFiltersToColumns(prev.filters, colPaths);
  for (let i = 0; i < res.columns.length - 1; i += 1) {
    filters = clearBlockingFilter(filters, res.columns[i], prev.prefs, res.columns[i + 1]!.path);
  }

  const urlSearch = options?.urlSearch ?? null;
  const searchRoot = urlSearch?.root ?? null;
  if (urlSearch && searchRoot) {
    const parentColPath = searchPrefixDir(searchRoot);
    const parentIdx = colPaths.indexOf(parentColPath);
    const parentCol = parentIdx >= 0 ? res.columns[parentIdx] : undefined;
    const rootEntry =
      searchRoot === "/"
        ? null
        : (parentCol?.entries.find((e) => e.path === searchRoot && isDirEntry(e)) ??
          (res.selected?.path === searchRoot && isDirEntry(res.selected)
            ? res.selected
            : undefined));
    const searchValid =
      searchRoot === "/"
        ? parentIdx >= 0
        : Boolean(parentCol && rootEntry && isVisible(searchRoot));

    if (searchValid) {
      if (searchRoot !== "/") {
        filters = clearBlockingFilter(filters, parentCol, prev.prefs, searchRoot);
      }
      const wantsBranch = Boolean(
        urlSearch.open &&
        isPathWithinRoot(urlSearch.open, searchRoot) &&
        isPathWithinRoot(res.activePath, urlSearch.open),
      );
      const rawResult = wantsBranch ? res.selected : (options?.statEntry ?? null);
      const validResult = rawResult && isVisible(rawResult.path) ? rawResult : null;

      let branchRoot: string | null = null;
      let openDir = parentColPath;
      let focusedPath = validResult ? validResult.path : searchRoot === "/" ? null : searchRoot;

      if (wantsBranch) {
        if (colPaths.indexOf(urlSearch.open!) > parentIdx && isVisible(urlSearch.open!)) {
          branchRoot = urlSearch.open!;
          openDir = colPaths.at(-1)!;
          if (validResult) {
            filters = clearBlockingFilter(
              filters,
              res.columns.at(-1),
              prev.prefs,
              validResult.path,
            );
          } else {
            focusedPath = null;
          }
        }
      } else if (validResult && isDirEntry(validResult) && options?.branchDirOk !== false) {
        branchRoot = validResult.path;
        openDir = validResult.path;
      }

      return finalizeLocation({
        ...prev,
        openDir,
        focusedPath,
        selection: resetSelection(focusedPath),
        inspectPath: null,
        filters,
        search: {
          rootPath: searchRoot,
          branchRoot,
          query: urlSearch.query,
          kind: urlSearch.kind,
          regex: urlSearch.kind === "filter" && Boolean(urlSearch.regex),
          ignored: Boolean(urlSearch.ignored),
        },
      });
    }
  }

  if (options?.revealSelected && res.selected) {
    filters = clearBlockingFilter(
      filters,
      res.columns[resolveActiveColIdx(res.columns, res.selected.path)],
      prev.prefs,
      res.selected.path,
    );
  }

  const leafDir = colPaths.at(-1) ?? "/";
  const keepNullFocus =
    !options?.clearFilter &&
    !options?.revealSelected &&
    prev.focusedPath === null &&
    deriveColumnLayout(prev).activePath === res.activePath &&
    leafDir === res.activePath;
  const focusedPath = keepNullFocus ? null : (res.selected?.path ?? null);
  const keepInspect = Boolean(
    !options?.clearFilter &&
    prev.inspectPath &&
    isVisible(prev.inspectPath) &&
    colPaths.includes(prev.inspectPath),
  );

  return finalizeLocation({
    ...prev,
    openDir: leafDir,
    focusedPath,
    selection: resetSelection(focusedPath),
    inspectPath: keepInspect ? prev.inspectPath : null,
    filters,
    search: null,
  });
}

function reduceFocusEntry(
  loc: WorkspaceLocation,
  columns: readonly DirListing[],
  entry: FsEntry | null,
  columnIndex: number,
  opts?: {
    replaceUrl?: boolean;
    colPath?: string;
    selection?: SelectionState;
    filters?: ColumnFilters;
    preserveSearch?: boolean;
  },
): LocationTransition {
  const { searchPrefixEnd } = deriveColumnLayout(loc);
  const keepSearch =
    opts?.preserveSearch ?? (searchPrefixEnd >= 0 && columnIndex > searchPrefixEnd);
  const colPath = opts?.colPath ?? columns[columnIndex]?.path ?? loc.openDir;

  let nextSearch = keepSearch ? loc.search : null;
  let openDir = entry && isDirEntry(entry) ? entry.path : colPath;
  if (nextSearch && opts?.preserveSearch) {
    const branchRoot = entry && isDirEntry(entry) ? entry.path : null;
    nextSearch = { ...nextSearch, branchRoot };
    openDir = branchRoot ?? searchPrefixDir(nextSearch.rootPath);
  }

  return {
    location: finalizeLocation({
      ...loc,
      openDir,
      focusedPath: entry?.path ?? null,
      selection: opts?.selection ?? loc.selection,
      inspectPath: null,
      filters: opts?.filters ?? loc.filters,
      search: nextSearch,
    }),
    history: !entry && !opts?.colPath ? "none" : opts?.replaceUrl ? "replace" : "push",
    forceUrl: !entry && Boolean(opts?.colPath),
    entry,
  };
}

function reduceApplyPrefs(
  loc: WorkspaceLocation,
  columns: readonly DirListing[],
  next: ListQuery,
): LocationTransition | null {
  const { prefs: prev } = loc;
  if (
    next.showHidden === prev.showHidden &&
    next.sortBy === prev.sortBy &&
    next.sortDir === prev.sortDir
  ) {
    return null;
  }
  if (next.showHidden === prev.showHidden || next.showHidden) {
    return { location: { ...loc, prefs: next }, history: "none" };
  }

  const affectedDir = resolveHiddenToggle({
    columns,
    focused: loc.focusedPath
      ? { path: loc.focusedPath, isHidden: isHiddenPath(loc.focusedPath) }
      : null,
    selectedPaths: loc.selection.selectedPaths,
  });

  if (affectedDir) {
    const curRoot = loc.search?.rootPath;
    const dropSearch = Boolean(
      curRoot &&
      curRoot !== "/" &&
      (isHiddenPath(curRoot) || !buildDirChain(affectedDir).includes(parentDir(curRoot))),
    );
    let search = dropSearch ? null : loc.search;
    if (
      search?.branchRoot &&
      (isHiddenPath(search.branchRoot) || !isPathWithinRoot(affectedDir, search.branchRoot))
    ) {
      search = { ...search, branchRoot: null };
    }
    const atSearchRoot = Boolean(search && !search.branchRoot);
    const focusedPath = atSearchRoot ? searchRootFallback(search) : null;
    return {
      location: finalizeLocation({
        ...loc,
        prefs: next,
        openDir: atSearchRoot ? searchPrefixDir(search!.rootPath) : affectedDir,
        focusedPath,
        selection: resetSelection(focusedPath),
        inspectPath: null,
        search,
      }),
      history: "replace",
    };
  }

  const inspectPath = loc.inspectPath && isHiddenPath(loc.inspectPath) ? null : loc.inspectPath;
  if (loc.search) {
    const focusHidden = Boolean(
      loc.focusedPath &&
      isPathWithinRoot(loc.focusedPath, loc.search.rootPath) &&
      isHiddenPath(loc.focusedPath),
    );
    const focusedPath = focusHidden ? searchRootFallback(loc.search) : loc.focusedPath;
    const keptSel = loc.selection.selectedPaths.filter((p) => !isHiddenPath(p));
    const search =
      loc.search.branchRoot && isHiddenPath(loc.search.branchRoot)
        ? { ...loc.search, branchRoot: null }
        : loc.search;
    return {
      location: finalizeLocation({
        ...loc,
        prefs: next,
        focusedPath,
        search,
        selection:
          !focusHidden && keptSel.length > 0
            ? keptSel.length === loc.selection.selectedPaths.length
              ? loc.selection
              : { selectedPaths: keptSel, anchorPath: keptSel[0]!, shiftBasePaths: null }
            : resetSelection(focusedPath),
        inspectPath,
      }),
      history: "replace",
    };
  }

  return {
    location: {
      ...loc,
      prefs: next,
      inspectPath,
      selection: reconcileSelectionToColumns(
        loc.selection,
        columns,
        columns.map((col) => getColumnVisibleEntries(col, loc.filters, next)),
      ),
    },
    history: "replace",
  };
}

function reduceUpdateFilter(
  loc: WorkspaceLocation,
  columns: readonly DirListing[],
  colPath: string,
  nextValue: string,
  retargetFocus: boolean,
): LocationTransition | null {
  const colIdx = columns.findIndex((c) => c.path === colPath);
  const col = colIdx >= 0 ? columns[colIdx] : undefined;
  if (!col) return null;

  const filters = setColumnFilter(loc.filters, colPath, nextValue);
  if (filters === loc.filters) return null;
  const visible = getColumnVisibleEntries(col, filters, loc.prefs);
  const visiblePaths = visible.map((e) => e.path);

  if (!retargetFocus) {
    const inCol =
      loc.selection.selectedPaths.length > 0 &&
      parentDir(loc.selection.selectedPaths[0]!) === colPath;
    const selection = inCol
      ? pruneSelectionToFilter(loc.selection, visiblePaths, null, false)
      : loc.selection;
    return { location: { ...loc, filters, selection }, history: "none" };
  }

  const keptFocus =
    loc.focusedPath && parentDir(loc.focusedPath) === col.path
      ? visible.find((e) => e.path === loc.focusedPath)
      : undefined;
  if (!nextValue && (colIdx !== resolveActiveColIdx(columns, loc.focusedPath) || keptFocus)) {
    return { location: { ...loc, filters }, history: "none" };
  }
  const nextFocused = keptFocus ?? visible[0] ?? null;
  const selection = nextValue
    ? pruneSelectionToFilter(
        loc.selection,
        visiblePaths,
        nextFocused?.path ?? null,
        nextFocused?.path !== loc.focusedPath,
      )
    : resetSelection(nextFocused?.path ?? null);

  return reduceFocusEntry(loc, columns, nextFocused, colIdx, {
    replaceUrl: true,
    colPath: col.path,
    selection,
    filters,
  });
}

function reduceStepIntoColumn(
  loc: WorkspaceLocation,
  columns: readonly DirListing[],
  targetColIdx: number,
  matchPath?: string,
): (LocationTransition & { nextPath: string | null }) | null {
  const targetCol = columns[targetColIdx];
  if (!targetCol) return null;
  const visible = getColumnVisibleEntries(targetCol, loc.filters, loc.prefs);
  const target =
    (matchPath ? visible.find((e) => e.path === matchPath) : undefined) ?? visible[0] ?? null;

  if (!target) {
    if (matchPath || targetCol.entries.length === 0) return null;
    return {
      nextPath: null,
      ...reduceFocusEntry(loc, columns, null, targetColIdx, {
        replaceUrl: true,
        colPath: targetCol.path,
        selection: resetSelection(null),
      }),
    };
  }
  if (target.path === loc.focusedPath) return null;
  return {
    nextPath: target.path,
    ...reduceFocusEntry(loc, columns, target, targetColIdx, {
      selection: resetSelection(target.path),
    }),
  };
}

function useSearchSession({
  queryClient,
  serverId,
  search,
  showHidden,
  aiConfigured,
  searchReset,
  onUpdateSearch,
}: {
  queryClient: QueryClient;
  serverId: string;
  search: SearchSession | null;
  showHidden: boolean;
  aiConfigured: boolean;
  searchReset: { seq: number; label: string | null; subtitle: boolean };
  onUpdateSearch: (
    patch: SearchSessionPatch,
    opts?: { replaceUrl?: boolean; clearSelection?: boolean },
  ) => void;
}): SearchPanelState {
  const rootPath = search?.rootPath ?? "";
  const input = search?.query ?? "";
  const searchKind = search?.kind ?? "filter";
  const useRegex = search?.regex ?? false;
  const includeIgnored = search?.ignored ?? false;

  const [debouncedInput, setDebouncedInput] = useState(input);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [promptLabel, setPromptLabel] = useState<{ text: string; ai: boolean } | null>(null);
  const [suggestedLabel, setSuggestedLabel] = useState<string | null>(null);

  const aiAbortRef = useRef<AbortController | null>(null);
  const autoRanKeyRef = useRef<string | null>(null);
  const prevScopeRef = useRef(`${serverId}\0${rootPath}`);
  const prevResetSeqRef = useRef(searchReset.seq);

  const scopeKey = `${serverId}\0${rootPath}`;
  if (prevScopeRef.current !== scopeKey) {
    prevScopeRef.current = scopeKey;
    autoRanKeyRef.current = null;
    if (debouncedInput !== input) setDebouncedInput(input);
  }
  if (prevResetSeqRef.current !== searchReset.seq) {
    prevResetSeqRef.current = searchReset.seq;
    autoRanKeyRef.current = null;
    if (debouncedInput !== input) setDebouncedInput(input);
    setAiError(null);
    setSuggestedLabel(searchReset.label);
    setPromptLabel(
      searchReset.subtitle && searchReset.label ? { text: searchReset.label, ai: false } : null,
    );
  }

  useEffect(() => {
    setAiLoading(false);
    setAiError(null);
    setPromptLabel(null);
    setSuggestedLabel(null);
    return () => {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
    };
  }, [serverId, rootPath]);

  useEffect(() => {
    if (searchReset.seq === 0) return;
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiLoading(false);
  }, [searchReset.seq]);

  useEffect(() => {
    if (!search || searchKind === "ai") return;
    const key = queryKeys.search(serverId, rootPath, input, {
      regex: useRegex,
      showHidden,
      includeIgnored,
    });
    if (!input.trim() || queryClient.getQueryData(key) !== undefined) {
      setDebouncedInput(input);
      return;
    }
    const timer = setTimeout(() => setDebouncedInput(input), 400);
    return () => clearTimeout(timer);
  }, [
    includeIgnored,
    input,
    queryClient,
    rootPath,
    search,
    searchKind,
    serverId,
    showHidden,
    useRegex,
  ]);

  const parsedFilter = useMemo(() => parseSearchQuery(input), [input]);
  const debouncedFilter = useMemo(() => parseSearchQuery(debouncedInput), [debouncedInput]);
  const filterDescription = useMemo(() => describeSearchFilter(parsedFilter), [parsedFilter]);
  const regexError = useRegex
    ? ((parsedFilter.q ? validateSearchRegex(parsedFilter.q) : null) ??
      (parsedFilter.content ? validateSearchRegex(parsedFilter.content) : null))
    : null;

  const hasCriteria = hasSearchCriteria(useRegex ? { ...parsedFilter, regex: true } : parsedFilter);
  const trimmedPrompt = input.trim();
  const aiOpts = { showHidden, includeIgnored };
  const aiKey = queryKeys.ai(serverId, rootPath || "/", trimmedPrompt, aiOpts);

  const aiQueryRes = useQuery<CachedAiAnswer>(
    {
      queryKey: aiKey,
      queryFn: () => Promise.reject(new Error("AI query is explicit-only")),
      enabled: false,
      staleTime: Infinity,
    },
    queryClient,
  );
  const aiAnswer =
    search &&
    searchKind === "ai" &&
    !useRegex &&
    trimmedPrompt &&
    aiQueryRes.data?.prompt === trimmedPrompt
      ? aiQueryRes.data
      : null;

  const filterQueryEnabled = Boolean(
    search &&
    searchKind === "filter" &&
    !aiAnswer &&
    hasSearchCriteria(useRegex ? { ...debouncedFilter, regex: true } : debouncedFilter) &&
    !regexError,
  );
  const filterOpts = useMemo(
    () => ({ regex: useRegex, showHidden, includeIgnored }),
    [includeIgnored, showHidden, useRegex],
  );
  const activeFilterKey = useMemo(
    () => queryKeys.search(serverId, rootPath || "/", debouncedInput, filterOpts),
    [debouncedInput, filterOpts, rootPath, serverId],
  );
  useEffect(() => {
    if (!filterQueryEnabled) return;
    return () => {
      void queryClient.cancelQueries({ queryKey: activeFilterKey, exact: true });
    };
  }, [activeFilterKey, filterQueryEnabled, queryClient]);

  const filterQueryRes = useQuery(
    {
      ...searchQuery(serverId, rootPath || "/", debouncedFilter, debouncedInput, filterOpts),
      enabled: filterQueryEnabled,
      placeholderData: keepPreviousData,
    },
    queryClient,
  );

  const stopAi = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiLoading(false);
  };

  const runAi = async (promptOverride?: string, allowPreset = false) => {
    const prompt = (promptOverride ?? input).trim();
    if (!search || !prompt || !aiConfigured || (useRegex && !allowPreset)) return;

    aiAbortRef.current?.abort();
    const ac = new AbortController();
    aiAbortRef.current = ac;
    setAiLoading(true);
    setAiError(null);

    try {
      const res = await postJson<AiSearchResponse>(
        "/api/ai/search",
        { serverId, dir: rootPath, prompt, hidden: showHidden, ignored: includeIgnored },
        ac.signal,
      );
      if (ac.signal.aborted) return;

      setSuggestedLabel(prompt);
      if (res.kind === "filter") {
        setPromptLabel({ text: prompt, ai: true });
        queryClient.setQueryData(
          queryKeys.search(serverId, rootPath, res.query, { regex: false, ...aiOpts }),
          res.search,
        );
        setDebouncedInput(res.query);
        onUpdateSearch(
          { query: res.query, kind: "filter", regex: false },
          { clearSelection: true },
        );
      } else {
        setPromptLabel(null);
        queryClient.setQueryData<CachedAiAnswer>(queryKeys.ai(serverId, rootPath, prompt, aiOpts), {
          prompt,
          answer: res.answer,
          entries: res.entries,
        });
        onUpdateSearch({ query: prompt, kind: "ai", regex: false }, { clearSelection: true });
      }
    } catch (err) {
      if (!isAbortError(err)) setAiError(err instanceof Error ? err.message : "AI search failed");
    } finally {
      if (aiAbortRef.current === ac) {
        aiAbortRef.current = null;
        setAiLoading(false);
      }
    }
  };
  const runAiRef = useRef(runAi);
  runAiRef.current = runAi;

  const aiKeyJson = JSON.stringify(aiKey);
  useEffect(() => {
    if (!search || searchKind !== "ai" || !aiConfigured || !trimmedPrompt || aiAnswer) return;
    if (autoRanKeyRef.current === aiKeyJson) return;
    autoRanKeyRef.current = aiKeyJson;
    void runAiRef.current(trimmedPrompt, true);
  }, [aiAnswer, aiConfigured, aiKeyJson, search, searchKind, trimmedPrompt, searchReset.seq]);

  const searchData = filterQueryEnabled ? (filterQueryRes.data ?? null) : null;
  const rawEntries = aiAnswer ? aiAnswer.entries : (searchData?.results ?? []);
  const groupedEntries = useMemo(
    () => (rootPath ? groupSearchEntriesByParent(rootPath, rawEntries) : []),
    [rawEntries, rootPath],
  );
  const displayedEntries = useMemo(
    () => groupedEntries.flatMap((g) => g.entries),
    [groupedEntries],
  );

  const filterErr =
    filterQueryEnabled && filterQueryRes.isError && !filterQueryRes.isFetching
      ? filterQueryRes.error instanceof Error
        ? filterQueryRes.error.message
        : "Search failed"
      : null;

  const clearLabels = () => {
    setPromptLabel(null);
    setSuggestedLabel(null);
    setAiError(null);
  };

  return {
    groupedEntries,
    displayedEntries,
    totalResults: searchData?.results.length ?? 0,
    capped: Boolean(searchData?.capped),
    searching: filterQueryEnabled && filterQueryRes.isFetching,
    aiLoading,
    aiAnswer,
    error: regexError ?? aiError ?? filterErr,
    regexError,
    filterDescription,
    hasCriteria,
    canSave: Boolean(aiAnswer || (hasCriteria && !regexError)),
    promptLabel,
    suggestedLabel,
    setInput: (query: string) => {
      clearLabels();
      onUpdateSearch({ query, kind: "filter" });
    },
    toggleRegex: () => {
      const next = !useRegex;
      clearLabels();
      if (next) stopAi();
      onUpdateSearch({ regex: next, kind: "filter" });
    },
    setIgnored: (ignored: boolean) => onUpdateSearch({ ignored }),
    clear: () => {
      stopAi();
      clearLabels();
      setDebouncedInput("");
      autoRanKeyRef.current = null;
      onUpdateSearch({ query: "", kind: "filter" }, { clearSelection: true });
    },
    runAi: (promptOverride?: string, allowPreset?: boolean) =>
      runAiRef.current(promptOverride, allowPreset),
    stopAi,
  };
}

export function useWorkspace({
  runActivity,
  queryClient: externalQueryClient,
}: {
  runActivity: ReturnType<typeof useActivities>["runActivity"];
  queryClient?: QueryClient;
}) {
  const refreshServersRef = useRef<() => void>(() => {});
  const [queryClient] = useState(
    () => externalQueryClient ?? createIoQueryClient(() => refreshServersRef.current()),
  );
  const [initialServerId] = useState(() =>
    typeof window !== "undefined" ? readUrlLocation().serverId : LOCAL_SERVER_ID,
  );
  const [location, setLocation] = useState<WorkspaceLocation>(() => createInitialLocation());
  const [resolvingChain, setResolvingChain] = useState(() => initialServerId === LOCAL_SERVER_ID);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [searchReset, setSearchReset] = useState<{
    seq: number;
    label: string | null;
    subtitle: boolean;
  }>({ seq: 0, label: null, subtitle: false });

  const locRef = useRef(location);
  locRef.current = location;
  const navSeqRef = useRef(0);
  const inspectSeqRef = useRef(0);
  const columnsRef = useRef<DirListing[]>([]);
  const searchEntriesRef = useRef<FsEntry[]>([]);
  const searchesRef = useRef<readonly SavedSearch[]>([]);
  const runActivityRef = useRef(runActivity);
  runActivityRef.current = runActivity;

  const layout = useMemo(() => deriveColumnLayout(location), [location]);

  const handlersRef = useRef<{
    loadChain: typeof bundle.loadChain;
    refreshWatchedDir: typeof bundle.refreshWatchedDir;
    refreshAll: typeof bundle.refreshAll;
    refreshClipbox: typeof clipbox.actions.refreshClipbox;
  }>(null!);

  const session = useServerSession(queryClient, layout.dirPaths, {
    getActivePath: () => deriveColumnLayout(locRef.current).activePath,
    getSearch: () =>
      toUrlSearch(locRef.current.search, deriveColumnLayout(locRef.current).activePath),
    onReset: (prevServerId) => {
      navSeqRef.current += 1;
      inspectSeqRef.current += 1;
      void queryClient.cancelQueries({ queryKey: queryKeys.columns(prevServerId), exact: true });
      for (const dirPath of deriveColumnLayout(locRef.current).dirPaths) {
        void queryClient.cancelQueries({
          queryKey: queryKeys.ls(prevServerId, dirPath),
          exact: true,
        });
      }
      const next = createInitialLocation(locRef.current.prefs);
      locRef.current = next;
      setLocation(next);
      setResolvingChain(false);
    },
    onReady: (sid, targetPath, opts) => handlersRef.current.loadChain(sid, targetPath, opts),
    onWsEvent: (ev) => {
      if (ev.type === "changed") void handlersRef.current.refreshWatchedDir(ev.dir);
      else {
        handlersRef.current.refreshAll();
        void handlersRef.current.refreshClipbox([ev.serverId]);
      }
    },
  });

  refreshServersRef.current = () => void session.actions.refreshServers();
  searchesRef.current = session.searches;
  const { serverId, serverIdRef, rememberPath } = session;

  const prevOpenDirsRef = useRef<{ serverId: string; dirs: string[] }>({ serverId, dirs: [] });
  useEffect(() => {
    const prev = prevOpenDirsRef.current;
    if (prev.serverId === serverId) {
      const nextSet = new Set(layout.dirPaths);
      for (const dir of prev.dirs) {
        if (!nextSet.has(dir)) {
          const key = queryKeys.ls(serverId, dir);
          void queryClient.cancelQueries({ queryKey: key, exact: true });
          void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
        }
      }
    }
    prevOpenDirsRef.current = { serverId, dirs: layout.dirPaths };
  }, [layout.dirPaths, queryClient, serverId]);

  const colResults = useQueries(
    { queries: layout.dirPaths.map((dirPath) => dirQuery(serverId, dirPath)) },
    queryClient,
  );

  const columns = useMemo<DirListing[]>(() => {
    const out: DirListing[] = [];
    for (let i = 0; i < layout.dirPaths.length; i += 1) {
      const dirPath = layout.dirPaths[i]!;
      const res = colResults[i];
      if (res?.data) out.push(res.data);
      else if (res?.isError) {
        out.push({
          path: dirPath,
          name: entryNameFromPath(dirPath),
          parent: dirPath === "/" ? null : parentDir(dirPath),
          entries: [],
          error: res.error instanceof Error ? res.error.message : "Failed to load folder",
        });
      } else break;
    }
    return out;
  }, [colResults, layout.dirPaths]);
  columnsRef.current = columns;

  const clipbox = useClipbox({
    queryClient,
    currentServerId: serverId,
    openColumns: columns,
    servers: session.servers,
    refreshServers: session.actions.refreshServers,
    runActivity,
  });

  const [bundle] = useState(() => {
    const commit = (
      updater: WorkspaceLocation | ((prev: WorkspaceLocation) => WorkspaceLocation),
      history: HistoryMode = "none",
      forceUrl = false,
      targetServerId = serverIdRef.current,
    ) => {
      const prev = locRef.current;
      const next = finalizeLocation(typeof updater === "function" ? updater(prev) : updater);
      locRef.current = next;
      setLocation(next);
      if (history === "none") return;

      const prevLayout = deriveColumnLayout(prev);
      const nextLayout = deriveColumnLayout(next);
      if (!nextLayout.activePath) return;
      rememberPath(targetServerId, nextLayout.activePath);
      const prevUrlSearch = toUrlSearch(prev.search, prevLayout.activePath);
      const nextUrlSearch = toUrlSearch(next.search, nextLayout.activePath);
      if (
        forceUrl ||
        history === "replace" ||
        prevLayout.activePath !== nextLayout.activePath ||
        !sameUrlSearch(prevUrlSearch, nextUrlSearch)
      ) {
        writeUrlLocation(
          nextLayout.activePath,
          targetServerId,
          history === "replace",
          nextUrlSearch,
        );
      }
    };

    const applyTransition = (res: LocationTransition | null) => {
      if (!res) return;
      navSeqRef.current += 1;
      setResolvingChain(false);
      const sid = serverIdRef.current;
      if (res.entry && !resolveCachedEntry(queryClient, sid, res.entry.path)) {
        seedCachedEntry(queryClient, sid, res.entry);
      }
      commit(res.location, res.history, Boolean(res.forceUrl));
    };

    const loadChain = async (
      targetServerId: string,
      targetPath: string | null,
      options?: {
        replaceUrl?: boolean;
        clearFilter?: boolean;
        revealSelected?: boolean;
        search?: UrlSearchState | null;
      },
    ): Promise<boolean> => {
      const seq = ++navSeqRef.current;
      void queryClient.cancelQueries({ queryKey: queryKeys.columns(targetServerId), exact: true });
      setResolvingChain(true);

      try {
        const urlSearch = options?.search ?? null;
        const searchRoot = urlSearch?.root ?? null;
        const wantsResult = Boolean(
          searchRoot &&
          targetPath &&
          targetPath !== searchRoot &&
          isPathWithinRoot(targetPath, searchRoot),
        );
        const wantsBranch = Boolean(
          urlSearch?.open &&
          wantsResult &&
          isPathWithinRoot(urlSearch.open, searchRoot!) &&
          isPathWithinRoot(targetPath!, urlSearch.open),
        );
        const [res, statEntry] = await Promise.all([
          fetchFresh(
            queryClient,
            columnsQuery(targetServerId, wantsBranch ? targetPath : (searchRoot ?? targetPath)),
          ),
          wantsResult && !wantsBranch
            ? fetchFresh(queryClient, statQuery(targetServerId, targetPath!)).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (seq !== navSeqRef.current || serverIdRef.current !== targetServerId) return false;

        seedColumns(queryClient, targetServerId, res);
        if (statEntry) seedCachedEntry(queryClient, targetServerId, statEntry);

        let branchDirOk = true;
        if (
          urlSearch &&
          searchRoot &&
          !wantsBranch &&
          statEntry &&
          isDirEntry(statEntry) &&
          (locRef.current.prefs.showHidden || !isHiddenPath(statEntry.path))
        ) {
          const branchCol = await fetchFresh(
            queryClient,
            dirQuery(targetServerId, statEntry.path),
          ).catch(() => null);
          if (seq !== navSeqRef.current || serverIdRef.current !== targetServerId) return false;
          branchDirOk = Boolean(branchCol);
        }

        const prevSearch = locRef.current.search;
        const nextLoc = resolveColumnsLocation(locRef.current, res, {
          clearFilter: options?.clearFilter,
          revealSelected: options?.revealSelected,
          urlSearch,
          statEntry,
          branchDirOk,
        });
        if (nextLoc.search) {
          if (!wantsResult) setSearchFocusSeq((s) => s + 1);
          if (
            !prevSearch ||
            prevSearch.rootPath !== nextLoc.search.rootPath ||
            prevSearch.query !== nextLoc.search.query ||
            prevSearch.kind !== nextLoc.search.kind ||
            prevSearch.regex !== nextLoc.search.regex
          ) {
            setSearchReset((prev) => ({ seq: prev.seq + 1, label: null, subtitle: false }));
          }
        }
        commit(nextLoc, options?.replaceUrl ? "replace" : "push", true, targetServerId);
        return true;
      } catch (err) {
        if (seq === navSeqRef.current && !isQueryCancelled(err)) {
          toast.error(err instanceof Error ? err.message : "Failed to load directory");
        }
        return false;
      } finally {
        if (seq === navSeqRef.current && serverIdRef.current === targetServerId) {
          setResolvingChain(false);
        }
      }
    };

    const refreshWatchedDir = async (changedDir: string): Promise<void> => {
      const sid = serverIdRef.current;
      const key = queryKeys.ls(sid, changedDir);
      if (!deriveColumnLayout(locRef.current).dirPaths.includes(changedDir)) {
        queryClient.removeQueries({ queryKey: key, exact: true });
        return;
      }
      const prevCol = queryClient.getQueryData<DirListing>(key);
      try {
        const updated = await fetchFresh(queryClient, dirQuery(sid, changedDir));
        if (serverIdRef.current !== sid) return;

        const outcome = reconcileWatchedDir(locRef.current, changedDir, prevCol, updated);
        if (!outcome) return;
        if (outcome.vanishedPaths.length > 0) {
          evictCachedSubtree(queryClient, sid, outcome.vanishedPaths);
        }
        const prevActive = deriveColumnLayout(locRef.current).activePath;
        const nextActive = deriveColumnLayout(outcome.location).activePath;
        commit(
          outcome.location,
          outcome.searchLost || nextActive !== prevActive ? "replace" : "none",
        );

        const target = outcome.refreshInspectPath;
        if (target) {
          await fetchFresh(queryClient, statQuery(sid, target))
            .then(
              (entry) => serverIdRef.current === sid && seedCachedEntry(queryClient, sid, entry),
            )
            .catch((err) => {
              if (err instanceof ApiError && err.status === 404 && serverIdRef.current === sid) {
                commit((c) => (c.inspectPath === target ? { ...c, inspectPath: null } : c));
              }
            });
        }
      } catch (err) {
        const active = deriveColumnLayout(locRef.current).activePath;
        if (!isQueryCancelled(err) && serverIdRef.current === sid && active) {
          void loadChain(sid, active, { replaceUrl: true });
        }
      }
    };

    const setInspectFolder = (next: FsEntry | null) => {
      if (next) seedCachedEntry(queryClient, serverIdRef.current, next);
      const nextPath = next?.path ?? null;
      commit((c) => (c.inspectPath === nextPath ? c : { ...c, inspectPath: nextPath }));
    };

    const openSearch = (dirPath: string, preset?: SearchPreset) => {
      const sid = serverIdRef.current;
      const cur = locRef.current;
      const curLayout = deriveColumnLayout(cur);
      const parentColPath = searchPrefixDir(dirPath);
      const parentIdx = curLayout.dirPaths.indexOf(parentColPath);
      const sameRoot = cur.search?.rootPath === dirPath;

      if (
        parentIdx >= 0 &&
        (sameRoot || curLayout.searchPrefixEnd < 0 || parentIdx <= curLayout.searchPrefixEnd)
      ) {
        if (preset) {
          if (preset.kind === "ai" && preset.query.trim()) {
            queryClient.removeQueries({
              queryKey: queryKeys.ai(sid, dirPath, preset.query.trim(), {
                showHidden: cur.prefs.showHidden,
                includeIgnored: sameRoot ? cur.search!.ignored : false,
              }),
              exact: true,
            });
          }
          const matchedLabel =
            preset.label ??
            searchesRef.current.find(
              (s) =>
                s.kind === preset.kind &&
                s.query === preset.query &&
                Boolean(s.regex) === Boolean(preset.regex),
            )?.name ??
            null;
          setSearchReset((prev) => ({
            seq: prev.seq + 1,
            label: matchedLabel,
            subtitle: Boolean(
              matchedLabel && preset.kind === "filter" && matchedLabel !== preset.query.trim(),
            ),
          }));
        }

        const parentCol = queryClient.getQueryData<DirListing>(queryKeys.ls(sid, parentColPath));
        const filters =
          dirPath !== "/"
            ? clearBlockingFilter(cur.filters, parentCol, cur.prefs, dirPath)
            : cur.filters;
        const hasResultFocus =
          sameRoot &&
          !preset &&
          cur.focusedPath !== null &&
          cur.focusedPath !== dirPath &&
          isPathWithinRoot(cur.focusedPath, dirPath);
        const defaultFocused = dirPath === "/" ? null : dirPath;
        const kind = preset?.kind ?? (sameRoot ? cur.search!.kind : "filter");
        const search: SearchSession = {
          rootPath: dirPath,
          branchRoot: hasResultFocus ? (cur.search?.branchRoot ?? null) : null,
          query: preset?.query ?? (sameRoot ? cur.search!.query : ""),
          kind,
          regex:
            kind === "filter" && Boolean(preset ? preset.regex : sameRoot && cur.search!.regex),
          ignored: sameRoot ? cur.search!.ignored : false,
        };
        const push = !sameRoot || Boolean(preset);
        setSearchFocusSeq((s) => s + 1);
        commit(
          (c) => ({
            ...c,
            openDir: hasResultFocus && search.branchRoot ? c.openDir : parentColPath,
            filters,
            search,
            ...(hasResultFocus
              ? {}
              : { focusedPath: defaultFocused, selection: resetSelection(defaultFocused) }),
            inspectPath: null,
          }),
          push ? "push" : "none",
          push,
        );
        return;
      }

      void loadChain(sid, parentColPath, { clearFilter: false, replaceUrl: true }).then((ok) => {
        if (
          ok &&
          serverIdRef.current === sid &&
          deriveColumnLayout(locRef.current).dirPaths.includes(parentColPath)
        ) {
          openSearch(dirPath, preset);
        }
      });
    };

    const applyMutation = async (
      { dirs, selectPath, removedPaths, entries }: MutationResult,
      targetServerId = serverIdRef.current,
    ) => {
      if (removedPaths?.length) {
        clipbox.actions.reconcileServerMutation(targetServerId, { selectPath, removedPaths });
        evictCachedSubtree(queryClient, targetServerId, removedPaths);
      }
      const uniqueDirs = [...new Set(dirs)];
      if (entries?.length) {
        for (const d of uniqueDirs) {
          upsertCachedDirEntries(queryClient, targetServerId, d, entries, removedPaths);
        }
      }
      invalidateSearchUnder(queryClient, targetServerId, uniqueDirs, removedPaths);

      if (session.getSessionSignal().aborted || serverIdRef.current !== targetServerId) {
        for (const d of uniqueDirs) {
          queryClient.removeQueries({ queryKey: queryKeys.ls(targetServerId, d), exact: true });
        }
        return;
      }

      navSeqRef.current += 1;
      setResolvingChain(false);
      const cur = locRef.current;
      const curLayout = deriveColumnLayout(cur);
      const isRemoved = (p: string | null | undefined) =>
        Boolean(p && removedPaths?.some((rp) => isPathWithinRoot(p, rp)));

      if (cur.search) {
        const searchRoot = cur.search.rootPath;
        if (isRemoved(searchRoot)) {
          await loadChain(targetServerId, selectPath ?? parentDir(searchRoot), {
            replaceUrl: true,
            revealSelected: Boolean(selectPath),
          });
          return;
        }
        await Promise.all(
          uniqueDirs.filter((d) => curLayout.dirPaths.includes(d)).map(refreshWatchedDir),
        );
        const selectInSearch = Boolean(selectPath && isPathWithinRoot(selectPath, searchRoot));
        if (selectInSearch && !resolveCachedEntry(queryClient, targetServerId, selectPath!)) {
          await fetchFresh(queryClient, statQuery(targetServerId, selectPath!)).catch(() => {});
        }
        if (
          serverIdRef.current === targetServerId &&
          locRef.current.search?.rootPath === searchRoot
        ) {
          commit((c) => {
            if (!c.search) return c;
            const nextFocus = selectInSearch
              ? selectPath!
              : c.focusedPath && !isRemoved(c.focusedPath)
                ? c.focusedPath
                : searchRootFallback(c.search);
            const branchGone = isRemoved(c.search.branchRoot);
            return {
              ...c,
              openDir: branchGone ? searchPrefixDir(searchRoot) : c.openDir,
              focusedPath: nextFocus,
              selection: selectInSearch
                ? resetSelection(selectPath!)
                : nextFocus && c.selection.selectedPaths.includes(nextFocus)
                  ? c.selection
                  : resetSelection(nextFocus),
              inspectPath: isRemoved(c.inspectPath) ? null : c.inspectPath,
              search: branchGone ? { ...c.search, branchRoot: null } : c.search,
            };
          }, "replace");
        }
        return;
      }

      if (selectPath) {
        const parentPath = parentDir(selectPath);
        const parentCol = queryClient.getQueryData<DirListing>(
          queryKeys.ls(targetServerId, parentPath),
        );
        const selectedEntry =
          entries?.find((e) => e.path === selectPath) ??
          resolveCachedEntry(queryClient, targetServerId, selectPath);
        if (parentCol && selectedEntry && curLayout.dirPaths.includes(parentPath)) {
          commit(
            (c) => ({
              ...c,
              openDir: isDirEntry(selectedEntry) ? selectedEntry.path : parentPath,
              focusedPath: selectedEntry.path,
              selection: resetSelection(selectedEntry.path),
              inspectPath: null,
              filters: clearBlockingFilter(c.filters, parentCol, c.prefs, selectedEntry.path),
            }),
            "replace",
          );
          if (uniqueDirs.includes(parentPath)) await refreshWatchedDir(parentPath);
          return;
        }
        await loadChain(targetServerId, selectPath, { replaceUrl: true, revealSelected: true });
        return;
      }

      const hit = removedPaths?.find((p) => isPathWithinRoot(curLayout.activePath, p));
      if (hit) {
        const retreatDir = parentDir(hit);
        await (curLayout.dirPaths.includes(retreatDir)
          ? refreshWatchedDir(retreatDir)
          : loadChain(targetServerId, retreatDir, { replaceUrl: true }));
        return;
      }
      await Promise.all(uniqueDirs.map(refreshWatchedDir));
    };

    const refreshAll = () => {
      const sid = serverIdRef.current;
      const cur = locRef.current;
      const active = deriveColumnLayout(cur).activePath;
      queryClient.removeQueries({
        type: "inactive",
        predicate: ({ queryKey: [prefix, id, kind] }) =>
          prefix === "s" &&
          id === sid &&
          (kind === "ls" || kind === "stat" || kind === "text" || kind === "search"),
      });
      void queryClient.invalidateQueries({
        predicate: ({ queryKey: [prefix, id, kind] }) =>
          prefix === "s" && id === sid && kind === "ls",
        refetchType: "none",
      });
      void queryClient.invalidateQueries({
        predicate: ({ queryKey: [prefix, id, kind] }) =>
          prefix === "s" && id === sid && (kind === "stat" || kind === "text" || kind === "search"),
      });
      if (active) {
        void loadChain(sid, active, { replaceUrl: true, search: toUrlSearch(cur.search, active) });
      }
    };

    const toggleSelectPathInColumn = (colPath: string, entryPath: string) => {
      const cur = locRef.current;
      const col = columnsRef.current.find((c) => c.path === colPath);
      if (!col) return;
      const selection = toggleSelectionPath(
        cur.selection,
        entryPath,
        getColumnVisibleEntries(col, cur.filters, cur.prefs).map((e) => e.path),
      );
      if (selection !== cur.selection) commit((c) => ({ ...c, selection }));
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
      ) => {
        toastMessage: string;
        selectPath?: string;
        removedPaths?: string[];
        entries?: FsEntry[];
      };
      extraFailureDirs?: (targetPaths: string[]) => string[];
    }) => {
      if (entries.length === 0) return;
      const sid = serverIdRef.current;
      const signal = session.getSessionSignal();
      const targetPaths = entries.map((e) => e.path);
      const dirs = entries.map((e) => parentDir(e.path));

      const res = await runActivityRef.current({
        summary,
        errorLabel,
        run: ({ signal: actSignal }) =>
          postJson<T>(apiUrl(endpoint, sid), { paths: targetPaths }, actSignal),
      });
      if (res.ok) {
        const outcome = onSuccess(res.value, targetPaths);
        toast(outcome.toastMessage);
        await applyMutation({ dirs, ...outcome }, sid);
      } else if (!signal.aborted && serverIdRef.current === sid) {
        await applyMutation({ dirs: [...dirs, ...(extraFailureDirs?.(targetPaths) ?? [])] }, sid);
      }
    };

    const getActiveColPath = () =>
      columnsRef.current[resolveActiveColIdx(columnsRef.current, locRef.current.focusedPath)]?.path;

    const updatePrefs = (patch: Partial<ListQuery>) => {
      const res = reduceApplyPrefs(locRef.current, columnsRef.current, {
        ...locRef.current.prefs,
        ...patch,
      });
      if (res) commit(res.location, res.history);
    };

    const setColFilter = (colPath: string | undefined, value: string, retarget: boolean) => {
      if (colPath) {
        applyTransition(
          reduceUpdateFilter(locRef.current, columnsRef.current, colPath, value, retarget),
        );
      }
    };

    const updateSearch = (
      patch: SearchSessionPatch,
      opts?: { replaceUrl?: boolean; clearSelection?: boolean },
    ) => {
      const cur = locRef.current;
      if (!cur.search) return;
      const kind = patch.kind ?? cur.search.kind;
      const search: SearchSession = {
        ...cur.search,
        ...patch,
        branchRoot: opts?.clearSelection ? null : (patch.branchRoot ?? cur.search.branchRoot),
        kind,
        regex: kind === "ai" ? false : (patch.regex ?? cur.search.regex),
      };
      const history: HistoryMode = opts?.replaceUrl === false ? "push" : "replace";
      if (!opts?.clearSelection) return commit({ ...cur, search }, history);
      const focusedPath = searchRootFallback(search);
      commit(
        {
          ...cur,
          openDir: searchPrefixDir(search.rootPath),
          focusedPath,
          selection: resetSelection(focusedPath),
          inspectPath: null,
          search,
        },
        history,
      );
    };

    return {
      loadChain,
      refreshWatchedDir,
      refreshAll,
      navActions: {
        setInspectFolder,
        openFolderInfo: async (dirPath: string) => {
          if (locRef.current.inspectPath === dirPath) return setInspectFolder(null);
          const sid = serverIdRef.current;
          const seq = ++inspectSeqRef.current;
          try {
            const entry = await fetchFresh(queryClient, statQuery(sid, dirPath));
            if (seq === inspectSeqRef.current && serverIdRef.current === sid) {
              setInspectFolder(entry);
            }
          } catch (err) {
            if (seq === inspectSeqRef.current && !isQueryCancelled(err)) {
              toast.error(err instanceof Error ? err.message : "Failed to load folder info");
            }
          }
        },
        setShowHidden: (u: SetStateAction<boolean>) =>
          updatePrefs({
            showHidden: typeof u === "function" ? u(locRef.current.prefs.showHidden) : u,
          }),
        setSortBy: (sortBy: SortBy) => updatePrefs({ sortBy }),
        setSortDir: (sortDir: SortDir) => updatePrefs({ sortDir }),
        getActiveFilter: () => getColumnFilter(locRef.current.filters, getActiveColPath() ?? ""),
        setFilter: (u: SetStateAction<string>) => {
          const colPath = getActiveColPath();
          if (!colPath) return;
          const curVal = getColumnFilter(locRef.current.filters, colPath);
          setColFilter(colPath, typeof u === "function" ? u(curVal) : u, true);
        },
        setColumnFilter: (colPath: string, value: string) => setColFilter(colPath, value, false),
        clearFilter: (targetColPath?: string) =>
          setColFilter(targetColPath ?? getActiveColPath(), "", true),
        openEntry: async (entry: FsEntry, columnIndex: number, mode: SelectMode = "single") => {
          const cur = locRef.current;
          const cols = columnsRef.current;
          const col = cols[columnIndex];
          const paths = col
            ? getColumnVisibleEntries(col, cur.filters, cur.prefs).map((e) => e.path)
            : [];
          const multi = (mode === "toggle" || mode === "range") && paths.length > 0;
          const selection =
            mode === "toggle" && paths.length > 0
              ? toggleSelectionPath(cur.selection, entry.path, paths)
              : mode === "range" && paths.length > 0
                ? rangeSelectToPath(
                    cur.selection,
                    entry.path,
                    paths,
                    cur.focusedPath && parentDir(cur.focusedPath) === col?.path
                      ? cur.focusedPath
                      : null,
                  )
                : resetSelection(entry.path);
          applyTransition(
            reduceFocusEntry(cur, cols, entry, columnIndex, {
              replaceUrl: multi,
              colPath: col?.path,
              selection,
            }),
          );
        },
        moveFocus: (
          direction: "up" | "down" | "left" | "right" | "first" | "last",
          expand = false,
          step = 1,
        ): string | null => {
          const cur = locRef.current;
          const cols = columnsRef.current;
          const colIdx = resolveActiveColIdx(cols, cur.focusedPath);
          const col = colIdx >= 0 ? cols[colIdx] : undefined;
          if (!col) return null;

          let res: (LocationTransition & { nextPath: string | null }) | null = null;
          if (
            direction === "up" ||
            direction === "down" ||
            direction === "first" ||
            direction === "last"
          ) {
            const entries = getColumnVisibleEntries(col, cur.filters, cur.prefs);
            if (entries.length === 0) return null;
            const rowIdx = cur.focusedPath
              ? entries.findIndex((e) => e.path === cur.focusedPath)
              : -1;
            const last = entries.length - 1;
            const nextIdx =
              direction === "first"
                ? 0
                : direction === "last"
                  ? last
                  : rowIdx === -1
                    ? 0
                    : Math.min(Math.max(rowIdx + (direction === "down" ? step : -step), 0), last);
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
              if (selection !== cur.selection) commit({ ...cur, selection });
              return null;
            }
            res = {
              nextPath: target.path,
              ...reduceFocusEntry(cur, cols, target, colIdx, { colPath: col.path, selection }),
            };
          } else {
            const curLayout = deriveColumnLayout(cur);
            if (
              direction === "left" &&
              cur.search?.branchRoot &&
              curLayout.searchPrefixEnd >= 0 &&
              colIdx === curLayout.searchPrefixEnd + 1
            ) {
              const branchPath = cur.search.branchRoot;
              res = {
                nextPath: branchPath,
                location: finalizeLocation({
                  ...cur,
                  openDir: branchPath,
                  focusedPath: branchPath,
                  selection: resetSelection(branchPath),
                  inspectPath: null,
                }),
                history: "push",
              };
            } else {
              res =
                direction === "right"
                  ? reduceStepIntoColumn(cur, cols, colIdx + 1)
                  : reduceStepIntoColumn(cur, cols, colIdx - 1, col.path);
            }
          }

          if (!res) return null;
          applyTransition({
            ...res,
            entry: res.nextPath
              ? resolveCachedEntry(queryClient, serverIdRef.current, res.nextPath)
              : null,
          });
          return res.nextPath;
        },
        stepIntoSearchFolder: (): string | null => {
          const { searchPrefixEnd } = deriveColumnLayout(locRef.current);
          const res =
            searchPrefixEnd >= 0
              ? reduceStepIntoColumn(locRef.current, columnsRef.current, searchPrefixEnd + 1)
              : null;
          if (!res) return null;
          applyTransition(res);
          return res.nextPath;
        },
        toggleSelectPathInColumn,
        toggleFocusedSelection: () => {
          const colPath = getActiveColPath();
          if (colPath && locRef.current.focusedPath) {
            toggleSelectPathInColumn(colPath, locRef.current.focusedPath);
          }
        },
        resetSelectionToFocused: () => {
          const { focusedPath, selection } = locRef.current;
          const sel = selection.selectedPaths;
          if (focusedPath ? sel.length !== 1 || sel[0] !== focusedPath : sel.length > 0) {
            commit((c) => ({ ...c, selection: resetSelection(c.focusedPath) }));
          }
        },
        setSelection: (paths: string[], colPath?: string) => {
          const cur = locRef.current;
          const col = colPath ? columnsRef.current.find((c) => c.path === colPath) : undefined;
          const valid = col
            ? paths.filter((p) =>
                getColumnVisibleEntries(col, cur.filters, cur.prefs).some((e) => e.path === p),
              )
            : paths;
          commit((c) => ({
            ...c,
            selection:
              valid.length > 0
                ? { selectedPaths: valid, anchorPath: valid[0]!, shiftBasePaths: null }
                : resetSelection(null),
          }));
        },
        selectAll: (colPath?: string) => {
          const cur = locRef.current;
          const cols = columnsRef.current;
          const sEntries = searchEntriesRef.current;
          let paths: string[] = [];
          if (!colPath && cur.search && sEntries.length > 0) {
            paths = sEntries.map((e) => e.path);
          } else {
            const col = colPath
              ? cols.find((c) => c.path === colPath)
              : cols[resolveActiveColIdx(cols, cur.focusedPath)];
            if (!col || col.error || getColumnFilter(cur.filters, col.path).length > 0) return;
            paths = getColumnVisibleEntries(col, cur.filters, cur.prefs).map((e) => e.path);
          }
          if (paths.length === 0) return;
          const selection = selectAllPaths(cur.selection, paths, cur.focusedPath);
          if (selection !== cur.selection) commit({ ...cur, selection });
        },
        navigateTo: (
          targetPath: string,
          opts?: { replace?: boolean; preserveSearch?: boolean },
        ) => {
          const cur = locRef.current;
          return loadChain(serverIdRef.current, targetPath, {
            clearFilter: true,
            replaceUrl: opts?.replace,
            ...(opts?.preserveSearch &&
              cur.search && { search: toUrlSearch(cur.search, targetPath) }),
          });
        },
        refreshAll,
        refreshWatchedDir,
        updateEntry: (updated: FsEntry, targetServerId = serverIdRef.current) =>
          patchCachedEntry(queryClient, targetServerId, updated),
        applyMutation,
        openSearch,
        updateSearch,
        closeSearch: () => {
          const cur = locRef.current;
          const rootPath = cur.search?.rootPath;
          if (!rootPath) return;
          const parentPath = parentDir(rootPath);
          const parentIdx =
            rootPath === "/" ? -1 : columnsRef.current.findIndex((c) => c.path === parentPath);
          const rootEntry =
            rootPath === "/"
              ? null
              : resolveCachedEntry(queryClient, serverIdRef.current, rootPath);
          if (parentIdx >= 0 && rootEntry && isDirEntry(rootEntry)) {
            return applyTransition(
              reduceFocusEntry(cur, columnsRef.current, rootEntry, parentIdx, {
                colPath: parentPath,
                selection: resetSelection(rootPath),
                preserveSearch: false,
              }),
            );
          }
          commit(
            (c) => ({
              ...c,
              openDir: searchPrefixDir(rootPath),
              search: null,
              focusedPath: null,
              selection: resetSelection(null),
              inspectPath: null,
            }),
            "push",
            true,
          );
        },
        selectSearchEntry: (entry: FsEntry, mode: SelectMode = "single") => {
          const cur = locRef.current;
          if (!cur.search) return;
          const { searchPrefixEnd } = deriveColumnLayout(cur);
          if (searchPrefixEnd < 0) return;
          const paths = searchEntriesRef.current.map((e) => e.path);
          const selection =
            mode === "toggle" && paths.includes(entry.path)
              ? toggleSelectionPath(cur.selection, entry.path, paths)
              : mode === "range" && paths.includes(entry.path)
                ? rangeSelectToPath(cur.selection, entry.path, paths, cur.focusedPath)
                : resetSelection(entry.path);
          applyTransition(
            reduceFocusEntry(cur, columnsRef.current, entry, searchPrefixEnd, {
              replaceUrl: mode !== "single",
              selection,
              preserveSearch: true,
            }),
          );
        },
        clearSearchSelection: () => updateSearch({}, { clearSelection: true }),
      },
      fileOps: {
        uploadFiles: async (dirPath: string, files: FileList | File[]) => {
          const list = Array.from(files);
          if (list.length === 0) return;
          const sid = serverIdRef.current;
          const form = new FormData();
          form.set("dir", dirPath);
          for (const file of list) form.append("files", file);

          const res = await runActivityRef.current({
            summary: `Uploading ${itemCountLabel(list.length, list[0]!.name, "files")}`,
            errorLabel: "Upload failed",
            run: ({ signal, setProgress }) =>
              uploadWithProgress<{ uploaded: FsEntry[] }>(apiUrl("/api/upload", sid), form, {
                signal,
                onProgress: setProgress,
              }),
          });
          if (res.ok) {
            toast(
              `Uploaded ${itemCountLabel(res.value.uploaded.length, res.value.uploaded[0]?.name ?? list[0]!.name, "files")}`,
            );
          }
          await applyMutation(
            { dirs: [dirPath], entries: res.ok ? res.value.uploaded : undefined },
            sid,
          );
        },
        duplicateEntries: (entries: FsEntry[]) =>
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
                entries.length === 1 && locRef.current.focusedPath === entries[0]!.path
                  ? val.entries[0]?.path
                  : undefined,
              entries: val.entries,
            }),
          }),
        deleteEntries: (entries: FsEntry[]) =>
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
              columnsRef.current
                .map((c) => c.path)
                .filter((p) => targetPaths.some((t) => isPathWithinRoot(p, t))),
          }),
        compressEntries: (entries: FsEntry[]) =>
          runEntryOp<FsEntry>({
            entries,
            summary: `Compressing ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
            errorLabel: "Compress failed",
            endpoint: "/api/compress",
            onSuccess: (val) => ({ toastMessage: `Compressed to ${val.name}`, entries: [val] }),
          }),
        unzipEntries: (entries: FsEntry[]) =>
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
              entries: val.entries,
            }),
          }),
        downloadArchive: async (paths: string[]) => {
          const uniquePaths = [...new Set(paths)].filter((p) => p && p !== "/");
          if (uniquePaths.length === 0) return;
          const sid = serverIdRef.current;
          const base = entryNameFromPath(
            uniquePaths.length === 1 ? uniquePaths[0]! : parentDir(uniquePaths[0]!),
          );
          const res = await runActivityRef.current({
            summary: `Preparing ${base && base !== "/" ? base : "archive"}.zip`,
            errorLabel: "Failed to prepare archive",
            run: async ({ signal }) => {
              const prepared = await postJson<PreparedArchiveResponse>(
                apiUrl("/api/archive/prepare", sid),
                { paths: uniquePaths },
                signal,
              );
              if (signal.aborted) throw new DOMException("Aborted", "AbortError");
              return prepared;
            },
          });
          if (res.ok) triggerDownload(archiveDownloadUrl(res.value.id, sid), res.value.filename);
        },
      },
    };
  });

  handlersRef.current = {
    loadChain: bundle.loadChain,
    refreshWatchedDir: bundle.refreshWatchedDir,
    refreshAll: bundle.refreshAll,
    refreshClipbox: clipbox.actions.refreshClipbox,
  };

  const searchPanel = useSearchSession({
    queryClient,
    serverId,
    search: location.search,
    showHidden: location.prefs.showHidden,
    aiConfigured: session.aiConfigured,
    searchReset,
    onUpdateSearch: bundle.navActions.updateSearch,
  });
  const searchEntries = searchPanel.displayedEntries;
  searchEntriesRef.current = searchEntries;

  const entryFromLoadedLists = useMemo(
    () =>
      findInColumns(columns, location.focusedPath) ??
      (location.focusedPath
        ? (searchEntries.find((e) => e.path === location.focusedPath) ?? null)
        : null),
    [columns, location.focusedPath, searchEntries],
  );
  const focusedStatRes = useQuery(
    {
      ...statQuery(serverId, location.focusedPath ?? "/"),
      enabled: Boolean(location.focusedPath && !entryFromLoadedLists),
      staleTime: Infinity,
    },
    queryClient,
  );
  const focused = location.focusedPath
    ? (entryFromLoadedLists ??
      focusedStatRes.data ??
      resolveCachedEntry(queryClient, serverId, location.focusedPath))
    : null;

  const inspectFromCols = useMemo(
    () => findInColumns(columns, location.inspectPath),
    [columns, location.inspectPath],
  );
  const inspectStatRes = useQuery(
    {
      ...statQuery(serverId, location.inspectPath ?? "/"),
      enabled: Boolean(location.inspectPath && !inspectFromCols),
      staleTime: Infinity,
    },
    queryClient,
  );
  const inspectFolder = location.inspectPath
    ? (inspectFromCols ??
      inspectStatRes.data ??
      resolveCachedEntry(queryClient, serverId, location.inspectPath))
    : null;

  const { prefs, selection, filters, search } = location;
  const selectedPaths = selection.selectedPaths;
  const searchRootPath = search?.rootPath ?? null;
  const { searchPrefixEnd, searchNextColumnPath, activePath } = layout;

  const visibleEntriesByCol = useMemo(
    () => columns.map((col) => getColumnVisibleEntries(col, filters, prefs)),
    [columns, filters, prefs],
  );

  const activeContext = useMemo(() => {
    const colIdx = resolveActiveColIdx(columns, focused?.path ?? null);
    if (colIdx < 0) return { colIdx: -1, rowIdx: -1, entries: [] as FsEntry[] };
    const entries = visibleEntriesByCol[colIdx] ?? [];
    const rowIdx = focused ? entries.findIndex((e) => e.path === focused.path) : -1;
    return { colIdx, rowIdx, entries };
  }, [columns, focused, visibleEntriesByCol]);

  const activeFilter = getColumnFilter(filters, columns[activeContext.colIdx]?.path ?? "");

  const batchSelectedEntries = useMemo(() => {
    if (selectedPaths.length === 0) return [];
    const inSuffixCol =
      searchPrefixEnd >= 0 &&
      activeContext.colIdx > searchPrefixEnd &&
      focused?.path !== searchNextColumnPath;
    if (searchRootPath && !inSuffixCol && searchEntries.length > 0) {
      const byPath = new Map(searchEntries.map((e) => [e.path, e]));
      const hits = selectedPaths
        .map((p) => byPath.get(p))
        .filter((e): e is FsEntry => e !== undefined);
      if (hits.length === selectedPaths.length) return hits;
    }
    if (selectedPaths.length === 1 && focused && selectedPaths[0] === focused.path) {
      const activeCol = columns[activeContext.colIdx];
      return activeCol && parentDir(focused.path) === activeCol.path
        ? (visibleEntriesByCol[activeContext.colIdx] ?? []).some((e) => e.path === focused.path)
          ? [focused]
          : []
        : [focused];
    }
    const colIdx = columns.findIndex((c) => c.path === parentDir(selectedPaths[0]!));
    if (colIdx === -1) return [];
    const set = new Set(selectedPaths);
    return (visibleEntriesByCol[colIdx] ?? []).filter((e) => set.has(e.path));
  }, [
    activeContext.colIdx,
    columns,
    focused,
    searchEntries,
    searchNextColumnPath,
    searchPrefixEnd,
    searchRootPath,
    selectedPaths,
    visibleEntriesByCol,
  ]);

  const favoritePaths = useMemo(
    () => new Set(session.favorites.map((f) => f.path)),
    [session.favorites],
  );

  return {
    queryClient,
    session: {
      serverId,
      servers: session.servers,
      serversLoading: session.serversLoading,
      configError: session.configError,
      activeServer: session.activeServer,
      wsConnected: session.wsConnected,
      actions: session.actions,
    },
    nav: {
      prefs,
      columns,
      visibleEntriesByCol,
      activeContext,
      batchSelectedEntries,
      activePath,
      focused,
      selection,
      selectedPaths,
      inspectFolder,
      filters,
      filter: activeFilter,
      loading: resolvingChain || colResults.some((r) => r.isPending),
      search,
      searchRootPath,
      searchPrefixEnd,
      searchNextColumnPath,
      searchPanel,
      searchEntries,
      searchFocusSeq,
      actions: bundle.navActions,
    },
    favorites: {
      items: session.favorites,
      loading: session.favoritesLoading,
      error: session.favoritesError,
      paths: favoritePaths,
      actions: session.favoriteActions,
    },
    searches: {
      items: session.searches,
      aiConfigured: session.aiConfigured,
      aiModel: session.aiModel,
      actions: session.searchActions,
    },
    clipbox,
    fileOps: bundle.fileOps,
  };
}
