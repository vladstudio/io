import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
  type FileHandle,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { posix } from "node:path";
import {
  compileSearchRegex,
  hasSearchCriteria,
  matchesFileType,
  normalizeExtensions,
  normalizeSearchType,
  parseDurationCutoffMs,
  validateSearchRegex,
} from "../shared/search";
import {
  compareEntries,
  fileExtension,
  isDirEntry,
  isFileEntry,
  isPathWithinRoot,
  type ColumnsResponse,
  type DirListing,
  type EntryKind,
  type FsEntry,
  type PreparedArchiveResponse,
  type SearchFilter,
  type SearchResponse,
  type SortBy,
  type SortDir,
  type TextPreviewResponse,
} from "../shared/types";

const HOME = homedir();
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const STAT_BATCH_SIZE = 64;
const FS_BATCH_SIZE = 16;
const LARGE_COPY_THRESHOLD = 4 * 1024 * 1024;
const COPY_CHUNK_BYTES = 1024 * 1024;
const PREPARED_ARCHIVE_TTL_MS = 5 * 60 * 1000;
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8192;

export class PathError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PathError(499, "Request aborted");
}

export async function forEachBatch<T>(
  items: readonly T[],
  batchSize: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    throwIfAborted(signal);
    await Promise.all(items.slice(i, i + batchSize).map(fn));
  }
}

export function normalizePath(raw?: string | null, fallback = "/"): string {
  const input = raw?.trim();
  if (!input) return fallback;
  if (input.includes("\0")) throw new PathError(400, "Invalid null byte in path");

  const expanded =
    input === "~" ? HOME : input.startsWith("~/") ? posix.join(HOME, input.slice(2)) : input;
  return posix.resolve("/", expanded);
}

export function validateEntryName(raw: string): string {
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\0")) {
    throw new PathError(400, "Invalid entry name");
  }
  return raw;
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

async function nextAvailablePath(targetPath: string): Promise<string> {
  if (!(await pathExists(targetPath))) return targetPath;
  const dir = posix.dirname(targetPath);
  const name = posix.basename(targetPath);
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";

  for (let i = 1; i < 10_000; i += 1) {
    const suffix = i === 1 ? " copy" : ` copy ${i}`;
    const candidate = posix.join(dir, `${stem}${suffix}${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new PathError(409, "Unable to find a non-conflicting target name");
}

async function statResolved(abs: string): Promise<FsEntry> {
  const name = abs === "/" ? "/" : posix.basename(abs);
  const lst = await lstat(abs);

  let kind: EntryKind = "other";
  let targetKind: FsEntry["targetKind"];
  let target: string | undefined;
  let broken = false;
  let size = lst.size;
  let mtimeMs = lst.mtimeMs;

  if (lst.isDirectory()) {
    kind = "dir";
  } else if (lst.isSymbolicLink()) {
    kind = "symlink";
    target = await readlink(abs).catch(() => undefined);
    try {
      const tst = await stat(abs);
      targetKind = tst.isDirectory() ? "dir" : tst.isFile() ? "file" : "other";
      size = tst.size;
      mtimeMs = tst.mtimeMs;
    } catch {
      broken = true;
    }
  } else if (lst.isFile()) {
    kind = "file";
  }

  const mime = isFileEntry({ kind, targetKind }) ? Bun.file(abs).type || undefined : undefined;

  return {
    name,
    path: abs,
    kind,
    ...(targetKind && { targetKind }),
    ...(target !== undefined && { target }),
    ...(broken && { broken }),
    size,
    mtimeMs,
    mode: lst.mode & 0o7777,
    isHidden: name !== "/" && name.startsWith("."),
    ...(mime && { mime }),
  };
}

export function statEntry(entryPath: string): Promise<FsEntry> {
  return statResolved(normalizePath(entryPath));
}

async function requireRegularFile(targetPath: string): Promise<FsEntry> {
  const entry = await statEntry(targetPath);
  if (entry.broken) throw new PathError(404, "Broken symlink");
  if (!isFileEntry(entry)) throw new PathError(400, "Path is not a regular file");
  return entry;
}

async function requireDirectory(targetPath: string): Promise<FsEntry> {
  const entry = await statEntry(targetPath);
  if (!isDirEntry(entry)) throw new PathError(400, "Target path is not a folder");
  return entry;
}

function parseByteRange(header: string, total: number): [number, number] | "invalid" | null {
  if (!/^bytes=/i.test(header)) return null;
  const spec = header.slice(6).split(",")[0]?.trim();
  if (!spec) return "invalid";

  const dash = spec.indexOf("-");
  if (dash === -1) return "invalid";
  const startRaw = spec.slice(0, dash);
  const endRaw = spec.slice(dash + 1);
  if (!/^\d*$/.test(startRaw) || !/^\d*$/.test(endRaw)) return "invalid";

  if (total === 0) return "invalid";

  if (startRaw === "") {
    if (endRaw === "") return "invalid";
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return [Math.max(0, total - suffix), total - 1];
  }

  const start = Number(startRaw);
  const end = endRaw === "" ? total - 1 : Number(endRaw);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
    return "invalid";
  }
  return [start, Math.min(end, total - 1)];
}

function contentDisposition(filename: string, download: boolean): string {
  const safeFallback = filename.replace(/["\\\r\n]/g, "_");
  const encoded = encodeURIComponent(filename);
  const mode = download ? "attachment" : "inline";
  return `${mode}; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
}

export async function serveFileResponse(
  targetPath: string,
  req: Request,
  download: boolean,
): Promise<Response> {
  const entry = await requireRegularFile(targetPath);
  const file = Bun.file(entry.path);
  const total = entry.size;

  const rawMime = entry.mime || "application/octet-stream";
  const isActiveMarkup =
    rawMime.startsWith("text/html") ||
    rawMime.startsWith("application/xhtml+xml") ||
    rawMime.startsWith("image/svg+xml");
  const contentType =
    !download && rawMime.startsWith("text/html") ? "text/plain; charset=utf-8" : rawMime;

  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Disposition": contentDisposition(entry.name, download),
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    ...(!download && isActiveMarkup ? { "Content-Security-Policy": "sandbox" } : {}),
  };

  const rangeHeader = req.headers.get("range");
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, total);
    if (parsed === "invalid") {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${total}` },
      });
    }
    if (parsed) {
      const [start, end] = parsed;
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }
  }

  return new Response(file, {
    status: 200,
    headers: {
      ...headers,
      "Content-Length": String(total),
    },
  });
}

async function resolveArchiveTarget(targetPaths: string | string[]) {
  const list = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
  if (list.length === 0) throw new PathError(400, "Missing path parameter");

  const rawEntries = await Promise.all(list.map((p) => statEntry(p)));
  const seen = new Set<string>();
  const entries: FsEntry[] = [];
  for (const entry of rawEntries) {
    if (entry.path === "/") throw new PathError(400, "Cannot archive filesystem root");
    if (entry.broken) throw new PathError(404, "Broken symlink");
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      entries.push(entry);
    }
  }

  const parent = posix.dirname(entries[0]!.path);
  for (const entry of entries) {
    if (posix.dirname(entry.path) !== parent) {
      throw new PathError(400, "Archive entries must share the same parent folder");
    }
  }

  const names = entries.map((e) => e.name);
  const zipBase = entries.length === 1 ? entries[0]!.name : posix.basename(parent) || "archive";
  return { parent, names, filename: `${zipBase}.zip` };
}

export async function archiveResponse(
  targetPaths: string | string[],
  signal?: AbortSignal,
): Promise<Response> {
  throwIfAborted(signal);
  const { parent, names, filename } = await resolveArchiveTarget(targetPaths);
  throwIfAborted(signal);

  // -y stores symlinks as links (avoiding cyclic-link hangs); ignore stderr to avoid pipe backpressure.
  const proc = Bun.spawn(["zip", "-ryq", "-", "--", ...names], {
    cwd: parent,
    stdout: "pipe",
    stderr: "ignore",
  });

  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // ignore if already exited
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal) void proc.exited.finally(() => signal.removeEventListener("abort", onAbort));

  return new Response(proc.stdout, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Content-Disposition": contentDisposition(filename, true),
      "Content-Type": "application/zip",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function runAbortableCommand(
  cmd: string[],
  cwd: string,
  errorFallback: string,
  signal?: AbortSignal,
  registerKill?: (kill: () => void) => () => void,
): Promise<void> {
  throwIfAborted(signal);
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const killProc = () => {
    try {
      proc.kill();
    } catch {
      // ignore if already exited
    }
  };
  const unregister = registerKill?.(killProc);
  signal?.addEventListener("abort", killProc, { once: true });

  try {
    const [exitCode, errText] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text().catch(() => ""),
    ]);
    throwIfAborted(signal);
    if (exitCode !== 0) {
      throw new PathError(500, errText.trim() || errorFallback);
    }
  } finally {
    unregister?.();
    signal?.removeEventListener("abort", killProc);
  }
}

interface PreparedArchiveEntry {
  filePath: string;
  tmpDir: string;
  filename: string;
  size: number;
  timer: ReturnType<typeof setTimeout>;
}

export class PreparedArchiveStore {
  private entries = new Map<string, PreparedArchiveEntry>();
  private inFlight = new Set<() => void>();

  async prepare(
    targetPaths: string | string[],
    signal?: AbortSignal,
  ): Promise<PreparedArchiveResponse> {
    throwIfAborted(signal);
    const { parent, names, filename } = await resolveArchiveTarget(targetPaths);
    throwIfAborted(signal);

    const tmpDir = await mkdtemp(posix.join(tmpdir(), "io-archive-"));
    const filePath = posix.join(tmpDir, "archive.zip");

    try {
      await runAbortableCommand(
        ["zip", "-ryq", filePath, "--", ...names],
        parent,
        "Failed to create archive",
        signal,
        (kill) => {
          this.inFlight.add(kill);
          return () => this.inFlight.delete(kill);
        },
      );

      const { size } = await stat(filePath);
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        const expired = this.entries.get(id);
        if (!expired) return;
        this.entries.delete(id);
        void rm(expired.tmpDir, { recursive: true, force: true }).catch(() => {});
      }, PREPARED_ARCHIVE_TTL_MS);
      timer.unref?.();

      this.entries.set(id, { filePath, tmpDir, filename, size, timer });
      return { id, filename, size };
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  downloadResponse(id: string): Response {
    const entry = this.entries.get(id);
    if (!entry) throw new PathError(404, "Archive not found or expired");
    this.entries.delete(id);
    clearTimeout(entry.timer);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void rm(entry.tmpDir, { recursive: true, force: true }).catch(() => {});
    };

    const reader = Bun.file(entry.filePath).stream().getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            cleanup();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          await reader.cancel().catch(() => {});
          cleanup();
          controller.error(err);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => {});
        cleanup();
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": contentDisposition(entry.filename, true),
        "Content-Type": "application/zip",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  clearAll(): void {
    for (const kill of this.inFlight) kill();
    this.inFlight.clear();
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      void rm(entry.tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    this.entries.clear();
  }
}

function isBinaryBuffer(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export async function readTextPreview(targetPath: string): Promise<TextPreviewResponse> {
  const entry = await requireRegularFile(targetPath);
  const truncated = entry.size > MAX_TEXT_PREVIEW_BYTES;
  const slice = Bun.file(entry.path).slice(0, MAX_TEXT_PREVIEW_BYTES);
  const bytes = await slice.bytes();

  if (isBinaryBuffer(bytes)) {
    return {
      path: entry.path,
      content: "",
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      truncated: false,
      binary: true,
    };
  }

  return {
    path: entry.path,
    content: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    truncated,
    binary: false,
  };
}

export async function writeTextFile(
  targetPath: string,
  content: string,
  expectedMtimeMs?: number,
): Promise<FsEntry> {
  const entry = await requireRegularFile(targetPath);
  if (expectedMtimeMs !== undefined && Math.abs(entry.mtimeMs - expectedMtimeMs) > 1) {
    throw new PathError(409, "File was modified externally since it was opened");
  }
  await Bun.write(entry.path, content);
  return statResolved(entry.path);
}

export async function createFolder(parentPath: string, name: string): Promise<FsEntry> {
  const parent = await requireDirectory(parentPath);
  const dest = posix.join(parent.path, validateEntryName(name));
  await mkdir(dest);
  return statResolved(dest);
}

export async function createFile(parentPath: string, name: string): Promise<FsEntry> {
  const parent = await requireDirectory(parentPath);
  const dest = posix.join(parent.path, validateEntryName(name));
  const handle = await open(dest, "wx");
  await handle.close();
  return statResolved(dest);
}

export async function renameEntry(entryPath: string, newName: string): Promise<FsEntry> {
  const src = await statEntry(entryPath);
  if (src.path === "/") throw new PathError(400, "Cannot rename filesystem root");
  const validName = validateEntryName(newName);
  const dest = posix.join(posix.dirname(src.path), validName);
  if (dest === src.path) return src;
  if (await pathExists(dest)) throw new PathError(409, "Already exists");
  await rename(src.path, dest);
  return statResolved(dest);
}

async function prepareTransfer(
  sourcePaths: string[],
  destDirPath: string | undefined,
  verb: "move" | "copy",
): Promise<{ sources: FsEntry[]; destDir?: string }> {
  if (sourcePaths.length === 0) throw new PathError(400, "No source paths provided");
  const destDir = destDirPath ? (await requireDirectory(destDirPath)).path : undefined;
  const rawSources = await Promise.all(sourcePaths.map((p) => statEntry(p)));

  const seenSrcs = new Set<string>();
  const seenDests = new Set<string>();
  const sources: FsEntry[] = [];

  for (const src of rawSources) {
    if (seenSrcs.has(src.path)) continue;
    seenSrcs.add(src.path);
    if (src.path === "/") throw new PathError(400, `Cannot ${verb} filesystem root`);
    if (destDir) {
      if (isDirEntry(src) && isPathWithinRoot(destDir, src.path)) {
        throw new PathError(400, `Cannot ${verb} a folder into itself`);
      }
      const dest = posix.join(destDir, src.name);
      if (dest !== src.path) {
        if (seenDests.has(dest) || (await pathExists(dest))) {
          throw new PathError(409, "Already exists in destination");
        }
        seenDests.add(dest);
      }
    }
    sources.push(src);
  }
  return { sources, destDir };
}

async function copyRegularFile(
  srcPath: string,
  destPath: string,
  mode: number,
  size: number,
  atime: Date,
  mtime: Date,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  let created = false;
  let srcHandle: FileHandle | undefined;
  let destHandle: FileHandle | undefined;

  try {
    if (!signal || size <= LARGE_COPY_THRESHOLD) {
      await copyFile(srcPath, destPath, constants.COPYFILE_EXCL);
      created = true;
      throwIfAborted(signal);
    } else {
      srcHandle = await open(srcPath, "r");
      destHandle = await open(destPath, "wx", mode);
      created = true;
      const buf = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, size));
      while (true) {
        throwIfAborted(signal);
        const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        let offset = 0;
        while (offset < bytesRead) {
          throwIfAborted(signal);
          const { bytesWritten } = await destHandle.write(buf, offset, bytesRead - offset);
          offset += bytesWritten;
        }
      }
      await destHandle.close();
      destHandle = undefined;
      await chmod(destPath, mode).catch(() => {});
    }
    await utimes(destPath, atime, mtime).catch(() => {});
  } catch (err) {
    await destHandle?.close().catch(() => {});
    if (created) await rm(destPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await srcHandle?.close().catch(() => {});
  }
}

async function copyWithSignal(
  srcPath: string,
  destPath: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const lst = await lstat(srcPath);
  let created = false;

  try {
    if (lst.isSymbolicLink()) {
      const target = await readlink(srcPath);
      await symlink(target, destPath);
      created = true;
      throwIfAborted(signal);
      return;
    }

    if (lst.isDirectory()) {
      await mkdir(destPath);
      created = true;
      const names = await readdir(srcPath);
      await forEachBatch(
        names,
        FS_BATCH_SIZE,
        (name) => copyWithSignal(posix.join(srcPath, name), posix.join(destPath, name), signal),
        signal,
      );
      throwIfAborted(signal);
      await chmod(destPath, lst.mode & 0o7777).catch(() => {});
      await utimes(destPath, lst.atime, lst.mtime).catch(() => {});
      return;
    }

    if (lst.isFile()) {
      await copyRegularFile(
        srcPath,
        destPath,
        lst.mode & 0o7777,
        lst.size,
        lst.atime,
        lst.mtime,
        signal,
      );
      return;
    }

    throw new PathError(400, "Unsupported entry type");
  } catch (err) {
    if (created) await rm(destPath, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function deleteWithSignal(absPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!signal) {
    await rm(absPath, { recursive: true, force: false });
    return;
  }
  const lst = await lstat(absPath);
  if (!lst.isDirectory()) {
    await unlink(absPath);
    return;
  }
  const names = await readdir(absPath);
  await forEachBatch(
    names,
    FS_BATCH_SIZE,
    (name) => deleteWithSignal(posix.join(absPath, name), signal),
    signal,
  );
  throwIfAborted(signal);
  await rmdir(absPath);
}

export async function moveEntries(
  sourcePaths: string[],
  destDirPath: string,
  signal?: AbortSignal,
): Promise<FsEntry[]> {
  throwIfAborted(signal);
  const { sources, destDir } = await prepareTransfer(sourcePaths, destDirPath, "move");
  const out: FsEntry[] = [];
  for (const src of sources) {
    throwIfAborted(signal);
    const dest = posix.join(destDir!, src.name);
    if (dest === src.path) {
      out.push(src);
      continue;
    }
    try {
      await rename(src.path, dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
      await copyWithSignal(src.path, dest, signal);
      try {
        await deleteWithSignal(src.path);
      } catch (rmErr) {
        if ((rmErr as NodeJS.ErrnoException)?.code !== "ENOENT") throw rmErr;
      }
    }
    out.push(await statResolved(dest));
  }
  return out;
}

export async function copyEntries(
  sourcePaths: string[],
  destDirPath?: string,
  signal?: AbortSignal,
): Promise<FsEntry[]> {
  throwIfAborted(signal);
  const { sources, destDir: explicitDestDir } = await prepareTransfer(
    sourcePaths,
    destDirPath,
    "copy",
  );
  const out: FsEntry[] = [];
  for (const src of sources) {
    throwIfAborted(signal);
    const destDir = explicitDestDir ?? posix.dirname(src.path);
    const baseDest = posix.join(destDir, src.name);
    const dest =
      baseDest === src.path || !explicitDestDir ? await nextAvailablePath(baseDest) : baseDest;
    await copyWithSignal(src.path, dest, signal);
    out.push(await statResolved(dest));
  }
  return out;
}

export async function deleteEntries(targetPaths: string[], signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (targetPaths.length === 0) throw new PathError(400, "No paths provided");
  const normalized = [
    ...new Set(
      targetPaths.map((p) => {
        const abs = normalizePath(p);
        if (abs === "/") throw new PathError(400, "Cannot delete filesystem root");
        return abs;
      }),
    ),
  ];
  for (const abs of normalized) {
    throwIfAborted(signal);
    if (!(await pathExists(abs))) throw new PathError(404, `Not found: ${abs}`);
  }
  const topLevel = normalized.filter(
    (abs) => !normalized.some((other) => other !== abs && isPathWithinRoot(abs, other)),
  );
  for (const abs of topLevel) {
    throwIfAborted(signal);
    await deleteWithSignal(abs, signal);
  }
}

export async function uploadFiles(
  destDirPath: string,
  formData: FormData,
  conflict: "fail" | "rename" | "overwrite" = "rename",
  signal?: AbortSignal,
): Promise<FsEntry[]> {
  throwIfAborted(signal);
  const destDir = await requireDirectory(destDirPath);
  const files = [...formData.getAll("files"), ...formData.getAll("file")].filter(
    (item): item is File => item instanceof File,
  );
  if (files.length === 0) throw new PathError(400, "No files provided");

  const uploaded: FsEntry[] = [];
  for (const file of files) {
    throwIfAborted(signal);
    const baseName = validateEntryName(posix.basename(file.name.replace(/\\/g, "/")));
    const candidate = posix.join(destDir.path, baseName);
    let dest = candidate;

    if (await pathExists(candidate)) {
      if (conflict === "fail") throw new PathError(409, `Already exists: ${baseName}`);
      if (conflict === "rename") dest = await nextAvailablePath(candidate);
    }

    await Bun.write(dest, file);
    if (signal?.aborted) {
      if (conflict !== "overwrite" || dest !== candidate) {
        await rm(dest, { force: true }).catch(() => {});
      }
      throwIfAborted(signal);
    }
    uploaded.push(await statResolved(dest));
  }
  return uploaded;
}

export async function writeFileStream(
  targetPath: string,
  body: ReadableStream<Uint8Array> | null,
  options: {
    mode?: number;
    mtimeMs?: number;
    conflict?: "fail" | "overwrite";
    signal?: AbortSignal;
  } = {},
): Promise<FsEntry> {
  const { mode, mtimeMs, conflict = "fail", signal } = options;
  throwIfAborted(signal);
  const abs = normalizePath(targetPath);
  if (abs === "/") throw new PathError(400, "Invalid file path");
  validateEntryName(posix.basename(abs));
  await requireDirectory(posix.dirname(abs));

  const validMode =
    mode !== undefined && Number.isInteger(mode) && mode >= 0 && mode <= 0o7777 ? mode : undefined;
  const existed = conflict === "overwrite" ? await pathExists(abs) : false;
  if (conflict === "fail" && (await pathExists(abs))) {
    throw new PathError(409, "Already exists");
  }

  let created = false;
  let handle: FileHandle | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const onAbort = () => {
    void reader?.cancel().catch(() => {});
  };

  try {
    handle = await open(abs, conflict === "overwrite" ? "w" : "wx", validMode ?? 0o644);
    created = conflict !== "overwrite" || !existed;

    if (body) {
      reader = body.getReader();
      signal?.addEventListener("abort", onAbort, { once: true });
      while (true) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.byteLength) {
          throwIfAborted(signal);
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
          offset += bytesWritten;
        }
      }
    }

    throwIfAborted(signal);
    await handle.close();
    handle = undefined;

    if (validMode !== undefined) {
      await chmod(abs, validMode).catch(() => {});
    }
    if (mtimeMs !== undefined && Number.isFinite(mtimeMs)) {
      const mtime = new Date(mtimeMs);
      await utimes(abs, mtime, mtime).catch(() => {});
    }
    return await statResolved(abs);
  } catch (err) {
    await reader?.cancel().catch(() => {});
    await handle?.close().catch(() => {});
    if (created) await rm(abs, { force: true }).catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function createSymlink(targetPath: string, target: string): Promise<FsEntry> {
  const abs = normalizePath(targetPath);
  if (abs === "/") throw new PathError(400, "Invalid symlink path");
  validateEntryName(posix.basename(abs));
  await requireDirectory(posix.dirname(abs));
  if (!target || target.includes("\0")) {
    throw new PathError(400, "Invalid symlink target");
  }
  if (await pathExists(abs)) throw new PathError(409, "Already exists");
  await symlink(target, abs);
  return statResolved(abs);
}

export async function compressEntries(
  sourcePaths: string[],
  signal?: AbortSignal,
): Promise<FsEntry> {
  throwIfAborted(signal);
  const { parent, names, filename } = await resolveArchiveTarget(sourcePaths);
  const dest = await nextAvailablePath(posix.join(parent, filename));
  try {
    await runAbortableCommand(
      ["zip", "-ryq", dest, "--", ...names],
      parent,
      "Failed to compress archive",
      signal,
    );
    return await statResolved(dest);
  } catch (err) {
    await rm(dest, { force: true }).catch(() => {});
    throw err;
  }
}

export async function unzipEntries(
  sourcePaths: string[],
  signal?: AbortSignal,
): Promise<FsEntry[]> {
  throwIfAborted(signal);
  if (sourcePaths.length === 0) throw new PathError(400, "No paths provided");

  const rawEntries = await Promise.all(sourcePaths.map((p) => statEntry(p)));
  const seen = new Set<string>();
  const entries: FsEntry[] = [];
  for (const entry of rawEntries) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    if (entry.broken) throw new PathError(404, "Broken symlink");
    if (!isFileEntry(entry) || fileExtension(entry.name) !== "zip") {
      throw new PathError(400, "Only .zip files can be unzipped");
    }
    entries.push(entry);
  }

  const out: FsEntry[] = [];
  for (const entry of entries) {
    throwIfAborted(signal);
    const parent = posix.dirname(entry.path);
    const stem = entry.name.slice(0, -4) || "archive";
    const destDir = await nextAvailablePath(posix.join(parent, stem));
    await mkdir(destDir);

    try {
      await runAbortableCommand(
        ["unzip", "-q", "-P", "", entry.path, "-d", destDir],
        parent,
        `Failed to unzip ${entry.name}`,
        signal,
      );

      const children = await readdir(destDir, { withFileTypes: true });
      if (children.length === 1 && children[0]!.isDirectory()) {
        const singleDir = posix.join(destDir, children[0]!.name);
        const stageDir = posix.join(destDir, `.io-unwrap-${crypto.randomUUID()}`);
        await rename(singleDir, stageDir);
        for (const name of await readdir(stageDir)) {
          await rename(posix.join(stageDir, name), posix.join(destDir, name));
        }
        await rmdir(stageDir);
      }

      out.push(await statResolved(destDir));
    } catch (err) {
      await rm(destDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
  return out;
}

function sortEntries(entries: FsEntry[], sortBy: SortBy, sortDir: SortDir): FsEntry[] {
  return entries.sort((a, b) => compareEntries(a, b, sortBy, sortDir));
}

export interface ListOptions {
  showHidden?: boolean;
  sortBy?: SortBy;
  sortDir?: SortDir;
}

export async function readDirListing(
  dirPath: string,
  { showHidden = true, sortBy = "name", sortDir = "asc" }: ListOptions = {},
): Promise<DirListing> {
  const abs = normalizePath(dirPath);
  const name = abs === "/" ? "/" : posix.basename(abs);
  const parent = abs === "/" ? null : posix.dirname(abs);

  try {
    const names = await readdir(abs);
    const filtered = showHidden ? names : names.filter((n) => !n.startsWith("."));

    const entries: FsEntry[] = [];
    for (let i = 0; i < filtered.length; i += STAT_BATCH_SIZE) {
      const batch = filtered.slice(i, i + STAT_BATCH_SIZE);
      const settled = await Promise.all(
        batch.map((entryName) => statResolved(posix.join(abs, entryName)).catch(() => null)),
      );
      for (const item of settled) {
        if (item) entries.push(item);
      }
    }

    sortEntries(entries, sortBy, sortDir);
    return { path: abs, name, parent, entries };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const message =
      code === "EACCES" || code === "EPERM"
        ? "Permission denied"
        : code === "ENOENT"
          ? "Folder not found"
          : code === "ENOTDIR"
            ? "Not a folder"
            : err instanceof Error
              ? err.message
              : "Unable to read folder";
    return { path: abs, name, parent, entries: [], error: message };
  }
}

export function buildColumnChain(targetDir: string): string[] {
  if (targetDir === "/") return ["/"];

  const segments = targetDir.split("/").filter(Boolean);
  const chain = ["/"];
  let cur = "";
  for (const seg of segments) {
    cur = `${cur}/${seg}`;
    chain.push(cur);
  }
  return chain;
}

export async function resolveColumns(
  rawPath: string | null | undefined,
  opts: ListOptions = {},
): Promise<ColumnsResponse> {
  const target = normalizePath(rawPath, "/");

  let selected: FsEntry | null = null;
  let activeDir = target;

  try {
    selected = await statResolved(target);
    if (!isDirEntry(selected)) {
      activeDir = posix.dirname(target);
    }
  } catch {
    // Keep target as activeDir so column renders an inline error gracefully.
  }

  const chain = buildColumnChain(activeDir);
  const columns = await Promise.all(chain.map((dir) => readDirListing(dir, opts)));

  return {
    activePath: target,
    selected,
    columns,
  };
}

const SEARCH_MAX_RESULTS = 100;
const SEARCH_MAX_VISITED = 10_000;
const SEARCH_MAX_COLLECT_SORTED = 2000;
const SEARCH_TIMEOUT_MS = 2000;
const MAX_CONTENT_SEARCH_BYTES = 1024 * 1024;
const SKIP_SEARCH_DIRS = new Set(["node_modules", ".git", "dist", "target", ".next"]);
const TRASH_SEGMENT_RE = /^\.Trash(?:es|-\d+)?$/;

function isTrashEntryName(parentDirPath: string, name: string): boolean {
  return (
    TRASH_SEGMENT_RE.test(name) || (name === "Trash" && parentDirPath.endsWith("/.local/share"))
  );
}

function isTrashPath(targetPath: string): boolean {
  const segs = targetPath.split("/");
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    if (TRASH_SEGMENT_RE.test(seg)) return true;
    if (seg === "Trash" && segs[i - 1] === "share" && segs[i - 2] === ".local") {
      return true;
    }
  }
  return false;
}

export interface SearchOptions extends Omit<SearchFilter, "q"> {
  showHidden?: boolean;
  includeIgnored?: boolean;
  limit?: number;
  signal?: AbortSignal;
  nowMs?: number;
}

async function fileContainsText(
  absPath: string,
  size: number,
  matcher: string | RegExp,
): Promise<boolean> {
  if (size <= 0 || size > MAX_CONTENT_SEARCH_BYTES) return false;
  try {
    const bytes = await Bun.file(absPath).slice(0, MAX_TEXT_PREVIEW_BYTES).bytes();
    if (isBinaryBuffer(bytes)) return false;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return typeof matcher === "string" ? text.toLowerCase().includes(matcher) : matcher.test(text);
  } catch {
    return false;
  }
}

export async function searchEntries(
  dirPath: string,
  rawQueryOrFilter: string | SearchFilter,
  options: SearchOptions = {},
): Promise<SearchResponse> {
  const filter: SearchFilter =
    typeof rawQueryOrFilter === "string" ? { q: rawQueryOrFilter } : rawQueryOrFilter;
  const baseDir = (await requireDirectory(dirPath)).path;
  const rawSubpath = (options.subpath ?? filter.subpath)?.trim().replace(/^\/+|\/+$/g, "");
  let dir = baseDir;
  if (rawSubpath) {
    if (rawSubpath.includes("\0")) throw new PathError(400, "Invalid subpath");
    const candidate = posix.resolve(baseDir, rawSubpath);
    if (!isPathWithinRoot(candidate, baseDir)) {
      throw new PathError(400, "Subpath escapes search root");
    }
    try {
      dir = (await requireDirectory(candidate)).path;
    } catch {
      return { dir: baseDir, query: (filter.q ?? "").trim(), results: [], capped: false };
    }
    const [realBase, realDir] = await Promise.all([realpath(baseDir), realpath(dir)]);
    if (!isPathWithinRoot(realDir, realBase)) {
      throw new PathError(400, "Subpath escapes search root");
    }
  }

  const query = (filter.q ?? "").trim();
  const regex = options.regex ?? filter.regex ?? false;
  const subpath = rawSubpath || undefined;
  const type = normalizeSearchType(options.type ?? filter.type);
  const extList = normalizeExtensions(options.ext ?? filter.ext);
  const extSet = extList ? new Set(extList) : null;
  const nowMs = options.nowMs ?? Date.now();
  const newerSpec = options.newerThan ?? filter.newerThan;
  const olderSpec = options.olderThan ?? filter.olderThan;
  const newerCutoff = newerSpec ? parseDurationCutoffMs(newerSpec, nowMs) : null;
  const olderCutoff = olderSpec ? parseDurationCutoffMs(olderSpec, nowMs) : null;
  const minSize = options.minSize ?? filter.minSize;
  const maxSize = options.maxSize ?? filter.maxSize;
  const rawContent = (options.content ?? filter.content)?.trim() || "";
  const contentNeedle = regex ? "" : rawContent.toLowerCase();
  const sortBy: SortBy = options.sortBy ?? filter.sortBy ?? "name";
  const sortDir: SortDir =
    options.sortDir ?? filter.sortDir ?? (sortBy === "name" ? "asc" : "desc");
  const showHidden = options.showHidden ?? filter.hidden ?? true;
  const includeIgnored = options.includeIgnored ?? filter.ignored ?? false;
  const limit = options.limit ?? SEARCH_MAX_RESULTS;
  const signal = options.signal;

  const normalizedFilter: SearchFilter = {
    ...(query && { q: query }),
    ...(regex && { regex: true }),
    ...(subpath && { subpath }),
    ...(type && { type }),
    ...(extList && { ext: extList }),
    ...(newerSpec && { newerThan: newerSpec }),
    ...(olderSpec && { olderThan: olderSpec }),
    ...(minSize !== undefined && { minSize }),
    ...(maxSize !== undefined && { maxSize }),
    ...(rawContent && { content: rawContent }),
    sortBy,
    sortDir,
  };

  if (!hasSearchCriteria(normalizedFilter)) {
    return { dir, query: "", results: [], capped: false };
  }

  const compileOptionalRegex = (pattern: string): RegExp | null => {
    if (!regex || !pattern) return null;
    const err = validateSearchRegex(pattern);
    if (err) throw new PathError(400, err);
    return compileSearchRegex(pattern);
  };
  const queryRegex = compileOptionalRegex(query);
  const contentRegex = compileOptionalRegex(rawContent);

  const hasGlob = !regex && query ? /[*?[\]{}]/.test(query) : false;
  const matchRelPath = query.includes("/");
  const glob = !regex && query && hasGlob ? new Bun.Glob(query) : null;
  const needle = query.toLowerCase();
  const basePrefixLen = baseDir === "/" ? 1 : baseDir.length + 1;
  const maxResults = Math.min(Math.max(1, limit), SEARCH_MAX_RESULTS);
  const needsFullSort = sortBy !== "name" || sortDir !== "asc";
  const collectLimit = needsFullSort ? SEARCH_MAX_COLLECT_SORTED : maxResults;
  if (isTrashPath(dir)) {
    return { dir: baseDir, query, results: [], capped: false };
  }
  const startedInsideSkipped = dir.split("/").some((seg) => SKIP_SEARCH_DIRS.has(seg));

  const matchesDirentPrefilter = (
    name: string,
    fullPath: string,
    isDir: boolean,
    isFile: boolean,
    isLink: boolean,
  ) => {
    if (query) {
      const target = matchRelPath ? fullPath.slice(basePrefixLen) : name;
      if (queryRegex) {
        if (!queryRegex.test(target)) return false;
      } else if (!(glob ? glob.match(target) : target.toLowerCase().includes(needle))) {
        return false;
      }
    }
    if (isLink) return true;
    if (extSet) {
      if (!isFile) return false;
      if (!extSet.has(fileExtension(name))) return false;
    }
    if ((contentNeedle || contentRegex) && !isFile) return false;
    if (type) {
      if (type === "symlink") return false;
      if (type === "dir") return isDir;
      if (!isFile) return false;
      if (type !== "file" && !matchesFileType({ name, kind: "file" }, type)) return false;
    }
    return true;
  };

  const matchesStattedEntry = async (entry: FsEntry): Promise<boolean> => {
    if (type && !matchesFileType(entry, type)) return false;
    if (extSet && (!isFileEntry(entry) || !extSet.has(fileExtension(entry.name)))) return false;
    if (newerCutoff !== null && entry.mtimeMs < newerCutoff) return false;
    if (olderCutoff !== null && entry.mtimeMs > olderCutoff) return false;
    if (minSize !== undefined && (!isFileEntry(entry) || entry.size < minSize)) return false;
    if (maxSize !== undefined && (!isFileEntry(entry) || entry.size > maxSize)) return false;
    if (contentRegex || contentNeedle) {
      if (!isFileEntry(entry) || entry.broken) return false;
      if (!(await fileContainsText(entry.path, entry.size, contentRegex ?? contentNeedle))) {
        return false;
      }
    }
    return true;
  };

  const results: FsEntry[] = [];
  const queue: string[] = [dir];
  let head = 0;
  let visited = 0;
  let capped = false;
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;

  while (head < queue.length && results.length < collectLimit) {
    if (signal?.aborted) break;
    if (visited >= SEARCH_MAX_VISITED || Date.now() > deadline) {
      capped = true;
      break;
    }

    const current = queue[head++]!;
    let dirents;
    try {
      dirents = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => COLLATOR.compare(a.name, b.name));

    const matchedPaths: string[] = [];
    for (const d of dirents) {
      if (signal?.aborted) break;
      if (!showHidden && d.name.startsWith(".")) continue;
      if (isTrashEntryName(current, d.name)) continue;
      if (!includeIgnored && !startedInsideSkipped && SKIP_SEARCH_DIRS.has(d.name)) continue;
      visited += 1;
      const fullPath = posix.join(current, d.name);

      if (d.isDirectory()) queue.push(fullPath);

      if (
        matchesDirentPrefilter(d.name, fullPath, d.isDirectory(), d.isFile(), d.isSymbolicLink())
      ) {
        matchedPaths.push(fullPath);
      }

      if (visited >= SEARCH_MAX_VISITED) {
        capped = true;
        break;
      }
    }

    for (let i = 0; i < matchedPaths.length && results.length < collectLimit;) {
      if (signal?.aborted) break;
      const batch = matchedPaths.slice(i, i + STAT_BATCH_SIZE);
      i += batch.length;
      const settled = await Promise.all(
        batch.map(async (p) => {
          const entry = await statResolved(p).catch(() => null);
          if (!entry) return null;
          return (await matchesStattedEntry(entry)) ? entry : null;
        }),
      );
      for (const entry of settled) {
        if (!entry) continue;
        results.push(entry);
        if (results.length >= collectLimit) {
          capped = true;
          break;
        }
      }
    }
  }

  sortEntries(results, sortBy, sortDir);
  if (results.length > maxResults) {
    capped = true;
    results.length = maxResults;
  }
  return { dir: baseDir, query, results, capped };
}
