import { posix } from "node:path";
import {
  LOCAL_SERVER_ID,
  isDirEntry,
  isPathWithinRoot,
  type DirListing,
  type FsEntry,
  type TransferRequest,
  type TransferResponse,
  type TransferSource,
} from "../shared/types";
import {
  copyEntries,
  createFolder,
  createSymlink,
  deleteEntries,
  forEachBatch,
  moveEntries,
  normalizePath,
  PathError,
  readDirListing,
  statEntry,
  throwIfAborted,
  writeFileStream,
} from "./fs";
import type { RemoteServerManager } from "./remotes";

const TRANSFER_CONCURRENCY = 8;

interface TargetAdapter {
  stat(path: string): Promise<FsEntry>;
  ls(path: string): Promise<DirListing>;
  mkdir(parentPath: string, name: string): Promise<FsEntry>;
  readFileStream(path: string): Promise<ReadableStream<Uint8Array> | null>;
  writeFileStream(
    path: string,
    body: ReadableStream<Uint8Array> | null,
    opts: { mode?: number; mtimeMs?: number },
  ): Promise<FsEntry>;
  symlink(path: string, target: string): Promise<FsEntry>;
  copySameServer(paths: string[], destDir: string): Promise<FsEntry[]>;
  moveSameServer(paths: string[], destDir: string): Promise<FsEntry[]>;
  deleteEntries(paths: string[]): Promise<void>;
}

function createTargetAdapter(
  serverId: string,
  remotes: RemoteServerManager,
  signal?: AbortSignal,
): TargetAdapter {
  if (serverId === LOCAL_SERVER_ID) {
    return {
      stat: (path) => statEntry(path),
      ls: (path) => readDirListing(path, { showHidden: true }),
      mkdir: (parentPath, name) => createFolder(parentPath, name),
      readFileStream: async (path) => Bun.file(normalizePath(path)).stream(),
      writeFileStream: (path, body, opts) =>
        writeFileStream(path, body, { ...opts, conflict: "fail", signal }),
      symlink: (path, target) => createSymlink(path, target),
      copySameServer: (paths, destDir) => copyEntries(paths, destDir, signal),
      moveSameServer: (paths, destDir) => moveEntries(paths, destDir, signal),
      deleteEntries: (paths) => deleteEntries(paths, signal),
    };
  }

  const fetchRemote = async (
    apiPath: string,
    search = "",
    init: RequestInit = {},
    fallback = "Remote request failed",
  ): Promise<Response> => {
    const res = await remotes.fetchUpstream(serverId, apiPath, search, init, signal);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new PathError(res.status, body?.error || fallback);
    }
    return res;
  };

  const remoteJson = async <T>(
    apiPath: string,
    method: "GET" | "POST",
    fallback: string,
    { search = "", body }: { search?: string; body?: unknown } = {},
  ): Promise<T> => {
    const res = await fetchRemote(
      apiPath,
      search,
      body === undefined
        ? { method }
        : {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
      fallback,
    );
    return (await res.json()) as T;
  };

  return {
    stat: (path) =>
      remoteJson<FsEntry>("/api/stat", "GET", "Failed to stat entry", {
        search: `?${new URLSearchParams({ path })}`,
      }),
    ls: (path) =>
      remoteJson<DirListing>("/api/ls", "GET", "Failed to read folder", {
        search: `?${new URLSearchParams({ path, hidden: "1" })}`,
      }),
    mkdir: (parentPath, name) =>
      remoteJson<FsEntry>("/api/mkdir", "POST", "Failed to create folder", {
        body: { path: parentPath, name },
      }),
    readFileStream: async (path) =>
      (
        await fetchRemote(
          "/api/file",
          `?${new URLSearchParams({ path })}`,
          {},
          "Failed to read file",
        )
      ).body,
    writeFileStream: async (path, body, opts) => {
      const params = new URLSearchParams({ path, conflict: "fail" });
      if (opts.mode !== undefined) params.set("mode", String(opts.mode));
      if (opts.mtimeMs !== undefined) params.set("mtimeMs", String(opts.mtimeMs));
      const res = await fetchRemote(
        "/api/file",
        `?${params}`,
        { method: "PUT", body },
        "Failed to write file",
      );
      return (await res.json()) as FsEntry;
    },
    symlink: (path, target) =>
      remoteJson<FsEntry>("/api/symlink", "POST", "Failed to create symlink", {
        body: { path, target },
      }),
    copySameServer: async (paths, destDir) => {
      const data = await remoteJson<{ entries: FsEntry[] }>(
        "/api/copy",
        "POST",
        "Failed to copy entries",
        { body: { paths, destDir } },
      );
      return data.entries;
    },
    moveSameServer: async (paths, destDir) => {
      const data = await remoteJson<{ entries: FsEntry[] }>(
        "/api/move",
        "POST",
        "Failed to move entries",
        { body: { paths, destDir } },
      );
      return data.entries;
    },
    deleteEntries: async (paths) => {
      await remoteJson<{ ok: boolean }>("/api/delete", "POST", "Failed to delete entries", {
        body: { paths },
      });
    },
  };
}

async function copyEntryCrossServer(
  srcTarget: TargetAdapter,
  srcEntry: FsEntry,
  destTarget: TargetAdapter,
  destPath: string,
  signal?: AbortSignal,
): Promise<FsEntry> {
  throwIfAborted(signal);

  if (srcEntry.kind === "symlink") {
    if (srcEntry.target === undefined) {
      throw new PathError(500, `Unable to read symlink target for ${srcEntry.path}`);
    }
    return destTarget.symlink(destPath, srcEntry.target);
  }

  if (srcEntry.kind === "file") {
    const stream = await srcTarget.readFileStream(srcEntry.path);
    return destTarget.writeFileStream(destPath, stream, {
      mode: srcEntry.mode,
      mtimeMs: srcEntry.mtimeMs,
    });
  }

  if (srcEntry.kind === "dir") {
    const createdDir = await destTarget.mkdir(posix.dirname(destPath), posix.basename(destPath));
    try {
      const listing = await srcTarget.ls(srcEntry.path);
      if (listing.error) {
        throw new PathError(500, listing.error);
      }
      await forEachBatch(
        listing.entries,
        TRANSFER_CONCURRENCY,
        async (child) => {
          await copyEntryCrossServer(
            srcTarget,
            child,
            destTarget,
            posix.join(destPath, child.name),
            signal,
          );
        },
        signal,
      );
      return createdDir;
    } catch (err) {
      await destTarget.deleteEntries([destPath]).catch(() => {});
      throw err;
    }
  }

  throw new PathError(400, "Unsupported entry type");
}

function normalizeTransferPath(serverId: string, rawPath: string): string {
  if (serverId === LOCAL_SERVER_ID) return normalizePath(rawPath);
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\0")) {
    throw new PathError(400, "Expected absolute path");
  }
  return posix.resolve("/", trimmed);
}

function dedupeSources(sources: readonly TransferSource[]): TransferSource[] {
  const seen = new Set<string>();
  const out: TransferSource[] = [];
  for (const raw of sources) {
    const serverId = raw.serverId.trim();
    if (!serverId) throw new PathError(400, "Invalid source serverId");
    const path = normalizeTransferPath(serverId, raw.path);
    const key = `${encodeURIComponent(serverId)}:${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ serverId, path });
  }
  if (out.length === 0) throw new PathError(400, "No source paths provided");
  return out;
}

export async function transferEntries(
  request: TransferRequest,
  remotes: RemoteServerManager,
  signal?: AbortSignal,
): Promise<TransferResponse> {
  throwIfAborted(signal);
  const { mode, destServerId: rawDestServerId, destDir: rawDestDir } = request;
  const destServerId = rawDestServerId.trim();
  if (!destServerId) throw new PathError(400, "Invalid destination server");
  const destDir = normalizeTransferPath(destServerId, rawDestDir);
  const sources = dedupeSources(request.sources);

  const serverIds = [...new Set([destServerId, ...sources.map((s) => s.serverId)])];
  await Promise.all(
    serverIds.map(async (id) => {
      if (id === LOCAL_SERVER_ID) return;
      const info = await remotes.connect(id, signal);
      if (info.status !== "connected") {
        throw new PathError(502, info.error || `Unable to connect to ${info.name}`);
      }
    }),
  );
  throwIfAborted(signal);

  const targets = new Map<string, TargetAdapter>();
  const getTarget = (id: string) => {
    let target = targets.get(id);
    if (!target) {
      target = createTargetAdapter(id, remotes, signal);
      targets.set(id, target);
    }
    return target;
  };

  const destTarget = getTarget(destServerId);
  const destStat = await destTarget.stat(destDir);
  if (!isDirEntry(destStat)) {
    throw new PathError(400, "Target path is not a folder");
  }

  const resolvedSources = await Promise.all(
    sources.map(async (source) => ({
      source,
      entry: await getTarget(source.serverId).stat(source.path),
    })),
  );
  throwIfAborted(signal);

  const destListing = await destTarget.ls(destDir);
  if (destListing.error) {
    throw new PathError(403, destListing.error);
  }
  const existingNames = new Set(destListing.entries.map((e) => e.name));
  const seenDestNames = new Set<string>();

  for (const { source, entry } of resolvedSources) {
    if (entry.path === "/") throw new PathError(400, `Cannot ${mode} filesystem root`);
    if (entry.kind === "other") throw new PathError(400, "Unsupported entry type");

    const isSameServer = source.serverId === destServerId;
    if (isSameServer && isDirEntry(entry) && isPathWithinRoot(destDir, entry.path)) {
      throw new PathError(400, `Cannot ${mode} a folder into itself`);
    }

    const candidateDest = posix.join(destDir, entry.name);
    const sameParentOp = isSameServer && candidateDest === entry.path;

    if (mode === "move" || !sameParentOp) {
      if (seenDestNames.has(entry.name)) {
        throw new PathError(409, "Already exists in destination");
      }
      seenDestNames.add(entry.name);
    }

    if (!sameParentOp && existingNames.has(entry.name)) {
      throw new PathError(409, "Already exists in destination");
    }
  }

  const crossItems = resolvedSources.filter(({ source }) => source.serverId !== destServerId);
  const sameItems = resolvedSources.filter(({ source }) => source.serverId === destServerId);

  const entries: FsEntry[] = [];
  const copiedCrossPaths: string[] = [];
  const movedSources: TransferSource[] = [];

  try {
    if (crossItems.length > 0) {
      const crossResults = Array.from<FsEntry>({ length: crossItems.length });
      await forEachBatch(
        crossItems.map((item, idx) => ({ ...item, idx })),
        TRANSFER_CONCURRENCY,
        async ({ source, entry, idx }) => {
          const targetPath = posix.join(destDir, entry.name);
          const created = await copyEntryCrossServer(
            getTarget(source.serverId),
            entry,
            destTarget,
            targetPath,
            signal,
          );
          copiedCrossPaths.push(targetPath);
          crossResults[idx] = created;
        },
        signal,
      );
      entries.push(...crossResults);
    }

    if (sameItems.length > 0) {
      const sameSources = sameItems.map(({ source }) => source);
      const samePaths = sameSources.map((s) => s.path);
      const sameResults =
        mode === "move"
          ? await destTarget.moveSameServer(samePaths, destDir)
          : await destTarget.copySameServer(samePaths, destDir);
      entries.push(...sameResults);
      if (mode === "move") movedSources.push(...sameSources);
    }
  } catch (err) {
    if (copiedCrossPaths.length > 0 && mode === "move") {
      // Leave completed cross-server copies cleaned up if move aborts before any source deletion.
      await destTarget.deleteEntries(copiedCrossPaths).catch(() => {});
    }
    throw err;
  }

  if (mode === "move" && crossItems.length > 0) {
    const byServer = new Map<string, TransferSource[]>();
    for (const { source } of crossItems) {
      const list = byServer.get(source.serverId);
      if (list) list.push(source);
      else byServer.set(source.serverId, [source]);
    }
    for (const [srcServerId, list] of byServer) {
      const paths = list.map((s) => s.path);
      const topLevel = paths.filter(
        (p) => !paths.some((other) => other !== p && isPathWithinRoot(p, other)),
      );
      await getTarget(srcServerId).deleteEntries(topLevel);
      movedSources.push(...list);
    }
  }

  return mode === "move" ? { entries, movedSources } : { entries };
}
