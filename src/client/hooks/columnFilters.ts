import { filterEntries, type DirListing, type FsEntry } from "../../shared/types";

export type ColumnFilters = Record<string, string>;

const visibleCache = new WeakMap<
  DirListing,
  { rawEntries: FsEntry[]; query: string; visible: FsEntry[] }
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
  columns: readonly Pick<DirListing, "path">[],
): ColumnFilters {
  const keys = Object.keys(filters);
  if (keys.length === 0) return filters;
  const openPaths = new Set(columns.map((c) => c.path));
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

export function getColumnVisibleEntries(column: DirListing, filters: ColumnFilters): FsEntry[] {
  const query = getColumnFilter(filters, column.path);
  if (!query) return column.entries;
  const cached = visibleCache.get(column);
  if (cached && cached.rawEntries === column.entries && cached.query === query) {
    return cached.visible;
  }
  const visible = filterEntries(column.entries, query);
  visibleCache.set(column, { rawEntries: column.entries, query, visible });
  return visible;
}

type LoadFilterResolution =
  | { filters: ColumnFilters; truncated?: undefined }
  | {
      filters: ColumnFilters;
      truncated: {
        columns: DirListing[];
        colIdx: number;
        colPath: string;
        fallback: FsEntry | null;
      };
    };

export function reconcileFiltersOnLoad({
  filters,
  columns,
  selected,
  prevFocusedNull,
  prevActivePath,
  clearFilter,
  revealSelected,
}: {
  filters: ColumnFilters;
  columns: DirListing[];
  selected: FsEntry | null;
  prevFocusedNull: boolean;
  prevActivePath: string;
  clearFilter?: boolean;
  revealSelected?: boolean;
}): LoadFilterResolution {
  if (clearFilter) return { filters: {} };

  let nextFilters = pruneFiltersToColumns(filters, columns);

  if (revealSelected && selected) {
    const selColIdx = resolveActiveColIdx(columns, selected.path);
    const selCol = selColIdx >= 0 ? columns[selColIdx] : undefined;
    if (selCol && getColumnFilter(nextFilters, selCol.path)) {
      const visible = getColumnVisibleEntries(selCol, nextFilters);
      if (!visible.some((e) => e.path === selected.path)) {
        nextFilters = setColumnFilter(nextFilters, selCol.path, "");
      }
    }
    return { filters: nextFilters };
  }

  if (Object.keys(nextFilters).length === 0) {
    return { filters: nextFilters };
  }

  const lastIdx = columns.length - 1;
  const lastCol = lastIdx >= 0 ? columns[lastIdx] : undefined;
  const wasFocusedNullInLastCol =
    prevFocusedNull &&
    Boolean(lastCol) &&
    prevActivePath === lastCol!.path &&
    Boolean(getColumnFilter(nextFilters, lastCol!.path));

  const selColIdx = wasFocusedNullInLastCol
    ? lastIdx
    : resolveActiveColIdx(columns, selected?.path ?? null);

  for (let i = 0; i <= selColIdx && i < columns.length; i += 1) {
    const col = columns[i]!;
    if (!getColumnFilter(nextFilters, col.path)) continue;
    const visible = getColumnVisibleEntries(col, nextFilters);
    const isTargetCol = i === selColIdx;
    const broken = isTargetCol
      ? wasFocusedNullInLastCol
        ? visible.length > 0
        : !selected || !visible.some((e) => e.path === selected.path)
      : !visible.some((e) => e.path === columns[i + 1]!.path);

    if (broken) {
      const truncatedCols = columns.slice(0, i + 1);
      return {
        filters: pruneFiltersToColumns(nextFilters, truncatedCols),
        truncated: {
          columns: truncatedCols,
          colIdx: i,
          colPath: col.path,
          fallback: visible[0] ?? null,
        },
      };
    }
  }

  return { filters: nextFilters };
}
