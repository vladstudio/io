import {
  useCallback,
  useEffect,
  useRef,
  useState,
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

/** Shared arrow-key + Enter list navigation state and handlers for Popover listboxes. */
export function usePopupListNav({
  open,
  count,
  onOpenChange,
  onSelect,
  initialIndex = -1,
  minIndex = -1,
  focusOnOpen = false,
  resetOnTab = false,
  onKeyDown: extraKeyDown,
}: {
  open: boolean;
  count: number;
  onOpenChange: (open: boolean) => void;
  onSelect: (index: number) => boolean | void;
  initialIndex?: number | (() => number);
  minIndex?: number;
  focusOnOpen?: boolean;
  resetOnTab?: boolean;
  onKeyDown?: (ev: KeyboardEvent, activeIdx: number, focusPopup: () => void) => boolean | void;
}) {
  const [navIdx, setNavIdx] = useState(-1);
  const [skipFinalFocus, setSkipFinalFocus] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);

  const activeIdx = count === 0 ? -1 : Math.min(Math.max(navIdx, minIndex), count - 1);

  const focusPopup = useCallback(() => {
    popupRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, []);

  const latestInitRef = useRef({ initialIndex, focusOnOpen });
  latestInitRef.current = { initialIndex, focusOnOpen };

  useEffect(() => {
    if (!open) {
      setNavIdx(-1);
      return;
    }
    setSkipFinalFocus(false);
    const { initialIndex: init, focusOnOpen: focus } = latestInitRef.current;
    setNavIdx(typeof init === "function" ? init() : init);
    if (!focus) return;
    const frame = requestAnimationFrame(focusPopup);
    return () => cancelAnimationFrame(frame);
  }, [focusPopup, open]);

  const selectIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= count) return false;
      if (onSelect(index) === false) return false;
      setSkipFinalFocus(true);
      onOpenChange(false);
      return true;
    },
    [count, onOpenChange, onSelect],
  );

  const extraKeyDownRef = useRef(extraKeyDown);
  extraKeyDownRef.current = extraKeyDown;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing) return;
      if (extraKeyDownRef.current?.(ev, activeIdx, focusPopup)) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

      if (resetOnTab && ev.key === "Tab") {
        setNavIdx(-1);
        return;
      }
      if (count === 0) return;

      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        focusPopup();
        setNavIdx((prev) =>
          ev.key === "ArrowDown"
            ? prev < 0
              ? 0
              : Math.min(prev + 1, count - 1)
            : prev <= 0
              ? 0
              : prev - 1,
        );
      } else if (ev.key === "Enter" && activeIdx >= 0) {
        if (ev.target instanceof Element && ev.target.closest("button")) return;
        ev.preventDefault();
        selectIndex(activeIdx);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, count, activeIdx, focusPopup, resetOnTab, selectIndex]);

  return {
    popupRef,
    navIdx,
    activeIdx,
    setNavIdx,
    setSkipFinalFocus,
    focusPopup,
    selectIndex,
    finalFocus: skipFinalFocus ? (false as const) : undefined,
  };
}
