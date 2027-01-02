import { posix } from "node:path";
import type { SearchFilter } from "./search";

export type { SearchFileType, SearchFilter } from "./search";

export type EntryKind = "dir" | "file" | "symlink" | "other";

export type SortBy = "name" | "mtime" | "size";
export type SortDir = "asc" | "desc";

export const LOCAL_SERVER_ID = "local";

export type ServerKind = "local" | "ssh";
export type ServerStatus = "disconnected" | "connecting" | "connected" | "error";

export interface ServerInfo {
  id: string;
  name: string;
  kind: ServerKind;
  status: ServerStatus;
  ssh?: string;
  defaultPath?: string;
  error?: string;
}

export const LOCAL_SERVER: ServerInfo = {
  id: LOCAL_SERVER_ID,
  name: "Local",
  kind: "local",
  status: "connected",
};

export function isServerDisconnected(server: ServerInfo | undefined): boolean {
  return Boolean(
    server &&
    (server.status === "error" || (server.kind === "ssh" && server.status === "disconnected")),
  );
}

export interface ServersResponse {
  servers: ServerInfo[];
  configError?: string;
}

export interface HealthResponse {
  ok: true;
  bootId: string;
}

export interface RestartResponse {
  ok: true;
  bootId: string;
}

export interface FsEntry {
  name: string;
  path: string;
  kind: EntryKind;
  /** For symlinks, resolved target kind (`undefined` if dangling/broken). */
  targetKind?: "dir" | "file" | "other";
  /** For symlinks, raw target string from readlink. */
  target?: string;
  broken?: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
  isHidden: boolean;
  mime?: string;
}

export interface DirListing {
  path: string;
  name: string;
  parent: string | null;
  entries: FsEntry[];
  error?: string;
}

export interface ColumnsResponse {
  activePath: string;
  selected: FsEntry | null;
  columns: DirListing[];
}

export interface TextPreviewResponse {
  path: string;
  content: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  binary: boolean;
}

export interface SearchResponse {
  dir: string;
  query: string;
  results: FsEntry[];
  capped: boolean;
}

export interface PreparedArchiveResponse {
  id: string;
  filename: string;
  size: number;
}

export type ClientWsMessage = {
  type: "watch";
  dirs: string[];
};

export type ServerWsMessage =
  | { type: "changed"; dir: string; event: string; filename: string | null }
  | { type: "error"; dir: string; message: string }
  | { type: "favoritesChanged" }
  | { type: "searchesChanged" };

export interface SavedSearch {
  id: string;
  name: string;
  kind: "filter" | "ai";
  query: string;
  regex?: boolean;
}

export interface SearchesResponse {
  searches: SavedSearch[];
  aiConfigured: boolean;
  aiModel?: string;
}

export type AiSearchResponse =
  | {
      kind: "filter";
      query: string;
      label?: string;
      filter: SearchFilter;
      search: SearchResponse;
    }
  | {
      kind: "answer";
      answer: string;
      entries: FsEntry[];
    };

export interface IoConfig {
  favorites: string[];
}

export interface PathEntry {
  path: string;
  name: string;
  entry: FsEntry | null;
}

export type FavoriteEntry = PathEntry;

export interface ClipboxItemRef {
  serverId: string;
  path: string;
}

export interface ClipboxEntry extends PathEntry {
  serverId: string;
  missing?: boolean;
}

export type TransferSource = ClipboxItemRef;

export interface TransferRequest {
  mode: "copy" | "move";
  destServerId: string;
  destDir: string;
  sources: TransferSource[];
}

export interface TransferResponse {
  entries: FsEntry[];
  movedSources?: TransferSource[];
}

export interface FavoritesResponse {
  favorites: FavoriteEntry[];
}

export function isDirEntry(entry: Pick<FsEntry, "kind" | "targetKind">): boolean {
  return entry.kind === "dir" || (entry.kind === "symlink" && entry.targetKind === "dir");
}

export function isFileEntry(entry: Pick<FsEntry, "kind" | "targetKind">): boolean {
  return entry.kind === "file" || (entry.kind === "symlink" && entry.targetKind === "file");
}

export function isPathWithinRoot(target: string, root: string): boolean {
  if (root === "/") return target.startsWith("/");
  return target === root || target.startsWith(`${root}/`);
}

export function parentDir(target: string): string {
  return target === "/" ? "/" : posix.dirname(target);
}

export function fileExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

export function apiUrl(path: string, serverId?: string): string {
  if (!serverId || serverId === LOCAL_SERVER_ID) return path;
  const sub = path === "/ws" ? "/ws" : path.startsWith("/api/") ? path.slice(4) : path;
  return `/api/s/${encodeURIComponent(serverId)}${sub}`;
}

export function fileUrl(
  path: string,
  download = false,
  mtimeMs?: number,
  serverId?: string,
): string {
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "1");
  if (mtimeMs !== undefined) params.set("v", String(Math.trunc(mtimeMs)));
  return apiUrl(`/api/file?${params}`, serverId);
}

export function archiveUrl(paths: string | string[], serverId?: string): string {
  const params = new URLSearchParams();
  for (const p of Array.isArray(paths) ? paths : [paths]) params.append("path", p);
  return apiUrl(`/api/archive?${params}`, serverId);
}

export function archiveDownloadUrl(id: string, serverId?: string): string {
  return apiUrl(`/api/archive/download?${new URLSearchParams({ id })}`, serverId);
}

export function filterEntries<T extends { name: string }>(entries: T[], filter: string): T[] {
  const query = filter.trim().toLowerCase();
  return query ? entries.filter((e) => e.name.toLowerCase().includes(query)) : entries;
}

const ENTRY_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareEntries(a: FsEntry, b: FsEntry, sortBy: SortBy, sortDir: SortDir): number {
  const aDir = isDirEntry(a);
  const bDir = isDirEntry(b);
  if (aDir !== bDir) return aDir ? -1 : 1;

  const mult = sortDir === "desc" ? -1 : 1;
  let cmp = 0;
  if (sortBy === "mtime") cmp = a.mtimeMs - b.mtimeMs;
  else if (sortBy === "size") cmp = a.size - b.size;
  if (cmp !== 0) return cmp * mult;

  const nameCmp = ENTRY_COLLATOR.compare(a.name, b.name);
  return sortBy === "name" ? nameCmp * mult : nameCmp;
}

export function sortEntries(
  entries: readonly FsEntry[],
  sortBy: SortBy,
  sortDir: SortDir,
): FsEntry[] {
  return [...entries].sort((a, b) => compareEntries(a, b, sortBy, sortDir));
}
