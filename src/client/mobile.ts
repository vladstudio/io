import { useEffect } from "react";
import {
  LOCAL_SERVER_ID,
  isDirEntry,
  parentDir,
  type DirListing,
  type FsEntry,
} from "../shared/types";
import { getColumnFilter, type ColumnFilters } from "./hooks/columnFilters";
import { getSearchPrefixEnd } from "./hooks/useNavigation";

export type MobileUpTarget =
  | { kind: "close-inspect-folder" }
  | { kind: "close-search-inspector" }
  | { kind: "close-search" }
  | { kind: "navigate"; path: string; preserveSearch?: boolean };

function isInSearchSuffix(columns: readonly DirListing[], searchRootPath: string | null): boolean {
  if (!searchRootPath) return false;
  const leafColIdx = columns.length - 1;
  const leafColumn = leafColIdx >= 0 ? columns[leafColIdx] : undefined;
  const prefixEnd = getSearchPrefixEnd(columns, searchRootPath);
  return Boolean(
    leafColumn && prefixEnd >= 0 && leafColIdx > prefixEnd && leafColumn.path !== searchRootPath,
  );
}

export interface MobileViewState {
  leafColIdx: number;
  leafColumn: DirListing | undefined;
  inspectorEntry: FsEntry | null;
  leafSelectedEntries: FsEntry[];
  activeColumn: DirListing | undefined;
  activeColIdx: number;
  focused: FsEntry | null;
  batchSelectedEntries: FsEntry[];
  selectedPaths: string[];
  filter: string;
}

/**
 * Projects desktop column-chain state into the single-screen mobile model so
 * folder actions, selection, and Command Palette always target what is on screen.
 */
export function resolveMobileViewState({
  columns,
  focused,
  inspectFolder,
  batchSelectedEntries,
  filters,
  searchRootPath = null,
}: {
  columns: readonly DirListing[];
  focused: FsEntry | null;
  inspectFolder: FsEntry | null;
  batchSelectedEntries: readonly FsEntry[];
  filters: ColumnFilters;
  searchRootPath?: string | null;
}): MobileViewState {
  const leafColIdx = columns.length - 1;
  const leafColumn = leafColIdx >= 0 ? columns[leafColIdx] : undefined;
  const inspectorEntry = inspectFolder ?? (focused && !isDirEntry(focused) ? focused : null);
  const leafSelectedEntries = leafColumn
    ? batchSelectedEntries.filter((e) => parentDir(e.path) === leafColumn.path)
    : [];

  if (inspectorEntry) {
    const isDir = isDirEntry(inspectorEntry);
    const inspectedDirIdx = isDir ? columns.findIndex((c) => c.path === inspectorEntry.path) : -1;
    const activeColIdx = inspectedDirIdx >= 0 ? inspectedDirIdx : leafColIdx;
    const activeColumn = activeColIdx >= 0 ? columns[activeColIdx] : undefined;
    const selected = inspectorEntry.path === "/" ? [] : [inspectorEntry];

    return {
      leafColIdx,
      leafColumn,
      inspectorEntry,
      leafSelectedEntries,
      activeColumn,
      activeColIdx,
      focused: inspectorEntry,
      batchSelectedEntries: selected,
      selectedPaths: selected.map((e) => e.path),
      filter: activeColumn ? getColumnFilter(filters, activeColumn.path) : "",
    };
  }

  if (searchRootPath && !isInSearchSuffix(columns, searchRootPath)) {
    return {
      leafColIdx,
      leafColumn,
      inspectorEntry: null,
      leafSelectedEntries,
      activeColumn: leafColumn,
      activeColIdx: leafColIdx,
      focused: focused && focused.path !== "/" ? focused : null,
      batchSelectedEntries: [...batchSelectedEntries],
      selectedPaths: batchSelectedEntries.map((e) => e.path),
      filter: "",
    };
  }

  return {
    leafColIdx,
    leafColumn,
    inspectorEntry: null,
    leafSelectedEntries,
    activeColumn: leafColumn,
    activeColIdx: leafColIdx,
    focused: focused && leafColumn && parentDir(focused.path) === leafColumn.path ? focused : null,
    batchSelectedEntries: leafSelectedEntries,
    selectedPaths: leafSelectedEntries.map((e) => e.path),
    filter: leafColumn ? getColumnFilter(filters, leafColumn.path) : "",
  };
}

/** Resolves where the mobile header Back button goes from the current screen. */
export function resolveMobileUpTarget({
  inspectFolder,
  inspectorEntry,
  leafColumn,
  columns = [],
  searchRootPath = null,
}: {
  inspectFolder: FsEntry | null;
  inspectorEntry: FsEntry | null;
  leafColumn: DirListing | undefined;
  columns?: readonly DirListing[];
  searchRootPath?: string | null;
}): MobileUpTarget | null {
  if (searchRootPath) {
    if (isInSearchSuffix(columns, searchRootPath)) {
      if (inspectFolder) return { kind: "close-inspect-folder" };
      if (inspectorEntry && inspectorEntry.path !== "/") {
        return { kind: "navigate", path: parentDir(inspectorEntry.path), preserveSearch: true };
      }
      const leafColIdx = columns.length - 1;
      const prefixEnd = getSearchPrefixEnd(columns, searchRootPath);
      if (leafColIdx > prefixEnd + 1 && leafColumn && leafColumn.path !== "/") {
        return { kind: "navigate", path: parentDir(leafColumn.path), preserveSearch: true };
      }
      return { kind: "close-search-inspector" };
    }
    return inspectorEntry ? { kind: "close-search-inspector" } : { kind: "close-search" };
  }
  if (inspectFolder) return { kind: "close-inspect-folder" };
  if (inspectorEntry && inspectorEntry.path !== "/") {
    return { kind: "navigate", path: parentDir(inspectorEntry.path) };
  }
  if (leafColumn && leafColumn.path !== "/") {
    return { kind: "navigate", path: parentDir(leafColumn.path) };
  }
  return null;
}

/** Returns true when browser history's previous entry is already `targetPath` on `targetServerId`. */
export function canPopHistoryTo(
  targetPath: string,
  historyState: unknown,
  previousUrl?: string | null,
  currentHref?: string,
  targetServerId = LOCAL_SERVER_ID,
): boolean {
  if (
    historyState &&
    typeof historyState === "object" &&
    "ioPrevPath" in historyState &&
    (historyState as { ioPrevPath?: unknown }).ioPrevPath === targetPath
  ) {
    const prevServer = (historyState as { ioPrevServerId?: unknown }).ioPrevServerId;
    if (prevServer === undefined || prevServer === targetServerId) {
      return true;
    }
    return false;
  }
  if (previousUrl && currentHref) {
    try {
      const prev = new URL(previousUrl, currentHref);
      const cur = new URL(currentHref);
      const prevServer = prev.searchParams.get("server")?.trim() || LOCAL_SERVER_ID;
      const curServer = cur.searchParams.get("server")?.trim() || LOCAL_SERVER_ID;
      return (
        prev.origin === cur.origin &&
        prev.pathname === cur.pathname &&
        prevServer === curServer &&
        prevServer === targetServerId &&
        prev.searchParams.get("path") === targetPath
      );
    } catch {
      return false;
    }
  }
  return false;
}

/** Computes iOS/Android visualViewport offsets for virtual keyboard overlap. */
export function computeKeyboardMetrics(
  innerHeight: number,
  vvHeight: number,
  vvOffsetTop: number,
): { kbInset: number; vvTop: number; vvHeight: number } {
  const safeHeight = Math.max(0, Math.round(vvHeight));
  const vvTop = Math.max(0, Math.round(vvOffsetTop));
  const delta = Math.round(innerHeight - vvHeight - vvOffsetTop);
  return {
    kbInset: delta > 80 ? delta : 0,
    vvTop,
    vvHeight: safeHeight,
  };
}

/** Syncs `--io-kb-inset`, `--io-vv-top`, and `--io-vvh` on `:root` while on mobile. */
export function useMobileKeyboardVars(enabled: boolean): void {
  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    if (!enabled || !vv) {
      root.style.removeProperty("--io-kb-inset");
      root.style.removeProperty("--io-vv-top");
      root.style.removeProperty("--io-vvh");
      return;
    }
    const sync = () => {
      const { kbInset, vvTop, vvHeight } = computeKeyboardMetrics(
        window.innerHeight,
        vv.height,
        vv.offsetTop,
      );
      root.style.setProperty("--io-kb-inset", `${kbInset}px`);
      root.style.setProperty("--io-vv-top", `${vvTop}px`);
      root.style.setProperty("--io-vvh", `${vvHeight}px`);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      root.style.removeProperty("--io-kb-inset");
      root.style.removeProperty("--io-vv-top");
      root.style.removeProperty("--io-vvh");
    };
  }, [enabled]);
}

/** Executes the mobile Back navigation target using history.back() when safe. */
export function navigateUpMobile(
  target: MobileUpTarget,
  {
    closeInspectFolder,
    closeSearchInspector,
    closeSearch,
    navigate,
  }: {
    closeInspectFolder: () => void;
    closeSearchInspector?: () => void;
    closeSearch?: () => void;
    navigate: (path: string, opts?: { replace?: boolean; preserveSearch?: boolean }) => void;
  },
): void {
  if (target.kind === "close-inspect-folder") {
    closeInspectFolder();
    return;
  }
  if (target.kind === "close-search-inspector") {
    closeSearchInspector?.();
    return;
  }
  if (target.kind === "close-search") {
    closeSearch?.();
    return;
  }
  const nav = (
    window as {
      navigation?: {
        entries?: () => { url?: string }[];
        currentEntry?: { index?: number };
      };
    }
  ).navigation;
  const entries = nav?.entries?.();
  const prevUrl =
    entries && nav?.currentEntry?.index !== undefined
      ? entries[nav.currentEntry.index - 1]?.url
      : undefined;
  const currentServerId =
    new URLSearchParams(window.location.search).get("server")?.trim() || LOCAL_SERVER_ID;
  if (
    canPopHistoryTo(
      target.path,
      window.history.state,
      prevUrl,
      window.location.href,
      currentServerId,
    )
  ) {
    window.history.back();
    return;
  }
  navigate(target.path, {
    replace: true,
    ...(target.preserveSearch && { preserveSearch: true }),
  });
}
