import { useEffect, useState } from "react";
import { AlertDialog, Button, Dialog, Group, Input, Note, Text, VGroup, toast } from "vui";
import { apiUrl, isDirEntry, parentDir, type FsEntry } from "../../shared/types";
import { postJson } from "../hooks/useActivities";
import type { MutationResult } from "../store";

export type DialogAction =
  | { kind: "mkdir"; dirPath: string }
  | { kind: "touch"; dirPath: string }
  | { kind: "rename"; entry: FsEntry }
  | { kind: "delete"; entries: FsEntry[] };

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
      result: { dirs: [action.dirPath], selectPath: created.path, entries: [created] },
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
      entries: [updated],
    },
  };
}

function normalizeError(err: unknown): string {
  return err instanceof Error ? err.message : "Operation failed";
}

interface ActionDialogsProps {
  serverId: string;
  action: DialogAction | null;
  onClose: () => void;
  onCompleted: (result: MutationResult) => void;
  onDeleteEntries: (entries: FsEntry[]) => void;
}

export const ActionDialogs = ({
  serverId,
  action,
  onClose,
  onCompleted,
  onDeleteEntries,
}: ActionDialogsProps) => {
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDelete = action?.kind === "delete";
  const isFormDialog = Boolean(action && !isDelete);

  useEffect(() => {
    setError(null);
    setSubmitting(false);
    if (!action) setValue("");
    else if (action.kind === "rename") setValue(action.entry.name);
    else setValue("");
  }, [action]);

  const closeDialog = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    onClose();
  };

  const submitForm = async () => {
    if (!action || action.kind === "delete" || submitting) return;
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
      setError(normalizeError(err));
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

  const deleteEntries = action?.kind === "delete" ? action.entries : [];
  const deleteHasDir = deleteEntries.some((e) => isDirEntry(e));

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
