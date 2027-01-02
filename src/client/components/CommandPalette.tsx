import { Autocomplete } from "@base-ui/react/autocomplete";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Group,
  IconMagnifier,
  Kbd,
  Line,
  ScrollArea,
  Text,
  Truncate,
  VCard,
  VGroup,
  fuzzyFilter,
  getBaseProps,
  jo,
} from "vui";
import type { Command, CommandGroup } from "../commands";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: CommandGroup[];
}

const INPUT_BASE = getBaseProps({ size: "sm" });
const ROW_BASE = getBaseProps({ size: "sm", pad: ["sm", "md"], gap: "sm", w: "full" });
const MAX_RESULTS = 50;
const EMPTY_GROUPS: CommandGroup[] = [];

const commandSearchTexts = (cmd: Command): string[] =>
  cmd.keywords ? [cmd.label, ...cmd.keywords] : [cmd.label];

export function filterCommandGroups(
  groups: readonly CommandGroup[],
  query: string,
  maxResults = MAX_RESULTS,
): CommandGroup[] {
  if (groups.length === 0) return EMPTY_GROUPS;
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return groups.every((g) => g.items.length > 0)
      ? (groups as CommandGroup[])
      : groups.filter((g) => g.items.length > 0);
  }
  const rankCommand = (cmd: Command): number => {
    const label = cmd.label.toLowerCase();
    if (label === trimmed) return 3;
    if (label.startsWith(trimmed)) return 2;
    if (label.includes(trimmed)) return 1;
    return 0;
  };
  const filtered: CommandGroup[] = [];
  let remaining = maxResults;
  for (const group of groups) {
    if (remaining <= 0) break;
    if (group.items.length === 0) continue;
    const matches = fuzzyFilter(group.items, query, commandSearchTexts, rankCommand);
    if (matches.length === 0) continue;
    const items = matches.length > remaining ? matches.slice(0, remaining) : matches;
    filtered.push({ ...group, items });
    remaining -= items.length;
  }
  return filtered.length > 0 ? filtered : EMPTY_GROUPS;
}

export const CommandPalette = ({ open, onOpenChange, groups }: CommandPaletteProps) => {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const pickedRunRef = useRef<Command["run"] | null>(null);
  // Keep rendered groups intact through the exit transition so fade-out and onOpenChangeComplete resolve cleanly.
  const groupsRef = useRef(groups);
  if (open) groupsRef.current = groups;
  const activeGroups = open ? groups : groupsRef.current;

  useEffect(() => {
    if (open) pickedRunRef.current = null;
  }, [open]);

  const displayedGroups = useMemo<CommandGroup[]>(
    () => filterCommandGroups(activeGroups, query),
    [activeGroups, query],
  );

  const handleOpenChangeComplete = (isOpen: boolean) => {
    if (isOpen) return;
    const run = pickedRunRef.current;
    pickedRunRef.current = null;
    groupsRef.current = EMPTY_GROUPS;
    void run?.();
  };

  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={handleOpenChangeComplete}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="vui-dialog-backdrop" />
        <BaseDialog.Popup
          aria-label="Command palette"
          data-io-command-palette=""
          initialFocus={() => {
            inputRef.current?.select();
            return inputRef.current;
          }}
          render={
            <VGroup
              min_w={24}
              align="stretch"
              className="io-command-palette io-command-palette-pinned animation-slide-up-down"
            />
          }
        >
          <Autocomplete.Root
            open
            inline
            items={displayedGroups}
            filter={null}
            value={query}
            onValueChange={setQuery}
            autoHighlight="always"
            keepHighlight
          >
            <VCard kind="elevated" align="stretch" max_w={32}>
              <Group align="center" gap="sm" pad={["sm", "md"]} noShrink>
                <IconMagnifier size="xs" kind="muted" />
                <Autocomplete.Input
                  autoFocus
                  ref={inputRef}
                  aria-label="Search commands"
                  placeholder="Type a command..."
                  className={jo(["vui base-input", INPUT_BASE.className])}
                  style={INPUT_BASE.style}
                />
              </Group>

              <VGroup noShrink pad={["sm", "none"]}>
                <Line />
              </VGroup>

              <ScrollArea>
                <VGroup pad="xs">
                  <Autocomplete.Empty>
                    <Group pad="sm">
                      <Text size="sm" kind="muted">
                        No matches
                      </Text>
                    </Group>
                  </Autocomplete.Empty>
                  <Autocomplete.List>
                    {(group: CommandGroup) => (
                      <Autocomplete.Group key={group.id} items={group.items}>
                        {group.label && (
                          <Autocomplete.GroupLabel
                            render={<Group pad={["xs", "sm"]} align="center" />}
                          >
                            <Text size="xs" kind="muted">
                              <Truncate>{group.label}</Truncate>
                            </Text>
                          </Autocomplete.GroupLabel>
                        )}
                        <Autocomplete.Collection>
                          {(cmd: Command) => (
                            <Autocomplete.Item
                              key={cmd.id}
                              value={cmd}
                              onClick={() => {
                                if (cmd.immediate) {
                                  pickedRunRef.current = null;
                                  onOpenChange(false);
                                  void cmd.run();
                                  return;
                                }
                                pickedRunRef.current = cmd.run;
                                onOpenChange(false);
                              }}
                              render={
                                <div
                                  className={jo(["vui button button-ghost", ROW_BASE.className])}
                                  style={ROW_BASE.style}
                                />
                              }
                            >
                              {cmd.icon}
                              <VGroup
                                align="stretch"
                                gap="none"
                                className="io-command-palette-label"
                              >
                                <Text size="sm" kind={cmd.danger ? "danger" : undefined}>
                                  <Truncate>{cmd.label}</Truncate>
                                </Text>
                              </VGroup>
                              {cmd.hint && (
                                <Text kind="muted" size="xs" className="io-command-palette-hint">
                                  <Truncate>{cmd.hint}</Truncate>
                                </Text>
                              )}
                              {[cmd.kbd ?? []].flat().map((hotkey) => (
                                <Kbd key={hotkey}>{hotkey}</Kbd>
                              ))}
                            </Autocomplete.Item>
                          )}
                        </Autocomplete.Collection>
                      </Autocomplete.Group>
                    )}
                  </Autocomplete.List>
                </VGroup>
              </ScrollArea>
            </VCard>
          </Autocomplete.Root>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
};
