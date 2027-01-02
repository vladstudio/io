import { toast } from "vui";
import { fileExtension, fileUrl, isFileEntry, type FsEntry } from "../shared/types";
import { ARCHIVE_EXTS, getPreviewKind } from "./fileIcon";

export type CopyContentKind = "text" | "image";

export const MAX_COPY_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_COPY_IMAGE_BYTES = 25 * 1024 * 1024;

const COPYABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/bmp",
  "image/x-ms-bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/avif",
]);

const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/toml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
  "application/x-shellscript",
  "application/sql",
  "application/graphql",
  "application/xhtml+xml",
  "application/x-httpd-php",
  "application/x-perl",
  "application/x-ruby",
  "application/x-python-code",
]);

const BINARY_EXTS = new Set([
  "mkv",
  "avi",
  "wmv",
  "flv",
  "mid",
  "midi",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "wasm",
  "bin",
  "exe",
  "dll",
  "so",
  "dylib",
  "o",
  "a",
  "obj",
  "lib",
  "class",
  "jar",
  "pyc",
  "pyo",
  "dmg",
  "iso",
  "img",
  "pkg",
  "deb",
  "rpm",
  "apk",
  "ipa",
  "msi",
  "sqlite",
  "sqlite3",
  "db",
  "docx",
  "xlsx",
  "pptx",
  "doc",
  "xls",
  "ppt",
  "odt",
  "ods",
  "odp",
  "pages",
  "numbers",
  "key",
  "psd",
  "ai",
  "eps",
  "sketch",
  "fig",
  "blend",
  "glb",
  "gltf",
  "parquet",
  "arrow",
  "heic",
  "heif",
  "tif",
  "tiff",
  "raw",
  "cr2",
  "nef",
  "dng",
  "cur",
  "icns",
]);

export function getCopyContentKind(entry: FsEntry): CopyContentKind | null {
  if (!isFileEntry(entry) || entry.broken) return null;

  const previewKind = getPreviewKind(entry.name);
  const mime = entry.mime?.split(";")[0]?.trim().toLowerCase();

  if (previewKind === "image" || (mime && COPYABLE_IMAGE_MIMES.has(mime))) {
    return "image";
  }

  if (
    previewKind === "video" ||
    previewKind === "audio" ||
    previewKind === "pdf" ||
    mime?.startsWith("video/") ||
    mime?.startsWith("audio/") ||
    mime?.startsWith("font/") ||
    mime?.startsWith("image/") ||
    mime === "application/pdf"
  ) {
    return null;
  }

  const ext = fileExtension(entry.name);
  if (ARCHIVE_EXTS.has(ext) || BINARY_EXTS.has(ext) || entry.name.toLowerCase() === ".ds_store") {
    return null;
  }

  if (
    mime?.startsWith("text/") ||
    (mime && (TEXT_MIMES.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml")))
  ) {
    return "text";
  }

  return mime && mime !== "application/octet-stream" ? null : "text";
}

function execCommandCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

async function writeTextFallback(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  return execCommandCopy(text);
}

async function fetchFileResponse(url: string): Promise<Response> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Failed to read file (${res.status})`);
  }
  return res;
}

async function fetchTextContent(url: string): Promise<string> {
  const res = await fetchFileResponse(url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.subarray(0, 8192).includes(0)) {
    throw new Error("Cannot copy binary file");
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

async function blobToPng(blob: Blob): Promise<Blob> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image"));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width || 512;
    const height = img.naturalHeight || img.height || 512;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable");
    ctx.drawImage(img, 0, 0, width, height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("Could not encode PNG");
    return png;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function copyTextEntry(entry: FsEntry, serverId?: string): Promise<void> {
  if (entry.size > MAX_COPY_TEXT_BYTES) {
    toast.error("File is too large to copy");
    return Promise.resolve();
  }

  const url = fileUrl(entry.path, false, entry.mtimeMs, serverId);
  let fetchErr: Error | null = null;
  const textPromise = fetchTextContent(url).catch((err) => {
    fetchErr = err instanceof Error ? err : new Error("Failed to read file");
    throw fetchErr;
  });
  // Suppress intermediate unhandled rejection when ClipboardItem wraps a derived promise.
  void textPromise.catch(() => {});

  const writeViaFallback = async () => {
    try {
      const text = await textPromise;
      if (await writeTextFallback(text)) toast("Content copied to clipboard.");
      else toast.error("Could not copy content");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not copy content");
    }
  };

  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    const blobPromise = textPromise.then((text) => new Blob([text], { type: "text/plain" }));
    void blobPromise.catch(() => {});
    return navigator.clipboard.write([new ClipboardItem({ "text/plain": blobPromise })]).then(
      () => {
        toast("Content copied to clipboard.");
      },
      () => {
        if (fetchErr) {
          toast.error(fetchErr.message);
          return;
        }
        return writeViaFallback();
      },
    );
  }

  return writeViaFallback();
}

function copyImageEntry(entry: FsEntry, serverId?: string): Promise<void> {
  if (entry.size > MAX_COPY_IMAGE_BYTES) {
    toast.error("Image is too large to copy");
    return Promise.resolve();
  }

  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    toast.error("Copying images requires HTTPS or localhost");
    return Promise.resolve();
  }

  const url = fileUrl(entry.path, false, entry.mtimeMs, serverId);
  const ext = fileExtension(entry.name);
  const isSvg =
    ext === "svg" || entry.mime?.split(";")[0]?.trim().toLowerCase() === "image/svg+xml";

  let fetchErr: Error | null = null;
  const blobPromise = fetchFileResponse(url)
    .then((res) => res.blob())
    .catch((err) => {
      fetchErr = err instanceof Error ? err : new Error("Failed to read image");
      throw fetchErr;
    });
  void blobPromise.catch(() => {});

  const pngPromise = blobPromise
    .then((blob) => {
      if (blob.type === "image/png") return blob;
      if (ext === "png" && !blob.type) return new Blob([blob], { type: "image/png" });
      return blobToPng(blob);
    })
    .catch((err) => {
      if (!fetchErr) {
        fetchErr = err instanceof Error ? err : new Error("Could not prepare image");
      }
      throw fetchErr;
    });
  void pngPromise.catch(() => {});

  const itemData: Record<string, Promise<Blob>> = { "image/png": pngPromise };
  if (isSvg) {
    const svgTextPromise = blobPromise.then(
      async (blob) => new Blob([await blob.text()], { type: "text/plain" }),
    );
    void svgTextPromise.catch(() => {});
    itemData["text/plain"] = svgTextPromise;
  }

  return navigator.clipboard.write([new ClipboardItem(itemData)]).then(
    () => {
      toast("Image copied to clipboard.");
    },
    (err) => {
      if (fetchErr) {
        toast.error(fetchErr.message);
        return;
      }
      toast.error(err instanceof Error && err.message ? err.message : "Could not copy image");
    },
  );
}

export function copyEntryContent(
  entry: FsEntry,
  kind: CopyContentKind,
  serverId?: string,
): Promise<void> {
  return kind === "image" ? copyImageEntry(entry, serverId) : copyTextEntry(entry, serverId);
}
