import { useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  Button,
  Checkbox,
  Dialog,
  Group,
  IconMagnifier,
  Input,
  Note,
  ScrollArea,
  Spinner,
  Text,
  Truncate,
  VGroup,
  toast,
  useMobile,
} from "vui";
import {
  apiUrl,
  isDirEntry,
  parentDir,
  type FsEntry,
  type SearchResponse,
} from "../../shared/types";
import { EntryIcon, EntryRowLabel } from "../fileIcon";
import { fetchJson, postJson } from "../hooks/useActivities";
import type { MutationResult } from "../hooks/useColumns";

export type DialogAction =
  | { kind: "mkdir"; dirPath: string }
  | { kind: "touch"; dirPath: string }
  | { kind: "rename"; entry: FsEntry }
  | { kind: "delete"; entries: FsEntry[] }
  | { kind: "search"; dirPath: string };

type FormDialogAction = Extract<DialogAction, { kind: "mkdir" | "touch" | "rename" }>;

async function runFormAction(
  serverId: string,
  action: FormDialogAction,
  value: string,
): Promise<{ message: string; result: MutationResult } | null> {
  if (action.kind === "mkdir" || action.kind === "touch") {
    const created = await postJson<FsEntry>(
      apiUrl(action.kind === "mkdir" ? "/api/mkdir" : "/api/touch", serverId),
      {
        path: action.dirPath,
        name: value,
      },
    );
    return {
      message:
        action.kind === "mkdir" ? `Created folder ${created.name}` : `Created ${created.name}`,
      result: { dirs: [action.dirPath], selectPath: created.path },
    };
  }

  if (value === action.entry.name) return null;
  const updated = await postJson<FsEntry>(apiUrl("/api/rename", serverId), {
    path: action.entry.path,
    name: value,
  });
  return {
    message: `Renamed to ${updated.name}`,
    result: {
      dirs: [parentDir(action.entry.path)],
      selectPath: updated.path,
      removedPaths: [action.entry.path],
    },
  };
}

function relativeSearchPath(baseDir: string, entryPath: string): string {
  if (baseDir === "/") return entryPath;
  return entryPath.startsWith(`${baseDir}/`) ? entryPath.slice(baseDir.length + 1) : entryPath;
}

interface ActionDialogsProps {
  serverId: string;
  action: DialogAction | null;
  showHidden: boolean;
  onClose: () => void;
  onCompleted: (result: MutationResult) => void;
  onDeleteEntries: (entries: FsEntry[]) => void;
  onNavigate: (path: string) => void;
}

export const ActionDialogs = ({
  serverId,
  action,
  showHidden,
  onClose,
  onCompleted,
  onDeleteEntries,
  onNavigate,
}: ActionDialogsProps) => {
  const isMobile = useMobile();
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [searchData, setSearchData] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchIdx, setSearchIdx] = useState(0);
  const [skipSearchFinalFocus, setSkipSearchFinalFocus] = useState(false);
  const activeSearchRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeSearchRef.current?.scrollIntoView({ block: "nearest" });
  }, [searchIdx, searchData]);

  const isDelete = action?.kind === "delete";
  const isSearch = action?.kind === "search";
  const isFormDialog = Boolean(action && !isDelete && !isSearch);

  useEffect(() => {
    setError(null);
    setSubmitting(false);
    setSearchData(null);
    setSearchIdx(0);
    setIncludeIgnored(false);
    if (action?.kind === "search") setSkipSearchFinalFocus(false);
    if (!action) setValue("");
    else if (action.kind === "rename") setValue(action.entry.name);
    else setValue("");
  }, [action]);

  // Debounced scoped search
  useEffect(() => {
    if (action?.kind !== "search") return;
    const query = value.trim();
    if (!query) {
      setSearchData(null);
      setSearching(false);
      return;
    }

    const ac = new AbortController();
    const timer = setTimeout(async () => {
      try {
        setSearching(true);
        setError(null);
        const params = new URLSearchParams({
          path: action.dirPath,
          q: query,
          hidden: showHidden ? "1" : "0",
          ignored: includeIgnored ? "1" : "0",
        });
        const data = await fetchJson<SearchResponse>(apiUrl(`/api/search?${params}`, serverId), {
          signal: ac.signal,
        });
        if (!ac.signal.aborted) {
          setSearchData(data);
          setSearchIdx(0);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (!ac.signal.aborted) {
          setError(err instanceof Error ? err.message : "Search failed");
        }
      } finally {
        if (!ac.signal.aborted) setSearching(false);
      }
    }, 150);

    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [action, value, showHidden, includeIgnored, serverId]);

  const closeDialog = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    onClose();
  };

  const submitForm = async () => {
    if (!action || action.kind === "delete" || action.kind === "search" || submitting) return;
    const trimmed = value.trim();
    if (!trimmed) {
      setError("Value cannot be empty");
      return;
    }

    try {
      setSubmitting(true);
      setError(null);
      const outcome = await runFormAction(serverId, action, trimmed);
      closeDialog();
      if (outcome) {
        toast(outcome.message);
        onCompleted(outcome.result);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Operation failed");
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelete = () => {
    if (action?.kind !== "delete") return;
    const entries = action.entries;
    if (entries.length === 0) return;
    closeDialog();
    onDeleteEntries(entries);
  };

  const formTitle =
    action?.kind === "mkdir"
      ? "New Folder"
      : action?.kind === "touch"
        ? "New File"
        : action?.kind === "rename"
          ? `Rename ${action.entry.name}`
          : "";

  const formLabel = action?.kind === "rename" ? "New name" : "Name";

  const formSubmitLabel = action?.kind === "rename" ? "Rename" : "Create";

  const searchResults = searchData?.results ?? [];
  const selectSearchResult = (entry: FsEntry) => {
    setSkipSearchFinalFocus(true);
    closeDialog();
    onNavigate(entry.path);
  };

  const deleteEntries = action?.kind === "delete" ? action.entries : [];
  const deleteHasDir = deleteEntries.some((e) => isDirEntry(e));

  const searchResultsBody = searchData && (
    <VGroup gap="xs" pad={isMobile ? ["xs", "none"] : "xs"}>
      {searchResults.length === 0 ? (
        <Group pad="md" justify="center">
          <Text size="xs" kind="muted">
            No matches found
          </Text>
        </Group>
      ) : (
        searchResults.map((entry, idx) => (
          <Button
            ref={idx === searchIdx ? activeSearchRef : undefined}
            key={entry.path}
            kind="ghost"
            isSelected={idx === searchIdx}
            size="sm"
            w="full"
            justify="between"
            align="center"
            onClick={() => selectSearchResult(entry)}
          >
            <Group isMax min_w={0} align="center" gap="sm">
              <EntryIcon entry={entry} />
              <EntryRowLabel
                name={entry.name}
                subPath={relativeSearchPath(searchData.dir, entry.path)}
                isMobile={isMobile}
                isBold={idx === searchIdx}
              />
            </Group>
          </Button>
        ))
      )}
      {searchData.capped && (
        <Note kind="muted" size="xs">
          Showing first {searchResults.length} matches. Narrow your query for more.
        </Note>
      )}
    </VGroup>
  );

  return (
    <>
      <Dialog
        state={[isFormDialog, (open) => !open && !submitting && closeDialog()]}
        header={
          <Text size="md" isBold>
            {formTitle}
          </Text>
        }
        footer={
          <Group gap="sm" justify="end">
            <Button kind="bordered" onClick={closeDialog} disabled={submitting}>
              Cancel
            </Button>
            <Button kind="primary" isPending={submitting} onClick={() => void submitForm()}>
              {formSubmitLabel}
            </Button>
          </Group>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitForm();
          }}
        >
          <VGroup gap="sm">
            <Input
              autoFocus
              size="sm"
              label={formLabel}
              state={[
                value,
                (next) => {
                  setValue(next);
                  if (error) setError(null);
                },
              ]}
            />
            {error && (
              <Note kind="danger" size="xs">
                {error}
              </Note>
            )}
          </VGroup>
        </form>
      </Dialog>

      <Dialog
        w={24}
        state={[isSearch, (open) => !open && closeDialog()]}
        finalFocus={skipSearchFinalFocus ? false : undefined}
        header={
          <Group align="center" gap="sm" min_w={0}>
            <Text size="md" isBold>
              <Truncate>
                {action?.kind === "search" ? `Search in ${action.dirPath}` : "Search"}
              </Truncate>
            </Text>
          </Group>
        }
      >
        <VGroup
          gap="sm"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && searchResults.length > 0) {
              e.preventDefault();
              setSearchIdx((i) => Math.min(i + 1, searchResults.length - 1));
            } else if (e.key === "ArrowUp" && searchResults.length > 0) {
              e.preventDefault();
              setSearchIdx((i) => Math.max(i - 1, 0));
            } else if (
              e.key === "Enter" &&
              searchResults[searchIdx] &&
              !(e.target instanceof Element && e.target.closest("button:not([role='checkbox'])"))
            ) {
              e.preventDefault();
              selectSearchResult(searchResults[searchIdx]!);
            }
          }}
        >
          <Input
            autoFocus
            size="sm"
            placeholder="Name or glob (e.g. *.tsx)"
            ariaLabel="Search files and folders"
            leftSlot={<IconMagnifier size="xs" kind="muted" />}
            rightSlot={searching ? <Spinner size="xs" /> : undefined}
            state={[
              value,
              (next) => {
                setValue(next);
                if (error) setError(null);
              },
            ]}
          />

          <Checkbox id="io-search-ignored" size="xs" state={[includeIgnored, setIncludeIgnored]}>
            <Text size="xs" kind="muted">
              Include node_modules, .git &amp; build folders
            </Text>
          </Checkbox>

          {error && (
            <Note kind="danger" size="xs">
              {error}
            </Note>
          )}

          {searchResultsBody &&
            (isMobile ? (
              searchResultsBody
            ) : (
              <VGroup max_h={14} min_h={0}>
                <ScrollArea orientation="vertical" isMax min_h={0}>
                  {searchResultsBody}
                </ScrollArea>
              </VGroup>
            ))}
        </VGroup>
      </Dialog>

      <AlertDialog
        state={[isDelete, (open) => !open && closeDialog()]}
        header={
          <Text size="md" isBold>
            {deleteEntries.length === 1
              ? `Delete ${deleteEntries[0]!.name}?`
              : `Delete ${deleteEntries.length} items?`}
          </Text>
        }
        footer={
          <Group gap="sm" justify="end">
            <Button kind="bordered" onClick={closeDialog}>
              Cancel
            </Button>
            <Button kind="primary-danger" onClick={confirmDelete}>
              Delete
            </Button>
          </Group>
        }
      >
        {action?.kind === "delete" && (
          <VGroup gap="sm" min_w={0}>
            {deleteHasDir && (
              <Note kind="danger" size="xs">
                This permanently deletes the selected folder(s) and all of their contents.
              </Note>
            )}
            {deleteEntries.slice(0, 6).map((e) => (
              <Text key={e.path} size="xs" kind="muted" wrap="code">
                {e.path}
              </Text>
            ))}
            {deleteEntries.length > 6 && (
              <Text size="xs" kind="muted">
                +{deleteEntries.length - 6} more
              </Text>
            )}
          </VGroup>
        )}
      </AlertDialog>
    </>
  );
};
