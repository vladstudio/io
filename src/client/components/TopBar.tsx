import type { ReactNode } from "react";
import {
  Badge,
  Button,
  Group,
  IconCommand,
  IconDots,
  IconPowerOff,
  IconRefresh,
  Kbd,
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  Spinner,
  Tooltip,
  VGroup,
} from "vui";
import type { SortBy, SortDir } from "../../shared/types";
import { COMMAND_KBDS } from "../commands";
import { Logo } from "../Logo";

interface TopBarProps {
  serverSelector?: ReactNode;
  leading?: ReactNode;
  activities?: ReactNode;
  showHidden: boolean;
  sortBy: SortBy;
  sortDir: SortDir;
  loading: boolean;
  wsConnected: boolean;
  connectionError?: string;
  isConnecting?: boolean;
  commandsDisabled?: boolean;
  onReconnect?: () => void;
  runCommand: (id: string) => boolean;
  onOpenCommands: () => void;
  onNavigateRoot: () => void;
}

export const TopBar = ({
  serverSelector,
  leading,
  activities,
  showHidden,
  sortBy,
  sortDir,
  loading,
  wsConnected,
  connectionError,
  isConnecting = false,
  commandsDisabled = false,
  onReconnect,
  runCommand,
  onOpenCommands,
  onNavigateRoot,
}: TopBarProps) => (
  <Group
    pad={{ md: ["sm", "md"], sm: ["xs", "sm"] }}
    align="center"
    justify="between"
    gap="sm"
    noShrink
  >
    <Group isMax min_w={0} align="center" gap="xs">
      <Button kind="ghost" size="xs" noShrink onClick={onNavigateRoot} ariaLabel="Go to /">
        <Logo />
      </Button>
      {serverSelector}
      <Group align="center" gap="xs" noShrink>
        {leading}
      </Group>
    </Group>

    <Group align="center" gap="xs" noShrink>
      {loading && <Spinner size="xs" />}

      {connectionError ? (
        <Tooltip content={`${connectionError} — click to reconnect`}>
          <Button kind="ghost" size="xs" onClick={onReconnect} ariaLabel="Reconnect server">
            <Badge kind="danger" size="xs">
              disconnected
            </Badge>
          </Button>
        </Tooltip>
      ) : (
        !wsConnected &&
        !isConnecting && (
          <Tooltip content="Reconnecting watch">
            <Badge kind="warning" size="xs">
              offline
            </Badge>
          </Tooltip>
        )
      )}

      {activities}

      <Tooltip
        content={
          <>
            Commands <Kbd>{COMMAND_KBDS.palette}</Kbd>
          </>
        }
      >
        <Button
          kind="ghost"
          size="xs"
          disabled={commandsDisabled}
          onClick={onOpenCommands}
          ariaLabel="Commands"
        >
          <IconCommand size="xs" />
        </Button>
      </Tooltip>

      <Menu
        align="end"
        trigger={
          <Button kind="ghost" size="xs" disabled={commandsDisabled} ariaLabel="View options">
            <IconDots size="xs" />
          </Button>
        }
      >
        <MenuRadioGroup value={sortBy} onValueChange={(v) => runCommand(`global.sort-${v}`)}>
          <VGroup>
            <MenuRadioItem value="name" kbd={COMMAND_KBDS.sortName}>
              Sort by name
            </MenuRadioItem>
            <MenuRadioItem value="mtime" kbd={COMMAND_KBDS.sortMtime}>
              Sort by modified
            </MenuRadioItem>
            <MenuRadioItem value="size" kbd={COMMAND_KBDS.sortSize}>
              Sort by size
            </MenuRadioItem>
          </VGroup>
        </MenuRadioGroup>

        <MenuCheckboxItem
          checked={sortDir === "desc"}
          kbd={COMMAND_KBDS.toggleSortDir}
          onCheckedChange={() => runCommand("global.toggle-sort-dir")}
        >
          Descending
        </MenuCheckboxItem>

        <VGroup noShrink pad={["sm", "none"]}>
          <MenuSeparator />
        </VGroup>

        <MenuCheckboxItem
          checked={showHidden}
          kbd={COMMAND_KBDS.toggleHidden}
          onCheckedChange={() => runCommand("global.toggle-hidden")}
        >
          Show dotfiles
        </MenuCheckboxItem>

        <VGroup noShrink pad={["sm", "none"]}>
          <MenuSeparator />
        </VGroup>

        <MenuItem kbd={COMMAND_KBDS.refresh} onClick={() => runCommand("global.refresh")}>
          <IconRefresh size="xs" />
          Refresh
        </MenuItem>
        <MenuItem onClick={() => runCommand("global.restart")}>
          <IconPowerOff size="xs" />
          Restart IO
        </MenuItem>
      </Menu>
    </Group>
  </Group>
);
