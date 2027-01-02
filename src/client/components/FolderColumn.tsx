import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Button,
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  Group,
  IconBarsFilter,
  IconBox,
  IconCheckList,
  IconCheckboxChecked,
  IconCheckboxUnchecked,
  IconChevronLeft,
  IconChevronRight,
  IconDots,
  IconFolder,
  IconMagnifier,
  IconStar,
  Line,
  Menu,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Note,
  ScrollArea,
  Text,
  Truncate,
  VCard,
  VGroup,
  createMenuHandle,
  useRowWindow,
} from "vui";
import { isDirEntry, parentDir, type DirListing, type FsEntry } from "../../shared/types";
import { renderCommandMenuItems, type Command } from "../commands";
import { EntryIcon } from "../fileIcon";
import type { SelectMode } from "../store";
import { FilterIndicator, FilterInput } from "../typeFilter";

const VIRTUALIZE_THRESHOLD = 150;
const EMPTY_SET = new Set<string>();
const EMPTY_ENTRIES: FsEntry[] = [];

interface FolderColumnProps {
  columnIndex: number;
  column: DirListing;
  entries: FsEntry[];
  filter?: string;
  onFilterChange?: (next: string) => void;
  nextColumnPath?: string;
  focusedPath: string | null;
  selectedPaths: string[];
  tabTargetPath?: string;
  pendingFocusPathRef: RefObject<string | null>;
  isActive: boolean;
  isMobile?: boolean;
  ancestors?: readonly DirListing[];
  selectMode?: boolean;
  onToggleSelectMode?: () => void;
  onToggleSelectEntry?: (entry: FsEntry) => void;
  onSetSelectedPaths?: (paths: string[]) => void;
  onNavigateUp?: () => void;
  onNavigateAncestor?: (path: string) => void;
  favoritePaths: Set<string>;
  clipboxPaths: ReadonlySet<string>;
  onSelectEntry: (entry: FsEntry, columnIndex: number, mode: SelectMode) => void;
  folderCommands: (column: DirListing) => Command[];
  entryCommands: (entries: FsEntry[], columnIndex: number) => Command[];
}

function EntryRow({
  columnIndex,
  entry,
  selectedInCol,
  isFocused,
  isInPath,
  isRowSelected,
  isTabStop,
  isMobile = false,
  selectMode = false,
  rowMenuHandle,
  favoritePaths,
  clipboxPaths,
  pendingFocusPathRef,
  scrollIntoViewOnFocus,
  onSelectEntry,
  onToggleSelectEntry,
  entryCommands,
}: {
  columnIndex: number;
  entry: FsEntry;
  selectedInCol: FsEntry[];
  isFocused: boolean;
  isInPath: boolean;
  isRowSelected: boolean;
  isTabStop: boolean;
  isMobile?: boolean;
  selectMode?: boolean;
  rowMenuHandle?: ReturnType<typeof createMenuHandle<FsEntry>>;
  favoritePaths: Set<string>;
  clipboxPaths: ReadonlySet<string>;
  pendingFocusPathRef: RefObject<string | null>;
  scrollIntoViewOnFocus: boolean;
  onSelectEntry: (entry: FsEntry, columnIndex: number, mode: SelectMode) => void;
  onToggleSelectEntry?: (entry: FsEntry) => void;
  entryCommands: (entries: FsEntry[], columnIndex: number) => Command[];
}) {
  const isDir = isDirEntry(entry);
  const rowRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isFocused && pendingFocusPathRef.current === entry.path) {
      pendingFocusPathRef.current = null;
      rowRef.current?.focus({ preventScroll: true });
    }
    if (scrollIntoViewOnFocus && isFocused) {
      rowRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [entry.path, isFocused, pendingFocusPathRef, scrollIntoViewOnFocus]);

  const highlighted = isFocused || isRowSelected;
  const textKind = entry.broken ? "danger" : entry.isHidden && !highlighted ? "muted" : undefined;

  const targetEntries = isRowSelected && selectedInCol.length > 0 ? selectedInCol : [entry];
  const isFavorite = favoritePaths.has(entry.path);
  const isInClipbox = clipboxPaths.has(entry.path);

  const mainButton = (
    <Button
      ref={rowRef}
      data-io-entry=""
      data-io-focused={isFocused ? "" : undefined}
      data-io-in-path={isInPath ? "" : undefined}
      tabIndex={isTabStop ? 0 : -1}
      kind={isFocused || isInPath ? "bordered" : "ghost"}
      isSelected={isRowSelected}
      size="sm"
      pad="xs"
      isMax={isMobile}
      min_w={isMobile ? 0 : undefined}
      w={isMobile ? undefined : "full"}
      justify="between"
      align="center"
      onClick={(e) => {
        pendingFocusPathRef.current = null;
        if (isMobile && selectMode) {
          onToggleSelectEntry?.(entry);
          return;
        }
        const mode: SelectMode = e.shiftKey
          ? "range"
          : e.metaKey || e.ctrlKey
            ? "toggle"
            : "single";
        onSelectEntry(entry, columnIndex, mode);
      }}
    >
      <Group isMax min_w={0} align="center" gap="sm">
        <EntryIcon entry={entry} expanded={isInPath} />
        <Text size="sm" kind={textKind}>
          <Truncate tooltip={!isMobile}>{entry.name}</Truncate>
        </Text>
      </Group>
      {isInClipbox && <IconBox size="xs" />}
      {isFavorite && <IconStar size="xs" kind="warning" />}
      {isMobile && selectMode ? (
        isRowSelected ? (
          <IconCheckboxChecked size="sm" kind="accent" />
        ) : (
          <IconCheckboxUnchecked size="sm" kind="muted" />
        )
      ) : (
        isDir && <IconChevronRight size="xs" kind={highlighted ? undefined : "muted"} />
      )}
    </Button>
  );

  if (isMobile) {
    return selectMode || !rowMenuHandle ? (
      mainButton
    ) : (
      <Group align="center" gap="xs" w="full">
        {mainButton}
        <MenuTrigger handle={rowMenuHandle} payload={entry}>
          <Button kind="ghost" size="xs" tabIndex={-1} ariaLabel={`Actions for ${entry.name}`}>
            <IconDots size="xs" />
          </Button>
        </MenuTrigger>
      </Group>
    );
  }

  return (
    <ContextMenu trigger={mainButton}>
      {() =>
        renderCommandMenuItems(
          entryCommands(targetEntries, columnIndex),
          ContextMenuItem,
          ContextMenuSeparator,
        )
      }
    </ContextMenu>
  );
}

function BatchActionBar({
  selectedInCol,
  entries,
  columnIndex,
  entryCommands,
  onSetSelectedPaths,
  onDone,
}: {
  selectedInCol: FsEntry[];
  entries: readonly FsEntry[];
  columnIndex: number;
  entryCommands: (entries: FsEntry[], columnIndex: number) => Command[];
  onSetSelectedPaths?: (paths: string[]) => void;
  onDone?: () => void;
}) {
  const commands = useMemo(
    () => (selectedInCol.length > 0 ? entryCommands(selectedInCol, columnIndex) : []),
    [columnIndex, entryCommands, selectedInCol],
  );
  const clipboxCmd = commands.find((c) => c.id === "selected.toggle-clipbox");
  const downloadCmd = commands.find((c) => c.id === "selected.download");
  const deleteCmd = commands.find((c) => c.id === "selected.delete");
  const moreCmds = commands.filter(
    (c) =>
      c.id !== "selected.open" &&
      c.id !== "selected.toggle-clipbox" &&
      c.id !== "selected.download" &&
      c.id !== "selected.delete",
  );
  const totalCount = entries.length;
  const allSelected = totalCount > 0 && selectedInCol.length === totalCount;
  const runBatch = (cmd: Command) => {
    void cmd.run();
    if (cmd.id !== "selected.delete") onDone?.();
  };

  return (
    <>
      <VGroup noShrink pad={["sm", "none"]}>
        <Line />
      </VGroup>
      <VGroup pad="sm" gap="xs" noShrink>
        <Group align="center" justify="between" gap="xs">
          <Text size="xs" isBold>
            {selectedInCol.length === 0
              ? "Tap items to select"
              : `${selectedInCol.length} selected`}
          </Text>
          <Group gap="xs" align="center" noShrink>
            {totalCount > 0 && onSetSelectedPaths && (
              <Button
                kind="ghost"
                size="xs"
                onClick={() => onSetSelectedPaths(allSelected ? [] : entries.map((e) => e.path))}
              >
                {allSelected ? "Clear" : "Select all"}
              </Button>
            )}
            <Button kind="primary" size="xs" onClick={onDone}>
              Done
            </Button>
          </Group>
        </Group>

        {selectedInCol.length > 0 && (
          <Group gap="xs" align="center" justify="between">
            <Group gap="xs" align="center" wrap>
              {clipboxCmd && (
                <Button kind="bordered" size="xs" onClick={() => runBatch(clipboxCmd)}>
                  {clipboxCmd.icon}
                  {clipboxCmd.label.startsWith("Remove") ? "Unstage" : "Clipbox"}
                </Button>
              )}
              {downloadCmd && (
                <Button kind="bordered" size="xs" onClick={() => runBatch(downloadCmd)}>
                  {downloadCmd.icon}
                  {selectedInCol.length === 1 && !isDirEntry(selectedInCol[0]!)
                    ? "Download"
                    : "Zip"}
                </Button>
              )}
              {deleteCmd && (
                <Button kind="danger" size="xs" onClick={() => runBatch(deleteCmd)}>
                  {deleteCmd.icon}
                  Delete
                </Button>
              )}
            </Group>

            {moreCmds.length > 0 && (
              <Menu
                align="end"
                side="top"
                trigger={
                  <Button kind="bordered" size="xs" ariaLabel="More selection actions">
                    <IconDots size="xs" />
                  </Button>
                }
              >
                {renderCommandMenuItems(
                  moreCmds.map((cmd) => ({ ...cmd, run: () => runBatch(cmd) })),
                  MenuItem,
                  MenuSeparator,
                )}
              </Menu>
            )}
          </Group>
        )}
      </VGroup>
    </>
  );
}

function VirtualEntryList({
  entries,
  activeIdx,
  tabTargetPath,
  renderItem,
}: {
  entries: FsEntry[];
  activeIdx: number;
  tabTargetPath?: string;
  renderItem: (entry: FsEntry, forceTabStop?: boolean) => ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const { start, end, scrollTo, style } = useRowWindow(listRef, entries.length);
  const scrollToRef = useRef(scrollTo);
  scrollToRef.current = scrollTo;
  const lastScrolledPathRef = useRef<string | undefined>(undefined);
  const hasWindow = end > start;
  const activePath = activeIdx >= 0 ? entries[activeIdx]?.path : undefined;

  useEffect(() => {
    if (!hasWindow || activeIdx < 0 || !activePath) return;
    if (lastScrolledPathRef.current === activePath) return;
    lastScrolledPathRef.current = activePath;
    scrollToRef.current(activeIdx);
  }, [hasWindow, activeIdx, activePath]);

  const visibleSlice = entries.slice(start, end);
  const targetMounted = Boolean(
    tabTargetPath && visibleSlice.some((e) => e.path === tabTargetPath),
  );
  const targetInEntries =
    !targetMounted && Boolean(tabTargetPath && entries.some((e) => e.path === tabTargetPath));
  const fallbackTabPath = targetInEntries ? visibleSlice[0]?.path : undefined;

  return (
    <VGroup pad="xs">
      <VGroup ref={listRef} style={style}>
        {visibleSlice.map((entry, offset) => {
          const idx = start + offset;
          return (
            <div
              key={entry.path}
              style={idx < entries.length - 1 ? { paddingBottom: "var(--gap-xs)" } : undefined}
            >
              {renderItem(entry, entry.path === fallbackTabPath)}
            </div>
          );
        })}
      </VGroup>
    </VGroup>
  );
}

export const FolderColumn = ({
  columnIndex,
  column,
  entries,
  filter = "",
  onFilterChange,
  nextColumnPath,
  focusedPath,
  selectedPaths,
  tabTargetPath,
  pendingFocusPathRef,
  isActive,
  isMobile = false,
  ancestors,
  selectMode = false,
  onToggleSelectMode,
  onToggleSelectEntry,
  onSetSelectedPaths,
  onNavigateUp,
  onNavigateAncestor,
  favoritePaths,
  clipboxPaths,
  onSelectEntry,
  folderCommands,
  entryCommands,
}: FolderColumnProps) => {
  const [rowMenuHandle] = useState(() => createMenuHandle<FsEntry>());
  const [filterOpen, setFilterOpen] = useState(Boolean(filter));
  const filterInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (filter) setFilterOpen(true);
  }, [filter]);

  const hasSelectionInCol =
    selectedPaths.length > 0 && parentDir(selectedPaths[0]!) === column.path;
  const selectedSet = useMemo(
    () => (hasSelectionInCol ? new Set(selectedPaths) : EMPTY_SET),
    [hasSelectionInCol, selectedPaths],
  );
  const selectedInCol = useMemo(
    () => (hasSelectionInCol ? entries.filter((e) => selectedSet.has(e.path)) : EMPTY_ENTRIES),
    [entries, hasSelectionInCol, selectedSet],
  );
  const focusedIdx = useMemo(
    () => (focusedPath ? entries.findIndex((e) => e.path === focusedPath) : -1),
    [entries, focusedPath],
  );
  const virtualized = entries.length > VIRTUALIZE_THRESHOLD;

  const renderEntry = (entry: FsEntry, forceTabStop = false) => {
    const isInPath = Boolean(nextColumnPath && isDirEntry(entry) && entry.path === nextColumnPath);
    const isFocused = focusedPath === entry.path;
    const isRowSelected = (!isMobile || selectMode) && selectedSet.has(entry.path);
    const isTabStop = forceTabStop || entry.path === tabTargetPath;
    return (
      <EntryRow
        key={entry.path}
        columnIndex={columnIndex}
        entry={entry}
        selectedInCol={selectedInCol}
        isFocused={isFocused}
        isInPath={isInPath}
        isRowSelected={isRowSelected}
        isTabStop={isTabStop}
        isMobile={isMobile}
        selectMode={selectMode}
        rowMenuHandle={isMobile ? rowMenuHandle : undefined}
        favoritePaths={favoritePaths}
        clipboxPaths={clipboxPaths}
        pendingFocusPathRef={pendingFocusPathRef}
        scrollIntoViewOnFocus={!virtualized}
        onSelectEntry={onSelectEntry}
        onToggleSelectEntry={onToggleSelectEntry}
        entryCommands={entryCommands}
      />
    );
  };

  const toggleMobileFilter = () => {
    if (filterOpen || filter) {
      setFilterOpen(false);
      if (filter) onFilterChange?.("");
      return;
    }
    setFilterOpen(true);
    requestAnimationFrame(() => filterInputRef.current?.focus());
  };

  const folderMenu = (
    <Menu
      align="end"
      trigger={
        <Button
          kind="ghost"
          size="xs"
          tabIndex={-1}
          ariaLabel={`Folder actions for ${column.name}`}
        >
          <IconDots size="xs" />
        </Button>
      }
    >
      {renderCommandMenuItems(folderCommands(column), MenuItem, MenuSeparator)}
    </Menu>
  );

  const card = (
    <VCard
      data-io-col={columnIndex}
      isHoverBoundary={!isMobile}
      kind={isMobile || isActive ? "default" : "muted"}
      w={isMobile ? "full" : 12}
      isMax={isMobile}
      min_h={0}
      noShrink={!isMobile}
      pad="none"
    >
      <Group pad={["sm", "md"]} align="center" justify="between" gap="xs" noShrink>
        <Group isMax min_w={0} align="center" gap="xs">
          {isMobile && onNavigateUp && (
            <Button kind="ghost" size="xs" ariaLabel="Back" onClick={onNavigateUp}>
              <IconChevronLeft size="xs" />
            </Button>
          )}
          {isMobile && ancestors && ancestors.length > 1 ? (
            <Group isMax min_w={0}>
              <Menu
                align="start"
                trigger={
                  <Button
                    kind="ghost"
                    size="xs"
                    max_w="full"
                    min_w={0}
                    ariaLabel={`Path: ${column.path}`}
                  >
                    <Text isBold size="sm">
                      <Truncate>{column.name}</Truncate>
                    </Text>
                  </Button>
                }
              >
                {[...ancestors].reverse().map((ancestor) => (
                  <MenuItem
                    key={ancestor.path}
                    isSelected={ancestor.path === column.path}
                    onClick={() =>
                      ancestor.path !== column.path && onNavigateAncestor?.(ancestor.path)
                    }
                  >
                    <IconFolder
                      size="xs"
                      kind={ancestor.path === column.path ? "accent" : "muted"}
                    />
                    <Truncate at="start">{ancestor.path}</Truncate>
                  </MenuItem>
                ))}
              </Menu>
            </Group>
          ) : (
            <Text isBold size="sm">
              <Truncate tooltip={!isMobile}>{column.name}</Truncate>
            </Text>
          )}
        </Group>

        {isMobile ? (
          <Group align="center" gap="xs" noShrink>
            <Button
              kind="ghost"
              size="xs"
              ariaLabel={`Search in ${column.name}`}
              onClick={() =>
                void folderCommands(column)
                  .find((c) => c.id === "global.search")
                  ?.run()
              }
            >
              <IconMagnifier size="xs" />
            </Button>
            {onFilterChange && (
              <Button
                kind="ghost"
                size="xs"
                isSelected={filterOpen || Boolean(filter)}
                ariaLabel="Filter folder"
                onClick={toggleMobileFilter}
              >
                <IconBarsFilter size="xs" />
              </Button>
            )}
            {onToggleSelectMode && (
              <Button
                kind="ghost"
                size="xs"
                isSelected={selectMode}
                ariaLabel={selectMode ? "Exit select mode" : "Select items"}
                onClick={onToggleSelectMode}
              >
                <IconCheckList size="xs" />
              </Button>
            )}
            {folderMenu}
          </Group>
        ) : filter ? (
          <FilterIndicator
            filter={filter}
            onClear={onFilterChange ? () => onFilterChange("") : undefined}
          />
        ) : (
          <Group align="center" gap="xs" noShrink showOnBoundaryHover={!isActive}>
            {folderMenu}
          </Group>
        )}
      </Group>

      {isMobile && (filterOpen || Boolean(filter)) && onFilterChange && (
        <>
          <VGroup noShrink pad={["sm", "none"]}>
            <Line />
          </VGroup>
          <Group pad={["xs", "sm"]} noShrink>
            <FilterInput
              ref={filterInputRef}
              value={filter}
              placeholder={`Filter ${column.name}...`}
              ariaLabel={`Filter ${column.name}`}
              onChange={onFilterChange}
              refocusOnClear
            />
          </Group>
        </>
      )}

      <VGroup noShrink pad={["sm", "none"]}>
        <Line />
      </VGroup>

      <ScrollArea orientation="vertical" isMax min_h={0}>
        {column.error ? (
          <VGroup pad="xs">
            <Note kind="danger" size="xs">
              {column.error}
            </Note>
          </VGroup>
        ) : entries.length === 0 ? (
          <Group pad="md" justify="center">
            <Text size="xs" kind="muted">
              {filter.trim() ? "No matches" : "Empty folder"}
            </Text>
          </Group>
        ) : virtualized ? (
          <VirtualEntryList
            entries={entries}
            activeIdx={focusedIdx}
            tabTargetPath={tabTargetPath}
            renderItem={renderEntry}
          />
        ) : (
          <VGroup pad="xs" gap="xs">
            {entries.map((entry) => renderEntry(entry))}
          </VGroup>
        )}
      </ScrollArea>

      {isMobile && selectMode && (
        <BatchActionBar
          selectedInCol={selectedInCol}
          entries={entries}
          columnIndex={columnIndex}
          entryCommands={entryCommands}
          onSetSelectedPaths={onSetSelectedPaths}
          onDone={onToggleSelectMode}
        />
      )}

      {isMobile && (
        <Menu handle={rowMenuHandle} align="end">
          {({ payload }) =>
            payload
              ? renderCommandMenuItems(
                  entryCommands([payload], columnIndex),
                  MenuItem,
                  MenuSeparator,
                )
              : null
          }
        </Menu>
      )}
    </VCard>
  );

  return isMobile ? (
    card
  ) : (
    <ContextMenu trigger={card}>
      {() => renderCommandMenuItems(folderCommands(column), ContextMenuItem, ContextMenuSeparator)}
    </ContextMenu>
  );
};
