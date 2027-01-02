import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Button,
  Checkbox,
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  Dialog,
  Group,
  IconBookmark,
  IconBookmarkPlus,
  IconBox,
  IconChevronLeft,
  IconChevronRight,
  IconDots,
  IconMagnifier,
  IconSparkle,
  IconStar,
  IconX,
  Input,
  Line,
  Markdown,
  Menu,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Note,
  ScrollArea,
  Spinner,
  Text,
  Tooltip,
  Truncate,
  VCard,
  VGroup,
  createMenuHandle,
} from "vui";
import {
  describeSearchFilter,
  groupSearchEntriesByParent,
  hasSearchCriteria,
  hasStructuredSearchFilters,
  parseSearchQuery,
  searchFilterToParams,
  validateSearchRegex,
  type SearchEntryGroup,
} from "../../shared/search";
import {
  apiUrl,
  isDirEntry,
  type AiSearchResponse,
  type FsEntry,
  type SavedSearch,
  type SearchResponse,
} from "../../shared/types";
import { renderCommandMenuItems, type Command } from "../commands";
import { EntryIcon } from "../fileIcon";
import { fetchJson, isAbortError, postJson } from "../hooks/useActivities";
import type { SearchSession, SearchSessionPatch } from "../hooks/useNavigation";
import type { SelectMode } from "../store";

interface SearchColumnProps {
  serverId: string;
  search: SearchSession;
  showHidden: boolean;
  nextColumnPath?: string;
  focusedPath: string | null;
  selectedPaths: string[];
  hasInspector?: boolean;
  pendingFocusPathRef?: RefObject<string | null>;
  favoritePaths: Set<string>;
  clipboxPaths: ReadonlySet<string>;
  savedSearches: readonly SavedSearch[];
  aiConfigured: boolean;
  focusSeq: number;
  refreshSeq: number;
  isMobile?: boolean;
  onClose: () => void;
  onFocusParentColumn?: () => void;
  onStepIntoFolder?: (entry: FsEntry) => void;
  onFocusInspector?: () => void;
  onUpdateSearch: (
    patch: SearchSessionPatch,
    opts?: { replaceUrl?: boolean; clearSelection?: boolean },
  ) => void;
  onRunSaved: (saved: SavedSearch) => void;
  onResultsChange: (entries: FsEntry[]) => void;
  onSelectEntry: (entry: FsEntry, mode: SelectMode) => void;
  onSaveSearch: (input: {
    name: string;
    kind: "filter" | "ai";
    query: string;
    regex?: boolean;
  }) => Promise<boolean>;
  onDeleteSearch: (id: string) => void;
  entryCommands: (entries: FsEntry[]) => Command[];
}

function folderTitle(path: string): string {
  if (path === "/") return "/";
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1) || "/";
}

function looksLikeNaturalLanguage(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith("?")) return true;
  if (/\s/.test(trimmed) && !hasStructuredSearchFilters(parseSearchQuery(trimmed))) return true;
  return false;
}

function SearchResultRow({
  entry,
  targetEntries,
  isFocused,
  isInPath,
  isRowSelected,
  hasInspector,
  selectedCount,
  isFavorite,
  isInClipbox,
  isMobile,
  pendingFocusPathRef,
  rowMenuHandle,
  onSelectEntry,
  onStepIntoFolder,
  onFocusInspector,
  entryCommands,
}: {
  entry: FsEntry;
  targetEntries: FsEntry[];
  isFocused: boolean;
  isInPath: boolean;
  isRowSelected: boolean;
  hasInspector: boolean;
  selectedCount: number;
  isFavorite: boolean;
  isInClipbox: boolean;
  isMobile: boolean;
  pendingFocusPathRef?: RefObject<string | null>;
  rowMenuHandle: ReturnType<typeof createMenuHandle<FsEntry>>;
  onSelectEntry: (entry: FsEntry, mode: SelectMode) => void;
  onStepIntoFolder?: (entry: FsEntry) => void;
  onFocusInspector?: () => void;
  entryCommands: (entries: FsEntry[]) => Command[];
}) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const isDir = isDirEntry(entry);
  const highlighted = isFocused || isInPath || isRowSelected;
  const textKind = entry.broken ? "danger" : entry.isHidden && !highlighted ? "muted" : undefined;

  useEffect(() => {
    if ((isFocused || isInPath) && pendingFocusPathRef?.current === entry.path) {
      pendingFocusPathRef.current = null;
      rowRef.current?.scrollIntoView({ block: "nearest" });
      rowRef.current?.focus({ preventScroll: true });
    }
  }, [entry.path, isFocused, isInPath, pendingFocusPathRef]);

  const mainButton = (
    <Button
      ref={rowRef}
      data-io-search-row=""
      data-io-focused={isFocused || isInPath ? "" : undefined}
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
        if (pendingFocusPathRef) pendingFocusPathRef.current = null;
        const mode: SelectMode = e.shiftKey
          ? "range"
          : e.metaKey || e.ctrlKey
            ? "toggle"
            : "single";
        onSelectEntry(entry, mode);
      }}
      onKeyDown={(e) => {
        if (e.key === " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          onSelectEntry(entry, "toggle");
        } else if (e.key === "Enter") {
          e.preventDefault();
          if (isDir) {
            if (isInPath) onStepIntoFolder?.(entry);
            else onSelectEntry(entry, "single");
          } else if (!isFocused || selectedCount > 1) {
            onSelectEntry(entry, "single");
          } else if (hasInspector) {
            onFocusInspector?.();
          }
        } else if (e.key === "ArrowRight") {
          if (isDir) {
            e.preventDefault();
            if (isInPath) onStepIntoFolder?.(entry);
            else onSelectEntry(entry, "single");
          } else if (isFocused && selectedCount <= 1 && hasInspector) {
            e.preventDefault();
            onFocusInspector?.();
          }
        }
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
      {isDir && <IconChevronRight size="xs" kind={highlighted ? undefined : "muted"} />}
    </Button>
  );

  if (isMobile) {
    return (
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
        renderCommandMenuItems(entryCommands(targetEntries), ContextMenuItem, ContextMenuSeparator)
      }
    </ContextMenu>
  );
}

export const SearchColumn = ({
  serverId,
  search,
  showHidden,
  nextColumnPath,
  focusedPath,
  selectedPaths,
  hasInspector = false,
  pendingFocusPathRef,
  favoritePaths,
  clipboxPaths,
  savedSearches,
  aiConfigured,
  focusSeq,
  refreshSeq,
  isMobile = false,
  onClose,
  onFocusParentColumn,
  onStepIntoFolder,
  onFocusInspector,
  onUpdateSearch,
  onRunSaved,
  onResultsChange,
  onSelectEntry,
  onSaveSearch,
  onDeleteSearch,
  entryCommands,
}: SearchColumnProps) => {
  const {
    rootPath,
    query: input,
    kind: searchKind,
    regex: useRegex,
    ignored: includeIgnored,
    aiRunSeq,
  } = search;
  const [searchData, setSearchData] = useState<SearchResponse | null>(null);
  const [aiAnswer, setAiAnswer] = useState<{
    prompt: string;
    answer: string;
    entries: FsEntry[];
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [promptLabel, setPromptLabel] = useState<{ text: string; ai: boolean } | null>(null);

  const [rowMenuHandle] = useState(() => createMenuHandle<FsEntry>());
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const skipSearchForQueryRef = useRef<string | null>(null);
  const completedSearchKeyRef = useRef<string | null>(null);
  const triggeredAiSeqRef = useRef(0);
  const prevRefreshSeqRef = useRef(refreshSeq);
  const suggestedLabelRef = useRef<string | null>(null);
  const onResultsChangeRef = useRef(onResultsChange);
  onResultsChangeRef.current = onResultsChange;

  const parsedFilter = useMemo(() => parseSearchQuery(input), [input]);
  const filterDescription = useMemo(() => describeSearchFilter(parsedFilter), [parsedFilter]);
  const regexError = useMemo(() => {
    if (!useRegex) return null;
    return (
      (parsedFilter.q ? validateSearchRegex(parsedFilter.q) : null) ??
      (parsedFilter.content ? validateSearchRegex(parsedFilter.content) : null)
    );
  }, [parsedFilter.content, parsedFilter.q, useRegex]);
  const searchKey = `${serverId}\0${rootPath}\0${useRegex}\0${includeIgnored}\0${showHidden}\0${input}`;
  const hasQuery = input.trim().length > 0;
  const canSave = Boolean(aiAnswer || (hasSearchCriteria(parsedFilter) && !regexError));

  const rawEntries = useMemo(
    () => (aiAnswer ? aiAnswer.entries : (searchData?.results ?? [])),
    [aiAnswer, searchData],
  );
  const groupedEntries = useMemo(
    () => groupSearchEntriesByParent(rootPath, rawEntries),
    [rootPath, rawEntries],
  );
  const displayedEntries = useMemo(
    () => groupedEntries.flatMap((g) => g.entries),
    [groupedEntries],
  );
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedEntries = useMemo(
    () => displayedEntries.filter((e) => selectedSet.has(e.path)),
    [displayedEntries, selectedSet],
  );

  // Focus search input and reveal SearchColumn when opened or re-invoked with Cmd+F
  useEffect(() => {
    if (focusSeq <= 0) return;
    const frame = requestAnimationFrame(() => {
      const vp = panelRef.current?.closest<HTMLElement>(".scroll-area-viewport");
      if (vp) {
        vp.scrollLeft = vp.scrollWidth;
        vp.dispatchEvent(new Event("scroll"));
      }
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusSeq]);

  // Reset search state if server or root folder changes
  useEffect(() => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiLoading(false);
    setAiAnswer(null);
    setSearchData(null);
    setError(null);
    setSaveOpen(false);
    setSaveError(null);
    setPromptLabel(null);
    completedSearchKeyRef.current = null;
    suggestedLabelRef.current = null;
  }, [serverId, rootPath]);

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
    };
  }, []);

  const runAi = async (promptOverride?: string, allowPreset = false) => {
    const prompt = (promptOverride ?? input).trim();
    if (!prompt || !aiConfigured || (useRegex && !allowPreset)) return;

    aiAbortRef.current?.abort();
    const ac = new AbortController();
    aiAbortRef.current = ac;

    setAiLoading(true);
    setError(null);
    setSaveOpen(false);

    try {
      const res = await postJson<AiSearchResponse>(
        "/api/ai/search",
        {
          serverId,
          dir: rootPath,
          prompt,
          hidden: showHidden,
          ignored: includeIgnored,
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;

      if (res.kind === "filter") {
        suggestedLabelRef.current = prompt;
        setPromptLabel({ text: prompt, ai: true });
        skipSearchForQueryRef.current = res.query;
        setAiAnswer(null);
        setSearchData(res.search);
        onUpdateSearch(
          { query: res.query, kind: "filter", regex: false },
          { clearSelection: true },
        );
        onResultsChangeRef.current(
          groupSearchEntriesByParent(rootPath, res.search.results).flatMap((g) => g.entries),
        );
      } else {
        suggestedLabelRef.current = prompt;
        setPromptLabel(null);
        setSearchData(null);
        setAiAnswer({ prompt, answer: res.answer, entries: res.entries });
        onUpdateSearch({ query: prompt, kind: "ai", regex: false }, { clearSelection: true });
        onResultsChangeRef.current(
          groupSearchEntriesByParent(rootPath, res.entries).flatMap((g) => g.entries),
        );
      }
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof Error ? err.message : "AI search failed");
    } finally {
      if (aiAbortRef.current === ac) {
        aiAbortRef.current = null;
        setAiLoading(false);
      }
    }
  };

  // Run requested AI search (from Saved Search, Command Palette, or URL restore)
  useEffect(() => {
    if (!aiConfigured || aiRunSeq <= triggeredAiSeqRef.current) return;
    triggeredAiSeqRef.current = aiRunSeq;
    const trimmed = input.trim();
    if (searchKind === "ai" && trimmed && aiAnswer?.prompt !== trimmed) {
      void runAi(trimmed, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiConfigured, aiRunSeq, serverId, rootPath]);

  // Debounced deterministic search
  useEffect(() => {
    const isRefresh = prevRefreshSeqRef.current !== refreshSeq;
    prevRefreshSeqRef.current = refreshSeq;

    if (searchKind === "ai" || (!useRegex && aiAnswer && input.trim() === aiAnswer.prompt)) {
      return;
    }
    if (aiAnswer) {
      setAiAnswer(null);
    }

    const filter = parseSearchQuery(input);
    const effectiveFilter = useRegex ? { ...filter, regex: true } : filter;
    if (!hasSearchCriteria(effectiveFilter)) {
      completedSearchKeyRef.current = null;
      setSearchData(null);
      setSearching(false);
      setError(null);
      onResultsChangeRef.current([]);
      return;
    }

    if (skipSearchForQueryRef.current === input && !isRefresh) {
      skipSearchForQueryRef.current = null;
      completedSearchKeyRef.current = searchKey;
      return;
    }
    skipSearchForQueryRef.current = null;

    const ac = new AbortController();
    const delay = isRefresh ? 40 : 400;
    const timer = setTimeout(async () => {
      if (regexError) {
        completedSearchKeyRef.current = null;
        setSearching(false);
        setSearchData(null);
        setError(regexError);
        onResultsChangeRef.current([]);
        return;
      }

      try {
        setSearching(true);
        setError(null);
        const params = searchFilterToParams(effectiveFilter, { showHidden, includeIgnored });
        params.set("path", rootPath);
        const data = await fetchJson<SearchResponse>(apiUrl(`/api/search?${params}`, serverId), {
          signal: ac.signal,
        });
        if (!ac.signal.aborted) {
          completedSearchKeyRef.current = searchKey;
          setSearchData(data);
          onResultsChangeRef.current(
            groupSearchEntriesByParent(rootPath, data.results).flatMap((g) => g.entries),
          );
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (!ac.signal.aborted) {
          completedSearchKeyRef.current = null;
          setError(err instanceof Error ? err.message : "Search failed");
        }
      } finally {
        if (!ac.signal.aborted) setSearching(false);
      }
    }, delay);

    return () => {
      clearTimeout(timer);
      ac.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    input,
    searchKind,
    useRegex,
    regexError,
    showHidden,
    includeIgnored,
    rootPath,
    serverId,
    refreshSeq,
  ]);

  const toggleRegex = () => {
    const next = !useRegex;
    skipSearchForQueryRef.current = null;
    completedSearchKeyRef.current = null;
    setPromptLabel(null);
    suggestedLabelRef.current = null;
    if (next) {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setAiLoading(false);
      setAiAnswer(null);
    }
    setError(null);
    onUpdateSearch({ regex: next, kind: "filter" });
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const clearAll = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    skipSearchForQueryRef.current = null;
    completedSearchKeyRef.current = null;
    suggestedLabelRef.current = null;
    setPromptLabel(null);
    setAiLoading(false);
    setAiAnswer(null);
    setSearchData(null);
    setError(null);
    setSaveOpen(false);
    setSaveError(null);
    onUpdateSearch({ query: "", kind: "filter" }, { clearSelection: true });
    onResultsChangeRef.current([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleEscape = () => {
    if (aiLoading) aiAbortRef.current?.abort();
    else if (hasQuery || aiAnswer) clearAll();
    else onClose();
  };

  const openSavePrompt = () => {
    const defaultName =
      suggestedLabelRef.current || filterDescription || input.trim() || "Saved search";
    setSaveName(defaultName);
    setSaveError(null);
    setSaveOpen(true);
  };

  const closeSaveDialog = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setSaveOpen(false);
    setSaveError(null);
  };

  const submitSave = async () => {
    const trimmedName = saveName.trim();
    if (!trimmedName) {
      setSaveError("Name cannot be empty");
      return;
    }
    const isAiSave = Boolean(aiAnswer && !useRegex);
    const query = isAiSave ? aiAnswer!.prompt : input.trim();
    if (!query || saving) return;
    setSaving(true);
    setSaveError(null);
    const ok = await onSaveSearch({
      name: trimmedName,
      kind: isAiSave ? "ai" : "filter",
      query,
      ...(useRegex && !isAiSave && { regex: true }),
    });
    setSaving(false);
    if (ok) {
      closeSaveDialog();
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  const runSaved = (saved: SavedSearch) => {
    suggestedLabelRef.current = saved.name;
    setPromptLabel(
      saved.kind === "filter" && saved.name !== saved.query.trim()
        ? { text: saved.name, ai: false }
        : null,
    );
    skipSearchForQueryRef.current = null;
    completedSearchKeyRef.current = null;
    setSaveOpen(false);
    setSaveError(null);
    setError(null);
    if (saved.kind !== "ai") setAiAnswer(null);
    onRunSaved(saved);
  };

  const focusRowAt = (idx: number) => {
    const rows = panelRef.current?.querySelectorAll<HTMLButtonElement>("[data-io-search-row]");
    if (!rows || rows.length === 0) return;
    const clamped = Math.max(0, Math.min(idx, rows.length - 1));
    rows[clamped]?.focus();
  };

  const hasCurrentEmptyResults =
    completedSearchKeyRef.current === searchKey &&
    searchData !== null &&
    searchData.results.length === 0;

  const showAiSuggestion =
    !useRegex &&
    aiConfigured &&
    !aiLoading &&
    !aiAnswer &&
    hasQuery &&
    looksLikeNaturalLanguage(input) &&
    (!searching || hasCurrentEmptyResults);

  const renderEntryRow = (entry: FsEntry) => (
    <SearchResultRow
      key={entry.path}
      entry={entry}
      targetEntries={
        selectedSet.has(entry.path) && selectedEntries.length > 0 ? selectedEntries : [entry]
      }
      isFocused={focusedPath === entry.path}
      isInPath={Boolean(nextColumnPath && isDirEntry(entry) && entry.path === nextColumnPath)}
      isRowSelected={selectedSet.has(entry.path)}
      hasInspector={hasInspector}
      selectedCount={selectedEntries.length}
      isFavorite={favoritePaths.has(entry.path)}
      isInClipbox={clipboxPaths.has(entry.path)}
      isMobile={isMobile}
      pendingFocusPathRef={pendingFocusPathRef}
      rowMenuHandle={rowMenuHandle}
      onSelectEntry={onSelectEntry}
      onStepIntoFolder={onStepIntoFolder}
      onFocusInspector={onFocusInspector}
      entryCommands={entryCommands}
    />
  );

  const renderGroupedResults = (groups: readonly SearchEntryGroup[]) => (
    <VGroup gap="sm">
      {groups.map((group, groupIndex) => {
        const header = group.subPath || (groupIndex > 0 ? folderTitle(rootPath) : "");
        return (
          <VGroup key={group.subPath} gap="xs">
            {header && (
              <Group pad={["none", "xs"]} min_w={0}>
                <Text size="xs" kind="muted">
                  <Truncate at="start" tooltip={!isMobile}>
                    {header}
                  </Truncate>
                </Text>
              </Group>
            )}
            <VGroup gap="xs">{group.entries.map((entry) => renderEntryRow(entry))}</VGroup>
          </VGroup>
        );
      })}
    </VGroup>
  );

  return (
    <VCard
      ref={panelRef}
      data-io-search-panel=""
      kind="default"
      w={isMobile ? "full" : 12}
      isMax={isMobile}
      min_h={0}
      noShrink={!isMobile}
      pad="none"
      onKeyDown={(e) => {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
        const rows = Array.from(
          panelRef.current?.querySelectorAll<HTMLButtonElement>("[data-io-search-row]") ?? [],
        );
        const curIdx = rows.findIndex((el) => el === document.activeElement);
        if (e.key === "ArrowDown") {
          e.preventDefault();
          focusRowAt(curIdx < 0 ? 0 : curIdx + 1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          if (curIdx <= 0) inputRef.current?.focus();
          else focusRowAt(curIdx - 1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          onFocusParentColumn?.();
        } else if (e.key === "Escape") {
          e.preventDefault();
          handleEscape();
        }
      }}
    >
      <Group pad={["sm", "md"]} align="center" justify="between" gap="xs" noShrink>
        <Group isMax min_w={0} align="center" gap="xs">
          {isMobile && (
            <Button kind="ghost" size="xs" ariaLabel="Back" onClick={onClose}>
              <IconChevronLeft size="xs" />
            </Button>
          )}
          <IconMagnifier size="xs" />
          <Text isBold size="sm">
            <Truncate tooltip={!isMobile}>{`Search · ${folderTitle(rootPath)}`}</Truncate>
          </Text>
        </Group>
        <Group align="center" gap="xs" noShrink>
          {(searching || aiLoading) && <Spinner size="xs" />}
          {canSave && (
            <Tooltip content="Save search">
              <Button kind="ghost" size="xs" ariaLabel="Save search" onClick={openSavePrompt}>
                <IconBookmarkPlus size="xs" />
              </Button>
            </Tooltip>
          )}
          <Tooltip content="Close search">
            <Button kind="ghost" size="xs" ariaLabel="Close search" onClick={onClose}>
              <IconX size="xs" />
            </Button>
          </Tooltip>
        </Group>
      </Group>

      <VGroup noShrink pad={["sm", "none"]}>
        <Line />
      </VGroup>

      <VGroup pad="xs" gap="xs" noShrink>
        <Input
          ref={inputRef}
          size="sm"
          placeholder={
            useRegex
              ? "Regex pattern..."
              : aiConfigured
                ? "Name, *.glob, or ask AI..."
                : "Name or *.glob..."
          }
          ariaLabel={`Search in ${rootPath}`}
          state={[
            input,
            (next) => {
              setPromptLabel(null);
              suggestedLabelRef.current = null;
              onUpdateSearch({ query: next, kind: "filter" });
            },
          ]}
          leftSlot={<IconMagnifier size="xs" kind="muted" />}
          rightSlot={
            <Group align="center" gap="xs" noShrink>
              {hasQuery && (
                <Button
                  kind="ghost"
                  size="xs"
                  tabIndex={-1}
                  ariaLabel="Clear search"
                  onClick={clearAll}
                >
                  <IconX size="xs" />
                </Button>
              )}
              <Tooltip content={useRegex ? "Disable regular expression" : "Use regular expression"}>
                <Button
                  kind="ghost"
                  isSelected={useRegex}
                  size="xs"
                  pad="xs"
                  tabIndex={-1}
                  ariaLabel="Toggle regular expression"
                  aria-pressed={useRegex}
                  onClick={toggleRegex}
                >
                  <Text size="xs" isMono isBold kind={useRegex ? "accent" : "muted"}>
                    .*
                  </Text>
                </Button>
              </Tooltip>
              {aiConfigured && (
                <Tooltip
                  content={
                    useRegex
                      ? "Ask AI is disabled while regex is on"
                      : aiLoading
                        ? "Stop AI"
                        : "Search / Ask AI (⌘↵)"
                  }
                >
                  <Button
                    kind="ghost"
                    isSelected={Boolean(aiAnswer) && !useRegex}
                    size="xs"
                    tabIndex={-1}
                    ariaLabel={aiLoading ? "Stop AI" : "Search or ask AI"}
                    disabled={useRegex || (!aiLoading && !hasQuery)}
                    onClick={() => {
                      if (aiLoading) aiAbortRef.current?.abort();
                      else void runAi();
                    }}
                  >
                    {aiLoading ? <Spinner size="xs" /> : <IconSparkle size="xs" />}
                  </Button>
                </Tooltip>
              )}
            </Group>
          }
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              handleEscape();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              focusRowAt(0);
            } else if (e.key === "Enter") {
              if (
                !useRegex &&
                aiConfigured &&
                hasQuery &&
                (e.metaKey ||
                  e.ctrlKey ||
                  looksLikeNaturalLanguage(input) ||
                  hasCurrentEmptyResults)
              ) {
                e.preventDefault();
                void runAi();
              } else if (displayedEntries.length > 0) {
                e.preventDefault();
                const first = displayedEntries[0]!;
                onSelectEntry(first, "single");
                focusRowAt(0);
              }
            }
          }}
        />

        {(promptLabel || filterDescription) && (
          <Group align="center" gap="xs" pad={["none", "xs"]} min_w={0}>
            {promptLabel?.ai && <IconSparkle size="xs" kind="accent" />}
            <Text size="xs" kind="accent">
              <Truncate tooltip={!isMobile}>
                {promptLabel ? promptLabel.text : filterDescription}
              </Truncate>
            </Text>
          </Group>
        )}

        {showAiSuggestion && (
          <Button kind="ghost" size="xs" w="full" justify="start" onClick={() => void runAi()}>
            <IconSparkle size="xs" kind="accent" />
            <Text size="xs" kind="muted">
              Press Enter to search or ask AI
            </Text>
          </Button>
        )}
      </VGroup>

      <VGroup noShrink>
        <Line />
      </VGroup>

      <ScrollArea orientation="vertical" isMax min_h={0}>
        {error ? (
          <VGroup pad="sm">
            <Note kind="danger" size="xs">
              {error}
            </Note>
          </VGroup>
        ) : aiLoading && !aiAnswer ? (
          <Group pad="md" align="center" justify="center" gap="sm">
            <Spinner size="xs" />
            <Text size="xs" kind="muted">
              Thinking...
            </Text>
          </Group>
        ) : aiAnswer ? (
          <VGroup pad="sm" gap="sm">
            <Markdown md={aiAnswer.answer} copyable />
            {aiAnswer.entries.length > 0 && (
              <>
                <VGroup noShrink pad={["xs", "none"]}>
                  <Line />
                </VGroup>
                <Text size="xs" kind="muted" isBold>
                  Referenced files
                </Text>
                {renderGroupedResults(groupedEntries)}
              </>
            )}
          </VGroup>
        ) : !hasSearchCriteria(parsedFilter) ? (
          <VGroup pad="xs" gap="xs">
            {savedSearches.length === 0 ? (
              <VGroup pad="sm" gap="xs">
                <Text size="xs" kind="muted">
                  {useRegex
                    ? "Try ^app.*\\.tsx$, \\.(png|jpg)$, or type:image newer:7d"
                    : aiConfigured
                      ? 'Try *.tsx, type:image newer:7d, or ask "what is in this folder?"'
                      : "Try *.tsx, type:image newer:7d, or >5mb"}
                </Text>
              </VGroup>
            ) : (
              <>
                <Group pad={["xs", "sm"]} align="center">
                  <Text size="xs" kind="muted" isBold>
                    Saved searches
                  </Text>
                </Group>
                {savedSearches.map((saved) => (
                  <Group key={saved.id} isHoverBoundary align="center" gap="xs">
                    <Button
                      data-io-search-row=""
                      kind="ghost"
                      size="sm"
                      pad="xs"
                      isMax
                      min_w={0}
                      justify="start"
                      align="center"
                      onClick={() => runSaved(saved)}
                    >
                      <Group isMax min_w={0} align="center" gap="sm">
                        {saved.kind === "ai" ? (
                          <IconSparkle size="xs" kind="accent" />
                        ) : (
                          <IconBookmark size="xs" kind="muted" />
                        )}
                        <Text size="sm">
                          <Truncate tooltip={!isMobile}>{saved.name}</Truncate>
                        </Text>
                      </Group>
                    </Button>
                    <Group noShrink showOnBoundaryHover={!isMobile}>
                      <Button
                        kind="ghost"
                        size="xs"
                        tabIndex={-1}
                        ariaLabel={`Delete saved search ${saved.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSearch(saved.id);
                        }}
                      >
                        <IconX size="xs" />
                      </Button>
                    </Group>
                  </Group>
                ))}
              </>
            )}
          </VGroup>
        ) : searchData ? (
          searchData.results.length === 0 ? (
            <Group pad="md" justify="center">
              <Text size="xs" kind="muted">
                No matches found
              </Text>
            </Group>
          ) : (
            <VGroup pad="xs">{renderGroupedResults(groupedEntries)}</VGroup>
          )
        ) : null}
      </ScrollArea>

      {(hasSearchCriteria(parsedFilter) || aiAnswer) && (
        <>
          <VGroup noShrink>
            <Line />
          </VGroup>
          <Group pad={["xs", "sm"]} align="center" justify="between" gap="xs" noShrink>
            <Checkbox
              id="io-search-ignored"
              size="xs"
              state={[includeIgnored, (next) => onUpdateSearch({ ignored: next })]}
            >
              <Text size="xs" kind="muted">
                Include node_modules &amp; .git
              </Text>
            </Checkbox>
            {searchData && searchData.results.length > 0 && !aiAnswer && (
              <Text size="xs" kind="muted">
                {searchData.results.length}
                {searchData.capped ? "+" : ""}
              </Text>
            )}
          </Group>
        </>
      )}

      {isMobile && (
        <Menu handle={rowMenuHandle} align="end">
          {({ payload }) =>
            payload
              ? renderCommandMenuItems(entryCommands([payload]), MenuItem, MenuSeparator)
              : null
          }
        </Menu>
      )}

      <Dialog
        state={[saveOpen, (open) => !open && !saving && closeSaveDialog()]}
        header={
          <Text size="md" isBold>
            Save Search
          </Text>
        }
        footer={
          <Group gap="sm" justify="end">
            <Button kind="bordered" onClick={closeSaveDialog} disabled={saving}>
              Cancel
            </Button>
            <Button kind="primary" isPending={saving} onClick={() => void submitSave()}>
              Save
            </Button>
          </Group>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitSave();
          }}
        >
          <VGroup gap="sm" min_w={0}>
            <Input
              autoFocus
              size="sm"
              label="Name"
              placeholder="Name for saved search..."
              state={[
                saveName,
                (next) => {
                  setSaveName(next);
                  if (saveError) setSaveError(null);
                },
              ]}
            />
            <Text size="xs" kind="muted" wrap="code">
              {aiAnswer && !useRegex ? aiAnswer.prompt : `${useRegex ? ".* " : ""}${input.trim()}`}
            </Text>
            {saveError && (
              <Note kind="danger" size="xs">
                {saveError}
              </Note>
            )}
          </VGroup>
        </form>
      </Dialog>
    </VCard>
  );
};
