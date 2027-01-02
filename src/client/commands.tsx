import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  type ComponentType,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  IconArchiveExport,
  IconArrowRight,
  IconBookmark,
  IconBox,
  IconBoxMinus,
  IconBoxPlus,
  IconChartActivity,
  IconCheckList,
  IconChevronMaximizeDiagonal,
  IconChevronMinimizeDiagonal,
  IconCircleInfo,
  IconClipboardContent,
  IconCloudUpload,
  IconCopy,
  IconDownload,
  IconDuplicate,
  IconEye,
  IconEyeSlash,
  IconFileAlert,
  IconFilePlus,
  IconFileZip,
  IconFolder,
  IconFolderDownload,
  IconFolderPlus,
  IconLaptop,
  IconPencil,
  IconPowerOff,
  IconRefresh,
  IconSearchContent,
  IconServer,
  IconSortAlphaAscending,
  IconSortArrows,
  IconSortDateDescending,
  IconSortNumDescending,
  IconSparkle,
  IconStar,
  IconStarMinus,
  IconStarPlus,
  IconTrash,
  IconX,
  Text,
  VGroup,
  copyToClipboard,
  toast,
} from "vui";
import {
  LOCAL_SERVER_ID,
  fileExtension,
  fileUrl,
  isDirEntry,
  isFileEntry,
  isServerDisconnected,
  parentDir,
  type ClipboxItemRef,
  type DirListing,
  type FavoriteEntry,
  type FsEntry,
  type SavedSearch,
  type ServerInfo,
  type SortBy,
  type SortDir,
} from "../shared/types";
import { canCopyClipboxTo, canMoveClipboxTo, clipboxPathsForServer } from "./clipbox";
import type { DialogAction } from "./components/ActionDialogs";
import { copyEntryContent, getCopyContentKind, type CopyContentKind } from "./copyContent";
import { EntryIcon } from "./fileIcon";
import { triggerDownload } from "./hooks/useActivities";
import type { SelectMode } from "./store";

export const COMMAND_KBDS = {
  palette: "⌘K",
  search: "⌘F",
  selectAll: "⌘A",
  toggleFull: "⌘↵",
  toggleHidden: "⌘.",
  delete: "⌫",
  escape: "Esc",
  goRoot: "⌘/",
  newFolder: "⌘⌥N",
  newFile: "⌘⌥⇧N",
  upload: "⌘U",
  folderInfo: "⌘I",
  toggleFavorite: "⌘⇧S",
  download: "⌘⇧D",
  copyClipboxHere: "⌘V",
  moveClipboxHere: "⌘⌥V",
  copyPath: "⌘⌥C",
  refresh: "⌘⌥R",
  sortName: "⌘⌥1",
  sortMtime: "⌘⌥2",
  sortSize: "⌘⌥3",
  toggleSortDir: "⌘⌥4",
  openFavorites: "⌘B",
  openClipbox: "⌘⇧X",
  clearClipbox: "⌘⇧⌫",
  openActivities: "⌘⌥A",
  openServers: "⌘⌥S",
  rename: "⌘⇧E",
  duplicate: "⌘D",
  compress: "⌘⇧Z",
  unzip: "⌘⌥Z",
  stageClipbox: "⌘C",
  editFile: "⌘E",
  toggleMarkdown: "⌘⇧V",
} as const;

export type CommandScope = "global" | "focused" | "selected" | "favorite" | "saved";

export interface Command {
  id: string;
  scope: CommandScope;
  section?: string;
  label: string;
  menuLabel?: string;
  icon?: ReactNode;
  hint?: ReactNode;
  kbd?: string | readonly string[];
  keywords?: string[];
  danger?: boolean;
  /** Runs synchronously on pick instead of waiting for palette close (e.g. file input click). */
  immediate?: boolean;
  run: () => void | Promise<unknown>;
}

export interface CommandGroup {
  id: string;
  label?: string;
  items: Command[];
}

export interface CommandActions {
  select: (entry: FsEntry, columnIndex: number, mode: SelectMode) => void;
  openDialog: (action: DialogAction) => void;
  duplicate: (entries: FsEntry[]) => void;
  compress: (entries: FsEntry[]) => void;
  unzip: (entries: FsEntry[]) => void;
  requestUpload: (dirPath: string) => void;
  inspectFolder: (dirPath: string) => void;
  toggleFavorites: (paths: string[], add: boolean) => void;
  toggleClipbox: (entries: FsEntry[], add: boolean) => void;
  applyClipbox: (mode: "copy" | "move", destDir: string) => void;
  openSearch: (
    dirPath: string,
    preset?: { kind: "filter" | "ai"; query: string; regex?: boolean },
  ) => void;
  navigate: (path: string) => void;
  refresh: () => void;
  setShowHidden: (updater: SetStateAction<boolean>) => void;
  setSortBy: (sort: SortBy) => void;
  setSortDir: (dir: SortDir) => void;
  clearFilter: () => void;
  closeInspector: () => void;
  toggleFull?: () => void;
  clearSelection: () => void;
  selectAll?: () => void;
  openFavorites: () => void;
  openClipbox: () => void;
  openActivities?: () => void;
  openServers?: () => void;
  clearClipbox: () => void;
  switchServer?: (id: string) => void;
  reconnectServer?: () => void;
  restart?: () => void;
  copy?: (text: string, label: string) => void;
  copyContent?: (
    entry: FsEntry,
    kind: CopyContentKind,
    serverId: string,
  ) => void | Promise<unknown>;
  download?: (url: string) => void;
  downloadArchive: (paths: string[]) => void;
}

export interface CommandState {
  serverId?: string;
  servers?: readonly ServerInfo[];
  activeColumn?: DirListing;
  activeColIdx: number;
  nextColumnPath?: string;
  batchSelectedEntries: readonly FsEntry[];
  favorites?: readonly FavoriteEntry[];
  favoritePaths: ReadonlySet<string>;
  savedSearches?: readonly SavedSearch[];
  clipbox: readonly ClipboxItemRef[];
  activitiesCount?: number;
  showHidden: boolean;
  sortDir: SortDir;
  filter: string;
  inspectFolder: FsEntry | null;
  focused: FsEntry | null;
  selectedPaths: readonly string[];
  canSelectAll?: boolean;
  inspectorFull?: boolean;
  canToggleFull?: boolean;
}

const EMPTY_GROUPS: CommandGroup[] = [];

function toggleCollectionLabel(name: string, count: number, remove: boolean): string {
  const action = remove ? "Remove" : "Add";
  const prep = remove ? "from" : "to";
  return count > 1 ? `${action} ${count} ${prep} ${name}` : `${action} ${prep} ${name}`;
}

function clipboxDestinationCommands(
  destDir: string,
  hint: string,
  scope: CommandScope,
  serverId: string,
  clipbox: readonly ClipboxItemRef[],
  applyClipbox: CommandActions["applyClipbox"],
): Command[] {
  const out: Command[] = [];
  if (canCopyClipboxTo(clipbox, serverId, destDir)) {
    out.push({
      id: `${scope}.copy-clipbox-here`,
      scope,
      section: "clipbox",
      label: "Copy Clipbox Here",
      icon: <IconCopy size="xs" />,
      hint,
      kbd: scope === "global" ? COMMAND_KBDS.copyClipboxHere : undefined,
      keywords: ["paste", "clipbox", "copy"],
      run: () => applyClipbox("copy", destDir),
    });
  }
  if (canMoveClipboxTo(clipbox, serverId, destDir)) {
    out.push({
      id: `${scope}.move-clipbox-here`,
      scope,
      section: "clipbox",
      label: "Move Clipbox Here",
      icon: <IconArrowRight size="xs" />,
      hint,
      kbd: scope === "global" ? COMMAND_KBDS.moveClipboxHere : undefined,
      keywords: ["paste", "clipbox", "move", "cut"],
      run: () => applyClipbox("move", destDir),
    });
  }
  return out;
}

export function createFolderCommands(
  column: DirListing,
  opts: {
    serverId?: string;
    favoritePaths: ReadonlySet<string>;
    clipbox: readonly ClipboxItemRef[];
    inspectingPath?: string | null;
  },
  actions: CommandActions,
): Command[] {
  const { serverId = LOCAL_SERVER_ID, favoritePaths, clipbox, inspectingPath } = opts;
  const copy = actions.copy ?? copyToClipboard;
  const colFavorited = favoritePaths.has(column.path);
  const colHint = column.name;

  const commands: Command[] = [
    {
      id: "global.new-folder",
      scope: "global",
      section: "folder",
      label: "New Folder",
      icon: <IconFolderPlus size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.newFolder,
      keywords: ["mkdir", "create folder", "directory"],
      run: () => actions.openDialog({ kind: "mkdir", dirPath: column.path }),
    },
    {
      id: "global.new-file",
      scope: "global",
      section: "folder",
      label: "New File",
      icon: <IconFilePlus size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.newFile,
      keywords: ["touch", "create file"],
      run: () => actions.openDialog({ kind: "touch", dirPath: column.path }),
    },
    {
      id: "global.upload",
      scope: "global",
      section: "folder",
      label: "Upload Files",
      icon: <IconCloudUpload size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.upload,
      keywords: ["import", "add files"],
      immediate: true,
      run: () => actions.requestUpload(column.path),
    },
    {
      id: "global.search",
      scope: "global",
      section: "folder",
      label: "Search in Folder",
      menuLabel: "Search",
      icon: <IconSearchContent size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.search,
      keywords: ["find", "glob", "search", "/"],
      run: () => actions.openSearch(column.path),
    },
  ];

  if (inspectingPath !== column.path) {
    commands.push({
      id: "global.folder-info",
      scope: "global",
      section: "folder",
      label: "Folder Info",
      icon: <IconCircleInfo size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.folderInfo,
      keywords: ["inspect", "metadata", "permissions", "stats"],
      run: () => actions.inspectFolder(column.path),
    });
  }

  if (!column.error || colFavorited) {
    commands.push({
      id: "global.toggle-favorite-folder",
      scope: "global",
      section: "folder",
      label: colFavorited ? "Remove Folder from Favorites" : "Add Folder to Favorites",
      menuLabel: colFavorited ? "Remove from Favorites" : "Add to Favorites",
      icon: colFavorited ? <IconStarMinus size="xs" /> : <IconStarPlus size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.toggleFavorite,
      keywords: ["star", "bookmark", "favorite"],
      run: () => actions.toggleFavorites([column.path], !colFavorited),
    });
  }

  if (column.path !== "/") {
    commands.push({
      id: "global.download-folder",
      scope: "global",
      section: "folder",
      label: "Download Folder (.zip)",
      menuLabel: "Download .zip",
      icon: <IconFolderDownload size="xs" />,
      hint: colHint,
      kbd: COMMAND_KBDS.download,
      keywords: ["archive", "zip", "export"],
      run: () => actions.downloadArchive([column.path]),
    });
  }

  if (!column.error) {
    commands.push(
      ...clipboxDestinationCommands(
        column.path,
        colHint,
        "global",
        serverId,
        clipbox,
        actions.applyClipbox,
      ),
    );
  }

  commands.push({
    id: "global.copy-folder-path",
    scope: "global",
    section: "path",
    label: "Copy Folder Path",
    menuLabel: "Copy Path",
    icon: <IconCopy size="xs" />,
    hint: colHint,
    kbd: COMMAND_KBDS.copyPath,
    keywords: ["clipboard", "pwd", "location"],
    run: () => copy(column.path, "path"),
  });

  return commands;
}

export function createGlobalCommands(state: CommandState, actions: CommandActions): Command[] {
  const {
    serverId = LOCAL_SERVER_ID,
    servers = [],
    activeColumn: column,
    favoritePaths,
    clipbox,
    activitiesCount = 0,
    showHidden,
    sortDir,
    filter,
    inspectFolder,
    focused,
    selectedPaths,
  } = state;
  const commands: Command[] = column
    ? createFolderCommands(
        column,
        { serverId, favoritePaths, clipbox, inspectingPath: inspectFolder?.path },
        actions,
      )
    : [];

  const selectionReset = focused
    ? selectedPaths.length === 1 && selectedPaths[0] === focused.path
    : selectedPaths.length === 0;
  const visibleCount = column
    ? showHidden
      ? column.entries.length
      : column.entries.filter((e) => !e.isHidden).length
    : 0;
  const showSelectAll = Boolean(
    actions.selectAll &&
    column &&
    !column.error &&
    filter.length === 0 &&
    (state.canSelectAll ?? (visibleCount > 0 && state.batchSelectedEntries.length < visibleCount)),
  );

  if (filter.length > 0) {
    commands.push({
      id: "global.clear-filter",
      scope: "global",
      section: "state",
      label: "Clear Column Filter",
      icon: <IconX size="xs" />,
      kbd: COMMAND_KBDS.escape,
      keywords: ["filter", "reset"],
      run: actions.clearFilter,
    });
  }

  if (inspectFolder) {
    commands.push({
      id: "global.close-inspector",
      scope: "global",
      section: "state",
      label: "Close Folder Info",
      icon: <IconX size="xs" />,
      kbd: COMMAND_KBDS.escape,
      keywords: ["inspector", "close", "info"],
      run: actions.closeInspector,
    });
  }

  if (actions.toggleFull && state.canToggleFull) {
    commands.push({
      id: "global.toggle-full",
      scope: "global",
      section: "state",
      label: state.inspectorFull ? "Exit Full View" : "Full View",
      icon: state.inspectorFull ? (
        <IconChevronMinimizeDiagonal size="xs" />
      ) : (
        <IconChevronMaximizeDiagonal size="xs" />
      ),
      kbd: COMMAND_KBDS.toggleFull,
      keywords: ["full", "expand", "maximize", "fullscreen", "preview", "zen"],
      run: actions.toggleFull,
    });
  }

  if (showSelectAll) {
    commands.push({
      id: "global.select-all",
      scope: "global",
      section: "state",
      label: "Select All",
      icon: <IconCheckList size="xs" />,
      hint: column!.name,
      kbd: COMMAND_KBDS.selectAll,
      keywords: ["select all", "all", "batch"],
      run: actions.selectAll!,
    });
  }

  if (!selectionReset) {
    commands.push({
      id: "global.clear-selection",
      scope: "global",
      section: "state",
      label: "Clear Selection",
      icon: <IconX size="xs" />,
      kbd: COMMAND_KBDS.escape,
      keywords: ["deselect", "reset selection"],
      run: actions.clearSelection,
    });
  }

  commands.push(
    {
      id: "global.refresh",
      scope: "global",
      section: "view",
      label: "Refresh",
      icon: <IconRefresh size="xs" />,
      kbd: COMMAND_KBDS.refresh,
      keywords: ["reload", "sync"],
      run: actions.refresh,
    },
    {
      id: "global.toggle-hidden",
      scope: "global",
      section: "view",
      label: showHidden ? "Hide Dotfiles" : "Show Dotfiles",
      menuLabel: "Show dotfiles",
      icon: showHidden ? <IconEyeSlash size="xs" /> : <IconEye size="xs" />,
      kbd: COMMAND_KBDS.toggleHidden,
      keywords: ["hidden", "dotfiles", "toggle"],
      run: () => actions.setShowHidden((prev) => !prev),
    },
    {
      id: "global.sort-name",
      scope: "global",
      section: "sort",
      label: "Sort by Name",
      icon: <IconSortAlphaAscending size="xs" />,
      kbd: COMMAND_KBDS.sortName,
      keywords: ["order", "alphabetical"],
      run: () => actions.setSortBy("name"),
    },
    {
      id: "global.sort-mtime",
      scope: "global",
      section: "sort",
      label: "Sort by Modified",
      icon: <IconSortDateDescending size="xs" />,
      kbd: COMMAND_KBDS.sortMtime,
      keywords: ["order", "date", "time", "recent"],
      run: () => actions.setSortBy("mtime"),
    },
    {
      id: "global.sort-size",
      scope: "global",
      section: "sort",
      label: "Sort by Size",
      icon: <IconSortNumDescending size="xs" />,
      kbd: COMMAND_KBDS.sortSize,
      keywords: ["order", "bytes"],
      run: () => actions.setSortBy("size"),
    },
    {
      id: "global.toggle-sort-dir",
      scope: "global",
      section: "sort",
      label: sortDir === "desc" ? "Sort Ascending" : "Sort Descending",
      menuLabel: "Descending",
      icon: <IconSortArrows size="xs" />,
      kbd: COMMAND_KBDS.toggleSortDir,
      keywords: ["reverse", "order", "ascending", "descending"],
      run: () => actions.setSortDir(sortDir === "desc" ? "asc" : "desc"),
    },
    {
      id: "global.open-favorites",
      scope: "global",
      section: "nav",
      label: "Open Favorites",
      icon: <IconStar size="xs" />,
      kbd: COMMAND_KBDS.openFavorites,
      keywords: ["bookmarks", "starred"],
      run: actions.openFavorites,
    },
  );

  if (column?.path !== "/") {
    commands.push({
      id: "global.go-root",
      scope: "global",
      section: "nav",
      label: "Go to /",
      icon: <IconFolder size="xs" />,
      kbd: COMMAND_KBDS.goRoot,
      keywords: ["root", "home", "navigate"],
      run: () => actions.navigate("/"),
    });
  }

  if (clipbox.length > 0) {
    commands.push(
      {
        id: "global.open-clipbox",
        scope: "global",
        section: "nav",
        label: "Open Clipbox",
        icon: <IconBox size="xs" />,
        hint: String(clipbox.length),
        kbd: COMMAND_KBDS.openClipbox,
        keywords: ["clipboard", "staged"],
        run: actions.openClipbox,
      },
      {
        id: "global.clear-clipbox",
        scope: "global",
        section: "nav",
        label: "Clear Clipbox",
        icon: <IconBoxMinus size="xs" />,
        kbd: COMMAND_KBDS.clearClipbox,
        keywords: ["empty", "reset clipbox"],
        run: actions.clearClipbox,
      },
    );
  }

  if (activitiesCount > 0 && actions.openActivities) {
    commands.push({
      id: "global.open-activities",
      scope: "global",
      section: "nav",
      label: "Open Activities",
      icon: <IconChartActivity size="xs" />,
      hint: String(activitiesCount),
      kbd: COMMAND_KBDS.openActivities,
      keywords: ["tasks", "progress", "background", "cancel"],
      run: actions.openActivities,
    });
  }

  if (actions.openServers) {
    commands.push({
      id: "global.open-servers",
      scope: "global",
      section: "server",
      label: "Open Servers",
      icon: <IconServer size="xs" />,
      kbd: COMMAND_KBDS.openServers,
      keywords: ["server", "ssh", "hosts", "remote"],
      run: actions.openServers,
    });
  }

  const activeServer = servers.find((s) => s.id === serverId);
  if (isServerDisconnected(activeServer) && actions.reconnectServer) {
    commands.push({
      id: "global.reconnect-server",
      scope: "global",
      section: "server",
      label: `Reconnect ${activeServer!.name}`,
      icon: <IconRefresh size="xs" />,
      hint: activeServer!.ssh,
      keywords: ["server", "ssh", "retry", "reconnect"],
      run: actions.reconnectServer,
    });
  }

  if (actions.switchServer && servers.length > 1) {
    for (const srv of servers) {
      if (srv.id === serverId) continue;
      commands.push({
        id: `global.switch-server:${srv.id}`,
        scope: "global",
        section: "server",
        label: `Switch to ${srv.name}`,
        icon: srv.kind === "local" ? <IconLaptop size="xs" /> : <IconServer size="xs" />,
        hint: srv.ssh ?? "Local",
        keywords: ["server", "ssh", "switch", srv.id, srv.ssh ?? "local"],
        run: () => actions.switchServer!(srv.id),
      });
    }
  }

  if (actions.restart) {
    commands.push({
      id: "global.restart",
      scope: "global",
      section: "server",
      label: "Restart IO",
      icon: <IconPowerOff size="xs" />,
      keywords: ["restart", "reboot", "reload", "server", "io"],
      run: actions.restart,
    });
  }

  return commands;
}

type EntryCommandOptions = {
  serverId?: string;
  favoritePaths: ReadonlySet<string>;
  clipbox: readonly ClipboxItemRef[];
  focusedPath?: string | null;
  nextColumnPath?: string;
  includeRedundantOpen?: boolean;
};

function createEntryCommands(
  entries: readonly FsEntry[],
  columnIndex: number,
  scope: "selected" | "focused",
  opts: EntryCommandOptions,
  actions: CommandActions,
): Command[] {
  if (entries.length === 0 || columnIndex < 0) return [];

  const {
    serverId = LOCAL_SERVER_ID,
    favoritePaths,
    clipbox,
    focusedPath,
    nextColumnPath,
    includeRedundantOpen = false,
  } = opts;
  const clipboxPaths = clipboxPathsForServer(clipbox, serverId);
  const copy = actions.copy ?? copyToClipboard;
  const copyContent = actions.copyContent ?? copyEntryContent;
  const download = actions.download ?? triggerDownload;
  const targetEntries = [...entries];
  const entry = targetEntries.length === 1 ? targetEntries[0]! : undefined;
  const isBatch = targetEntries.length > 1;
  const isDir = entry ? isDirEntry(entry) : false;
  const hint = isBatch ? `${targetEntries.length} items` : entry!.name;

  const nonRootEntries = targetEntries.filter((e) => e.path !== "/");
  const allFavorited = targetEntries.every((e) => favoritePaths.has(e.path));
  const allInClipbox =
    nonRootEntries.length > 0 && nonRootEntries.every((e) => clipboxPaths.has(e.path));
  const canDownload = targetEntries.every((e) => !e.broken);

  const commands: Command[] = [];

  if (!isBatch && entry) {
    const alreadyOpen = isDir ? nextColumnPath === entry.path : focusedPath === entry.path;
    if (includeRedundantOpen || !alreadyOpen) {
      commands.push({
        id: `${scope}.open`,
        scope,
        section: "open",
        label: isDir ? "Open" : "Preview",
        icon: <IconArrowRight size="xs" />,
        hint,
        keywords: isDir ? ["enter", "open folder"] : ["view", "inspect file"],
        run: () => actions.select(entry, columnIndex, "single"),
      });
    }

    if (isDir) {
      commands.push({
        id: `${scope}.info`,
        scope,
        section: "open",
        label: scope === "focused" ? "Focused Folder Info" : "Selected Folder Info",
        menuLabel: "Info",
        icon: <IconCircleInfo size="xs" />,
        hint,
        kbd: scope === "selected" ? COMMAND_KBDS.folderInfo : undefined,
        keywords: ["inspect", "metadata", "permissions"],
        run: () => actions.inspectFolder(entry.path),
      });

      if (!entry.broken) {
        commands.push({
          id: `${scope}.search`,
          scope,
          section: "open",
          label: scope === "focused" ? "Search in Focused Folder" : "Search",
          menuLabel: "Search",
          icon: <IconSearchContent size="xs" />,
          hint,
          kbd: scope === "selected" ? COMMAND_KBDS.search : undefined,
          keywords: ["find", "glob", "search", "/"],
          run: () => actions.openSearch(entry.path),
        });
      }
    }
  }

  commands.push({
    id: `${scope}.toggle-favorites`,
    scope,
    section: "open",
    label: toggleCollectionLabel("Favorites", targetEntries.length, allFavorited),
    icon: allFavorited ? <IconStarMinus size="xs" /> : <IconStarPlus size="xs" />,
    hint: isBatch ? undefined : hint,
    kbd: scope === "selected" ? COMMAND_KBDS.toggleFavorite : undefined,
    keywords: ["star", "bookmark", "favorite"],
    run: () =>
      actions.toggleFavorites(
        targetEntries.map((e) => e.path),
        !allFavorited,
      ),
  });

  if (canDownload) {
    const isArchive = isBatch || isDir;
    const paths = isBatch ? targetEntries.map((e) => e.path) : [entry!.path];
    commands.push({
      id: `${scope}.download`,
      scope,
      section: "open",
      label: isBatch
        ? `Download ${targetEntries.length} as .zip`
        : isDir
          ? "Download .zip"
          : "Download",
      icon: isArchive ? <IconFolderDownload size="xs" /> : <IconDownload size="xs" />,
      hint: isBatch ? undefined : hint,
      kbd: scope === "selected" ? COMMAND_KBDS.download : undefined,
      keywords: ["export", "save", "zip"],
      run: () =>
        isArchive
          ? actions.downloadArchive(paths)
          : download(fileUrl(entry!.path, true, undefined, serverId)),
    });
  }

  if (!isBatch && entry && entry.path !== "/") {
    commands.push({
      id: `${scope}.rename`,
      scope,
      section: "edit",
      label: "Rename",
      icon: <IconPencil size="xs" />,
      hint,
      kbd: scope === "selected" ? COMMAND_KBDS.rename : undefined,
      keywords: ["move", "edit name"],
      run: () => actions.openDialog({ kind: "rename", entry }),
    });
  }

  commands.push({
    id: `${scope}.duplicate`,
    scope,
    section: "edit",
    label: isBatch ? `Duplicate ${targetEntries.length} items` : "Duplicate",
    icon: <IconDuplicate size="xs" />,
    hint: isBatch ? undefined : hint,
    kbd: scope === "selected" ? COMMAND_KBDS.duplicate : undefined,
    keywords: ["clone", "copy"],
    run: () => actions.duplicate(targetEntries),
  });

  if (nonRootEntries.length === targetEntries.length && canDownload) {
    commands.push({
      id: `${scope}.compress`,
      scope,
      section: "edit",
      label: "Compress to zip",
      icon: <IconFileZip size="xs" />,
      hint: isBatch ? undefined : hint,
      kbd: scope === "selected" ? COMMAND_KBDS.compress : undefined,
      keywords: ["archive", "zip", "compress"],
      run: () => actions.compress(targetEntries),
    });
  }

  if (targetEntries.every((e) => !e.broken && isFileEntry(e) && fileExtension(e.name) === "zip")) {
    commands.push({
      id: `${scope}.unzip`,
      scope,
      section: "edit",
      label: "Unzip",
      icon: <IconArchiveExport size="xs" />,
      hint: isBatch ? undefined : hint,
      kbd: scope === "selected" ? COMMAND_KBDS.unzip : undefined,
      keywords: ["extract", "unzip", "archive", "zip"],
      run: () => actions.unzip(targetEntries),
    });
  }

  if (nonRootEntries.length > 0) {
    commands.push({
      id: `${scope}.toggle-clipbox`,
      scope,
      section: "edit",
      label: toggleCollectionLabel("Clipbox", nonRootEntries.length, allInClipbox),
      icon: allInClipbox ? <IconBoxMinus size="xs" /> : <IconBoxPlus size="xs" />,
      hint: isBatch ? undefined : hint,
      kbd: scope === "selected" && !allInClipbox ? COMMAND_KBDS.stageClipbox : undefined,
      keywords: ["cut", "copy", "clipboard", "stage"],
      run: () => actions.toggleClipbox(nonRootEntries, !allInClipbox),
    });
  }

  commands.push({
    id: `${scope}.copy-path`,
    scope,
    section: "edit",
    label: isBatch ? `Copy ${targetEntries.length} Paths` : "Copy Path",
    icon: <IconCopy size="xs" />,
    hint: isBatch ? undefined : hint,
    kbd: scope === "selected" ? COMMAND_KBDS.copyPath : undefined,
    keywords: ["clipboard", "location"],
    run: () => copy(targetEntries.map((e) => e.path).join("\n"), isBatch ? "paths" : "path"),
  });

  const copyContentKind = !isBatch && entry ? getCopyContentKind(entry) : null;
  if (entry && copyContentKind) {
    commands.push({
      id: `${scope}.copy-content`,
      scope,
      section: "edit",
      label: "Copy Content",
      icon: <IconClipboardContent size="xs" />,
      hint,
      immediate: true,
      keywords: ["clipboard", "content", "copy", copyContentKind === "image" ? "image" : "text"],
      run: () => copyContent(entry, copyContentKind, serverId),
    });
  }

  if (!isBatch && entry && isDir && !entry.broken) {
    commands.push(
      ...clipboxDestinationCommands(
        entry.path,
        hint,
        scope,
        serverId,
        clipbox,
        actions.applyClipbox,
      ),
    );
  }

  if (nonRootEntries.length > 0) {
    commands.push({
      id: `${scope}.delete`,
      scope,
      section: "danger",
      label: nonRootEntries.length > 1 ? `Delete ${nonRootEntries.length} items` : "Delete",
      icon: <IconTrash size="xs" kind="danger" />,
      hint: isBatch ? undefined : hint,
      kbd: scope === "selected" ? COMMAND_KBDS.delete : undefined,
      danger: true,
      keywords: ["remove", "trash"],
      run: () => actions.openDialog({ kind: "delete", entries: nonRootEntries }),
    });
  }

  return commands;
}

export function createSelectedCommands(
  entries: readonly FsEntry[],
  columnIndex: number,
  opts: EntryCommandOptions,
  actions: CommandActions,
): Command[] {
  return createEntryCommands(entries, columnIndex, "selected", opts, actions);
}

/**
 * Returns the item's context-menu commands for the Inspector header menu,
 * omitting the redundant action that opened the card ("Info" or "Preview")
 * and omitting "Open" when the folder is already open as a column.
 */
export function createInspectorCommands(
  entry: FsEntry,
  columns: readonly DirListing[],
  opts: {
    serverId?: string;
    favoritePaths: ReadonlySet<string>;
    clipbox: readonly ClipboxItemRef[];
  },
  actions: CommandActions,
): Command[] {
  if (isDirEntry(entry)) {
    if (entry.path === "/") {
      const rootCol = columns[0];
      return rootCol
        ? createFolderCommands(rootCol, opts, actions).filter((c) => c.id !== "global.folder-info")
        : [];
    }
    const parentColIdx = columns.findIndex((c) => c.path === parentDir(entry.path));
    const resolvedColIdx =
      parentColIdx >= 0 ? parentColIdx : columns.length > 0 ? columns.length - 1 : -1;
    if (resolvedColIdx < 0) return [];
    const isOpenDir = columns.some((c) => c.path === entry.path);
    const dirActions: CommandActions =
      parentColIdx < 0 ? { ...actions, select: (e) => actions.navigate(e.path) } : actions;
    return createSelectedCommands(
      [entry],
      resolvedColIdx,
      { ...opts, includeRedundantOpen: true },
      dirActions,
    ).filter((c) => c.id !== "selected.info" && (!isOpenDir || c.id !== "selected.open"));
  }

  const parentColIdx = columns.findIndex((c) => c.path === parentDir(entry.path));
  const resolvedColIdx =
    parentColIdx >= 0 ? parentColIdx : columns.length > 0 ? columns.length - 1 : -1;
  if (resolvedColIdx < 0) return [];
  return createSelectedCommands(
    [entry],
    resolvedColIdx,
    { ...opts, includeRedundantOpen: true },
    actions,
  ).filter((c) => c.id !== "selected.open");
}

export function createSavedSearchCommands(
  searches: readonly SavedSearch[],
  targetDir: string | undefined,
  actions: CommandActions,
): Command[] {
  if (!targetDir || searches.length === 0) return [];
  return searches.map((saved) => ({
    id: `saved:${saved.id}`,
    scope: "saved",
    section: "saved",
    label: saved.name,
    icon:
      saved.kind === "ai" ? <IconSparkle size="xs" kind="accent" /> : <IconBookmark size="xs" />,
    hint: saved.regex ? `.* ${saved.query}` : saved.query,
    keywords: ["search", "saved", saved.query],
    run: () =>
      actions.openSearch(targetDir, {
        kind: saved.kind,
        query: saved.query,
        ...(saved.regex && { regex: true }),
      }),
  }));
}

export function createFavoriteCommands(
  favorites: readonly FavoriteEntry[],
  actions: CommandActions,
): Command[] {
  return favorites.map((fav) => {
    const parent = fav.path === "/" ? undefined : parentDir(fav.path);
    return {
      id: `favorite:${fav.path}`,
      scope: "favorite",
      section: "favorites",
      label: fav.name,
      icon: fav.entry ? (
        <EntryIcon entry={fav.entry} size="xs" />
      ) : (
        <IconFileAlert size="xs" kind="danger" />
      ),
      hint: parent,
      danger: fav.entry === null,
      keywords: ["favorite", "star", "bookmark", fav.path],
      run: () => {
        if (!fav.entry) {
          toast.error(`Path not found: ${fav.path}`);
          return;
        }
        actions.navigate(fav.path);
      },
    };
  });
}

export function buildCommands(state: CommandState, actions: CommandActions) {
  const global = createGlobalCommands(state, actions);
  const favorites = state.favorites ? createFavoriteCommands(state.favorites, actions) : [];
  const searchTargetDir =
    state.focused && isDirEntry(state.focused) && !state.focused.broken
      ? state.focused.path
      : state.activeColumn?.path;
  const saved = state.savedSearches
    ? createSavedSearchCommands(state.savedSearches, searchTargetDir, actions)
    : [];
  const entryOpts = {
    serverId: state.serverId,
    favoritePaths: state.favoritePaths,
    clipbox: state.clipbox,
    focusedPath: state.focused?.path ?? null,
    nextColumnPath: state.nextColumnPath,
    includeRedundantOpen: false,
  };
  const selected = createEntryCommands(
    state.batchSelectedEntries,
    state.activeColIdx,
    "selected",
    entryOpts,
    actions,
  );
  const focusedEntry =
    state.focused &&
    state.focused.path !== "/" &&
    !(
      state.batchSelectedEntries.length === 1 &&
      state.batchSelectedEntries[0]!.path === state.focused.path
    )
      ? state.focused
      : null;
  const focused = focusedEntry
    ? createEntryCommands([focusedEntry], state.activeColIdx, "focused", entryOpts, actions)
    : [];
  const all = [...selected, ...focused, ...global, ...saved, ...favorites];
  const byId = new Map(all.map((cmd) => [cmd.id, cmd]));
  const selectedLabel =
    state.batchSelectedEntries.length > 1
      ? `Selected · ${state.batchSelectedEntries.length} items`
      : state.batchSelectedEntries.length === 1
        ? `Selected · ${state.batchSelectedEntries[0]!.name}`
        : "Selected";
  const groups: CommandGroup[] = [
    { id: "selected", label: selectedLabel, items: selected },
    {
      id: "focused",
      label: state.focused ? `Focused · ${state.focused.name}` : "Focused",
      items: focused,
    },
    {
      id: "global",
      label: state.activeColumn ? `Global · ${state.activeColumn.name}` : "Global",
      items: global,
    },
    {
      id: "saved",
      label: searchTargetDir
        ? `Saved Searches · ${searchTargetDir === "/" ? "/" : searchTargetDir.slice(searchTargetDir.lastIndexOf("/") + 1)}`
        : "Saved Searches",
      items: saved,
    },
    { id: "favorites", label: "Favorites", items: favorites },
  ].filter((group) => group.items.length > 0);
  return {
    all,
    global,
    selected,
    focused,
    saved,
    favorites,
    groups,
    byId,
    run: (id: string | readonly string[]) => {
      if (typeof id === "string") {
        const cmd = byId.get(id);
        if (!cmd) return false;
        void cmd.run();
        return true;
      }
      for (const candidate of id) {
        const cmd = byId.get(candidate);
        if (cmd) {
          void cmd.run();
          return true;
        }
      }
      return false;
    },
  };
}

export function useCommandRegistry(
  state: CommandState,
  actions: CommandActions,
  paletteOpen: boolean,
) {
  const latestRef = useRef({ state, actions });
  latestRef.current = { state, actions };

  // Stable dispatcher: avoids rebuilding commands and re-rendering TopBar/hotkeys on navigation.
  const run = useCallback(
    (id: string | readonly string[]) =>
      buildCommands(latestRef.current.state, latestRef.current.actions).run(id),
    [],
  );

  const folderFor = useCallback(
    (column: DirListing) =>
      createFolderCommands(
        column,
        {
          serverId: state.serverId,
          favoritePaths: state.favoritePaths,
          clipbox: state.clipbox,
        },
        actions,
      ),
    [actions, state.clipbox, state.favoritePaths, state.serverId],
  );

  const selectedFor = useCallback(
    (entries: FsEntry[], columnIndex: number) =>
      createSelectedCommands(
        entries,
        columnIndex,
        {
          serverId: state.serverId,
          favoritePaths: state.favoritePaths,
          clipbox: state.clipbox,
          includeRedundantOpen: true,
        },
        actions,
      ),
    [actions, state.clipbox, state.favoritePaths, state.serverId],
  );

  const inspectorFor = useCallback(
    (entry: FsEntry, columns: readonly DirListing[]) =>
      createInspectorCommands(
        entry,
        columns,
        {
          serverId: state.serverId,
          favoritePaths: state.favoritePaths,
          clipbox: state.clipbox,
        },
        actions,
      ),
    [actions, state.clipbox, state.favoritePaths, state.serverId],
  );

  const {
    serverId,
    servers,
    activeColumn,
    activeColIdx,
    nextColumnPath,
    batchSelectedEntries,
    favorites,
    favoritePaths,
    savedSearches,
    clipbox,
    activitiesCount,
    showHidden,
    sortDir,
    filter,
    inspectFolder,
    focused,
    selectedPaths,
    canSelectAll,
    inspectorFull,
    canToggleFull,
  } = state;

  const paletteGroups = useMemo<CommandGroup[]>(() => {
    if (!paletteOpen) return EMPTY_GROUPS;
    return buildCommands(
      {
        serverId,
        servers,
        activeColumn,
        activeColIdx,
        nextColumnPath,
        batchSelectedEntries,
        favorites,
        favoritePaths,
        savedSearches,
        clipbox,
        activitiesCount,
        showHidden,
        sortDir,
        filter,
        inspectFolder,
        focused,
        selectedPaths,
        canSelectAll,
        inspectorFull,
        canToggleFull,
      },
      actions,
    ).groups;
  }, [
    actions,
    activeColIdx,
    activeColumn,
    activitiesCount,
    batchSelectedEntries,
    canSelectAll,
    canToggleFull,
    clipbox,
    favorites,
    favoritePaths,
    filter,
    focused,
    inspectFolder,
    inspectorFull,
    nextColumnPath,
    paletteOpen,
    savedSearches,
    selectedPaths,
    serverId,
    servers,
    showHidden,
    sortDir,
  ]);

  return { run, folderFor, selectedFor, inspectorFor, paletteGroups };
}

export function renderCommandMenuItems(
  commands: readonly Command[],
  Item: ComponentType<{
    onClick?: () => void;
    kbd?: string | readonly string[];
    children: ReactNode;
  }>,
  Separator: ComponentType,
) {
  let lastSection: string | undefined;
  return commands.map((cmd, idx) => {
    const showSeparator = idx > 0 && cmd.section !== lastSection;
    lastSection = cmd.section;
    const text = cmd.menuLabel ?? cmd.label;
    return (
      <Fragment key={cmd.id}>
        {showSeparator && (
          <VGroup noShrink pad={["sm", "none"]}>
            <Separator />
          </VGroup>
        )}
        <Item kbd={cmd.kbd} onClick={() => void cmd.run()}>
          {cmd.icon}
          {cmd.danger ? (
            <Text size="sm" kind="danger">
              {text}
            </Text>
          ) : (
            text
          )}
        </Item>
      </Fragment>
    );
  });
}
