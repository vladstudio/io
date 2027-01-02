import {
  Badge,
  Button,
  Group,
  IconChartActivity,
  IconX,
  Line,
  Popover,
  Spinner,
  Text,
  Tooltip,
  Truncate,
  VGroup,
  useMobile,
} from "vui";
import type { ActivityItem } from "../hooks/useActivities";

interface ActivitiesPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activities: readonly ActivityItem[];
  onCancel: (id: string) => void;
}

export const ActivitiesPopover = ({
  open,
  onOpenChange,
  activities,
  onCancel,
}: ActivitiesPopoverProps) => {
  const isMobile = useMobile();
  if (activities.length === 0) return null;

  return (
    <Popover
      state={[open, onOpenChange]}
      align="end"
      side="bottom"
      ariaLabel="Activities"
      cardProps={{ w: { md: 20, sm: 16 }, pad: "none", gap: "none" }}
      trigger={
        <Button
          kind="ghost"
          size="xs"
          isSelected={open}
          ariaLabel={`Activities (${activities.length})`}
        >
          <IconChartActivity size="xs" className="io-activity-pulse" />
          <Badge kind="accent" size="xs" isPill morph>
            {activities.length}
          </Badge>
        </Button>
      }
    >
      <VGroup gap="none">
        <Group pad={["sm", "md"]} align="center" justify="between" gap="xs" noShrink>
          <Text isBold size="sm">
            Activities
          </Text>
        </Group>

        <VGroup noShrink pad={["sm", "none"]}>
          <Line />
        </VGroup>

        <VGroup pad="xs" gap="xs">
          {activities.map((item) => (
            <Group key={item.id} align="center" justify="between" gap="sm" pad={["xs", "sm"]}>
              <Group isMax min_w={0} align="center" gap="sm">
                <Spinner size="xs" noShrink />
                <Text size="sm">
                  <Truncate tooltip={!isMobile}>{item.summary}</Truncate>
                </Text>
              </Group>

              <Group align="center" gap="xs" noShrink>
                {item.progress !== undefined && (
                  <Text size="xs" kind="muted" morph>
                    {`${item.progress}%`}
                  </Text>
                )}
                <Tooltip content={item.cancelling ? "Cancelling..." : "Cancel"}>
                  <Button
                    kind="ghost"
                    size="xs"
                    isPending={item.cancelling}
                    ariaLabel={`Cancel ${item.summary}`}
                    onClick={() => onCancel(item.id)}
                  >
                    <IconX size="xs" />
                  </Button>
                </Tooltip>
              </Group>
            </Group>
          ))}
        </VGroup>
      </VGroup>
    </Popover>
  );
};
