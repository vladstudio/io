import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import {
  AlertDialog,
  Badge,
  Button,
  Code,
  Group,
  IconArrowUpRight,
  IconCheck,
  IconChevronLeft,
  IconChevronMaximizeDiagonal,
  IconChevronMinimizeDiagonal,
  IconCode,
  IconDots,
  IconDownload,
  IconEye,
  IconPencil,
  IconX,
  Kbd,
  Line,
  Markdown,
  Menu,
  MenuItem,
  MenuSeparator,
  Note,
  ScrollArea,
  Spinner,
  Text,
  Textarea,
  Tooltip,
  Truncate,
  VCard,
  VGroup,
  toast,
} from "vui";
import {
  apiUrl,
  fileExtension,
  fileUrl,
  isDirEntry,
  parentDir,
  type FsEntry,
  type TextPreviewResponse,
} from "../../shared/types";
import { COMMAND_KBDS, renderCommandMenuItems, type Command } from "../commands";
import { EntryIcon, getPreviewKind } from "../fileIcon";
import { ApiError, fetchJson } from "../hooks/useActivities";
import { patchCachedEntry, queryKeys, textQuery as textQueryOptions } from "../query";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatMode(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

function formatMime(mime?: string): string | undefined {
  const base = mime?.split(";")[0]?.trim();
  return base || undefined;
}

export function formatEntryType(entry: FsEntry): string {
  if (entry.broken) return "Broken symlink";
  if (entry.kind === "symlink") {
    const target =
      entry.targetKind === "dir"
        ? "folder"
        : (formatMime(entry.mime) ?? entry.targetKind ?? "unknown");
    return `Symlink (${target})`;
  }
  if (isDirEntry(entry)) return "Folder";
  return formatMime(entry.mime) ?? (entry.kind === "other" ? "Special file" : "File");
}

function InfoPair({
  label,
  value,
  stacked = false,
}: {
  label: string;
  value: ReactNode;
  stacked?: boolean;
}) {
  if (stacked) {
    return (
      <VGroup gap="xs">
        <Text size="xs" kind="muted">
          {label}
        </Text>
        <Text size="xs" wrap="code">
          {value}
        </Text>
      </VGroup>
    );
  }
  return (
    <Group justify="between" align="start" gap="md">
      <Group noShrink>
        <Text size="xs" kind="muted">
          {label}
        </Text>
      </Group>
      <Text size="xs" wrap="code" className="io-info-value">
        {value}
      </Text>
    </Group>
  );
}

function EntryInfo({
  entry,
  folderItemCount,
  className,
}: {
  entry: FsEntry;
  folderItemCount?: number;
  className?: string;
}) {
  const isDir = isDirEntry(entry);

  return (
    <VGroup pad="md" gap="sm" noShrink className={className}>
      <InfoPair label="Type" value={formatEntryType(entry)} />
      {isDir && folderItemCount !== undefined && <InfoPair label="Items" value={folderItemCount} />}
      {!isDir && !entry.broken && <InfoPair label="Size" value={formatBytes(entry.size)} />}
      <InfoPair label="Permissions" value={formatMode(entry.mode)} />
      {entry.mtimeMs > 0 && (
        <InfoPair label="Modified" value={new Date(entry.mtimeMs).toLocaleString()} />
      )}
      {entry.target !== undefined && <InfoPair label="Target" value={entry.target} stacked />}
      <InfoPair label="Path" value={entry.path} stacked />
    </VGroup>
  );
}

interface InspectorColumnProps {
  serverId: string;
  entry: FsEntry;
  folderItemCount?: number;
  isMobile?: boolean;
  isFull?: boolean;
  hotkeysEnabled?: boolean;
  onToggleFull?: () => void;
  onBack?: () => void;
  getCommands?: () => Command[];
  onClose?: () => void;
}

export const InspectorColumn = ({
  serverId,
  entry,
  folderItemCount,
  isMobile = false,
  isFull = false,
  hotkeysEnabled = true,
  onToggleFull,
  onBack,
  getCommands,
  onClose,
}: InspectorColumnProps) => {
  const queryClient = useQueryClient();
  const isDir = isDirEntry(entry);
  const isOther = entry.kind === "other" || entry.targetKind === "other";
  const hasPreview = !isDir && !entry.broken && !isOther;
  const previewKind = getPreviewKind(entry.name);
  const isTextPreview = hasPreview && (previewKind === "text" || previewKind === "markdown");

  const [rawMarkdown, setRawMarkdown] = useState(false);
  const [editSession, setEditSession] = useState<{
    snapshot: TextPreviewResponse;
    entryMtimeMs: number;
  } | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [conflict409, setConflict409] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const savingRef = useRef(false);
  const previewWrapRef = useRef<HTMLDivElement>(null);
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const scrollRatioRef = useRef(0);
  const pendingBackRef = useRef(false);

  const editing = editSession !== null;
  const textQuery = useQuery({
    ...textQueryOptions(serverId, entry.path, entry.mtimeMs),
    enabled: isTextPreview && !editing,
    placeholderData: keepPreviousData,
  });

  const preview = editSession?.snapshot ?? textQuery.data ?? null;
  const previewLoading =
    isTextPreview && !editing && textQuery.isPending && textQuery.fetchStatus === "fetching";
  const previewError =
    isTextPreview && !editing && textQuery.isError
      ? textQuery.error instanceof Error
        ? textQuery.error.message
        : "Failed to load file"
      : null;
  const externalConflict = Boolean(
    editSession &&
    (conflict409 ||
      (!saving &&
        entry.mtimeMs !== editSession.entryMtimeMs &&
        entry.mtimeMs !== editSession.snapshot.mtimeMs)),
  );
  const isDirty = Boolean(editSession && draft !== editSession.snapshot.content);

  const resolveMarkdownImage = useCallback(
    (src: string) => {
      if (/^(https?:|data:|blob:|\/\/|\/api\/)/.test(src)) return src;
      const clean = src.replace(/[#?].*$/, "");
      const baseDir = parentDir(entry.path);
      const resolved = clean.startsWith("/") ? clean : `${baseDir === "/" ? "" : baseDir}/${clean}`;
      return fileUrl(resolved, false, undefined, serverId);
    },
    [entry.path, serverId],
  );

  const captureScrollRatio = (el: Element | null | undefined) => {
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    scrollRatioRef.current = max > 0 ? el.scrollTop / max : 0;
  };

  const restoreScrollRatio = (el: Element | null | undefined) => {
    if (!el || scrollRatioRef.current <= 0) return;
    requestAnimationFrame(() => {
      const max = el.scrollHeight - el.clientHeight;
      if (max > 0) el.scrollTop = Math.round(scrollRatioRef.current * max);
    });
  };

  const startEdit = () => {
    if (!preview || preview.binary || preview.truncated) return;
    captureScrollRatio(previewWrapRef.current?.querySelector(".scroll-area-viewport"));
    setDraft(preview.content);
    setConflict409(false);
    setEditSession({ snapshot: preview, entryMtimeMs: entry.mtimeMs });
    requestAnimationFrame(() => {
      restoreScrollRatio(editorWrapRef.current?.querySelector("textarea"));
    });
  };

  const discardEdit = () => {
    const shouldGoBack = pendingBackRef.current;
    pendingBackRef.current = false;
    captureScrollRatio(editorWrapRef.current?.querySelector("textarea"));
    const hadConflict = externalConflict;
    setConfirmDiscardOpen(false);
    setEditSession(null);
    setConflict409(false);
    if (hadConflict)
      void queryClient.invalidateQueries({ queryKey: queryKeys.text(serverId, entry.path) });
    requestAnimationFrame(() => {
      restoreScrollRatio(previewWrapRef.current?.querySelector(".scroll-area-viewport"));
    });
    if (shouldGoBack) onBack?.();
  };

  const requestCancelEdit = () => {
    pendingBackRef.current = false;
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    discardEdit();
  };

  const handleBack = () => {
    if (editing && isDirty) {
      pendingBackRef.current = true;
      setConfirmDiscardOpen(true);
      return;
    }
    onBack?.();
  };

  const saveEdit = async () => {
    if (!editSession || savingRef.current) return;
    const targetPath = entry.path;
    const targetName = entry.name;
    const savedDraft = draft;
    try {
      captureScrollRatio(editorWrapRef.current?.querySelector("textarea"));
      savingRef.current = true;
      setSaving(true);
      const updated = await fetchJson<FsEntry>(apiUrl("/api/text", serverId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: targetPath,
          content: savedDraft,
          expectedMtimeMs: externalConflict ? undefined : editSession.snapshot.mtimeMs,
        }),
      });
      queryClient.setQueryData<TextPreviewResponse>(
        queryKeys.text(serverId, updated.path, updated.mtimeMs),
        {
          path: updated.path,
          content: savedDraft,
          size: updated.size,
          mtimeMs: updated.mtimeMs,
          truncated: false,
          binary: false,
        },
      );
      patchCachedEntry(queryClient, serverId, updated);
      setEditSession(null);
      setConflict409(false);
      requestAnimationFrame(() => {
        restoreScrollRatio(previewWrapRef.current?.querySelector(".scroll-area-viewport"));
      });
      toast(`Saved ${targetName}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict409(true);
      }
      toast.error(err instanceof Error ? err.message : "Failed to save file");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const canEdit = Boolean(preview && !preview.binary && !preview.truncated);
  const mediaSrc = fileUrl(entry.path, false, entry.mtimeMs, serverId);

  useHotkeys(
    ["mod+e", "mod+shift+v"],
    (ev, { hotkey }) => {
      if (ev.repeat) return;
      if (hotkey === "mod+e") startEdit();
      else if (previewKind === "markdown") setRawMarkdown((prev) => !prev);
    },
    {
      enabled: hotkeysEnabled && !editing && canEdit,
      preventDefault: (_, { hotkey }) => hotkey === "mod+e" || previewKind === "markdown",
      ignoreEventWhen: (ev) =>
        Boolean(
          (ev.target as HTMLElement | null)?.closest?.(
            '[role="dialog"], [role="alertdialog"], [role="menu"]',
          ) ||
          document.querySelector('[role="menu"][data-open], [role="alertdialog"][data-open]') ||
          ev.defaultPrevented,
        ),
    },
  );

  useHotkeys(
    "mod+s",
    (ev) => {
      if (!ev.repeat) void saveEdit();
    },
    {
      enabled: hotkeysEnabled && editing && !confirmDiscardOpen,
      enableOnFormTags: ["TEXTAREA"],
      preventDefault: true,
    },
  );

  return (
    <VCard
      w={isMobile ? "full" : undefined}
      isMax
      min_h={0}
      pad="none"
      tabIndex={-1}
      data-io-inspector=""
    >
      <Group pad={["sm", "md"]} align="center" justify="between" gap="sm" noShrink>
        <Group isMax min_w={0} align="center" gap="sm">
          {isMobile && onBack && (
            <Button kind="ghost" size="xs" ariaLabel="Back" onClick={handleBack}>
              <IconChevronLeft size="xs" />
            </Button>
          )}
          <EntryIcon entry={entry} />
          <Text isBold size="sm">
            <Truncate tooltip={!isMobile}>{entry.name}</Truncate>
          </Text>
          {isDirty && (
            <Badge kind="warning" size="xs">
              unsaved
            </Badge>
          )}
        </Group>

        <Group gap="xs" align="center" noShrink>
          {!isMobile && onToggleFull && (
            <Tooltip
              content={
                <>
                  {isFull ? "Exit full view" : "Full view"} <Kbd>{COMMAND_KBDS.toggleFull}</Kbd>
                </>
              }
            >
              <Button
                kind={isFull ? "default" : "ghost"}
                size="xs"
                onClick={onToggleFull}
                ariaLabel={isFull ? "Exit full view" : "Full view"}
                aria-pressed={isFull}
              >
                {isFull ? (
                  <IconChevronMinimizeDiagonal size="xs" />
                ) : (
                  <IconChevronMaximizeDiagonal size="xs" />
                )}
              </Button>
            </Tooltip>
          )}

          {editing ? (
            <>
              <Button kind="ghost" size="xs" onClick={requestCancelEdit} disabled={saving}>
                <IconX size="xs" />
                Cancel
              </Button>
              <Button kind="primary" size="xs" isPending={saving} onClick={() => void saveEdit()}>
                <IconCheck size="xs" />
                Save
              </Button>
            </>
          ) : (
            <>
              {previewKind === "markdown" && canEdit && (
                <Tooltip
                  content={
                    <>
                      {rawMarkdown ? "Rendered preview" : "Raw source"}{" "}
                      <Kbd>{COMMAND_KBDS.toggleMarkdown}</Kbd>
                    </>
                  }
                >
                  <Button
                    kind={rawMarkdown ? "default" : "ghost"}
                    size="xs"
                    onClick={() => setRawMarkdown((prev) => !prev)}
                    ariaLabel="Toggle markdown source"
                  >
                    {rawMarkdown ? <IconEye size="xs" /> : <IconCode size="xs" />}
                  </Button>
                </Tooltip>
              )}
              {canEdit && (
                <Tooltip
                  content={
                    <>
                      Edit file <Kbd>{COMMAND_KBDS.editFile}</Kbd>
                    </>
                  }
                >
                  <Button kind="ghost" size="xs" onClick={startEdit} ariaLabel="Edit file">
                    <IconPencil size="xs" />
                  </Button>
                </Tooltip>
              )}
            </>
          )}

          {!editing && getCommands && (
            <Menu
              align="end"
              trigger={
                <Button kind="ghost" size="xs" ariaLabel={`Actions for ${entry.name}`}>
                  <IconDots size="xs" />
                </Button>
              }
            >
              {() => renderCommandMenuItems(getCommands(), MenuItem, MenuSeparator)}
            </Menu>
          )}

          {!isMobile && onClose && (
            <Tooltip content="Close info">
              <Button kind="ghost" size="xs" onClick={onClose} ariaLabel="Close info">
                <IconX size="xs" />
              </Button>
            </Tooltip>
          )}
        </Group>
      </Group>

      <VGroup noShrink pad={["sm", "none"]}>
        <Line />
      </VGroup>

      {isDir ? (
        <ScrollArea orientation="vertical" isMax min_h={0}>
          <EntryInfo entry={entry} folderItemCount={folderItemCount} />
        </ScrollArea>
      ) : editing ? (
        <VGroup isMax min_h={0} pad="sm" gap="sm">
          {externalConflict && (
            <Note kind="warning" size="xs">
              File changed on disk while editing. Saving will overwrite.
            </Note>
          )}
          <VGroup ref={editorWrapRef} isMax min_h={0} className="io-editor">
            <Textarea
              isMax
              autoHeight={false}
              size="xs"
              state={[draft, setDraft]}
              ariaLabel={`Edit ${entry.name}`}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  requestCancelEdit();
                }
              }}
            />
          </VGroup>
        </VGroup>
      ) : (
        <>
          <EntryInfo entry={entry} className="io-info-scroll" />

          <VGroup noShrink pad={["sm", "none"]}>
            <Line />
          </VGroup>

          {entry.broken ? (
            <VGroup pad="md">
              <Note kind="danger" size="xs">
                Symlink target does not exist.
              </Note>
            </VGroup>
          ) : isOther ? (
            <VGroup pad="md">
              <Note kind="muted" size="xs">
                Preview not available for this file type.
              </Note>
            </VGroup>
          ) : previewKind === "image" ? (
            <Group isMax min_h={0} pad="md" align="center" justify="center">
              <img src={mediaSrc} alt={entry.name} className="io-preview-media" />
            </Group>
          ) : previewKind === "video" ? (
            <Group isMax min_h={0} pad="md" align="center" justify="center">
              <video controls src={mediaSrc} className="io-preview-media" />
            </Group>
          ) : previewKind === "audio" ? (
            <VGroup isMax min_h={0} pad="lg" justify="center" gap="sm">
              <audio controls src={mediaSrc} className="io-preview-audio" />
            </VGroup>
          ) : previewKind === "pdf" ? (
            <VGroup isMax min_h={0}>
              {isMobile && (
                <>
                  <Group pad={["xs", "md"]} align="center" justify="between" gap="sm" noShrink>
                    <Button kind="bordered" size="xs" as="a" href={mediaSrc} target="_blank">
                      <IconArrowUpRight size="xs" />
                      Open PDF
                    </Button>
                    <Button
                      kind="ghost"
                      size="xs"
                      as="a"
                      href={fileUrl(entry.path, true, undefined, serverId)}
                      download={entry.name}
                    >
                      <IconDownload size="xs" />
                      Download
                    </Button>
                  </Group>
                  <VGroup noShrink pad={["sm", "none"]}>
                    <Line />
                  </VGroup>
                </>
              )}
              <iframe src={mediaSrc} title={entry.name} className="io-preview-frame" />
            </VGroup>
          ) : (
            <VGroup ref={previewWrapRef} isMax min_h={0}>
              <ScrollArea orientation="vertical" isMax min_h={0}>
                <VGroup pad="md" gap="sm">
                  {previewLoading && !preview ? (
                    <Group pad="md" justify="center">
                      <Spinner size="sm" />
                    </Group>
                  ) : previewError ? (
                    <Note kind="danger" size="xs">
                      {previewError}
                    </Note>
                  ) : preview?.binary ? (
                    <VGroup gap="sm" align="start">
                      <Note kind="muted" size="xs">
                        Binary file. Download to open locally.
                      </Note>
                      {!entry.broken && entry.path !== "/" && (
                        <Button
                          kind="bordered"
                          size="xs"
                          as="a"
                          href={fileUrl(entry.path, true, undefined, serverId)}
                          download={entry.name}
                        >
                          <IconDownload size="xs" />
                          Download
                        </Button>
                      )}
                    </VGroup>
                  ) : preview ? (
                    <>
                      {preview.truncated && (
                        <Note kind="warning" size="xs">
                          Preview truncated at 512 KB. Download for the full file.
                        </Note>
                      )}
                      {previewKind === "markdown" && !rawMarkdown ? (
                        <Markdown md={preview.content} copyable imageSrc={resolveMarkdownImage} />
                      ) : (
                        <Code code={preview.content} language={fileExtension(entry.name)} />
                      )}
                    </>
                  ) : null}
                </VGroup>
              </ScrollArea>
            </VGroup>
          )}
        </>
      )}

      <AlertDialog
        state={[
          confirmDiscardOpen,
          (open) => {
            if (!open) pendingBackRef.current = false;
            setConfirmDiscardOpen(open);
          },
        ]}
        header={
          <Text size="md" isBold>
            Discard unsaved changes?
          </Text>
        }
        footer={
          <Group gap="sm" justify="end">
            <Button
              kind="bordered"
              onClick={() => {
                pendingBackRef.current = false;
                setConfirmDiscardOpen(false);
              }}
            >
              Keep editing
            </Button>
            <Button kind="primary-danger" onClick={discardEdit}>
              Discard
            </Button>
          </Group>
        }
      >
        <Text size="sm">Your edits to {entry.name} have not been saved.</Text>
      </AlertDialog>
    </VCard>
  );
};
