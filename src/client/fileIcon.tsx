import type { ComponentProps } from "react";
import {
  Group,
  IconCode,
  IconFile,
  IconFileAlert,
  IconFileCsv,
  IconFileImage,
  IconFileLink,
  IconFileMusic,
  IconFilePdf,
  IconFileZip,
  IconFilm,
  IconFolder,
  IconFolderOpen,
  IconTerminal,
  Text,
  Truncate,
} from "vui";
import {
  ARCHIVE_EXTS,
  AUDIO_EXTS,
  CODE_EXTS,
  IMAGE_EXTS,
  SHELL_EXTS,
  VIDEO_EXTS,
} from "../shared/search";
import { fileExtension, isDirEntry, type FsEntry } from "../shared/types";

export { ARCHIVE_EXTS, IMAGE_EXTS };

export type PreviewKind = "image" | "video" | "audio" | "pdf" | "markdown" | "text";

export function getPreviewKind(name: string): PreviewKind {
  const ext = fileExtension(name);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (ext === "md" || ext === "mdx") return "markdown";
  return "text";
}

export function EntryIcon({
  entry,
  expanded = false,
  size = "sm",
}: {
  entry: FsEntry;
  expanded?: boolean;
  size?: "xs" | "sm";
}) {
  const shared = {
    size,
    kind: entry.isHidden ? ("muted" as const) : undefined,
  };

  if (entry.broken) {
    return <IconFileAlert size={size} kind="danger" />;
  }

  if (isDirEntry(entry)) {
    const folderProps = {
      size,
      kind: entry.isHidden ? ("muted" as const) : ("info" as const),
    };
    return expanded ? <IconFolderOpen {...folderProps} /> : <IconFolder {...folderProps} />;
  }

  if (entry.kind === "symlink") {
    return <IconFileLink {...shared} />;
  }

  const ext = fileExtension(entry.name);
  if (ext === "pdf") return <IconFilePdf {...shared} />;
  if (ext === "csv" || ext === "tsv") return <IconFileCsv {...shared} />;
  if (IMAGE_EXTS.has(ext)) return <IconFileImage {...shared} />;
  if (VIDEO_EXTS.has(ext) || ext === "mkv" || ext === "avi") return <IconFilm {...shared} />;
  if (AUDIO_EXTS.has(ext)) return <IconFileMusic {...shared} />;
  if (ARCHIVE_EXTS.has(ext)) return <IconFileZip {...shared} />;
  if (SHELL_EXTS.has(ext)) return <IconTerminal {...shared} />;
  if (CODE_EXTS.has(ext)) return <IconCode {...shared} />;

  return <IconFile {...shared} />;
}

/** Shared entry name + secondary path label that stacks on narrow mobile rows. */
export function EntryRowLabel({
  name,
  subPath,
  isMobile,
  isBold = false,
  danger = false,
  desktopSubMaxW,
}: {
  name: string;
  subPath?: string;
  isMobile: boolean;
  isBold?: boolean;
  danger?: boolean;
  desktopSubMaxW?: ComponentProps<typeof Group>["max_w"];
}) {
  return (
    <Group
      isMax
      min_w={0}
      isVertical={isMobile}
      gap={isMobile ? "none" : "sm"}
      justify={isMobile ? "center" : "between"}
      align={isMobile ? "stretch" : "center"}
    >
      <Group isMax={!isMobile} min_w={0}>
        <Text size="sm" kind={danger ? "danger" : undefined} isBold={isBold}>
          <Truncate tooltip={!isMobile}>{name}</Truncate>
        </Text>
      </Group>
      {subPath && (
        <Group min_w={0} max_w={isMobile ? undefined : desktopSubMaxW}>
          <Text size="xs" kind="muted">
            <Truncate at="start">{subPath}</Truncate>
          </Text>
        </Group>
      )}
    </Group>
  );
}
