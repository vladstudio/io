import { QueryClientProvider } from "@tanstack/react-query";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import {
  Button,
  Group,
  Line,
  Note,
  ScrollArea,
  Spinner,
  SplitGroup,
  Text,
  VCard,
  VGroup,
  useMobile,
  useTheme,
} from "vui";
import { LOCAL_SERVER_ID, isDirEntry, isServerDisconnected, type FsEntry } from "../shared/types";
import { canCopyClipboxTo, canMoveClipboxTo, clipboxPathsForServer } from "./clipbox";
import { createSelectedCommands, useCommandRegistry, type CommandActions } from "./commands";
import { ActionDialogs, type DialogAction } from "./components/ActionDialogs";
import { ActivitiesPopover } from "./components/ActivitiesPopover";
import { CommandPalette } from "./components/CommandPalette";
import { FolderColumn } from "./components/FolderColumn";
import { InspectorColumn } from "./components/InspectorColumn";
import { ClipboxPopover, FavoritesPopover } from "./components/PathListPopover";
import { SearchColumn } from "./components/SearchColumn";
import { ServerSelector } from "./components/ServerSelector";
import { TopBar } from "./components/TopBar";
import { getColumnFilter } from "./hooks/columnFilters";
import { useActivities } from "./hooks/useActivities";
import { getSearchPrefixEnd } from "./hooks/useNavigation";
import { useWorkspace } from "./hooks/useWorkspace";
import type { SelectMode } from "./store";
import {
  navigateUpMobile,
  resolveMobileUpTarget,
  resolveMobileViewState,
  useMobileKeyboardVars,
} from "./mobile";
import { useTypeFilter } from "./typeFilter";

function faviconHref(isDark: boolean): string {
  const bg = isDark
    ? "<rect width='32' height='32' rx='8' fill='#1b1d1e'/>"
    : "<rect x='.5' y='.5' width='31' height='31' rx='7.5' fill='#fbf9f8' stroke='#dcc8ba'/>";
  const mark =
    "<g transform='translate(3.25 4) scale(1.5)' fill='none' stroke='#E55E1A' stroke-width='2'>" +
    "<circle cx='10' cy='8' r='3'/>" +
    "<path d='M4 5V11' stroke-linecap='round'/></g>";
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>${bg}${mark}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function isInOverlay(e: KeyboardEvent): boolean {
  return Boolean(
    (e.target as HTMLElement | null)?.closest?.(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    ) ||
    document.querySelector(
      '[role="menu"][data-open], [role="dialog"][data-open], [role="alertdialog"][data-open], [role="listbox"][data-open]',
    ),
  );
}

function isInspectorTarget(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest("[data-io-inspector]")) {
    return true;
  }
  if (!target || target === document.body || target === document.documentElement) {
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0) return false;
    const inInspector = (node: Node | null) => {
      if (!node || !node.isConnected) return false;
      const el = node instanceof Element ? node : node.parentElement;
      return Boolean(el?.closest("[data-io-inspector]"));
    };
    return inInspector(sel.anchorNode) || inInspector(sel.focusNode);
  }
  return false;
}

function isInBlockingOverlayForPalette(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (el?.closest?.("[data-io-command-palette]")) return false;
  return isInOverlay(e);
}

function hasDomSelection(): boolean {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

const NAV_KEY_TARGET: Record<
  string,
  {
    dir: "up" | "down" | "left" | "right" | "first" | "last";
    expand?: boolean;
    paged?: boolean;
  }
> = {
  up: { dir: "up" },
  down: { dir: "down" },
  left: { dir: "left" },
  right: { dir: "right" },
  home: { dir: "first" },
  end: { dir: "last" },
  pageup: { dir: "up", paged: true },
  pagedown: { dir: "down", paged: true },
  "shift+up": { dir: "up", expand: true },
  "shift+down": { dir: "down", expand: true },
  "shift+home": { dir: "first", expand: true },
  "shift+end": { dir: "last", expand: true },
  "shift+pageup": { dir: "up", expand: true, paged: true },
  "shift+pagedown": { dir: "down", expand: true, paged: true },
};

function isNavKey(hotkey: string): boolean {
  return Object.hasOwn(NAV_KEY_TARGET, hotkey);
}

function isInColumnsContext(target: EventTarget | null): boolean {
  if (!target || target === document.body || target === document.documentElement) return true;
  if (!(target instanceof Element)) return false;
  return (
    Boolean(target.closest("[data-io-columns]")) &&
    !target.closest('[data-io-inspector], [data-io-search-panel], [role="separator"]')
  );
}

function isSpaceContext(target: EventTarget | null): boolean {
  if (!isInColumnsContext(target)) return false;
  if (!(target instanceof Element)) return true;
  return !target.closest("button:not([data-io-entry]), a[href]");
}

const NAV_AND_ACTION_KEYS = [
  ...Object.keys(NAV_KEY_TARGET),
  "enter",
  "space",
  "slash",
  "backspace",
  "delete",
  "mod+backspace",
  "escape",
];

const COMMAND_HOTKEYS: Record<string, string | readonly string[]> = {
  "mod+slash": "global.go-root",
  "mod+u": "global.upload",
  "mod+alt+n": "global.new-folder",
  "mod+alt+shift+n": "global.new-file",
  "mod+b": "global.open-favorites",
  "mod+shift+x": "global.open-clipbox",
  "mod+shift+backspace": "global.clear-clipbox",
  "mod+alt+s": "global.open-servers",
  "mod+alt+a": "global.open-activities",
  "mod+alt+r": "global.refresh",
  "mod+alt+1": "global.sort-name",
  "mod+alt+2": "global.sort-mtime",
  "mod+alt+3": "global.sort-size",
  "mod+alt+4": "global.toggle-sort-dir",
  "mod+d": ["selected.duplicate", "focused.duplicate"],
  "mod+shift+e": ["selected.rename", "focused.rename"],
  "mod+shift+d": ["selected.download", "focused.download", "global.download-folder"],
  "mod+shift+z": ["selected.compress", "focused.compress"],
  "mod+alt+z": ["selected.unzip", "focused.unzip"],
  "mod+alt+c": ["selected.copy-path", "focused.copy-path", "global.copy-folder-path"],
  "mod+shift+s": [
    "selected.toggle-favorites",
    "focused.toggle-favorites",
    "global.toggle-favorite-folder",
  ],
  "mod+i": ["selected.info", "focused.info", "global.folder-info", "global.close-inspector"],
};
const COMMAND_HOTKEY_KEYS = Object.keys(COMMAND_HOTKEYS);

function getActivePageStep(): number {
  const entry = document.querySelector<HTMLElement>(
    "[data-io-columns] button[data-io-entry][data-io-focused]",
  );
  const viewport = entry?.closest<HTMLElement>(".scroll-area-viewport");
  if (!entry || !viewport) return 10;
  return Math.max(1, Math.floor(viewport.clientHeight / Math.max(entry.offsetHeight + 4, 24)) - 1);
}

function focusActiveColumnEntry(): void {
  const target =
    document.querySelector<HTMLElement>(
      "[data-io-columns] button[data-io-entry][data-io-focused]",
    ) ??
    document.querySelector<HTMLElement>('[data-io-columns] button[data-io-entry][tabindex="0"]');
  target?.focus({ preventScroll: true });
}

function focusColumnEntry(colIdx: number): void {
  const col = `[data-io-col="${colIdx}"]`;
  const target =
    document.querySelector<HTMLElement>(`${col} button[data-io-entry][data-io-focused]`) ??
    document.querySelector<HTMLElement>(`${col} button[data-io-entry][data-io-in-path]`) ??
    document.querySelector<HTMLElement>(`${col} button[data-io-entry][tabindex="0"]`) ??
    document.querySelector<HTMLElement>(`${col} button[data-io-entry]`);
  target?.focus({ preventScroll: true });
}

function focusSearchPanel(): void {
  const target =
    document.querySelector<HTMLElement>(
      "[data-io-search-panel] [data-io-search-row][data-io-focused]",
    ) ??
    document.querySelector<HTMLElement>("[data-io-search-panel] [data-io-search-row]") ??
    document.querySelector<HTMLElement>("[data-io-search-panel] input");
  target?.focus({ preventScroll: true });
}

function focusInspector(): void {
  const target =
    document.querySelector<HTMLElement>("[data-io-inspector] .scroll-area-viewport") ??
    document.querySelector<HTMLElement>("[data-io-inspector]");
  if (!target) return;
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

interface WorkspaceProps {
  workspace: ReturnType<typeof useWorkspace>;
  activitiesState: ReturnType<typeof useActivities>;
  isMobile: boolean;
}

function Workspace({ workspace, activitiesState, isMobile }: WorkspaceProps) {
  const [dialogAction, setDialogAction] = useState<DialogAction | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [inspectorFull, setInspectorFull] = useState(false);
  const [serversOpen, setServersOpen] = useState(false);
  const [favoritesOpen, setFavoritesOpen] = useState(false);
  const [clipboxOpen, setClipboxOpen] = useState(false);
  const [activitiesOpen, setActivitiesOpen] = useState(false);

  const { activities, cancelActivity } = activitiesState;
  const { session, nav, favorites, searches, clipbox, fileOps } = workspace;
  const { actions: sessionActions } = session;
  const { actions: navActions } = nav;
  const { actions: favActions } = favorites;
  const { actions: searchActions } = searches;
  const { actions: clipboxActions } = clipbox;
  const { serverId, activeServer, servers, serversLoading, configError, wsConnected } = session;
  const {
    prefs,
    columns,
    visibleEntriesByCol,
    activeContext,
    batchSelectedEntries,
    focused,
    selectedPaths,
    inspectFolder,
    filters,
    filter,
    loading,
    search,
    searchRootPath,
    searchEntries,
    searchFocusSeq,
    searchRefreshSeq,
  } = nav;

  const clipboxPaths = useMemo(
    () => clipboxPathsForServer(clipbox.items, serverId),
    [clipbox.items, serverId],
  );

  useEffect(() => {
    if (clipbox.items.length === 0 && clipboxOpen) setClipboxOpen(false);
  }, [clipbox.items.length, clipboxOpen]);

  useEffect(() => {
    if (activities.length === 0 && activitiesOpen) setActivitiesOpen(false);
  }, [activities.length, activitiesOpen]);

  const trackRef = useRef<HTMLDivElement>(null);
  const pendingFocusPathRef = useRef<string | null>(null);
  const navFocusSeqRef = useRef(0);
  const focusedPathRef = useRef<string | null>(null);
  focusedPathRef.current = focused?.path ?? null;
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetRef = useRef<string>("");

  const mobileView = useMemo(
    () =>
      resolveMobileViewState({
        columns,
        focused,
        inspectFolder,
        batchSelectedEntries,
        filters,
        searchRootPath,
      }),
    [batchSelectedEntries, columns, filters, focused, inspectFolder, searchRootPath],
  );
  const inspectorEntry = mobileView.inspectorEntry;
  const mobileLeafPath = mobileView.leafColumn?.path ?? "";

  const prevInspectFolderRef = useRef<FsEntry | null>(null);
  const clearSelectMode = useCallback(() => {
    setSelectMode(false);
    navActions.setSelection([]);
  }, [navActions]);

  useEffect(() => {
    if (!isMobile) {
      setSelectMode(false);
    } else if (inspectFolder && !prevInspectFolderRef.current) {
      clearSelectMode();
    } else if (inspectorEntry) {
      setSelectMode(false);
    }
    prevInspectFolderRef.current = inspectFolder;
  }, [clearSelectMode, inspectFolder, inspectorEntry, isMobile]);

  useEffect(() => {
    setSelectMode(false);
  }, [mobileLeafPath]);

  useEffect(() => {
    if (isMobile || !inspectorEntry) setInspectorFull(false);
  }, [inspectorEntry, isMobile]);

  const navigateToPath = useCallback(
    (targetPath: string, opts?: { replace?: boolean; preserveSearch?: boolean }) => {
      const shouldFocus = !isMobile;
      pendingFocusPathRef.current = shouldFocus ? targetPath : null;
      const focusSeq = ++navFocusSeqRef.current;
      void navActions.navigateTo(targetPath, opts).then((committed) => {
        if (!shouldFocus || !committed || focusSeq !== navFocusSeqRef.current) return;
        requestAnimationFrame(() => {
          if (focusSeq !== navFocusSeqRef.current) return;
          const viewport = trackRef.current?.closest<HTMLElement>(".scroll-area-viewport");
          if (viewport) {
            viewport.scrollLeft = viewport.scrollWidth;
            viewport.dispatchEvent(new Event("scroll"));
          }
          const focusedEl = document.querySelector<HTMLElement>(
            "[data-io-columns] button[data-io-entry][data-io-focused]",
          );
          if (focusedEl) {
            pendingFocusPathRef.current = null;
            focusedEl.focus({ preventScroll: true });
            return;
          }
          const pending = pendingFocusPathRef.current;
          // Virtualized rows outside the initial window mount after VirtualEntryList scrolls.
          if (pending && focusedPathRef.current === pending && pending !== "/") {
            return;
          }
          pendingFocusPathRef.current = null;
          const tabStop = document.querySelector<HTMLElement>(
            '[data-io-columns] button[data-io-entry][tabindex="0"]',
          );
          if (tabStop) {
            tabStop.focus({ preventScroll: true });
            return;
          }
          if (
            document.activeElement instanceof HTMLElement &&
            !isInColumnsContext(document.activeElement)
          ) {
            document.activeElement.blur();
          }
        });
      });
    },
    [isMobile, navActions],
  );

  const selectEntry = useCallback(
    (entry: FsEntry, colIdx: number, mode: SelectMode) => {
      navFocusSeqRef.current += 1;
      void navActions.openEntry(entry, colIdx, mode);
    },
    [navActions],
  );

  const toggleSelectMode = useCallback(() => {
    if (selectMode) {
      clearSelectMode();
      return;
    }
    navActions.setSelection([]);
    setSelectMode(true);
  }, [clearSelectMode, navActions, selectMode]);

  const closeInspector = useCallback(() => navActions.setInspectFolder(null), [navActions]);
  const toggleInspectorFull = useCallback(() => setInspectorFull((prev) => !prev), []);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const navigateRoot = useCallback(() => navigateToPath("/"), [navigateToPath]);

  const mobileUpTarget = useMemo(
    () =>
      resolveMobileUpTarget({
        inspectFolder,
        inspectorEntry,
        leafColumn: mobileView.leafColumn,
        columns,
        searchRootPath,
      }),
    [columns, inspectFolder, inspectorEntry, mobileView.leafColumn, searchRootPath],
  );

  const handleMobileBack = useCallback(() => {
    if (!mobileUpTarget) return;
    navigateUpMobile(mobileUpTarget, {
      closeInspectFolder: closeInspector,
      closeSearchInspector: navActions.clearSearchSelection,
      closeSearch: navActions.closeSearch,
      navigate: navigateToPath,
    });
  }, [
    closeInspector,
    mobileUpTarget,
    navActions.clearSearchSelection,
    navActions.closeSearch,
    navigateToPath,
  ]);

  const searchPrefixEnd = useMemo(
    () => getSearchPrefixEnd(columns, searchRootPath),
    [columns, searchRootPath],
  );
  const searchNextColumnPath =
    searchPrefixEnd >= 0 ? columns[searchPrefixEnd + 1]?.path : undefined;

  const activeColumn = columns[activeContext.colIdx];
  const nextColumnPath =
    activeContext.colIdx >= 0
      ? activeContext.colIdx === searchPrefixEnd
        ? searchRootPath !== "/"
          ? (searchRootPath ?? undefined)
          : undefined
        : columns[activeContext.colIdx + 1]?.path
      : undefined;

  const effectiveActiveColumn = isMobile ? mobileView.activeColumn : activeColumn;
  const effectiveActiveColIdx = isMobile ? mobileView.activeColIdx : activeContext.colIdx;
  const inSearchSuffix =
    searchPrefixEnd >= 0 &&
    effectiveActiveColIdx > searchPrefixEnd &&
    columns[effectiveActiveColIdx]?.path !== searchRootPath;
  const inSearchResults =
    Boolean(searchRootPath) &&
    (isMobile ? !inSearchSuffix : !inSearchSuffix || focused?.path === searchNextColumnPath);

  const effectiveActiveEntries = useMemo(
    () =>
      inSearchResults
        ? searchEntries
        : effectiveActiveColIdx >= 0
          ? (visibleEntriesByCol[effectiveActiveColIdx] ?? [])
          : [],
    [effectiveActiveColIdx, inSearchResults, searchEntries, visibleEntriesByCol],
  );
  const effectiveFilter = isMobile ? mobileView.filter : filter;
  const effectiveFocused = isMobile ? mobileView.focused : focused;
  const effectiveSelectedEntries = isMobile
    ? mobileView.batchSelectedEntries
    : batchSelectedEntries;
  const isInspectorFull = !isMobile && Boolean(inspectorEntry) && inspectorFull;
  const canSelectAllInView = Boolean(
    effectiveActiveColumn &&
    !effectiveActiveColumn.error &&
    (!isMobile || !inspectorEntry) &&
    !isInspectorFull &&
    (inSearchResults || effectiveFilter.length === 0) &&
    effectiveActiveEntries.length > 0,
  );
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const canSelectAll =
    canSelectAllInView &&
    (inSearchResults
      ? effectiveActiveEntries.some((e) => !selectedSet.has(e.path))
      : (isMobile && !selectMode) ||
        effectiveSelectedEntries.length < effectiveActiveEntries.length);

  const selectAllInActiveColumn = useCallback(() => {
    if (!canSelectAllInView || !effectiveActiveColumn) return;
    if (isMobile) setSelectMode(true);
    navActions.selectAll(inSearchResults ? undefined : effectiveActiveColumn.path);
  }, [canSelectAllInView, effectiveActiveColumn, inSearchResults, isMobile, navActions]);

  const commandActions = useMemo<CommandActions>(
    () => ({
      select: selectEntry,
      openDialog: setDialogAction,
      duplicate: (entries) => void fileOps.duplicateEntries(entries),
      compress: (entries) => void fileOps.compressEntries(entries),
      unzip: (entries) => void fileOps.unzipEntries(entries),
      requestUpload: (dirPath) => {
        uploadTargetRef.current = dirPath;
        uploadInputRef.current?.click();
      },
      inspectFolder: (dirPath) => void navActions.openFolderInfo(dirPath),
      toggleFavorites: (paths, add) => void favActions.toggleFavorites(paths, add),
      toggleClipbox: (entries, add) => clipboxActions.toggleClipbox(serverId, entries, add),
      applyClipbox: (mode, destDir) =>
        void clipboxActions.applyClipbox(mode, serverId, destDir, (res) =>
          navActions.applyMutation(res, serverId),
        ),
      openSearch: (dirPath, preset) => {
        pendingFocusPathRef.current = null;
        navActions.openSearch(dirPath, preset);
      },
      navigate: navigateToPath,
      refresh: navActions.refreshAll,
      setShowHidden: navActions.setShowHidden,
      setSortBy: navActions.setSortBy,
      setSortDir: navActions.setSortDir,
      clearFilter: () => navActions.clearFilter(isMobile ? effectiveActiveColumn?.path : undefined),
      closeInspector,
      toggleFull: toggleInspectorFull,
      clearSelection: isMobile
        ? () => navActions.setSelection([])
        : navActions.resetSelectionToFocused,
      selectAll: selectAllInActiveColumn,
      openFavorites: () => {
        void favActions.refreshFavorites();
        setFavoritesOpen(true);
      },
      openClipbox: () => {
        void clipboxActions.refreshClipbox();
        setClipboxOpen(true);
      },
      openActivities: () => setActivitiesOpen(true),
      openServers: () => {
        void sessionActions.refreshServers();
        setServersOpen(true);
      },
      clearClipbox: clipboxActions.clearClipbox,
      switchServer: (id) => void sessionActions.switchServer(id),
      reconnectServer: () => void sessionActions.reconnectServer(),
      restart: () => void sessionActions.restartServer(),
      downloadArchive: (paths) => void fileOps.downloadArchive(paths),
    }),
    [
      clipboxActions,
      closeInspector,
      effectiveActiveColumn?.path,
      favActions,
      fileOps,
      isMobile,
      navActions,
      navigateToPath,
      selectAllInActiveColumn,
      selectEntry,
      serverId,
      sessionActions,
      toggleInspectorFull,
    ],
  );

  useEffect(() => {
    if (paletteOpen) void favActions.refreshFavorites();
  }, [favActions, paletteOpen]);

  const commands = useCommandRegistry(
    {
      serverId,
      servers,
      activeColumn: effectiveActiveColumn,
      activeColIdx: effectiveActiveColIdx,
      nextColumnPath: isMobile ? undefined : nextColumnPath,
      batchSelectedEntries: effectiveSelectedEntries,
      favorites: favorites.items,
      favoritePaths: favorites.paths,
      savedSearches: searches.items,
      clipbox: clipbox.items,
      activitiesCount: activities.length,
      showHidden: prefs.showHidden,
      sortDir: prefs.sortDir,
      filter: effectiveFilter,
      inspectFolder,
      focused: effectiveFocused,
      selectedPaths: isMobile ? mobileView.selectedPaths : selectedPaths,
      canSelectAll,
      inspectorFull: isInspectorFull,
      canToggleFull: !isMobile && Boolean(inspectorEntry),
    },
    commandActions,
    paletteOpen,
  );

  const getInspectorCommands = useCallback(
    () => (inspectorEntry ? commands.inspectorFor(inspectorEntry, columns) : []),
    [columns, commands, inspectorEntry],
  );

  const focusTargetPath =
    activeContext.rowIdx >= 0
      ? activeContext.entries[activeContext.rowIdx]?.path
      : searchRootPath && activeContext.entries.some((e) => e.path === searchRootPath)
        ? searchRootPath
        : activeContext.entries[0]?.path;

  const isServerConnecting =
    activeServer?.status === "connecting" || (serversLoading && !activeServer);
  const missingServerError =
    !serversLoading && !activeServer ? `Unknown server: ${serverId}` : undefined;
  const activeDisconnected = isServerDisconnected(activeServer);
  const blockingError =
    columns.length === 0 && !loading
      ? activeDisconnected
        ? activeServer!.error || `Unable to connect to ${activeServer!.name}`
        : missingServerError
      : undefined;
  const isServerBlocked = isServerConnecting || Boolean(blockingError);
  const midSessionError =
    columns.length > 0
      ? activeDisconnected
        ? activeServer!.error || `Lost connection to ${activeServer!.name}`
        : missingServerError
      : undefined;

  const overlayOpen = Boolean(
    dialogAction ||
    serversOpen ||
    favoritesOpen ||
    clipboxOpen ||
    (activitiesOpen && activities.length > 0) ||
    paletteOpen,
  );

  useHotkeys(
    "mod+k",
    (ev) => {
      if (ev.repeat) return;
      setPaletteOpen((prev) => !prev);
    },
    {
      enabled: columns.length > 0 && !isServerBlocked && (paletteOpen || !overlayOpen),
      enableOnFormTags: ["INPUT", "TEXTAREA", "SELECT"],
      preventDefault: true,
      eventListenerOptions: { capture: true },
      ignoreEventWhen: isInBlockingOverlayForPalette,
    },
  );

  useHotkeys(
    ["mod+f", "mod+period"],
    (ev, { hotkey }) => {
      if (ev.repeat) return;
      if (hotkey === "mod+f") {
        if (
          searchRootPath &&
          ev.target instanceof Element &&
          ev.target.closest("[data-io-search-panel]")
        ) {
          navActions.openSearch(searchRootPath);
        } else {
          commands.run(["selected.search", "focused.search", "global.search"]);
        }
      } else {
        commands.run("global.toggle-hidden");
      }
    },
    {
      enabled: columns.length > 0 && !isServerBlocked && !overlayOpen,
      enableOnFormTags: ["INPUT"],
      preventDefault: true,
      ignoreEventWhen: isInOverlay,
    },
  );

  useHotkeys(
    "mod+a",
    (ev) => {
      if (ev.repeat || !canSelectAllInView) return;
      selectAllInActiveColumn();
    },
    {
      enabled:
        columns.length > 0 &&
        !isServerBlocked &&
        !overlayOpen &&
        !isInspectorFull &&
        (!isMobile || !inspectorEntry) &&
        (canSelectAllInView || (!isMobile && effectiveFilter.length > 0)),
      preventDefault: true,
      ignoreEventWhen: (ev) =>
        isInOverlay(ev) || isInspectorTarget(ev.target) || ev.defaultPrevented,
    },
  );

  useHotkeys(
    ["mod+c", "mod+v", "mod+alt+v"],
    (ev, { hotkey }) => {
      if (ev.repeat) return;
      if (hotkey === "mod+c") {
        const targets = (
          effectiveSelectedEntries.length > 0
            ? effectiveSelectedEntries
            : effectiveFocused
              ? [effectiveFocused]
              : []
        ).filter((e) => e.path !== "/");
        if (targets.length > 0) clipboxActions.toggleClipbox(serverId, targets, true);
        return;
      }
      commands.run(
        hotkey === "mod+alt+v" ? "global.move-clipbox-here" : "global.copy-clipbox-here",
      );
    },
    {
      enabled:
        columns.length > 0 &&
        !isServerBlocked &&
        !overlayOpen &&
        !isInspectorFull &&
        (!isMobile || !inspectorEntry),
      preventDefault: true,
      ignoreEventWhen: (ev) =>
        isInOverlay(ev) ||
        isInspectorTarget(ev.target) ||
        (ev.code === "KeyC" && hasDomSelection()) ||
        ev.defaultPrevented,
    },
  );

  useHotkeys(
    COMMAND_HOTKEY_KEYS,
    (ev, { hotkey }) => {
      if (ev.repeat) return;
      const target = COMMAND_HOTKEYS[hotkey];
      if (target) commands.run(target);
    },
    {
      enabled: columns.length > 0 && !isServerBlocked && !overlayOpen,
      preventDefault: true,
      ignoreEventWhen: (ev) => isInOverlay(ev) || ev.defaultPrevented,
    },
  );

  useHotkeys(
    "mod+enter",
    (ev) => {
      if (ev.repeat) return;
      toggleInspectorFull();
    },
    {
      enabled:
        !isMobile &&
        columns.length > 0 &&
        !isServerBlocked &&
        !overlayOpen &&
        Boolean(inspectorEntry),
      enableOnFormTags: ["TEXTAREA"],
      preventDefault: true,
      ignoreEventWhen: (ev) => isInOverlay(ev) || ev.defaultPrevented,
    },
  );

  useHotkeys(
    "escape",
    (ev) => {
      if (ev.repeat) return;
      setInspectorFull(false);
    },
    {
      enabled: isInspectorFull && !isServerBlocked && !overlayOpen,
      preventDefault: true,
      ignoreEventWhen: (ev) => isInOverlay(ev) || ev.defaultPrevented,
    },
  );

  useTypeFilter({
    enabled:
      !isMobile &&
      !isInspectorFull &&
      !isServerBlocked &&
      !overlayOpen &&
      !inSearchResults &&
      columns.length > 0,
    filter: navActions.getActiveFilter,
    setFilter: navActions.setFilter,
    ignoreEvent: isInOverlay,
  });

  const shouldHandleNavAction = (ev: KeyboardEvent, hotkey: string): boolean => {
    if (hotkey === "space" || hotkey === "enter") return isSpaceContext(ev.target);
    if (isNavKey(hotkey)) return isInColumnsContext(ev.target);
    if (hotkey === "backspace" || hotkey === "delete" || hotkey === "mod+backspace") {
      if (hotkey === "backspace" && navActions.getActiveFilter().length > 0) return false;
      return !isInspectorTarget(ev.target);
    }
    return true;
  };

  useHotkeys(
    NAV_AND_ACTION_KEYS,
    (ev, { hotkey }) => {
      if (!shouldHandleNavAction(ev, hotkey)) return;
      const focusAfterNav =
        ev.target instanceof Element && Boolean(ev.target.closest("[data-io-entry]"));
      const stepNav = (
        dir: "up" | "down" | "left" | "right" | "first" | "last",
        expand = false,
        step = 1,
      ) => {
        navFocusSeqRef.current += 1;
        const movingLeftToSearch =
          dir === "left" && searchPrefixEnd >= 0 && activeContext.colIdx === searchPrefixEnd + 1;
        const nextPath = navActions.moveFocus(dir, expand, step);
        if (nextPath && focusAfterNav) {
          pendingFocusPathRef.current = nextPath;
          if (movingLeftToSearch) {
            requestAnimationFrame(() => {
              if (pendingFocusPathRef.current === nextPath) {
                pendingFocusPathRef.current = null;
                focusSearchPanel();
              }
            });
          }
        }
      };

      const nav = NAV_KEY_TARGET[hotkey];
      if (nav) {
        if (nav.dir === "right" && searchRootPath && activeContext.colIdx === searchPrefixEnd) {
          focusSearchPanel();
          return;
        }
        stepNav(nav.dir, nav.expand, nav.paged ? getActivePageStep() : 1);
        return;
      }

      if (hotkey === "enter") {
        if (ev.repeat) return;
        if (!focused) {
          stepNav("down");
        } else if (isDirEntry(focused)) {
          if (nextColumnPath === focused.path) stepNav("right");
          else if (activeContext.colIdx >= 0) selectEntry(focused, activeContext.colIdx, "single");
        } else if (selectedPaths.length > 1 && activeContext.colIdx >= 0) {
          selectEntry(focused, activeContext.colIdx, "single");
        } else {
          focusInspector();
        }
      } else if (hotkey === "space") {
        if (!ev.repeat) navActions.toggleFocusedSelection();
      } else if (hotkey === "slash") {
        commands.run(["selected.search", "focused.search", "global.search"]);
      } else if (hotkey === "backspace" || hotkey === "delete" || hotkey === "mod+backspace") {
        commands.run(["selected.delete", "focused.delete"]);
      } else if (hotkey === "escape") {
        const ran = commands.run([
          "global.clear-filter",
          "global.close-inspector",
          "global.clear-selection",
        ]);
        if (!ran) {
          if (searchRootPath && isInspectorTarget(ev.target)) {
            if (inSearchResults) focusSearchPanel();
            else focusActiveColumnEntry();
          } else if (searchRootPath) {
            navActions.closeSearch();
          } else if (!isInColumnsContext(ev.target)) {
            focusActiveColumnEntry();
          }
        }
      }
    },
    {
      enabled:
        !isMobile && !isInspectorFull && !isServerBlocked && !overlayOpen && columns.length > 0,
      preventDefault: (ev, { hotkey }) => shouldHandleNavAction(ev, hotkey),
      ignoreEventWhen: (ev) => isInOverlay(ev) || ev.defaultPrevented,
    },
  );

  const inspectedFolderCount = inspectFolder
    ? columns.find((c) => c.path === inspectFolder.path)?.entries.length
    : undefined;

  const clipboxDestCol = isMobile ? mobileView.leafColumn : activeColumn;
  const clipboxDestDir = clipboxDestCol && !clipboxDestCol.error ? clipboxDestCol.path : undefined;
  const canCopyClipboxHere = Boolean(
    clipboxDestDir && canCopyClipboxTo(clipbox.items, serverId, clipboxDestDir),
  );
  const canMoveClipboxHere = Boolean(
    clipboxDestDir && canMoveClipboxTo(clipbox.items, serverId, clipboxDestDir),
  );

  const closeSearchPanel = useCallback(() => {
    navActions.closeSearch();
    if (!isMobile) {
      requestAnimationFrame(() => focusActiveColumnEntry());
    }
  }, [isMobile, navActions]);

  const searchEntryCommands = useCallback(
    (entries: FsEntry[]) =>
      createSelectedCommands(
        entries,
        Math.max(0, activeContext.colIdx),
        {
          serverId,
          favoritePaths: favorites.paths,
          clipbox: clipbox.items,
          focusedPath: focused?.path ?? null,
          nextColumnPath: searchNextColumnPath,
        },
        {
          ...commandActions,
          select: (entry) => navActions.selectSearchEntry(entry, "single"),
        },
      ),
    [
      activeContext.colIdx,
      clipbox.items,
      commandActions,
      favorites.paths,
      focused?.path,
      navActions,
      searchNextColumnPath,
      serverId,
    ],
  );

  const searchNode = search ? (
    <SearchColumn
      serverId={serverId}
      search={search}
      showHidden={prefs.showHidden}
      nextColumnPath={searchNextColumnPath}
      focusedPath={focused?.path ?? null}
      selectedPaths={selectedPaths}
      hasInspector={Boolean(inspectorEntry)}
      pendingFocusPathRef={pendingFocusPathRef}
      favoritePaths={favorites.paths}
      clipboxPaths={clipboxPaths}
      savedSearches={searches.items}
      aiConfigured={searches.aiConfigured}
      focusSeq={searchFocusSeq}
      refreshSeq={searchRefreshSeq}
      isMobile={isMobile}
      onClose={closeSearchPanel}
      onFocusParentColumn={() =>
        searchPrefixEnd >= 0 ? focusColumnEntry(searchPrefixEnd) : focusActiveColumnEntry()
      }
      onStepIntoFolder={(entry) => {
        if (searchNextColumnPath !== entry.path) return;
        navFocusSeqRef.current += 1;
        const nextPath = navActions.stepIntoSearchFolder();
        if (nextPath) pendingFocusPathRef.current = nextPath;
      }}
      onFocusInspector={focusInspector}
      onUpdateSearch={navActions.updateSearch}
      onRunSaved={(saved) =>
        navActions.openSearch(search.rootPath, {
          kind: saved.kind,
          query: saved.query,
          ...(saved.regex && { regex: true }),
        })
      }
      onResultsChange={navActions.setSearchEntries}
      onSelectEntry={navActions.selectSearchEntry}
      onSaveSearch={searchActions.saveSearch}
      onDeleteSearch={(id) => void searchActions.deleteSearch(id)}
      entryCommands={searchEntryCommands}
    />
  ) : null;

  const inspectorNode = inspectorEntry ? (
    <InspectorColumn
      key={`${serverId}:${inspectorEntry.path}`}
      serverId={serverId}
      entry={inspectorEntry}
      folderItemCount={inspectedFolderCount}
      isMobile={isMobile}
      isFull={isInspectorFull}
      hotkeysEnabled={!overlayOpen && !isServerBlocked}
      onToggleFull={!isMobile ? toggleInspectorFull : undefined}
      onBack={isMobile && mobileUpTarget ? handleMobileBack : undefined}
      getCommands={getInspectorCommands}
      onClose={!isMobile && inspectFolder ? closeInspector : undefined}
    />
  ) : null;

  return (
    <VGroup h="full" isMax min_h={0} className="bg-page">
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        className="vui-hidden"
        onChange={(e) => {
          const targetDir =
            uploadTargetRef.current ||
            (isMobile ? mobileView.leafColumn?.path : columns[activeContext.colIdx]?.path);
          if (targetDir && e.target.files?.length) {
            void fileOps.uploadFiles(targetDir, e.target.files);
          }
          e.target.value = "";
        }}
      />

      <TopBar
        serverSelector={
          <ServerSelector
            open={serversOpen}
            onOpenChange={setServersOpen}
            serverId={serverId}
            servers={servers}
            serversLoading={serversLoading}
            configError={configError}
            onRefresh={() => void sessionActions.refreshServers()}
            onSelectServer={(id) => void sessionActions.switchServer(id)}
          />
        }
        leading={
          <>
            <FavoritesPopover
              open={favoritesOpen}
              onOpenChange={setFavoritesOpen}
              favorites={favorites.items}
              loading={favorites.loading}
              error={favorites.error}
              disabled={isServerBlocked}
              onRetry={() => void favActions.refreshFavorites()}
              onRefresh={() => void favActions.refreshFavorites()}
              onNavigate={navigateToPath}
              onRemove={(targetPath) => void favActions.toggleFavorites([targetPath], false)}
            />
            <ClipboxPopover
              open={clipboxOpen}
              onOpenChange={setClipboxOpen}
              clipbox={clipbox.items}
              currentServerId={serverId}
              servers={servers}
              serversLoading={serversLoading}
              destDir={clipboxDestDir}
              canCopyHere={canCopyClipboxHere}
              canMoveHere={canMoveClipboxHere}
              onApplyClipbox={(mode, destDir) =>
                void clipboxActions.applyClipbox(mode, serverId, destDir, (res) =>
                  navActions.applyMutation(res, serverId),
                )
              }
              onRefresh={() => void clipboxActions.refreshClipbox()}
              onNavigate={navigateToPath}
              onNavigateServer={(targetServerId, targetPath) =>
                void sessionActions.switchServer(targetServerId, targetPath)
              }
              onRemove={clipboxActions.removeFromClipbox}
              onClear={clipboxActions.clearClipbox}
            />
          </>
        }
        showHidden={prefs.showHidden}
        sortBy={prefs.sortBy}
        sortDir={prefs.sortDir}
        loading={loading}
        wsConnected={wsConnected}
        activities={
          <ActivitiesPopover
            open={activitiesOpen}
            onOpenChange={setActivitiesOpen}
            activities={activities}
            onCancel={cancelActivity}
          />
        }
        connectionError={midSessionError}
        isConnecting={isServerConnecting}
        onReconnect={() => void sessionActions.reconnectServer()}
        commandsDisabled={columns.length === 0 || isServerBlocked}
        runCommand={commands.run}
        onOpenCommands={openPalette}
        onNavigateRoot={() => {
          if (!isServerBlocked) navigateRoot();
        }}
      />

      <Line />

      {isServerConnecting ? (
        <VGroup isMax min_h={0} align="center" justify="center" pad="md">
          <VCard kind="elevated" w="full" max_w={24} pad="lg" gap="md">
            <Group align="center" gap="sm">
              <Spinner size="sm" />
              <Text size="sm" isBold>
                Connecting to {activeServer?.name ?? serverId}...
              </Text>
            </Group>
            {activeServer?.ssh && (
              <Text size="xs" kind="muted">
                {activeServer.ssh}
              </Text>
            )}
            <Group justify="end">
              <Button
                kind="bordered"
                size="sm"
                onClick={() => void sessionActions.switchServer(LOCAL_SERVER_ID)}
              >
                Switch to Local
              </Button>
            </Group>
          </VCard>
        </VGroup>
      ) : blockingError ? (
        <VGroup isMax min_h={0} align="center" justify="center" pad="md">
          <VCard kind="elevated" w="full" max_w={24} pad="lg" gap="md">
            <Text size="md" isBold>
              Unable to connect to {activeServer?.name ?? serverId}
            </Text>
            <Note kind="danger" size="xs">
              {blockingError}
            </Note>
            <Group justify="end" gap="sm">
              <Button
                kind="bordered"
                size="sm"
                onClick={() => void sessionActions.switchServer(LOCAL_SERVER_ID)}
              >
                Switch to Local
              </Button>
              {activeServer && (
                <Button
                  kind="primary"
                  size="sm"
                  onClick={() => void sessionActions.reconnectServer()}
                >
                  Retry
                </Button>
              )}
            </Group>
          </VCard>
        </VGroup>
      ) : isMobile ? (
        <VGroup isMax min_h={0} pad="xs" data-io-columns="">
          {inspectorNode ??
            (!inSearchSuffix ? searchNode : null) ??
            (mobileView.leafColumn ? (
              <FolderColumn
                key={mobileView.leafColumn.path}
                columnIndex={mobileView.leafColIdx}
                column={mobileView.leafColumn}
                entries={
                  mobileView.leafColIdx >= 0
                    ? (visibleEntriesByCol[mobileView.leafColIdx] ?? mobileView.leafColumn.entries)
                    : mobileView.leafColumn.entries
                }
                filter={mobileView.filter || undefined}
                onFilterChange={(next) =>
                  navActions.setColumnFilter(mobileView.leafColumn!.path, next)
                }
                focusedPath={mobileView.focused?.path ?? null}
                selectedPaths={mobileView.selectedPaths}
                pendingFocusPathRef={pendingFocusPathRef}
                isActive
                isMobile
                ancestors={columns}
                selectMode={selectMode}
                onToggleSelectMode={toggleSelectMode}
                onToggleSelectEntry={(entry) =>
                  navActions.toggleSelectPathInColumn(mobileView.leafColumn!.path, entry.path)
                }
                onSetSelectedPaths={(paths) =>
                  navActions.setSelection(paths, mobileView.leafColumn!.path)
                }
                onNavigateUp={mobileUpTarget ? handleMobileBack : undefined}
                onNavigateAncestor={navigateToPath}
                favoritePaths={favorites.paths}
                clipboxPaths={clipboxPaths}
                onSelectEntry={selectEntry}
                folderCommands={commands.folderFor}
                entryCommands={commands.selectedFor}
              />
            ) : null)}
        </VGroup>
      ) : (
        <Group isMax min_h={0} pad="xs" align="stretch" data-io-columns="">
          <SplitGroup
            id="workspace"
            gap="none"
            panels={[
              {
                id: "columns",
                defaultSize: "2fr",
                min_w: 14,
                show: !isInspectorFull,
                content: (
                  <ScrollArea orientation="horizontal" fade={false} stickToRight>
                    <Group ref={trackRef} isMax min_h={0} pad="xs" gap="sm" align="stretch">
                      {columns.map((col, index) => {
                        const isActiveCol = index === activeContext.colIdx;
                        const isSearchParent = index === searchPrefixEnd;
                        const colNextPath = isSearchParent
                          ? searchRootPath !== "/"
                            ? (searchRootPath ?? undefined)
                            : undefined
                          : columns[index + 1]?.path;
                        const colFilter = getColumnFilter(filters, col.path);
                        return (
                          <Fragment key={col.path}>
                            <FolderColumn
                              columnIndex={index}
                              column={col}
                              entries={visibleEntriesByCol[index] ?? col.entries}
                              filter={colFilter || undefined}
                              onFilterChange={
                                colFilter
                                  ? (next) => !next && navActions.clearFilter(col.path)
                                  : undefined
                              }
                              nextColumnPath={colNextPath}
                              focusedPath={focused?.path ?? null}
                              selectedPaths={selectedPaths}
                              tabTargetPath={isActiveCol ? focusTargetPath : undefined}
                              pendingFocusPathRef={pendingFocusPathRef}
                              isActive={isActiveCol}
                              favoritePaths={favorites.paths}
                              clipboxPaths={clipboxPaths}
                              onSelectEntry={selectEntry}
                              folderCommands={commands.folderFor}
                              entryCommands={commands.selectedFor}
                            />
                            {isSearchParent && searchNode}
                          </Fragment>
                        );
                      })}
                    </Group>
                  </ScrollArea>
                ),
              },
              {
                id: "inspector",
                defaultSize: "1fr",
                min_w: 14,
                show: Boolean(inspectorNode),
                content: inspectorNode && (
                  <Group isMax min_h={0} pad="xs" align="stretch">
                    {inspectorNode}
                  </Group>
                ),
              },
            ]}
          />
        </Group>
      )}

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        groups={commands.paletteGroups}
      />

      <ActionDialogs
        serverId={serverId}
        action={dialogAction}
        onClose={() => setDialogAction(null)}
        onCompleted={(res) => void navActions.applyMutation(res, serverId)}
        onDeleteEntries={(entries) => {
          clearSelectMode();
          void fileOps.deleteEntries(entries);
        }}
      />
    </VGroup>
  );
}

export function App() {
  const isDark = useTheme();
  const isMobile = useMobile();

  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    const next = faviconHref(isDark);
    if (link && link.getAttribute("href") !== next) link.href = next;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const color = isDark ? "#222426" : "#fbf9f8";
    if (themeColor && themeColor.content !== color) themeColor.content = color;
  }, [isDark]);

  useMobileKeyboardVars(isMobile);

  const activitiesState = useActivities();
  const workspace = useWorkspace({ runActivity: activitiesState.runActivity });

  return (
    <QueryClientProvider client={workspace.queryClient}>
      <Workspace
        key={workspace.session.serverId}
        workspace={workspace}
        activitiesState={activitiesState}
        isMobile={isMobile}
      />
    </QueryClientProvider>
  );
}
