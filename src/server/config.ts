import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { posix } from "node:path";
import {
  LOCAL_SERVER_ID,
  type FavoriteEntry,
  type FavoritesResponse,
  type FsEntry,
  type IoConfig,
} from "../shared/types";
import { normalizePath, PathError, statEntry } from "./fs";

const DEFAULT_CONFIG: IoConfig = { favorites: [] };
const DEFAULT_REMOTE_PORT = 10101;
const SERVER_ID_RE = /^[a-zA-Z0-9._-]+$/;

export interface RemoteServerConfig {
  id: string;
  name: string;
  ssh: string;
  remotePort: number;
  sshPort?: number;
  identityFile?: string;
  defaultPath?: string;
}

export interface ServersConfigResult {
  servers: RemoteServerConfig[];
  configError?: string;
}

export function defaultConfigPath(): string {
  const override = process.env.IO_CONFIG?.trim();
  if (override) return normalizePath(override);
  return posix.join(homedir(), ".io", "config.json");
}

function parsePort(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new Error(`${label} must be an integer port (1-65535)`);
  }
  return raw;
}

function slugifyServerId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return !slug || slug === LOCAL_SERVER_ID ? "server" : slug;
}

function parseServerEntry(raw: unknown, index: number, usedIds: Set<string>): RemoteServerConfig {
  const label = `servers[${index}]`;
  const obj =
    typeof raw === "string"
      ? { ssh: raw }
      : raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
  if (!obj) throw new Error(`${label} must be a string or object`);

  if (typeof obj.ssh !== "string" || !obj.ssh.trim()) {
    throw new Error(`${label}.ssh is required`);
  }
  const ssh = obj.ssh.trim();
  if (ssh.startsWith("-") || /[\s\0]/.test(ssh)) {
    throw new Error(`${label}.ssh must be a host or user@host without flags or spaces`);
  }

  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : ssh;

  let id: string;
  if (obj.id !== undefined) {
    if (typeof obj.id !== "string" || !obj.id.trim()) {
      throw new Error(`${label}.id must be a non-empty string`);
    }
    id = obj.id.trim();
    if (!SERVER_ID_RE.test(id)) {
      throw new Error(`${label}.id may only contain letters, digits, '.', '_', '-'`);
    }
    if (id.toLowerCase() === LOCAL_SERVER_ID) {
      throw new Error(`${label}.id '${LOCAL_SERVER_ID}' is reserved`);
    }
    if (usedIds.has(id)) {
      throw new Error(`${label}.id '${id}' is duplicated`);
    }
  } else {
    const base = slugifyServerId(name);
    id = base;
    let suffix = 2;
    while (usedIds.has(id) || id === LOCAL_SERVER_ID) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
  }
  usedIds.add(id);

  const remotePort =
    obj.remotePort !== undefined
      ? parsePort(obj.remotePort, `${label}.remotePort`)
      : DEFAULT_REMOTE_PORT;
  const sshPort =
    obj.sshPort !== undefined ? parsePort(obj.sshPort, `${label}.sshPort`) : undefined;

  let identityFile: string | undefined;
  if (obj.identityFile !== undefined) {
    if (typeof obj.identityFile !== "string" || !obj.identityFile.trim()) {
      throw new Error(`${label}.identityFile must be a non-empty path`);
    }
    identityFile = normalizePath(obj.identityFile);
  }

  let defaultPath: string | undefined;
  if (obj.path !== undefined) {
    if (typeof obj.path !== "string" || !obj.path.trim()) {
      throw new Error(`${label}.path must be a non-empty path`);
    }
    defaultPath = obj.path.trim();
  }

  return {
    id,
    name,
    ssh,
    remotePort,
    ...(sshPort !== undefined && { sshPort }),
    ...(identityFile !== undefined && { identityFile }),
    ...(defaultPath !== undefined && { defaultPath }),
  };
}

function dedupeNormalizedPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const abs = normalizePath(raw);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

async function resolveFavorites(
  paths: string[],
  preStatted?: Map<string, FsEntry>,
): Promise<FavoriteEntry[]> {
  return Promise.all(
    paths.map(async (path) => {
      const pre = preStatted?.get(path);
      if (pre) return { path: pre.path, name: pre.name, entry: pre };
      const name = path === "/" ? "/" : posix.basename(path);
      try {
        const entry = await statEntry(path);
        return { path: entry.path, name: entry.name, entry };
      } catch {
        return { path, name, entry: null };
      }
    }),
  );
}

export class IoConfigStore {
  readonly path: string;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;

  constructor(configPath?: string) {
    this.path = normalizePath(configPath ?? defaultConfigPath());
    this.ensureSync();
  }

  private ensureSync(): void {
    if (existsSync(this.path)) return;
    mkdirSync(posix.dirname(this.path), { recursive: true });
    try {
      writeFileSync(this.path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
  }

  private async readRaw(createIfMissing = false): Promise<Record<string, unknown>> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (createIfMissing) await this.writeRaw({ ...DEFAULT_CONFIG });
        return { ...DEFAULT_CONFIG };
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PathError(500, `Invalid JSON in config file: ${this.path}`);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PathError(500, `Invalid config object in ${this.path}`);
    }
    return parsed as Record<string, unknown>;
  }

  private extractFavorites(raw: Record<string, unknown>): string[] {
    if (raw.favorites === undefined) return [];
    if (!Array.isArray(raw.favorites)) {
      throw new PathError(500, `Invalid 'favorites' array in ${this.path}`);
    }
    const items = raw.favorites.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    return dedupeNormalizedPaths(items);
  }

  private async writeRaw(raw: Record<string, unknown>): Promise<void> {
    const dir = posix.dirname(this.path);
    await mkdir(dir, { recursive: true });
    this.tmpSeq += 1;
    const tmp = `${this.path}.${process.pid}.${this.tmpSeq}.tmp`;
    const body = `${JSON.stringify(raw, null, 2)}\n`;
    try {
      await writeFile(tmp, body, "utf8");
      await rename(tmp, this.path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private extractServers(raw: Record<string, unknown>): ServersConfigResult {
    if (raw.servers === undefined) return { servers: [] };
    if (!Array.isArray(raw.servers)) {
      return { servers: [], configError: `Invalid 'servers' array in ${this.path}` };
    }
    const usedIds = new Set<string>([LOCAL_SERVER_ID]);
    const servers: RemoteServerConfig[] = [];
    const errors: string[] = [];
    for (let i = 0; i < raw.servers.length; i += 1) {
      try {
        servers.push(parseServerEntry(raw.servers[i], i, usedIds));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return {
      servers,
      ...(errors.length > 0 && { configError: `${this.path}: ${errors[0]}` }),
    };
  }

  async getServersConfig(): Promise<ServersConfigResult> {
    try {
      await this.writeQueue;
      return this.extractServers(await this.readRaw());
    } catch (err) {
      return {
        servers: [],
        configError: err instanceof Error ? err.message : `Unable to read ${this.path}`,
      };
    }
  }

  async getFavorites(): Promise<FavoritesResponse> {
    await this.writeQueue;
    const raw = await this.readRaw();
    const paths = this.extractFavorites(raw);
    return { favorites: await resolveFavorites(paths) };
  }

  async addFavorites(targetPaths: string[]): Promise<FavoritesResponse> {
    if (targetPaths.length === 0) throw new PathError(400, "No paths provided");
    const unique = dedupeNormalizedPaths(targetPaths);
    const entries = await Promise.all(unique.map((p) => statEntry(p)));
    const preStatted = new Map(entries.map((e) => [e.path, e]));

    return this.enqueue(async () => {
      const raw = await this.readRaw(true);
      const existing = this.extractFavorites(raw);
      const existingSet = new Set(existing);
      const merged = [...existing];
      for (const entry of entries) {
        if (!existingSet.has(entry.path)) {
          existingSet.add(entry.path);
          merged.push(entry.path);
        }
      }
      await this.writeRaw({ ...raw, favorites: merged });
      return { favorites: await resolveFavorites(merged, preStatted) };
    });
  }

  async removeFavorites(targetPaths: string[]): Promise<FavoritesResponse> {
    if (targetPaths.length === 0) throw new PathError(400, "No paths provided");
    const toRemove = new Set(dedupeNormalizedPaths(targetPaths));

    return this.enqueue(async () => {
      const raw = await this.readRaw(true);
      const existing = this.extractFavorites(raw);
      const next = existing.filter((p) => !toRemove.has(p));
      if (next.length !== existing.length) {
        await this.writeRaw({ ...raw, favorites: next });
      }
      return { favorites: await resolveFavorites(next) };
    });
  }
}
