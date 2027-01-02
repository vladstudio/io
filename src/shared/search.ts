import {
  fileExtension,
  isDirEntry,
  isFileEntry,
  type FsEntry,
  type SortBy,
  type SortDir,
} from "./types";

export const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);
export const SEARCH_IMAGE_EXTS = new Set([
  ...IMAGE_EXTS,
  "heic",
  "heif",
  "tif",
  "tiff",
  "raw",
  "dng",
]);
export const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
export const SEARCH_VIDEO_EXTS = new Set([...VIDEO_EXTS, "mkv", "avi", "wmv", "flv"]);
export const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"]);
export const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"]);
export const SHELL_EXTS = new Set(["sh", "bash", "zsh", "fish"]);
export const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "css",
  "scss",
  "html",
  "md",
  "mdx",
  "py",
  "rs",
  "go",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "rb",
  "php",
  "yaml",
  "yml",
  "toml",
  "sql",
  "xml",
  "vue",
  "svelte",
]);
export const DOC_EXTS = new Set([
  "pdf",
  "md",
  "mdx",
  "txt",
  "rtf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "csv",
  "tsv",
  "odt",
  "ods",
  "odp",
  "pages",
  "numbers",
  "key",
]);

export const SEARCH_FILE_TYPES = [
  "file",
  "dir",
  "symlink",
  "image",
  "video",
  "audio",
  "code",
  "archive",
  "pdf",
  "doc",
] as const;

export type SearchFileType = (typeof SEARCH_FILE_TYPES)[number];

export interface SearchFilter {
  q?: string;
  regex?: boolean;
  subpath?: string;
  type?: SearchFileType;
  ext?: string[];
  newerThan?: string;
  olderThan?: string;
  minSize?: number;
  maxSize?: number;
  content?: string;
  sortBy?: SortBy;
  sortDir?: SortDir;
  hidden?: boolean;
  ignored?: boolean;
}

export function compileSearchRegex(pattern: string): RegExp {
  return new RegExp(pattern, "i");
}

export function validateSearchRegex(pattern: string): string | null {
  try {
    compileSearchRegex(pattern);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cleaned = msg.replace(/^Invalid regular expression:\s*/i, "");
    return `Invalid regular expression: ${cleaned || "Invalid syntax"}`;
  }
}

const TYPE_ALIASES: Record<string, SearchFileType> = {
  file: "file",
  files: "file",
  dir: "dir",
  dirs: "dir",
  folder: "dir",
  folders: "dir",
  directory: "dir",
  directories: "dir",
  symlink: "symlink",
  symlinks: "symlink",
  link: "symlink",
  links: "symlink",
  image: "image",
  images: "image",
  img: "image",
  photo: "image",
  photos: "image",
  pic: "image",
  pics: "image",
  video: "video",
  videos: "video",
  movie: "video",
  movies: "video",
  audio: "audio",
  music: "audio",
  sound: "audio",
  code: "code",
  src: "code",
  archive: "archive",
  archives: "archive",
  zip: "archive",
  zips: "archive",
  pdf: "pdf",
  pdfs: "pdf",
  doc: "doc",
  docs: "doc",
  document: "doc",
  documents: "doc",
};

const TYPE_LABELS: Record<SearchFileType, string> = {
  file: "Files",
  dir: "Folders",
  symlink: "Symlinks",
  image: "Images",
  video: "Videos",
  audio: "Audio",
  code: "Code",
  archive: "Archives",
  pdf: "PDFs",
  doc: "Docs",
};

const DURATION_UNITS_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 7 * 86_400_000,
  wk: 7 * 86_400_000,
  wks: 7 * 86_400_000,
  mo: 30 * 86_400_000,
  y: 365 * 86_400_000,
  yr: 365 * 86_400_000,
};

const SIZE_UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

export function normalizeSearchType(raw: string | null | undefined): SearchFileType | undefined {
  if (!raw) return undefined;
  return TYPE_ALIASES[raw.trim().toLowerCase()];
}

export function normalizeExtensions(
  raw: string | readonly string[] | undefined,
): string[] | undefined {
  if (!raw) return undefined;
  const parts = typeof raw === "string" ? raw.split(",") : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const clean = part.trim().replace(/^\.+/, "").toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function parseDurationCutoffMs(raw: string | undefined, nowMs = Date.now()): number | null {
  const spec = raw?.trim().toLowerCase();
  if (!spec) return null;
  if (spec === "today") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (spec === "yesterday") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime() - 86_400_000;
  }
  const rel = spec.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
  if (rel) {
    const amount = Number(rel[1]);
    const mult = DURATION_UNITS_MS[rel[2]!];
    if (Number.isFinite(amount) && amount > 0 && mult) {
      return nowMs - Math.round(amount * mult);
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(spec)) {
    const parsed = new Date(`${spec}T00:00:00`).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  const parsed = Date.parse(spec);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseByteSize(raw: string | undefined): number | null {
  const spec = raw?.trim().toLowerCase();
  if (!spec) return null;
  const match = spec.match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/);
  if (!match) return null;
  const num = Number(match[1]);
  const mult = SIZE_UNITS[match[2] ?? ""];
  if (!Number.isFinite(num) || num < 0 || mult === undefined) return null;
  return Math.round(num * mult);
}

export function formatByteSizeToken(bytes: number): string {
  if (bytes <= 0) return "0b";
  for (const [unit, factor] of [
    ["tb", 1024 ** 4],
    ["gb", 1024 ** 3],
    ["mb", 1024 ** 2],
    ["kb", 1024],
  ] as const) {
    if (bytes >= factor && bytes % factor === 0) {
      return `${bytes / factor}${unit}`;
    }
    if (bytes >= factor) {
      const val = bytes / factor;
      return `${Number(val.toFixed(1))}${unit}`;
    }
  }
  return `${bytes}b`;
}

export function matchesFileType(
  entry: Pick<FsEntry, "name" | "kind" | "targetKind">,
  type: SearchFileType,
): boolean {
  if (type === "dir") return isDirEntry(entry);
  if (type === "file") return isFileEntry(entry);
  if (type === "symlink") return entry.kind === "symlink";
  if (!isFileEntry(entry)) return false;

  const ext = fileExtension(entry.name);
  if (type === "image") return SEARCH_IMAGE_EXTS.has(ext);
  if (type === "video") return SEARCH_VIDEO_EXTS.has(ext);
  if (type === "audio") return AUDIO_EXTS.has(ext);
  if (type === "archive") return ARCHIVE_EXTS.has(ext);
  if (type === "code") return CODE_EXTS.has(ext) || SHELL_EXTS.has(ext);
  if (type === "pdf") return ext === "pdf";
  if (type === "doc") return DOC_EXTS.has(ext);
  return false;
}

function tokenizeQuery(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
    if (i >= raw.length) break;
    let tok = "";
    let inQuote: string | null = null;
    while (i < raw.length) {
      const ch = raw[i]!;
      if (inQuote) {
        if (ch === inQuote) {
          inQuote = null;
        } else {
          tok += ch;
        }
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      tok += ch;
      i += 1;
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function parseBoolFlag(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  return undefined;
}

function parseSortSpec(raw: string): { sortBy?: SortBy; sortDir?: SortDir } | null {
  let val = raw.trim().toLowerCase();
  if (!val) return null;
  let sortDir: SortDir | undefined;
  if (val.startsWith("-")) {
    sortDir = "desc";
    val = val.slice(1);
  } else if (val.endsWith("-desc") || val.endsWith(":desc")) {
    sortDir = "desc";
    val = val.slice(0, -5);
  } else if (val.endsWith("-asc") || val.endsWith(":asc")) {
    sortDir = "asc";
    val = val.slice(0, -4);
  }
  const sortBy: SortBy | undefined =
    val === "mtime" || val === "date" || val === "modified" || val === "newest"
      ? "mtime"
      : val === "size" || val === "largest"
        ? "size"
        : val === "name"
          ? "name"
          : undefined;
  if (!sortBy) return null;
  return {
    sortBy,
    sortDir: sortDir ?? (sortBy === "name" ? "asc" : "desc"),
  };
}

export function parseSearchQuery(raw: string): SearchFilter {
  const tokens = tokenizeQuery(raw);
  const filter: SearchFilter = {};
  const textTerms: string[] = [];

  for (const tok of tokens) {
    const sizeMatch = tok.match(/^(?:size)?([<>]=?)(.+)$/i);
    if (sizeMatch) {
      const parsed = parseByteSize(sizeMatch[2]);
      if (parsed !== null) {
        if (sizeMatch[1]!.startsWith(">")) filter.minSize = parsed;
        else filter.maxSize = parsed;
        continue;
      }
    }

    const colon = tok.indexOf(":");
    if (colon > 0) {
      const key = tok.slice(0, colon).toLowerCase();
      const val = tok.slice(colon + 1);
      if (val) {
        if (key === "type" || key === "kind" || key === "is") {
          const t = normalizeSearchType(val);
          if (t) {
            filter.type = t;
            continue;
          }
        } else if (key === "ext") {
          const exts = normalizeExtensions(val);
          if (exts) {
            filter.ext = exts;
            continue;
          }
        } else if (key === "newer" || key === "after" || key === "since") {
          if (parseDurationCutoffMs(val) !== null) {
            filter.newerThan = val.toLowerCase();
            continue;
          }
        } else if (key === "older" || key === "before") {
          if (parseDurationCutoffMs(val) !== null) {
            filter.olderThan = val.toLowerCase();
            continue;
          }
        } else if (key === "min" || key === "minsize") {
          const bytes = parseByteSize(val);
          if (bytes !== null) {
            filter.minSize = bytes;
            continue;
          }
        } else if (key === "max" || key === "maxsize") {
          const bytes = parseByteSize(val);
          if (bytes !== null) {
            filter.maxSize = bytes;
            continue;
          }
        } else if (key === "path" || key === "folder" || key === "under") {
          const clean = val.replace(/^\/+|\/+$/g, "");
          if (clean && !clean.includes("\0")) {
            filter.subpath = clean;
            continue;
          }
        } else if (key === "content" || key === "in" || key === "text") {
          filter.content = val;
          continue;
        } else if (key === "sort") {
          const parsedSort = parseSortSpec(val);
          if (parsedSort) {
            if (parsedSort.sortBy) filter.sortBy = parsedSort.sortBy;
            if (parsedSort.sortDir) filter.sortDir = parsedSort.sortDir;
            continue;
          }
        } else if (key === "dir") {
          if (val === "asc" || val === "desc") {
            filter.sortDir = val;
            continue;
          }
        } else if (key === "hidden") {
          const b = parseBoolFlag(val);
          if (b !== undefined) {
            filter.hidden = b;
            continue;
          }
        } else if (key === "ignored") {
          const b = parseBoolFlag(val);
          if (b !== undefined) {
            filter.ignored = b;
            continue;
          }
        }
      }
    }

    textTerms.push(tok);
  }

  if (textTerms.length > 0) {
    filter.q = textTerms.join(" ");
  }
  return filter;
}

function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, "")}"` : value;
}

export function formatSearchQuery(filter: SearchFilter): string {
  const parts: string[] = [];
  if (filter.subpath) parts.push(`path:${quoteIfNeeded(filter.subpath)}`);
  if (filter.type) parts.push(`type:${filter.type}`);
  if (filter.ext?.length) parts.push(`ext:${filter.ext.join(",")}`);
  if (filter.newerThan) parts.push(`newer:${filter.newerThan}`);
  if (filter.olderThan) parts.push(`older:${filter.olderThan}`);
  if (filter.minSize !== undefined) parts.push(`>${formatByteSizeToken(filter.minSize)}`);
  if (filter.maxSize !== undefined) parts.push(`<${formatByteSizeToken(filter.maxSize)}`);
  if (filter.content) parts.push(`content:${quoteIfNeeded(filter.content)}`);
  if (filter.sortBy && (filter.sortBy !== "name" || filter.sortDir === "desc")) {
    const dir = filter.sortDir ?? (filter.sortBy === "name" ? "asc" : "desc");
    parts.push(`sort:${filter.sortBy}-${dir}`);
  } else if (filter.sortDir === "desc") {
    parts.push("sort:name-desc");
  }
  if (filter.hidden !== undefined) parts.push(`hidden:${filter.hidden ? "1" : "0"}`);
  if (filter.ignored !== undefined) parts.push(`ignored:${filter.ignored ? "1" : "0"}`);
  if (filter.q) parts.push(filter.q);
  return parts.join(" ");
}

export function hasStructuredSearchFilters(filter: SearchFilter): boolean {
  return Boolean(
    filter.subpath ||
    filter.type ||
    filter.ext?.length ||
    filter.newerThan ||
    filter.olderThan ||
    filter.minSize !== undefined ||
    filter.maxSize !== undefined ||
    filter.content ||
    (filter.sortBy && filter.sortBy !== "name") ||
    filter.sortDir === "desc" ||
    filter.hidden !== undefined ||
    filter.ignored !== undefined,
  );
}

export function hasSearchCriteria(filter: SearchFilter): boolean {
  return Boolean(filter.q?.trim()) || hasStructuredSearchFilters(filter);
}

export function describeSearchFilter(filter: SearchFilter): string | null {
  if (!hasStructuredSearchFilters(filter)) return null;
  const parts: string[] = [];
  if (filter.subpath) parts.push(`In ${filter.subpath}`);
  if (filter.type) parts.push(TYPE_LABELS[filter.type]);
  if (filter.ext?.length) parts.push(filter.ext.map((e) => `.${e}`).join(", "));
  if (filter.newerThan) parts.push(`Newer than ${filter.newerThan}`);
  if (filter.olderThan) parts.push(`Older than ${filter.olderThan}`);
  if (filter.minSize !== undefined)
    parts.push(`≥ ${formatByteSizeToken(filter.minSize).toUpperCase()}`);
  if (filter.maxSize !== undefined)
    parts.push(`≤ ${formatByteSizeToken(filter.maxSize).toUpperCase()}`);
  if (filter.content) parts.push(`Contains "${filter.content}"`);
  if (filter.sortBy === "mtime") {
    parts.push(filter.sortDir === "asc" ? "Oldest first" : "Newest first");
  } else if (filter.sortBy === "size") {
    parts.push(filter.sortDir === "asc" ? "Smallest first" : "Largest first");
  } else if (filter.sortDir === "desc") {
    parts.push("Z → A");
  }
  if (filter.hidden === true) parts.push("+Dotfiles");
  else if (filter.hidden === false) parts.push("No dotfiles");
  if (filter.ignored === true) parts.push("+Ignored");
  if (filter.q) parts.push(`"${filter.q}"`);
  return parts.join(" · ");
}

export function searchFilterToParams(
  filter: SearchFilter,
  defaults: { showHidden?: boolean; includeIgnored?: boolean } = {},
): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.q) params.set("q", filter.q);
  if (filter.regex) params.set("regex", "1");
  if (filter.subpath) params.set("subpath", filter.subpath);
  if (filter.type) params.set("type", filter.type);
  if (filter.ext?.length) params.set("ext", filter.ext.join(","));
  if (filter.newerThan) params.set("newer", filter.newerThan);
  if (filter.olderThan) params.set("older", filter.olderThan);
  if (filter.minSize !== undefined) params.set("minSize", String(filter.minSize));
  if (filter.maxSize !== undefined) params.set("maxSize", String(filter.maxSize));
  if (filter.content) params.set("content", filter.content);
  if (filter.sortBy) params.set("sort", filter.sortBy);
  if (filter.sortDir) params.set("dir", filter.sortDir);
  const hidden = filter.hidden ?? defaults.showHidden ?? true;
  const ignored = filter.ignored ?? defaults.includeIgnored ?? false;
  params.set("hidden", hidden ? "1" : "0");
  params.set("ignored", ignored ? "1" : "0");
  return params;
}

export interface SearchEntryGroup {
  subPath: string;
  entries: FsEntry[];
}

export function relativeSearchSubpath(baseDir: string, entryPath: string): string {
  const idx = entryPath.lastIndexOf("/");
  const parent = idx <= 0 ? "/" : entryPath.slice(0, idx);
  if (parent === baseDir) return "";
  if (baseDir === "/") return parent.slice(1);
  return parent.startsWith(`${baseDir}/`) ? parent.slice(baseDir.length + 1) : parent;
}

export function groupSearchEntriesByParent(
  rootPath: string,
  entries: readonly FsEntry[],
): SearchEntryGroup[] {
  const groups: SearchEntryGroup[] = [];
  const byParent = new Map<string, FsEntry[]>();
  for (const entry of entries) {
    const subPath = relativeSearchSubpath(rootPath, entry.path);
    let bucket = byParent.get(subPath);
    if (!bucket) {
      bucket = [];
      byParent.set(subPath, bucket);
      groups.push({ subPath, entries: bucket });
    }
    bucket.push(entry);
  }
  return groups;
}
