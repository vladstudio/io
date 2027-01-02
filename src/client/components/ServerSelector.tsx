import {
  Badge,
  Button,
  Group,
  IconAlertWarning,
  IconCheck,
  IconChevronDown,
  IconLaptop,
  IconRefresh,
  IconServer,
  Line,
  Note,
  Popover,
  Spinner,
  Text,
  Tooltip,
  Truncate,
  VGroup,
  useMobile,
} from "vui";
import { LOCAL_SERVER_ID, isServerDisconnected, type ServerInfo } from "../../shared/types";
import { EntryRowLabel } from "../fileIcon";
import { usePopupListNav } from "../typeFilter";

interface ServerSelectorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serverId: string;
  servers: readonly ServerInfo[];
  serversLoading: boolean;
  configError?: string;
  onRefresh: () => void;
  onSelectServer: (id: string) => void;
}

export const ServerSelector = ({
  open,
  onOpenChange,
  serverId,
  servers,
  serversLoading,
  configError,
  onRefresh,
  onSelectServer,
}: ServerSelectorProps) => {
  const isMobile = useMobile();
  const active = servers.find((s) => s.id === serverId);
  const label = active?.name ?? serverId;
  const isLocal = (active?.kind ?? (serverId === LOCAL_SERVER_ID ? "local" : "ssh")) === "local";
  const isConnecting = active?.status === "connecting" || (serversLoading && !active);
  const hasError = isServerDisconnected(active) || (!serversLoading && !active);
  const hasOnlyLocal = servers.length <= 1 && !serversLoading && !configError;

  const nav = usePopupListNav({
    open,
    count: servers.length,
    onOpenChange,
    initialIndex: () => servers.findIndex((s) => s.id === serverId),
    focusOnOpen: true,
    onSelect: (idx) => {
      onSelectServer(servers[idx]!.id);
    },
  });

  return (
    <Popover
      state={[
        open,
        (next) => {
          onOpenChange(next);
          if (next) onRefresh();
        },
      ]}
      align="start"
      side="bottom"
      ariaLabel="Servers"
      finalFocus={nav.finalFocus}
      cardProps={{ w: { md: 18, sm: 16 }, pad: "none", gap: "none" }}
      trigger={
        <Button
          kind="ghost"
          size="xs"
          min_w={0}
          max_w={{ sm: 8, md: 12 }}
          isSelected={open}
          ariaLabel={`Server: ${label}`}
        >
          {isLocal ? (
            <IconLaptop size="xs" />
          ) : (
            <IconServer size="xs" kind={hasError ? "danger" : undefined} />
          )}
          <Group min_w={0}>
            <Text size="sm" isBold kind={hasError ? "danger" : undefined}>
              <Truncate tooltip={!isMobile}>{label}</Truncate>
            </Text>
          </Group>
          {isConnecting ? (
            <Spinner size="xs" noShrink />
          ) : hasError || configError ? (
            <IconAlertWarning size="xs" kind={hasError ? "danger" : "warning"} />
          ) : null}
          <IconChevronDown size="xs" kind="muted" />
        </Button>
      }
    >
      <VGroup ref={nav.popupRef} gap="none">
        <Group pad={["sm", "md"]} align="center" justify="between" gap="xs" noShrink>
          <Text isBold size="sm">
            Servers
          </Text>
          <Tooltip content="Reload ~/.io/config.json">
            <Button
              kind="ghost"
              size="xs"
              tabIndex={-1}
              isPending={serversLoading}
              ariaLabel="Refresh servers"
              onClick={onRefresh}
            >
              <IconRefresh size="xs" />
            </Button>
          </Tooltip>
        </Group>

        <VGroup noShrink pad={["sm", "none"]}>
          <Line />
        </VGroup>

        {configError && (
          <>
            <VGroup pad="xs">
              <Note kind="warning" size="xs">
                {configError}
              </Note>
            </VGroup>
            <VGroup noShrink pad={["sm", "none"]}>
              <Line />
            </VGroup>
          </>
        )}

        <VGroup pad="xs" gap="xs">
          {servers.map((srv, idx) => {
            const isActive = srv.id === serverId;
            const isHighlighted = idx === nav.activeIdx;
            const srvConnecting = srv.status === "connecting";
            const srvError = srv.status === "error";
            return (
              <VGroup key={srv.id} gap="xs">
                <Button
                  kind="ghost"
                  size="sm"
                  w="full"
                  isSelected={isHighlighted || (nav.activeIdx < 0 && isActive)}
                  justify="between"
                  align="center"
                  onClick={() => nav.selectIndex(idx)}
                >
                  <Group isMax min_w={0} align="center" gap="sm">
                    {srv.kind === "local" ? (
                      <IconLaptop size="xs" />
                    ) : (
                      <IconServer size="xs" kind={srvError ? "danger" : undefined} />
                    )}
                    <EntryRowLabel
                      name={srv.name}
                      subPath={srv.ssh}
                      isMobile={isMobile}
                      isBold={isActive}
                      danger={srvError}
                      desktopSubMaxW={8}
                    />
                  </Group>
                  <Group align="center" gap="xs" noShrink>
                    {srvConnecting ? (
                      <Spinner size="xs" />
                    ) : srvError ? (
                      <Badge kind="danger" size="xs">
                        failed
                      </Badge>
                    ) : isActive ? (
                      <IconCheck size="xs" kind="accent" />
                    ) : null}
                  </Group>
                </Button>

                {srvError && srv.error && (
                  <Group pad={["xs", "sm"]} align="center" justify="between" gap="xs">
                    <Group isMax min_w={0}>
                      <Text size="xs" kind="danger">
                        <Truncate tooltip={!isMobile}>{srv.error}</Truncate>
                      </Text>
                    </Group>
                    <Button
                      kind="bordered"
                      size="xs"
                      noShrink
                      onClick={() => {
                        onOpenChange(false);
                        onSelectServer(srv.id);
                      }}
                    >
                      Retry
                    </Button>
                  </Group>
                )}
              </VGroup>
            );
          })}
        </VGroup>

        {hasOnlyLocal && (
          <>
            <VGroup noShrink pad={["sm", "none"]}>
              <Line />
            </VGroup>
            <Group pad={["xs", "md"]}>
              <Text size="xs" kind="muted">
                Add SSH servers to ~/.io/config.json
              </Text>
            </Group>
          </>
        )}
      </VGroup>
    </Popover>
  );
};
