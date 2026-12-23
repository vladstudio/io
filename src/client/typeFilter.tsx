import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type Ref,
  type SetStateAction,
} from "react";
import { Button, Group, IconBarsFilter, IconX, Input, Text, Truncate } from "vui";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

export function useTypeFilter({
  enabled,
  filter,
  setFilter,
  ignoreEvent,
}: {
  enabled: boolean;
  filter: string | (() => string);
  setFilter: Dispatch<SetStateAction<string>>;
  ignoreEvent?: (ev: KeyboardEvent) => boolean;
}) {
  const filterRef = useRef("");
  const getFilterRef = useRef<(() => string) | null>(null);
  if (typeof filter === "function") {
    getFilterRef.current = filter;
  } else {
    getFilterRef.current = null;
    filterRef.current = filter;
  }

  const ignoreRef = useRef(ignoreEvent);
  ignoreRef.current = ignoreEvent;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (isEditableTarget(ev.target) || ignoreRef.current?.(ev)) return;
      const current = getFilterRef.current ? getFilterRef.current() : filterRef.current;
      if (ev.key === "Backspace") {
        if (current.length > 0) {
          ev.preventDefault();
          filterRef.current = current.slice(0, -1);
          setFilter((prev) => prev.slice(0, -1));
        }
        return;
      }
      if (/^[a-zA-Z0-9]$/.test(ev.key)) {
        ev.preventDefault();
        filterRef.current = current + ev.key;
        setFilter((prev) => prev + ev.key);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled, setFilter]);
}

export const FilterIndicator = ({ filter, onClear }: { filter: string; onClear?: () => void }) => (
  <Group align="center" gap="xs" noShrink max_w={6}>
    <Text size="xs" kind="muted">
      <Truncate>{filter}</Truncate>
    </Text>
    <Button
      kind="ghost"
      size="xs"
      tabIndex={-1}
      ariaLabel="Clear filter"
      onClick={(e) => {
        e.stopPropagation();
        onClear?.();
      }}
    >
      <IconX size="xs" />
    </Button>
  </Group>
);

export const FilterInput = ({
  ref,
  value,
  placeholder,
  ariaLabel,
  onChange,
  refocusOnClear = false,
}: {
  ref?: Ref<HTMLInputElement>;
  value: string;
  placeholder: string;
  ariaLabel: string;
  onChange: (next: string) => void;
  refocusOnClear?: boolean;
}) => {
  const localRef = useRef<HTMLInputElement>(null);
  const assignRef = useCallback(
    (el: HTMLInputElement | null) => {
      localRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    },
    [ref],
  );
  return (
    <Input
      ref={assignRef}
      size="sm"
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      state={[value, onChange]}
      leftSlot={<IconBarsFilter size="xs" kind="muted" />}
      rightSlot={
        value ? (
          <Button
            kind="ghost"
            size="xs"
            ariaLabel="Clear filter"
            onClick={() => {
              onChange("");
              if (refocusOnClear) localRef.current?.focus();
            }}
          >
            <IconX size="xs" />
          </Button>
        ) : undefined
      }
    />
  );
};
