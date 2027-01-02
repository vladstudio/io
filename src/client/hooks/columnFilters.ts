import {
  filterEntries,
  parentDir,
  sortEntries,
  type DirListing,
  type FsEntry,
} from "../../shared/types";
import type { ListQuery } from "../store";

export type ColumnFilters = Record<string, string>;

const visibleCache = new WeakMap<
  DirListing,
  {
    rawEntries: FsEntry[];
    query: string;
    showHidden: boolean;
    sortBy: ListQuery["sortBy"];
    sortDir: ListQuery["sortDir"];
    shouldSort: boolean;
    visible: FsEntry[];
  }
>();

export function resolveActiveColIdx(
  columns: readonly DirListing[],
  focusedPath: string | null,
): number {
  if (columns.length === 0) return -1;
  if (focusedPath) {
    for (let i = columns.length - 1; i >= 0; i -= 1) {
      if (columns[i]!.entries.some((e) => e.path === focusedPath)) {
        return i;
      }
    }
  }
  return columns.length - 1;
}

export function getSearchPrefixEnd(
  columns: readonly (string | Pick<DirListing, "path">)[],
  searchRootPath: string | null,
): number {
  if (!searchRootPath) return -1;
  const target = searchRootPath === "/" ? "/" : parentDir(searchRootPath);
  return columns.findIndex((c) => (typeof c === "string" ? c : c.path) === target);
}

export function getColumnFilter(filters: ColumnFilters, colPath: string): string {
  return Object.hasOwn(filters, colPath) ? (filters[colPath] ?? "") : "";
}

export function setColumnFilter(
  filters: ColumnFilters,
  colPath: string,
  value: string,
): ColumnFilters {
  const prev = getColumnFilter(filters, colPath);
  if (prev === value) return filters;
  if (!value) {
    if (!Object.hasOwn(filters, colPath)) return filters;
    const next = { ...filters };
    delete next[colPath];
    return next;
  }
  return { ...filters, [colPath]: value };
}

export function pruneFiltersToColumns(
  filters: ColumnFilters,
  columns: readonly (string | Pick<DirListing, "path">)[],
): ColumnFilters {
  const keys = Object.keys(filters);
  if (keys.length === 0) return filters;
  const openPaths = new Set(columns.map((c) => (typeof c === "string" ? c : c.path)));
  let changed = false;
  const next: ColumnFilters = {};
  for (const key of keys) {
    const val = filters[key];
    if (val && openPaths.has(key)) {
      next[key] = val;
    } else {
      changed = true;
    }
  }
  return changed ? next : filters;
}

export function getColumnVisibleEntries(
  column: DirListing,
  filters: ColumnFilters,
  prefs?: ListQuery,
): FsEntry[] {
  const query = getColumnFilter(filters, column.path);
  const showHidden = prefs?.showHidden ?? true;
  const sortBy = prefs?.sortBy ?? "name";
  const sortDir = prefs?.sortDir ?? "asc";
  const shouldSort = Boolean(prefs);

  if (!query && showHidden && !shouldSort) return column.entries;

  const cached = visibleCache.get(column);
  if (
    cached &&
    cached.rawEntries === column.entries &&
    cached.query === query &&
    cached.showHidden === showHidden &&
    cached.sortBy === sortBy &&
    cached.sortDir === sortDir &&
    cached.shouldSort === shouldSort
  ) {
    return cached.visible;
  }

  let visible = showHidden ? column.entries : column.entries.filter((e) => !e.isHidden);
  if (query) visible = filterEntries(visible, query);
  if (shouldSort) visible = sortEntries(visible, sortBy, sortDir);

  visibleCache.set(column, {
    rawEntries: column.entries,
    query,
    showHidden,
    sortBy,
    sortDir,
    shouldSort,
    visible,
  });
  return visible;
}
