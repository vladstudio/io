import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Badge,
  Button,
  Group,
  IconBox,
  IconFile,
  IconFileAlert,
  IconStar,
  IconX,
  Kbd,
  Line,
  Note,
  Popover,
  ScrollArea,
  Spinner,
  Text,
  Tooltip,
  Truncate,
  VGroup,
  toast,
  useMobile,
} from "vui";
import {
  filterEntries,
  parentDir,
  type ClipboxEntry,
  type FavoriteEntry,
  type PathEntry,
  type ServerInfo,
} from "../../shared/types";
import { clipboxItemKey } from "../clipbox";
import { EntryIcon, EntryRowLabel } from "../fileIcon";
import { FilterIndicator, FilterInput, usePopupListNav, useTypeFilter } from "../typeFilter";

type ItemStatus = "ok" | "missing" | "offline";

interface PathListPopoverProps<T extends PathEntry> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  emptyText: string;
  items: T[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  trigger: ReactNode;
  headerAction?: ReactNode;
  footer?: ReactNode;
  getKey?: (item: T) => string;
  getStatus?: (item: T) => ItemStatus;
  getBadge?: (item: T) => ReactNode;
  removeAriaLabel: (item: T) => string;
  onRefresh: () => void;
  onSelect: (item: T) => boolean | void;
  onRemove: (item: T) => void;
  onFooterHotkey?: (alt: boolean) => void;
}

function isNestedOverlay(target: EventTarget | null): boolean {
  return Boolean(
    target instanceof Element && target.closest('[role="menu"], [role="alertdialog"]'),
  );
}

const PathListPopover = <T extends PathEntry>({
  open,
  onOpenChange,
  title,
  emptyText,
  items,
  loading = false,
  error = null,
  onRetry,
  trigger,
  headerAction,
  footer,
  getKey,
  getStatus,
  getBadge,
  removeAriaLabel,
  onRefresh,
  onSelect,
  onRemove,
  onFooterHotkey,
}: PathListPopoverProps<T>) => {
  const isMobile = useMobile();
  const [filter, setFilter] = useState("");
  const activeItemRef = useRef<HTMLButtonElement>(null);

  const canFilter = items.length >= 2;
  const effectiveFilter = canFilter ? filter : "";
  const filteredItems = useMemo(
    () => (canFilter ? filterEntries(items, effectiveFilter) : items),
    [canFilter, items, effectiveFilter],
  );

  const selectItem = useCallback(
    (item: T) => {
      if (onSelect(item) === false) return false;
      setFilter("");
      return true;
    },
    [onSelect],
  );

  const nav = usePopupListNav({
    open,
    count: filteredItems.length,
    onOpenChange,
    minIndex: effectiveFilter.trim().length > 0 ? 0 : -1,
    resetOnTab: true,
    onSelect: (idx) => selectItem(filteredItems[idx]!),
    onKeyDown: (ev, curIdx, focusPopup) => {
      if (isNestedOverlay(ev.target)) return true;

      const mod = ev.metaKey || ev.ctrlKey;
      if (mod && !ev.shiftKey && ev.key === "Enter" && onFooterHotkey) {
        ev.preventDefault();
        onFooterHotkey(ev.altKey);
        return true;
      }

      const removeSelected =
        curIdx >= 0 &&
        filteredItems[curIdx] &&
        ((mod && !ev.altKey && !ev.shiftKey && ev.key === "Backspace") ||
          (!ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            (ev.key === "Backspace" || ev.key === "Delete") &&
            effectiveFilter.length === 0));

      if (removeSelected) {
        ev.preventDefault();
        onRemove(filteredItems[curIdx]!);
        if (!isMobile) focusPopup();
        return true;
      }
      return false;
    },
  });

  const { activeIdx, setNavIdx, focusPopup, selectIndex, popupRef, finalFocus } = nav;

  useEffect(() => {
    if (!open || !canFilter) setFilter("");
  }, [open, canFilter]);

  useEffect(() => {
    if (!open) return;
    if (effectiveFilter.trim().length > 0) {
      setNavIdx(0);
      if (!isMobile) focusPopup();
    } else {
      setNavIdx(-1);
    }
  }, [effectiveFilter, open, focusPopup, isMobile, setNavIdx]);

  useEffect(() => {
    if (activeIdx >= 0) activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, filteredItems]);

  useTypeFilter({
    enabled: open && canFilter && !isMobile,
    filter: effectiveFilter,
    setFilter,
    ignoreEvent: (ev) => isNestedOverlay(ev.target),
  });

  const handleOpenChange = (
    nextOpen: boolean,
    details?: { reason?: string; cancel?: () => void },
  ) => {
    if (!nextOpen && details?.reason === "escape-key" && effectiveFilter.length > 0) {
      details.cancel?.();
      setFilter("");
      return;
    }
    onOpenChange(nextOpen);
    if (nextOpen) onRefresh();
    else setFilter("");
  };

  return (
    <Popover
      state={[open, handleOpenChange as (nextOpen: boolean) => void]}
      align="start"
      side="bottom"
      ariaLabel={title}
      finalFocus={finalFocus}
      cardProps={{ w: { md: 18, sm: 16 }, pad: "none", gap: "none" }}
      trigger={trigger}
    >
      <VGroup ref={popupRef} gap="none">
        <Group pad={["sm", "md"]} align="center" justify="between" gap="xs" noShrink>
          <Text isBold size="sm">
            {title}
          </Text>
          <Group align="center" gap="xs" noShrink>
            {!isMobile && effectiveFilter && (
              <FilterIndicator filter={effectiveFilter} onClear={() => setFilter("")} />
            )}
            {headerAction}
          </Group>
        </Group>

        <VGroup noShrink pad={["sm", "none"]}>
          <Line />
        </VGroup>

        {isMobile && canFilter && (
          <>
            <Group pad={["xs", "sm"]} noShrink>
              <FilterInput
                value={filter}
                placeholder={`Filter ${title.toLowerCase()}...`}
                ariaLabel={`Filter ${title}`}
                onChange={setFilter}
              />
            </Group>
            <VGroup noShrink pad={["sm", "none"]}>
              <Line />
            </VGroup>
          </>
        )}

        {loading && items.length === 0 ? (
          <Group pad="md" justify="center">
            <Spinner size="xs" />
          </Group>
        ) : error && items.length === 0 ? (
          <VGroup pad="sm" gap="xs">
            <Note kind="danger" size="xs">
              {error}
            </Note>
            {onRetry && (
              <Group justify="end">
                <Button kind="bordered" size="xs" onClick={onRetry}>
                  Retry
                </Button>
              </Group>
            )}
          </VGroup>
        ) : items.length === 0 ? (
          <Group pad="md" justify="center">
            <Text size="xs" kind="muted">
              {emptyText}
            </Text>
          </Group>
        ) : filteredItems.length === 0 ? (
          <Group pad="md" justify="center">
            <Text size="xs" kind="muted">
              No matches
            </Text>
          </Group>
        ) : (
          <VGroup max_h={16} min_h={0}>
            <ScrollArea orientation="vertical" isMax min_h={0}>
              <VGroup pad="xs" gap="xs">
                {filteredItems.map((item, idx) => {
                  const isActive = idx === activeIdx;
                  const parent = item.path === "/" ? "" : parentDir(item.path);
                  const status: ItemStatus = getStatus
                    ? getStatus(item)
                    : item.entry
                      ? "ok"
                      : "missing";
                  const badge = getBadge?.(item);
                  return (
                    <Group
                      key={getKey ? getKey(item) : item.path}
                      isHoverBoundary
                      align="center"
                      gap="xs"
                    >
                      <Button
                        ref={isActive ? activeItemRef : undefined}
                        kind="ghost"
                        isSelected={isActive}
                        size="sm"
                        isMax
                        min_w={0}
                        justify="between"
                        align="center"
                        onClick={() => selectIndex(idx)}
                      >
                        <Group isMax min_w={0} align="center" gap="sm">
                          {item.entry ? (
                            <EntryIcon entry={item.entry} />
                          ) : status === "missing" ? (
                            <IconFileAlert size="sm" kind="danger" />
                          ) : (
                            <IconFile size="sm" kind="muted" />
                          )}
                          <EntryRowLabel
                            name={item.name}
                            subPath={parent}
                            isMobile={isMobile}
                            isBold={isActive}
                            danger={status === "missing"}
                            desktopSubMaxW={6}
                          />
                          {badge && <Group noShrink>{badge}</Group>}
                        </Group>
                      </Button>
                      <Group noShrink showOnBoundaryHover>
                        <Button
                          kind="ghost"
                          size="xs"
                          tabIndex={-1}
                          ariaLabel={removeAriaLabel(item)}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemove(item);
                            if (!isMobile) focusPopup();
                          }}
                        >
                          <IconX size="xs" />
                        </Button>
                      </Group>
                    </Group>
                  );
                })}
              </VGroup>
            </ScrollArea>
          </VGroup>
        )}

        {footer}
      </VGroup>
    </Popover>
  );
};

interface PopoverBaseProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => void;
  onNavigate: (path: string) => void;
}

export const FavoritesPopover = ({
  favorites,
  loading = false,
  error = null,
  disabled = false,
  onRetry,
  onNavigate,
  onRemove,
  ...props
}: PopoverBaseProps & {
  favorites: FavoriteEntry[];
  loading?: boolean;
  error?: string | null;
  disabled?: boolean;
  onRetry?: () => void;
  onRemove: (path: string) => void;
}) => (
  <PathListPopover
    {...props}
    title="Favorites"
    emptyText="No favorites yet"
    items={favorites}
    loading={loading}
    error={error}
    onRetry={onRetry}
    removeAriaLabel={(item) => `Remove ${item.name} from favorites`}
    onSelect={(item) => {
      if (!item.entry) {
        toast.error(`Path not found: ${item.path}`);
        return false;
      }
      onNavigate(item.path);
    }}
    onRemove={(item) => onRemove(item.path)}
    trigger={
      <Button
        kind="ghost"
        size="xs"
        disabled={disabled}
        isSelected={props.open}
        ariaLabel="Favorites"
      >
        <IconStar size="xs" kind={error ? "danger" : favorites.length > 0 ? "warning" : "muted"} />
      </Button>
    }
  />
);

export const ClipboxPopover = ({
  clipbox,
  currentServerId,
  servers,
  serversLoading = false,
  onClear,
  onNavigate,
  onRemove,
  onNavigateServer,
  destDir,
  canCopyHere = false,
  canMoveHere = false,
  onApplyClipbox,
  ...props
}: PopoverBaseProps & {
  clipbox: ClipboxEntry[];
  currentServerId: string;
  servers: readonly ServerInfo[];
  serversLoading?: boolean;
  onClear: () => void;
  onRemove: (serverId: string, path: string) => void;
  onNavigateServer: (serverId: string, path: string) => void;
  destDir?: string;
  canCopyHere?: boolean;
  canMoveHere?: boolean;
  onApplyClipbox?: (mode: "copy" | "move", destDir: string) => void;
}) => {
  const serverMap = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  if (clipbox.length === 0) return null;

  const hasPasteActions = Boolean(destDir && onApplyClipbox && (canCopyHere || canMoveHere));
  const showServerBadges =
    servers.length > 1 || clipbox.some((item) => item.serverId !== currentServerId);

  return (
    <PathListPopover
      {...props}
      title="Clipbox"
      emptyText="Clipbox is empty"
      items={clipbox}
      getKey={clipboxItemKey}
      getStatus={(item) => {
        if (item.missing || (!serversLoading && !serverMap.has(item.serverId))) return "missing";
        return item.entry ? "ok" : "offline";
      }}
      getBadge={
        showServerBadges
          ? (item) => {
              const srv = serverMap.get(item.serverId);
              const badgeKind =
                (!serversLoading && !srv) || srv?.status === "error" ? "danger" : "muted";
              return (
                <Badge size="xs" kind={badgeKind}>
                  {srv?.name ?? item.serverId}
                </Badge>
              );
            }
          : undefined
      }
      onSelect={(item) => {
        const srv = serverMap.get(item.serverId);
        if (item.missing) {
          toast.error(`Path not found: ${item.path}`);
          return false;
        }
        if (!serversLoading && !srv) {
          toast.error(`Unknown server: ${item.serverId}`);
          return false;
        }
        if (item.serverId !== currentServerId) {
          onNavigateServer(item.serverId, item.path);
          return;
        }
        onNavigate(item.path);
      }}
      onRemove={(item) => onRemove(item.serverId, item.path)}
      onFooterHotkey={
        hasPasteActions
          ? (alt) => {
              const mode = alt ? "move" : "copy";
              if (!(alt ? canMoveHere : canCopyHere)) return;
              props.onOpenChange(false);
              onApplyClipbox!(mode, destDir!);
            }
          : undefined
      }
      removeAriaLabel={(item) => `Remove ${item.name} from clipbox`}
      footer={
        hasPasteActions ? (
          <>
            <VGroup noShrink pad={["sm", "none"]}>
              <Line />
            </VGroup>
            <Group pad="sm" gap="xs" justify="between" align="center" noShrink>
              <Group isMax min_w={0}>
                <Text size="xs" kind="muted">
                  <Truncate at="start">{destDir}</Truncate>
                </Text>
              </Group>
              <Group gap="xs" noShrink>
                {canCopyHere && (
                  <Tooltip
                    content={
                      <>
                        Copy here <Kbd>⌘↵</Kbd>
                      </>
                    }
                  >
                    <Button
                      kind="bordered"
                      size="xs"
                      onClick={() => {
                        props.onOpenChange(false);
                        onApplyClipbox!("copy", destDir!);
                      }}
                    >
                      Copy here
                    </Button>
                  </Tooltip>
                )}
                {canMoveHere && (
                  <Tooltip
                    content={
                      <>
                        Move here <Kbd>⌘⌥↵</Kbd>
                      </>
                    }
                  >
                    <Button
                      kind="primary"
                      size="xs"
                      onClick={() => {
                        props.onOpenChange(false);
                        onApplyClipbox!("move", destDir!);
                      }}
                    >
                      Move here
                    </Button>
                  </Tooltip>
                )}
              </Group>
            </Group>
          </>
        ) : undefined
      }
      headerAction={
        <Button
          kind="ghost"
          size="xs"
          onClick={() => {
            props.onOpenChange(false);
            onClear();
          }}
        >
          Clear
        </Button>
      }
      trigger={
        <Button
          kind="ghost"
          size="xs"
          isSelected={props.open}
          ariaLabel={`Clipbox (${clipbox.length})`}
        >
          <IconBox size="xs" />
          <Badge kind="accent" size="xs" isPill morph>
            {clipbox.length}
          </Badge>
        </Button>
      }
    />
  );
};
