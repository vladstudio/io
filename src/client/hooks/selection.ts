import { parentDir } from "../../shared/types";

export interface SelectionState {
  selectedPaths: string[];
  anchorPath: string | null;
  shiftBasePaths: string[] | null;
}

const EMPTY_SELECTION: SelectionState = {
  selectedPaths: [],
  anchorPath: null,
  shiftBasePaths: null,
};

export function resetSelection(focusedPath: string | null): SelectionState {
  return focusedPath
    ? { selectedPaths: [focusedPath], anchorPath: focusedPath, shiftBasePaths: null }
    : EMPTY_SELECTION;
}

export function stepFocusSelection(
  state: SelectionState,
  prevFocusedPath: string | null,
  nextFocusedPath: string,
): SelectionState {
  if (
    prevFocusedPath !== null &&
    state.selectedPaths.length === 1 &&
    state.selectedPaths[0] === prevFocusedPath
  ) {
    return resetSelection(nextFocusedPath);
  }
  return state.shiftBasePaths === null ? state : { ...state, shiftBasePaths: null };
}

function sliceRange(visiblePaths: string[], fromPath: string, toPath: string): string[] {
  const idxA = visiblePaths.indexOf(fromPath);
  const idxB = visiblePaths.indexOf(toPath);
  if (idxA === -1 || idxB === -1) return idxB !== -1 ? [toPath] : [];
  const [lo, hi] = idxA <= idxB ? [idxA, idxB] : [idxB, idxA];
  return visiblePaths.slice(lo, hi + 1);
}

export function toggleSelectionPath(
  state: SelectionState,
  path: string,
  visiblePaths: string[],
): SelectionState {
  const colSet = new Set(visiblePaths);
  if (!colSet.has(path)) return state;
  const inCol = state.selectedPaths.filter((p) => colSet.has(p));
  const exists = inCol.includes(path);
  return {
    selectedPaths: exists ? inCol.filter((p) => p !== path) : [...inCol, path],
    anchorPath: exists ? (state.anchorPath === path ? null : state.anchorPath) : path,
    shiftBasePaths: null,
  };
}

export function rangeSelectToPath(
  state: SelectionState,
  targetPath: string,
  visiblePaths: string[],
  fallbackAnchorPath?: string | null,
): SelectionState {
  const colSet = new Set(visiblePaths);
  const anchor =
    state.anchorPath && colSet.has(state.anchorPath)
      ? state.anchorPath
      : fallbackAnchorPath && colSet.has(fallbackAnchorPath)
        ? fallbackAnchorPath
        : targetPath;
  return {
    selectedPaths: sliceRange(visiblePaths, anchor, targetPath),
    anchorPath: anchor,
    shiftBasePaths: null,
  };
}

export function expandShiftSelection(
  state: SelectionState,
  prevFocusedPath: string | null,
  nextFocusedPath: string,
  visiblePaths: string[],
): SelectionState {
  const colSet = new Set(visiblePaths);
  const hasActiveShift =
    state.shiftBasePaths !== null && state.anchorPath !== null && colSet.has(state.anchorPath);

  const shiftBasePaths = (hasActiveShift ? state.shiftBasePaths! : state.selectedPaths).filter(
    (p) => colSet.has(p),
  );
  const anchorPath = hasActiveShift
    ? state.anchorPath!
    : prevFocusedPath && colSet.has(prevFocusedPath)
      ? prevFocusedPath
      : nextFocusedPath;

  const combined = new Set(shiftBasePaths);
  for (const p of sliceRange(visiblePaths, anchorPath, nextFocusedPath)) {
    combined.add(p);
  }

  return {
    selectedPaths: visiblePaths.filter((p) => combined.has(p)),
    anchorPath,
    shiftBasePaths,
  };
}

export function selectAllPaths(
  state: SelectionState,
  visiblePaths: string[],
  focusedPath: string | null,
): SelectionState {
  if (visiblePaths.length === 0) return state;
  if (
    state.shiftBasePaths === null &&
    state.selectedPaths.length === visiblePaths.length &&
    state.selectedPaths.every((p, i) => p === visiblePaths[i])
  ) {
    return state;
  }
  const visibleSet = new Set(visiblePaths);
  const anchorPath =
    focusedPath && visibleSet.has(focusedPath)
      ? focusedPath
      : state.anchorPath && visibleSet.has(state.anchorPath)
        ? state.anchorPath
        : visiblePaths[0]!;
  return {
    selectedPaths: [...visiblePaths],
    anchorPath,
    shiftBasePaths: null,
  };
}

export function pruneSelectionToFilter(
  state: SelectionState,
  visiblePaths: string[],
  nextFocusedPath: string | null,
  focusChanged: boolean,
): SelectionState {
  const visibleSet = new Set(visiblePaths);
  const kept = state.selectedPaths.filter((p) => visibleSet.has(p));
  if (kept.length > 0 && (!focusChanged || state.selectedPaths.length > 1)) {
    return {
      selectedPaths: kept,
      anchorPath:
        state.anchorPath && visibleSet.has(state.anchorPath) ? state.anchorPath : (kept[0] ?? null),
      shiftBasePaths: null,
    };
  }
  if (!focusChanged && state.selectedPaths.length === 0) {
    return EMPTY_SELECTION;
  }
  return resetSelection(nextFocusedPath);
}

export function pruneSelectionForDir(
  state: SelectionState,
  dirPath: string,
  validInDir: ReadonlySet<string>,
  fallbackPath: string | null,
  allowFallbackReset: boolean,
): SelectionState | null {
  const hadInDir = state.selectedPaths.some((p) => parentDir(p) === dirPath);
  const pruned = state.selectedPaths.filter((p) => parentDir(p) !== dirPath || validInDir.has(p));
  if (allowFallbackReset && fallbackPath && pruned.length === 0 && hadInDir) {
    return resetSelection(fallbackPath);
  }
  if (!allowFallbackReset && pruned.length === state.selectedPaths.length) {
    return null;
  }
  if (pruned.length === 0) return EMPTY_SELECTION;
  const anchorValid =
    state.anchorPath !== null &&
    (parentDir(state.anchorPath) !== dirPath || validInDir.has(state.anchorPath));
  return {
    selectedPaths: pruned,
    anchorPath: anchorValid ? state.anchorPath : fallbackPath,
    shiftBasePaths: null,
  };
}

export function isHiddenPath(targetPath: string): boolean {
  return targetPath !== "/" && targetPath.split("/").some((seg) => seg.startsWith("."));
}

export function resolveHiddenToggle({
  columns,
  focused,
  selectedPaths,
}: {
  columns: readonly { path: string; name: string }[];
  focused: { path: string; isHidden?: boolean } | null;
  selectedPaths: readonly string[];
}): string | null {
  let affectedColIdx = columns.length;

  for (let i = 1; i < columns.length; i += 1) {
    if (columns[i]!.name.startsWith(".")) {
      affectedColIdx = i - 1;
      break;
    }
  }

  const considerPath = (targetPath: string) => {
    const dir = parentDir(targetPath);
    for (let i = 0; i < affectedColIdx && i < columns.length; i += 1) {
      if (columns[i]!.path === dir) {
        affectedColIdx = i;
        return;
      }
    }
  };

  if (focused && (focused.isHidden || isHiddenPath(focused.path))) {
    considerPath(focused.path);
  }
  for (const p of selectedPaths) {
    if (isHiddenPath(p)) considerPath(p);
  }

  return affectedColIdx < columns.length ? columns[affectedColIdx]!.path : null;
}

export function reconcileSelectionToColumns(
  state: SelectionState,
  columns: readonly { path: string }[],
  visibleEntriesByCol: readonly (readonly { path: string }[])[],
): SelectionState {
  if (state.selectedPaths.length === 0) return EMPTY_SELECTION;
  const dir = parentDir(state.selectedPaths[0]!);
  const colIdx = columns.findIndex((c) => c.path === dir);
  if (colIdx === -1) return EMPTY_SELECTION;
  const validSet = new Set((visibleEntriesByCol[colIdx] ?? []).map((e) => e.path));
  const selectedPaths = state.selectedPaths.filter((p) => validSet.has(p));
  if (selectedPaths.length === 0) return EMPTY_SELECTION;
  const anchorPath =
    state.anchorPath && validSet.has(state.anchorPath) ? state.anchorPath : selectedPaths[0]!;
  return {
    selectedPaths,
    anchorPath,
    shiftBasePaths: null,
  };
}
