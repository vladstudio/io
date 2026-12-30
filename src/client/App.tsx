import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import {
  Button,
  Group,
  Line,
  Note,
  ScrollArea,
  Spinner,
  Text,
  VCard,
  VGroup,
  useMobile,
  useTheme,
} from "vui";
import { LOCAL_SERVER_ID, isServerDisconnected, type FsEntry } from "../shared/types";
import { canCopyClipboxTo, canMoveClipboxTo, clipboxPathsForServer, useClipbox } from "./clipbox";
import { useCommandRegistry, type CommandActions } from "./commands";
import { ActionDialogs, type DialogAction } from "./components/ActionDialogs";
import { ActivitiesPopover } from "./components/ActivitiesPopover";
import { CommandPalette } from "./components/CommandPalette";
import { FolderColumn } from "./components/FolderColumn";
import { InspectorColumn } from "./components/InspectorColumn";
import { ClipboxPopover, FavoritesPopover } from "./components/PathListPopover";
import { ServerSelector } from "./components/ServerSelector";
import { TopBar } from "./components/TopBar";
import { getColumnFilter } from "./hooks/columnFilters";
import { useActivities } from "./hooks/useActivities";
import { useColumns, type ListQuery, type SelectMode } from "./hooks/useColumns";
import { useServers } from "./hooks/useServers";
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
    ),
  );
}

function isInBlockingOverlayForPalette(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (el?.closest?.("[data-io-command-palette]")) return false;
  return isInOverlay(e);
}

function isNavKey(hotkey: string): boolean {
  return (
    hotkey === "up" ||
    hotkey === "down" ||
    hotkey === "left" ||
    hotkey === "right" ||
    hotkey === "shift+up" ||
    hotkey === "shift+down"
  );
}

function isInColumnsContext(target: EventTarget | null): boolean {
  if (!target || target === document.body || target === document.documentElement) return true;
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("[data-io-columns]")) && !target.closest("[data-io-inspector]");
}

function isSpaceContext(target: EventTarget | null): boolean {
  if (!isInColumnsContext(target)) return false;
  if (!(target instanceof Element)) return true;
  return !target.closest("button:not([data-io-entry]), a[href]");
}

const NAV_AND_ACTION_KEYS = [
  "down",
  "up",
  "right",
  "left",
  "shift+down",
  "shift+up",
  "space",
  "slash",
  "backspace",
  "delete",
  "escape",
];

interface WorkspaceProps {
  serversState: ReturnType<typeof useServers>;
  activitiesState: ReturnType<typeof useActivities>;
  clipboxState: ReturnType<typeof useClipbox>;
  prefs: ListQuery;
  onPrefsChange: (next: ListQuery) => void;
  isMobile: boolean;
}

function Workspace({
  serversState,
  activitiesState,
  clipboxState,
  prefs,
  onPrefsChange,
  isMobile,
}: WorkspaceProps) {
  const [dialogAction, setDialogAction] = useState<DialogAction | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [serversOpen, setServersOpen] = useState(false);
  const [favoritesOpen, setFavoritesOpen] = useState(false);
  const [clipboxOpen, setClipboxOpen] = useState(false);
  const [activitiesOpen, setActivitiesOpen] = useState(false);

  const {
    serverId,
    initialPath,
    clearFilterOnInit,
    activeServer,
    servers,
    serversLoading,
    configError,
    refreshServers,
    switchServer,
    reconnectServer,
    reportWorkspacePath,
  } = serversState;
  const { activities, runActivity, cancelActivity } = activitiesState;
  const { clipbox, refreshClipbox, toggleClipbox, removeFromClipbox, clearClipbox, applyClipbox } =
    clipboxState;

  const clipboxPaths = useMemo(() => clipboxPathsForServer(clipbox, serverId), [clipbox, serverId]);

  const serverReady = Boolean(
    activeServer && (activeServer.kind === "local" || activeServer.status === "connected"),
  );

  const {
    columns,
    visibleEntriesByCol,
    activeContext,
    batchSelectedEntries,
    focused,
    selectedPaths,
    inspectFolder,
    favorites,
    favoritesLoading,
    favoritesError,
    favoritePaths,
    filters,
    filter,
    loading,
    wsConnected,
    setInspectFolder,
    openFolderInfo,
    refreshFavorites,
    toggleFavorites,
    setShowHidden,
    setSortBy,
    setSortDir,
    getActiveFilter,
    setFilter,
    setColumnFilter,
    clearFilter,
    openEntry,
    moveFocus,
    toggleFocusedSelection,
    resetSelectionToFocused,
    toggleSelectPathInColumn,
    setSelection,
    navigateTo,
    refreshAll,
    updateEntry,
    applyMutation,
    uploadFiles,
    duplicateEntries,
    downloadArchive,
    deleteEntries,
    compressEntries,
    unzipEntries,
  } = useColumns({
    serverId,
    serverReady,
    initialPath,
    clearFilterOnInit,
    prefs,
    onPrefsChange,
    onRefreshServers: refreshServers,
    onActivePathChange: reportWorkspacePath,
    clipbox: clipboxState,
    runActivity,
  });

  useEffect(() => {
    if (clipbox.length === 0 && clipboxOpen) setClipboxOpen(false);
  }, [clipbox.length, clipboxOpen]);

  useEffect(() => {
    if (activities.length === 0 && activitiesOpen) setActivitiesOpen(false);
  }, [activities.length, activitiesOpen]);

  const trackRef = useRef<HTMLDivElement>(null);
  const hasScrolledRef = useRef(false);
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
      }),
    [batchSelectedEntries, columns, filters, focused, inspectFolder],
  );
  const inspectorEntry = mobileView.inspectorEntry;
  const mobileLeafPath = mobileView.leafColumn?.path ?? "";

  const prevInspectFolderRef = useRef<FsEntry | null>(null);
  const clearSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelection([]);
  }, [setSelection]);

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

  const columnKey = `${columns.length}:${inspectorEntry?.path ?? focused?.path ?? ""}`;

  useEffect(() => {
    if (isMobile || !columns.length) return;
    const viewport = trackRef.current?.closest(".scroll-area-viewport");
    if (!viewport) return;
    const behavior = hasScrolledRef.current ? "smooth" : "instant";
    hasScrolledRef.current = true;
    viewport.scrollTo({ left: viewport.scrollWidth, behavior });
  }, [columnKey, isMobile, columns.length]);

  const navigateToPath = useCallback(
    (targetPath: string, opts?: { replace?: boolean }) => {
      const shouldFocus = !isMobile;
      pendingFocusPathRef.current = shouldFocus ? targetPath : null;
      const focusSeq = ++navFocusSeqRef.current;
      void navigateTo(targetPath, opts).then((committed) => {
        if (!shouldFocus || !committed || focusSeq !== navFocusSeqRef.current) return;
        requestAnimationFrame(() => {
          if (focusSeq !== navFocusSeqRef.current) return;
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
    [isMobile, navigateTo],
  );

  const selectEntry = useCallback(
    (entry: FsEntry, colIdx: number, mode: SelectMode) => {
      navFocusSeqRef.current += 1;
      void openEntry(entry, colIdx, mode);
    },
    [openEntry],
  );

  const toggleSelectMode = useCallback(() => {
    if (selectMode) {
      clearSelectMode();
      return;
    }
    setSelection([]);
    setSelectMode(true);
  }, [clearSelectMode, selectMode, setSelection]);

  const closeInspector = useCallback(() => setInspectFolder(null), [setInspectFolder]);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const navigateRoot = useCallback(() => navigateToPath("/"), [navigateToPath]);

  const mobileUpTarget = useMemo(
    () =>
      resolveMobileUpTarget({
        inspectFolder,
        inspectorEntry,
        leafColumn: mobileView.leafColumn,
      }),
    [inspectFolder, inspectorEntry, mobileView.leafColumn],
  );

  const handleMobileBack = useCallback(() => {
    if (!mobileUpTarget) return;
    navigateUpMobile(mobileUpTarget, {
      closeInspectFolder: closeInspector,
      navigate: navigateToPath,
    });
  }, [closeInspector, mobileUpTarget, navigateToPath]);

  const activeColumn = columns[activeContext.colIdx];
  const nextColumnPath =
    activeContext.colIdx >= 0 ? columns[activeContext.colIdx + 1]?.path : undefined;

  const effectiveActiveColumn = isMobile ? mobileView.activeColumn : activeColumn;
  const effectiveActiveColIdx = isMobile ? mobileView.activeColIdx : activeContext.colIdx;

  const commandActions = useMemo<CommandActions>(
    () => ({
      select: selectEntry,
      openDialog: setDialogAction,
      duplicate: (entries) => void duplicateEntries(entries),
      compress: (entries) => void compressEntries(entries),
      unzip: (entries) => void unzipEntries(entries),
      requestUpload: (dirPath) => {
        uploadTargetRef.current = dirPath;
        uploadInputRef.current?.click();
      },
      inspectFolder: (dirPath) => void openFolderInfo(dirPath),
      toggleFavorites: (paths, add) => void toggleFavorites(paths, add),
      toggleClipbox: (entries, add) => toggleClipbox(serverId, entries, add),
      applyClipbox: (mode, destDir) => void applyClipbox(mode, serverId, destDir, applyMutation),
      openSearch: (dirPath) => {
        pendingFocusPathRef.current = null;
        setDialogAction({ kind: "search", dirPath });
      },
      navigate: navigateToPath,
      refresh: refreshAll,
      setShowHidden,
      setSortBy,
      setSortDir,
      clearFilter: () => clearFilter(isMobile ? effectiveActiveColumn?.path : undefined),
      closeInspector,
      clearSelection: isMobile ? () => setSelection([]) : resetSelectionToFocused,
      openFavorites: () => {
        void refreshFavorites();
        setFavoritesOpen(true);
      },
      openClipbox: () => {
        void refreshClipbox();
        setClipboxOpen(true);
      },
      openActivities: () => setActivitiesOpen(true),
      clearClipbox,
      switchServer: (id) => void switchServer(id),
      reconnectServer: () => void reconnectServer(),
      downloadArchive: (paths) => void downloadArchive(paths),
    }),
    [
      applyClipbox,
      applyMutation,
      clearClipbox,
      clearFilter,
      closeInspector,
      compressEntries,
      downloadArchive,
      duplicateEntries,
      effectiveActiveColumn?.path,
      isMobile,
      navigateToPath,
      openFolderInfo,
      reconnectServer,
      refreshAll,
      refreshClipbox,
      refreshFavorites,
      resetSelectionToFocused,
      selectEntry,
      serverId,
      setSelection,
      setShowHidden,
      setSortBy,
      setSortDir,
      switchServer,
      toggleClipbox,
      toggleFavorites,
      unzipEntries,
    ],
  );

  useEffect(() => {
    if (paletteOpen) void refreshFavorites();
  }, [paletteOpen, refreshFavorites]);

  const commands = useCommandRegistry(
    {
      serverId,
      servers,
      activeColumn: effectiveActiveColumn,
      activeColIdx: effectiveActiveColIdx,
      nextColumnPath: isMobile ? undefined : nextColumnPath,
      batchSelectedEntries: isMobile ? mobileView.batchSelectedEntries : batchSelectedEntries,
      favorites,
      favoritePaths,
      clipbox,
      activitiesCount: activities.length,
      showHidden: prefs.showHidden,
      sortDir: prefs.sortDir,
      filter: isMobile ? mobileView.filter : filter,
      inspectFolder,
      focused: isMobile ? mobileView.focused : focused,
      selectedPaths: isMobile ? mobileView.selectedPaths : selectedPaths,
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
      if (!ev.repeat) {
        commands.run(hotkey === "mod+f" ? "global.search" : "global.toggle-hidden");
      }
    },
    {
      enabled: columns.length > 0 && !isServerBlocked && !overlayOpen,
      enableOnFormTags: ["INPUT"],
      preventDefault: true,
      ignoreEventWhen: isInOverlay,
    },
  );

  useTypeFilter({
    enabled: !isMobile && !isServerBlocked && !overlayOpen && columns.length > 0,
    filter: getActiveFilter,
    setFilter,
    ignoreEvent: isInOverlay,
  });

  useHotkeys(
    NAV_AND_ACTION_KEYS,
    (ev, { hotkey }) => {
      if (isNavKey(hotkey) && !isInColumnsContext(ev.target)) return;
      if (hotkey === "space" && !isSpaceContext(ev.target)) return;
      const focusAfterNav =
        ev.target instanceof Element && Boolean(ev.target.closest("[data-io-entry]"));

      if (hotkey === "up" || hotkey === "down" || hotkey === "left" || hotkey === "right") {
        navFocusSeqRef.current += 1;
        const nextPath = moveFocus(hotkey);
        if (nextPath && focusAfterNav) pendingFocusPathRef.current = nextPath;
      } else if (hotkey === "shift+up" || hotkey === "shift+down") {
        navFocusSeqRef.current += 1;
        const nextPath = moveFocus(hotkey === "shift+up" ? "up" : "down", true);
        if (nextPath && focusAfterNav) pendingFocusPathRef.current = nextPath;
      } else if (hotkey === "space") {
        if (!ev.repeat) toggleFocusedSelection();
      } else if (hotkey === "slash") {
        commands.run("global.search");
      } else if (hotkey === "backspace" || hotkey === "delete") {
        if (hotkey === "backspace" && getActiveFilter().length > 0) return;
        commands.run("selected.delete");
      } else if (hotkey === "escape") {
        void (
          commands.run("global.clear-filter") ||
          commands.run("global.close-inspector") ||
          commands.run("global.clear-selection")
        );
      }
    },
    {
      enabled: !isMobile && !isServerBlocked && !overlayOpen && columns.length > 0,
      preventDefault: (ev, { hotkey }) =>
        hotkey === "space"
          ? isSpaceContext(ev.target)
          : !isNavKey(hotkey) || isInColumnsContext(ev.target),
      ignoreEventWhen: (ev) => isInOverlay(ev) || ev.defaultPrevented,
    },
  );

  const inspectedFolderCount = inspectFolder
    ? columns.find((c) => c.path === inspectFolder.path)?.entries.length
    : undefined;

  const clipboxDestCol = isMobile ? mobileView.leafColumn : activeColumn;
  const clipboxDestDir = clipboxDestCol && !clipboxDestCol.error ? clipboxDestCol.path : undefined;
  const canCopyClipboxHere = Boolean(
    clipboxDestDir && canCopyClipboxTo(clipbox, serverId, clipboxDestDir),
  );
  const canMoveClipboxHere = Boolean(
    clipboxDestDir && canMoveClipboxTo(clipbox, serverId, clipboxDestDir),
  );

  const inspectorNode = inspectorEntry ? (
    <InspectorColumn
      serverId={serverId}
      entry={inspectorEntry}
      folderItemCount={inspectedFolderCount}
      isMobile={isMobile}
      onBack={isMobile && mobileUpTarget ? handleMobileBack : undefined}
      getCommands={getInspectorCommands}
      onClose={!isMobile && inspectFolder ? closeInspector : undefined}
      onEntryUpdated={updateEntry}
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
            void uploadFiles(targetDir, e.target.files);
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
            onRefresh={() => void refreshServers()}
            onSelectServer={(id) => void switchServer(id)}
          />
        }
        leading={
          <>
            <FavoritesPopover
              open={favoritesOpen}
              onOpenChange={setFavoritesOpen}
              favorites={favorites}
              loading={favoritesLoading}
              error={favoritesError}
              disabled={isServerBlocked}
              onRetry={() => void refreshFavorites()}
              onRefresh={() => void refreshFavorites()}
              onNavigate={navigateToPath}
              onRemove={(targetPath) => void toggleFavorites([targetPath], false)}
            />
            <ClipboxPopover
              open={clipboxOpen}
              onOpenChange={setClipboxOpen}
              clipbox={clipbox}
              currentServerId={serverId}
              servers={servers}
              serversLoading={serversLoading}
              destDir={clipboxDestDir}
              canCopyHere={canCopyClipboxHere}
              canMoveHere={canMoveClipboxHere}
              onApplyClipbox={(mode, destDir) =>
                void applyClipbox(mode, serverId, destDir, applyMutation)
              }
              onRefresh={() => void refreshClipbox()}
              onNavigate={navigateToPath}
              onNavigateServer={(targetServerId, targetPath) =>
                void switchServer(targetServerId, targetPath)
              }
              onRemove={removeFromClipbox}
              onClear={clearClipbox}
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
        onReconnect={() => void reconnectServer()}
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
              <Button kind="bordered" size="sm" onClick={() => void switchServer(LOCAL_SERVER_ID)}>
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
              <Button kind="bordered" size="sm" onClick={() => void switchServer(LOCAL_SERVER_ID)}>
                Switch to Local
              </Button>
              {activeServer && (
                <Button kind="primary" size="sm" onClick={() => void reconnectServer()}>
                  Retry
                </Button>
              )}
            </Group>
          </VCard>
        </VGroup>
      ) : isMobile ? (
        <VGroup isMax min_h={0} pad="xs" data-io-columns="">
          {inspectorNode ??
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
                onFilterChange={(next) => setColumnFilter(mobileView.leafColumn!.path, next)}
                focusedPath={mobileView.focused?.path ?? null}
                selectedPaths={mobileView.selectedPaths}
                pendingFocusPathRef={pendingFocusPathRef}
                isActive
                isMobile
                ancestors={columns}
                selectMode={selectMode}
                onToggleSelectMode={toggleSelectMode}
                onToggleSelectEntry={(entry) =>
                  toggleSelectPathInColumn(mobileView.leafColumn!.path, entry.path)
                }
                onSetSelectedPaths={(paths) => setSelection(paths, mobileView.leafColumn!.path)}
                onNavigateUp={mobileUpTarget ? handleMobileBack : undefined}
                onNavigateAncestor={navigateToPath}
                favoritePaths={favoritePaths}
                clipboxPaths={clipboxPaths}
                onSelectEntry={selectEntry}
                folderCommands={commands.folderFor}
                entryCommands={commands.selectedFor}
              />
            ) : null)}
        </VGroup>
      ) : (
        <ScrollArea orientation="horizontal" fade={false} data-io-columns="">
          <Group ref={trackRef} isMax min_h={0} pad={["md", "sm"]} gap="sm" align="stretch">
            {columns.map((col, index) => {
              const isActiveCol = index === activeContext.colIdx;
              const nextCol = columns[index + 1];
              const colFilter = getColumnFilter(filters, col.path);
              return (
                <FolderColumn
                  key={col.path}
                  columnIndex={index}
                  column={col}
                  entries={visibleEntriesByCol[index] ?? col.entries}
                  filter={colFilter || undefined}
                  onFilterChange={colFilter ? (next) => !next && clearFilter(col.path) : undefined}
                  nextColumnPath={nextCol?.path}
                  focusedPath={focused?.path ?? null}
                  selectedPaths={selectedPaths}
                  tabTargetPath={isActiveCol ? focusTargetPath : undefined}
                  pendingFocusPathRef={pendingFocusPathRef}
                  isActive={isActiveCol}
                  favoritePaths={favoritePaths}
                  clipboxPaths={clipboxPaths}
                  onSelectEntry={selectEntry}
                  folderCommands={commands.folderFor}
                  entryCommands={commands.selectedFor}
                />
              );
            })}
            {inspectorNode}
          </Group>
        </ScrollArea>
      )}

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        groups={commands.paletteGroups}
      />

      <ActionDialogs
        serverId={serverId}
        action={dialogAction}
        showHidden={prefs.showHidden}
        onClose={() => setDialogAction(null)}
        onCompleted={(res) => void applyMutation(res)}
        onDeleteEntries={(entries) => {
          clearSelectMode();
          void deleteEntries(entries);
        }}
        onNavigate={navigateToPath}
      />
    </VGroup>
  );
}

export function App() {
  const isDark = useTheme();
  const isMobile = useMobile();
  const [prefs, setPrefs] = useState<ListQuery>({
    showHidden: true,
    sortBy: "name",
    sortDir: "asc",
  });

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
  const serversState = useServers();
  const clipboxState = useClipbox({
    servers: serversState.servers,
    onRefreshServers: serversState.refreshServers,
    runActivity: activitiesState.runActivity,
  });

  return (
    <Workspace
      key={serversState.serverId}
      serversState={serversState}
      activitiesState={activitiesState}
      clipboxState={clipboxState}
      prefs={prefs}
      onPrefsChange={setPrefs}
      isMobile={isMobile}
    />
  );
}
