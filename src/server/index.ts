import { existsSync, readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import indexHtml from "../client/index.html";
import {
  normalizeExtensions,
  normalizeSearchType,
  parseByteSize,
  parseDurationCutoffMs,
} from "../shared/search";
import {
  LOCAL_SERVER_ID,
  type ClientWsMessage,
  type SortBy,
  type SortDir,
  type TransferSource,
} from "../shared/types";
import { runAiSearch, type AiFetchFn } from "./ai";
import { IoConfigStore } from "./config";
import {
  archiveResponse,
  compressEntries,
  copyEntries,
  createFile,
  createFolder,
  createSymlink,
  deleteEntries,
  moveEntries,
  PathError,
  PreparedArchiveStore,
  readDirListing,
  readTextPreview,
  renameEntry,
  resolveColumns,
  searchEntries,
  serveFileResponse,
  statEntry,
  unzipEntries,
  uploadFiles,
  writeFileStream,
  writeTextFile,
} from "./fs";
import { createGuard } from "./guard";
import { pageUrlFor, resolveHostConfig } from "./host";
import {
  RemoteServerManager,
  type ProxySocketHandlers,
  type RemoteManagerOptions,
} from "./remotes";
import { restartServerProcess } from "./restart";
import { transferEntries } from "./transfer";
import { DirWatchManager } from "./watch";

const PUBLIC_DIR = join(import.meta.dir, "../../public");
const GZIP_MIN_BYTES = 512;

function createAssetRoute(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  cacheControl: string,
) {
  const compressible =
    contentType.startsWith("text/") ||
    contentType.includes("javascript") ||
    contentType.includes("json") ||
    contentType.includes("svg");
  const gzipped = compressible ? Bun.gzipSync(bytes) : null;
  const etag = `"${Bun.hash(bytes).toString(36)}"`;

  const serve = (req: Request): Response => {
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ETag: etag,
      ...(gzipped ? { Vary: "Accept-Encoding" } : {}),
    };
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    const useGzip = Boolean(gzipped && req.headers.get("accept-encoding")?.includes("gzip"));
    const payload = useGzip ? gzipped! : bytes;
    if (useGzip) headers["Content-Encoding"] = "gzip";
    return new Response(req.method === "HEAD" ? null : payload, { headers });
  };

  return { GET: serve, HEAD: serve };
}

type AssetRoute = ReturnType<typeof createAssetRoute>;
type PageRoutes = Record<string, AssetRoute | typeof indexHtml>;

function publicMimeType(name: string): string {
  if (name.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (name.endsWith(".svg")) return "image/svg+xml; charset=utf-8";
  if (name.endsWith(".png")) return "image/png";
  return Bun.file(join(PUBLIC_DIR, name)).type || "application/octet-stream";
}

function loadPublicRoutes(): Record<string, AssetRoute> {
  if (!existsSync(PUBLIC_DIR)) return {};
  const routes: Record<string, AssetRoute> = {};
  for (const name of readdirSync(PUBLIC_DIR)) {
    const filePath = join(PUBLIC_DIR, name);
    const bytes = Uint8Array.from(readFileSync(filePath));
    const cacheControl = name.endsWith(".webmanifest") ? "no-cache" : "public, max-age=3600";
    routes[`/${name}`] = createAssetRoute(bytes, publicMimeType(name), cacheControl);
  }
  return routes;
}

export async function bundlePage(): Promise<Record<string, AssetRoute>> {
  const res = await Bun.build({
    entrypoints: [indexHtml.index],
    splitting: true,
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!res.success) {
    const messages = res.logs.map((log) => log.message).join("\n");
    throw new Error(`Failed to bundle client page:\n${messages}`);
  }

  const routes: Record<string, AssetRoute> = {};
  for (const output of res.outputs) {
    const routePath = output.path.startsWith(".") ? output.path.slice(1) : output.path;
    const cacheControl =
      routePath === "/index.html" ? "no-cache" : "public, max-age=31536000, immutable";
    routes[routePath] = createAssetRoute(
      new Uint8Array(await output.arrayBuffer()),
      output.type || "application/octet-stream",
      cacheControl,
    );
  }
  const indexRoute = routes["/index.html"];
  if (!indexRoute) throw new Error("Client bundle missing /index.html");
  routes["/"] = indexRoute;
  return routes;
}

function json(req: Request, data: unknown, status = 200): Response {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (
    Buffer.byteLength(body) >= GZIP_MIN_BYTES &&
    req.headers.get("accept-encoding")?.includes("gzip")
  ) {
    return new Response(Bun.gzipSync(body), {
      status,
      headers: {
        ...headers,
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
      },
    });
  }
  return new Response(body, { status, headers });
}

function requirePathParam(url: URL): string {
  const target = url.searchParams.get("path");
  if (!target) throw new PathError(400, "Missing path parameter");
  return target;
}

async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const body = (await req.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PathError(400, "Expected JSON object body");
  }
  return body as Record<string, unknown>;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") throw new PathError(400, `Expected string '${key}'`);
  return val;
}

function requirePathsList(obj: Record<string, unknown>): string[] {
  const single = obj.path;
  const many = obj.paths;
  if (Array.isArray(many)) {
    const out = many.filter((item): item is string => typeof item === "string" && item.length > 0);
    if (out.length === 0) throw new PathError(400, "Expected non-empty string array 'paths'");
    return out;
  }
  if (typeof single === "string" && single.length > 0) return [single];
  throw new PathError(400, "Expected string 'path' or string[] 'paths'");
}

function requireTransferSources(obj: Record<string, unknown>): TransferSource[] {
  const raw = obj.sources;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PathError(400, "Expected non-empty array 'sources'");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new PathError(400, "Invalid source entry");
    }
    const rec = item as Record<string, unknown>;
    const serverId = typeof rec.serverId === "string" ? rec.serverId.trim() : "";
    const path = typeof rec.path === "string" ? rec.path : "";
    if (!serverId || !path) throw new PathError(400, "Expected source 'serverId' and 'path'");
    return { serverId, path };
  });
}

function parseListParams(url: URL) {
  const showHidden = url.searchParams.get("hidden") !== "0";
  const sortRaw = url.searchParams.get("sort");
  const sortBy: SortBy = sortRaw === "mtime" || sortRaw === "size" ? sortRaw : "name";
  const sortDir: SortDir = url.searchParams.get("dir") === "desc" ? "desc" : "asc";
  return { showHidden, sortBy, sortDir };
}

export interface ServerOptions {
  port?: number;
  hostname?: string;
  host?: string;
  watchDebounceMs?: number;
  development?: boolean;
  configPath?: string;
  maxRequestBodySize?: number;
  pageRoutes?: Record<string, AssetRoute>;
  remotes?: RemoteManagerOptions;
  aiFetch?: AiFetchFn;
  onRestart?: () => void;
  restartDelayMs?: number;
}

const DEFAULT_MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;

type SocketData = { kind: "watch" } | { kind: "proxy"; handlers: ProxySocketHandlers };

const SCOPED_API_SUBPATH_RE = /^\/[a-z]+(?:\/[a-z]+)?$/;

function decodeServerSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes("/")) throw new PathError(400, "Invalid server id");
    return decoded;
  } catch (err) {
    if (err instanceof PathError) throw err;
    throw new PathError(400, "Invalid server id");
  }
}

export function createIoServer(options: ServerOptions = {}) {
  const hostConfig = resolveHostConfig({
    host: options.host,
    hostname: options.hostname,
    port: options.port,
  });
  const envMaxUpload = Number(process.env.IO_MAX_UPLOAD_BYTES);
  const maxRequestBodySize =
    options.maxRequestBodySize ??
    (Number.isFinite(envMaxUpload) && envMaxUpload > 0 ? envMaxUpload : DEFAULT_MAX_UPLOAD_BYTES);
  const watcher = new DirWatchManager(options.watchDebounceMs ?? 80);
  const config = new IoConfigStore(options.configPath);
  const remotes = new RemoteServerManager(config, options.remotes);
  const archives = new PreparedArchiveStore();
  const bootId = crypto.randomUUID();
  const restartDelayMs = options.restartDelayMs ?? 50;
  let restarting = false;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  const publicRoutes = loadPublicRoutes();
  const routes: PageRoutes = {
    ...publicRoutes,
    "/favicon.ico": {
      GET: () => new Response(null, { status: 204 }),
      HEAD: () => new Response(null, { status: 204 }),
    },
    ...(options.pageRoutes ?? { "/": indexHtml }),
  };

  let boundPort = hostConfig.port;
  const guard = createGuard({
    host: hostConfig.host,
    port: () => boundPort,
  });

  async function handleLocalApi(
    req: Request,
    srv: Server<SocketData>,
    path: string,
    url: URL,
  ): Promise<Response | undefined> {
    if (path === "/ws") {
      if (srv.upgrade(req, { data: { kind: "watch" } })) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (req.method === "GET" && path === "/api/health") {
      return json(req, { ok: true, bootId });
    }

    if (req.method === "POST" && path === "/api/restart") {
      if (!options.onRestart) {
        return json(req, { error: "Restart is not supported in this mode" }, 501);
      }
      if (!restarting) {
        restarting = true;
        restartTimer = setTimeout(() => {
          restartTimer = undefined;
          options.onRestart?.();
        }, restartDelayMs);
      }
      return json(req, { ok: true, bootId }, 202);
    }

    if (req.method === "GET" && path === "/api/favorites") {
      return json(req, await config.getFavorites());
    }

    if (req.method === "POST" && path === "/api/favorites") {
      const body = await readJsonObject(req);
      const res = await config.addFavorites(requirePathsList(body));
      srv.publish("favorites", JSON.stringify({ type: "favoritesChanged" }));
      return json(req, res);
    }

    if (req.method === "DELETE" && path === "/api/favorites") {
      const queryPaths = url.searchParams.getAll("path").filter(Boolean);
      const paths =
        queryPaths.length > 0 ? queryPaths : requirePathsList(await readJsonObject(req));
      const res = await config.removeFavorites(paths);
      srv.publish("favorites", JSON.stringify({ type: "favoritesChanged" }));
      return json(req, res);
    }

    if (req.method === "GET" && path === "/api/searches") {
      return json(req, await config.getSearches());
    }

    if (req.method === "POST" && path === "/api/searches") {
      const body = await readJsonObject(req);
      const kind = body.kind === "ai" ? "ai" : body.kind === "filter" ? "filter" : null;
      if (!kind) throw new PathError(400, "Expected kind 'filter' or 'ai'");
      const res = await config.saveSearch({
        name: requireString(body, "name"),
        kind,
        query: requireString(body, "query"),
        ...(kind === "filter" && body.regex === true && { regex: true }),
      });
      srv.publish("favorites", JSON.stringify({ type: "searchesChanged" }));
      return json(req, res);
    }

    if (req.method === "DELETE" && path === "/api/searches") {
      const queryId = url.searchParams.get("id")?.trim();
      const id = queryId || requireString(await readJsonObject(req), "id");
      const res = await config.deleteSearch(id);
      srv.publish("favorites", JSON.stringify({ type: "searchesChanged" }));
      return json(req, res);
    }

    if (req.method === "GET" && path === "/api/columns") {
      const opts = parseListParams(url);
      return json(req, await resolveColumns(url.searchParams.get("path"), opts));
    }

    if (req.method === "GET" && path === "/api/ls") {
      return json(req, await readDirListing(requirePathParam(url), parseListParams(url)));
    }

    if (req.method === "GET" && path === "/api/stat") {
      return json(req, await statEntry(requirePathParam(url)));
    }

    if (req.method === "GET" && path === "/api/file") {
      return await serveFileResponse(
        requirePathParam(url),
        req,
        url.searchParams.get("download") === "1",
      );
    }

    if (req.method === "PUT" && path === "/api/file") {
      srv.timeout(req, 0);
      const targetPath = requirePathParam(url);
      const modeRaw = url.searchParams.get("mode");
      const mtimeRaw = url.searchParams.get("mtimeMs");
      const conflictRaw = url.searchParams.get("conflict");
      const mode = modeRaw ? Number(modeRaw) : undefined;
      const mtimeMs = mtimeRaw ? Number(mtimeRaw) : undefined;
      const conflict = conflictRaw === "overwrite" ? "overwrite" : "fail";
      return json(
        req,
        await writeFileStream(targetPath, req.body, {
          mode,
          mtimeMs,
          conflict,
          signal: req.signal,
        }),
        201,
      );
    }

    if (req.method === "GET" && path === "/api/archive") {
      srv.timeout(req, 0);
      return await archiveResponse(url.searchParams.getAll("path"), req.signal, archives);
    }

    if (req.method === "POST" && path === "/api/archive/prepare") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      return json(req, await archives.prepare(requirePathsList(body), req.signal));
    }

    if (req.method === "GET" && path === "/api/archive/download") {
      const id = url.searchParams.get("id");
      if (!id) throw new PathError(400, "Missing id parameter");
      srv.timeout(req, 0);
      return archives.downloadResponse(id);
    }

    if (req.method === "GET" && path === "/api/text") {
      return json(req, await readTextPreview(requirePathParam(url)));
    }

    if (req.method === "GET" && path === "/api/search") {
      const query = url.searchParams.get("q") ?? "";
      const subpath = url.searchParams.get("subpath")?.trim() || undefined;
      const type = normalizeSearchType(url.searchParams.get("type"));
      const ext = normalizeExtensions(url.searchParams.get("ext") ?? undefined);
      const newerRaw = url.searchParams.get("newer")?.trim() || undefined;
      const olderRaw = url.searchParams.get("older")?.trim() || undefined;
      if (newerRaw && parseDurationCutoffMs(newerRaw) === null) {
        throw new PathError(400, `Invalid 'newer' duration/date: ${newerRaw}`);
      }
      if (olderRaw && parseDurationCutoffMs(olderRaw) === null) {
        throw new PathError(400, `Invalid 'older' duration/date: ${olderRaw}`);
      }
      const parseSizeParam = (key: string): number | undefined => {
        const raw = url.searchParams.get(key)?.trim();
        if (!raw) return undefined;
        const n = Number(raw);
        const parsed = Number.isFinite(n) && n >= 0 ? Math.round(n) : parseByteSize(raw);
        if (parsed === null) throw new PathError(400, `Invalid '${key}' size: ${raw}`);
        return parsed;
      };
      const minSize = parseSizeParam("minSize");
      const maxSize = parseSizeParam("maxSize");
      const content = url.searchParams.get("content")?.trim() || undefined;
      const sortRaw = url.searchParams.get("sort");
      const dirRaw = url.searchParams.get("dir");
      const sortBy: SortBy | undefined =
        sortRaw === "name" || sortRaw === "mtime" || sortRaw === "size" ? sortRaw : undefined;
      const sortDir: SortDir | undefined =
        dirRaw === "asc" || dirRaw === "desc" ? dirRaw : undefined;
      const showHidden = url.searchParams.get("hidden") !== "0";
      const includeIgnored = url.searchParams.get("ignored") === "1";
      const regex = url.searchParams.get("regex") === "1";
      srv.timeout(req, 0);
      return json(
        req,
        await searchEntries(
          requirePathParam(url),
          {
            ...(query && { q: query }),
            ...(regex && { regex: true }),
            ...(subpath && { subpath }),
            ...(type && { type }),
            ...(ext && { ext }),
            ...(newerRaw && { newerThan: newerRaw }),
            ...(olderRaw && { olderThan: olderRaw }),
            ...(minSize !== undefined && { minSize }),
            ...(maxSize !== undefined && { maxSize }),
            ...(content && { content }),
            ...(sortBy && { sortBy }),
            ...(sortDir && { sortDir }),
          },
          {
            showHidden,
            includeIgnored,
            signal: req.signal,
          },
        ),
      );
    }

    if (req.method === "PUT" && path === "/api/text") {
      const body = await readJsonObject(req);
      const expectedMtimeMs =
        typeof body.expectedMtimeMs === "number" ? body.expectedMtimeMs : undefined;
      return json(
        req,
        await writeTextFile(
          requireString(body, "path"),
          requireString(body, "content"),
          expectedMtimeMs,
        ),
      );
    }

    if (req.method === "POST" && path === "/api/mkdir") {
      const body = await readJsonObject(req);
      return json(
        req,
        await createFolder(requireString(body, "path"), requireString(body, "name")),
        201,
      );
    }

    if (req.method === "POST" && path === "/api/touch") {
      const body = await readJsonObject(req);
      return json(
        req,
        await createFile(requireString(body, "path"), requireString(body, "name")),
        201,
      );
    }

    if (req.method === "POST" && path === "/api/symlink") {
      const body = await readJsonObject(req);
      return json(
        req,
        await createSymlink(requireString(body, "path"), requireString(body, "target")),
        201,
      );
    }

    if (req.method === "POST" && path === "/api/rename") {
      const body = await readJsonObject(req);
      return json(req, await renameEntry(requireString(body, "path"), requireString(body, "name")));
    }

    if (req.method === "POST" && path === "/api/move") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      const destDir = requireString(body, "destDir");
      const entries = await moveEntries(requirePathsList(body), destDir, req.signal);
      return json(req, Array.isArray(body.paths) ? { entries } : entries[0]);
    }

    if (req.method === "POST" && path === "/api/copy") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      const destDir = typeof body.destDir === "string" ? body.destDir : undefined;
      const entries = await copyEntries(requirePathsList(body), destDir, req.signal);
      return json(req, Array.isArray(body.paths) ? { entries } : entries[0], 201);
    }

    if (req.method === "POST" && path === "/api/delete") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      await deleteEntries(requirePathsList(body), req.signal);
      return json(req, { ok: true });
    }

    if (req.method === "POST" && path === "/api/compress") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      return json(req, await compressEntries(requirePathsList(body), req.signal), 201);
    }

    if (req.method === "POST" && path === "/api/unzip") {
      srv.timeout(req, 0);
      const body = await readJsonObject(req);
      return json(req, { entries: await unzipEntries(requirePathsList(body), req.signal) }, 201);
    }

    if (req.method === "POST" && path === "/api/upload") {
      srv.timeout(req, 0);
      const formData = await req.formData().catch(() => {
        if (req.signal.aborted) throw new PathError(499, "Request aborted");
        return null;
      });
      if (!formData) throw new PathError(400, "Invalid multipart form data");
      const dir = formData.get("dir");
      if (typeof dir !== "string" || !dir) {
        throw new PathError(400, "Missing destination 'dir'");
      }
      const conflictRaw = formData.get("conflict");
      const conflict =
        conflictRaw === "fail" || conflictRaw === "overwrite" ? conflictRaw : "rename";
      return json(req, { uploaded: await uploadFiles(dir, formData, conflict, req.signal) }, 201);
    }

    if (req.method === "DELETE" && path === "/api/entry") {
      srv.timeout(req, 0);
      await deleteEntries([requirePathParam(url)], req.signal);
      return json(req, { ok: true });
    }

    return json(req, { error: "Not found" }, 404);
  }

  const server = Bun.serve<SocketData>({
    port: hostConfig.port,
    hostname: hostConfig.bind,
    idleTimeout: 0,
    development: options.development,
    maxRequestBodySize,
    routes,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      const rejection = guard(req);
      if (rejection) return json(req, { error: rejection }, 403);

      try {
        if (req.method === "GET" && path === "/api/servers") {
          return json(req, await remotes.listServers());
        }

        if (req.method === "POST" && path === "/api/ai/search") {
          srv.timeout(req, 0);
          const body = await readJsonObject(req);
          const serverId =
            typeof body.serverId === "string" && body.serverId.trim()
              ? body.serverId.trim()
              : LOCAL_SERVER_ID;
          const dir = requireString(body, "dir");
          const prompt = requireString(body, "prompt");
          const showHidden = typeof body.hidden === "boolean" ? body.hidden : undefined;
          const includeIgnored = typeof body.ignored === "boolean" ? body.ignored : undefined;
          return json(
            req,
            await runAiSearch(
              { serverId, dir, prompt, showHidden, includeIgnored },
              { config, remotes, fetchFn: options.aiFetch, signal: req.signal },
            ),
          );
        }

        if (req.method === "POST" && path === "/api/transfer") {
          srv.timeout(req, 0);
          const body = await readJsonObject(req);
          const mode = body.mode === "copy" || body.mode === "move" ? body.mode : null;
          if (!mode) throw new PathError(400, "Expected mode 'copy' or 'move'");
          const destServerId = requireString(body, "destServerId");
          const destDir = requireString(body, "destDir");
          const sources = requireTransferSources(body);
          return json(
            req,
            await transferEntries({ mode, destServerId, destDir, sources }, remotes, req.signal),
          );
        }

        if (
          req.method === "POST" &&
          path.startsWith("/api/servers/") &&
          path.endsWith("/connect")
        ) {
          srv.timeout(req, 0);
          const rawId = path.slice("/api/servers/".length, -"/connect".length);
          const serverId = decodeServerSegment(rawId);
          try {
            const info = await remotes.connect(serverId, req.signal);
            return json(req, { server: info });
          } catch (err) {
            if (req.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
              return new Response(null, { status: 499 });
            }
            throw err;
          }
        }

        if (path.startsWith("/api/s/")) {
          const rest = path.slice("/api/s/".length);
          const slash = rest.indexOf("/");
          if (slash <= 0) return json(req, { error: "Not found" }, 404);
          const serverId = decodeServerSegment(rest.slice(0, slash));
          const sub = rest.slice(slash);

          if (sub === "/ws") {
            if (serverId === LOCAL_SERVER_ID) {
              return await handleLocalApi(req, srv, "/ws", url);
            }
            return await remotes.proxySocket(serverId, url.search, req, (handlers) =>
              srv.upgrade(req, { data: { kind: "proxy", handlers } }),
            );
          }

          if (!SCOPED_API_SUBPATH_RE.test(sub)) {
            return json(req, { error: "Not found" }, 404);
          }
          const apiPath = `/api${sub}`;
          if (serverId === LOCAL_SERVER_ID) {
            return await handleLocalApi(req, srv, apiPath, url);
          }
          srv.timeout(req, 0);
          return await remotes.proxyHttp(serverId, apiPath, url.search, req);
        }

        return await handleLocalApi(req, srv, path, url);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return new Response(null, { status: 499 });
        }
        if (err instanceof PathError) return json(req, { error: err.message }, err.status);
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return json(req, { error: "Not found" }, 404);
        if (code === "EEXIST") return json(req, { error: "Already exists" }, 409);
        if (code === "ENOTDIR" || code === "EISDIR") {
          return json(
            req,
            { error: code === "EISDIR" ? "Target is a folder" : "Not a folder" },
            400,
          );
        }
        if (code === "EACCES" || code === "EPERM") {
          return json(req, { error: "Permission denied" }, 403);
        }
        return json(req, { error: err instanceof Error ? err.message : "Internal error" }, 500);
      }
    },
    websocket: {
      closeOnBackpressureLimit: true,
      open(ws) {
        if (ws.data.kind === "proxy") {
          ws.data.handlers.open(ws as ServerWebSocket<unknown>);
          return;
        }
        ws.subscribe("favorites");
      },
      message(ws, raw) {
        if (ws.data.kind === "proxy") {
          ws.data.handlers.message(ws as ServerWebSocket<unknown>, raw);
          return;
        }
        try {
          const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
          const msg = JSON.parse(text) as ClientWsMessage;
          if (msg.type === "watch" && Array.isArray(msg.dirs)) {
            watcher.setClientDirs(ws, msg.dirs);
          }
        } catch {
          // Ignore invalid WS payloads
        }
      },
      close(ws) {
        if (ws.data.kind === "proxy") {
          ws.data.handlers.close(ws as ServerWebSocket<unknown>);
          return;
        }
        watcher.removeClient(ws);
      },
    },
  });

  boundPort = server.port ?? hostConfig.port;
  watcher.attachServer(server);

  return {
    server,
    watcher,
    config,
    remotes,
    stop(closeActiveConnections = true) {
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = undefined;
      }
      remotes.stopAll();
      archives.clearAll();
      watcher.closeAll();
      server.stop(closeActiveConnections);
    },
  };
}

if (import.meta.main) {
  const isDev =
    process.env.NODE_ENV === "development" ||
    process.execArgv.includes("--hot") ||
    Bun.argv.includes("--dev");
  const pageRoutes = isDev ? undefined : await bundlePage();
  let stopServer: (closeActiveConnections?: boolean) => void = () => {};
  const { server, stop } = createIoServer({
    development: isDev,
    pageRoutes,
    onRestart: () => restartServerProcess(stopServer),
  });
  stopServer = stop;
  const { host, bind } = resolveHostConfig();
  const url = pageUrlFor({ host, port: server.port ?? 10101 });
  console.log(
    host === bind
      ? `io listening on ${url} (${server.url})`
      : `io listening on ${server.url} (host ${host}, ${url})`,
  );

  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      stop(true);
      process.exit(128 + constants.signals[signal]);
    });
  }
}
