import { posix } from "node:path";
import {
  SEARCH_FILE_TYPES,
  formatSearchQuery,
  hasSearchCriteria,
  normalizeExtensions,
  normalizeSearchType,
  parseByteSize,
  searchFilterToParams,
} from "../shared/search";
import {
  LOCAL_SERVER_ID,
  isPathWithinRoot,
  type AiSearchResponse,
  type DirListing,
  type FsEntry,
  type SearchFilter,
  type SearchResponse,
  type TextPreviewResponse,
} from "../shared/types";
import type { IoConfigStore, LlmConfig } from "./config";
import {
  PathError,
  normalizePath,
  readDirListing,
  readTextPreview,
  searchEntries,
  statEntry,
  throwIfAborted,
} from "./fs";
import type { RemoteServerManager } from "./remotes";

const MAX_TOOL_STEPS = 8;
const MAX_DIR_ENTRIES_FOR_AI = 120;
const MAX_SEARCH_ENTRIES_FOR_AI = 40;
const MAX_READ_LINES = 200;
const MAX_READ_CHARS = 12_000;
const MAX_REFERENCED_ENTRIES = 30;
const AI_REQUEST_TIMEOUT_MS = 45_000;

export type AiFetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface AiTarget {
  rootDir: string;
  ls(path: string, hidden: boolean): Promise<DirListing>;
  search(
    dir: string,
    filter: SearchFilter,
    hidden: boolean,
    ignored: boolean,
  ): Promise<SearchResponse>;
  readText(path: string): Promise<TextPreviewResponse>;
  stat(path: string): Promise<FsEntry>;
}

function normalizeTargetPath(serverId: string, rawPath: string): string {
  if (serverId === LOCAL_SERVER_ID) return normalizePath(rawPath);
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\0")) {
    throw new PathError(400, "Expected absolute path");
  }
  return posix.resolve("/", trimmed);
}

function resolveScopedPath(serverId: string, rootDir: string, rawPath?: string): string {
  if (!rawPath || !rawPath.trim()) return rootDir;
  const trimmed = rawPath.trim();
  const candidate = trimmed.startsWith("/") ? trimmed : posix.join(rootDir, trimmed);
  const resolved = normalizeTargetPath(serverId, candidate);
  if (!isPathWithinRoot(resolved, rootDir)) {
    throw new PathError(400, `Path is outside search root: ${resolved}`);
  }
  return resolved;
}

function createAiTarget(
  serverId: string,
  rootDir: string,
  remotes: RemoteServerManager,
  configPath: string,
  signal?: AbortSignal,
): AiTarget {
  if (serverId === LOCAL_SERVER_ID) {
    return {
      rootDir,
      ls: (path, showHidden) => readDirListing(path, { showHidden }),
      search: (dir, filter, showHidden, includeIgnored) =>
        searchEntries(dir, filter, { showHidden, includeIgnored, signal }),
      readText: async (path) => {
        if (path === configPath) {
          throw new PathError(403, "Reading io config file is disabled for AI");
        }
        return readTextPreview(path);
      },
      stat: (path) => statEntry(path),
    };
  }

  const fetchRemoteJson = async <T>(apiPath: string, params: URLSearchParams): Promise<T> => {
    const res = await remotes.fetchUpstream(serverId, apiPath, `?${params}`, {}, signal);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new PathError(res.status, body?.error || `Remote request failed (${res.status})`);
    }
    return (await res.json()) as T;
  };

  return {
    rootDir,
    ls: (path, hidden) =>
      fetchRemoteJson<DirListing>(
        "/api/ls",
        new URLSearchParams({ path, hidden: hidden ? "1" : "0", sort: "name", dir: "asc" }),
      ),
    search: (dir, filter, showHidden, includeIgnored) => {
      const params = searchFilterToParams(filter, { showHidden, includeIgnored });
      params.set("path", dir);
      return fetchRemoteJson<SearchResponse>("/api/search", params);
    },
    readText: (path) =>
      fetchRemoteJson<TextPreviewResponse>("/api/text", new URLSearchParams({ path })),
    stat: (path) => fetchRemoteJson<FsEntry>("/api/stat", new URLSearchParams({ path })),
  };
}

function parseFilterArgs(args: Record<string, unknown>): { filter: SearchFilter; label?: string } {
  const filter: SearchFilter = {};
  if (typeof args.q === "string" && args.q.trim()) filter.q = args.q.trim();
  if (typeof args.subpath === "string") {
    const clean = args.subpath.trim().replace(/^\/+|\/+$/g, "");
    if (clean && !clean.includes("\0")) filter.subpath = clean;
  }
  if (typeof args.type === "string") {
    const t = normalizeSearchType(args.type);
    if (t) filter.type = t;
  }
  if (Array.isArray(args.ext)) {
    const exts = normalizeExtensions(args.ext.filter((x): x is string => typeof x === "string"));
    if (exts) filter.ext = exts;
  } else if (typeof args.ext === "string") {
    const exts = normalizeExtensions(args.ext);
    if (exts) filter.ext = exts;
  }
  if (typeof args.newerThan === "string" && args.newerThan.trim()) {
    filter.newerThan = args.newerThan.trim().toLowerCase();
  }
  if (typeof args.olderThan === "string" && args.olderThan.trim()) {
    filter.olderThan = args.olderThan.trim().toLowerCase();
  }
  const parseSize = (val: unknown): number | undefined => {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.round(val);
    if (typeof val === "string") return parseByteSize(val) ?? undefined;
    return undefined;
  };
  const minSize = parseSize(args.minSize);
  const maxSize = parseSize(args.maxSize);
  if (minSize !== undefined) filter.minSize = minSize;
  if (maxSize !== undefined) filter.maxSize = maxSize;
  if (typeof args.content === "string" && args.content.trim()) filter.content = args.content.trim();
  if (args.sortBy === "name" || args.sortBy === "mtime" || args.sortBy === "size") {
    filter.sortBy = args.sortBy;
    filter.sortDir =
      args.sortDir === "asc" || args.sortDir === "desc"
        ? args.sortDir
        : args.sortBy === "name"
          ? "asc"
          : "desc";
  } else if (args.sortDir === "asc" || args.sortDir === "desc") {
    filter.sortDir = args.sortDir;
  }
  if (typeof args.hidden === "boolean") filter.hidden = args.hidden;
  if (typeof args.ignored === "boolean") filter.ignored = args.ignored;

  const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined;
  return { filter, label };
}

function summarizeEntryForAi(entry: FsEntry) {
  return {
    path: entry.path,
    name: entry.name,
    kind: entry.kind,
    ...(entry.targetKind && { targetKind: entry.targetKind }),
    size: entry.size,
    mtimeIso: entry.mtimeMs > 0 ? new Date(entry.mtimeMs).toISOString() : undefined,
  };
}

const FILTER_PROPERTIES = {
  q: {
    type: "string",
    description:
      "Optional filename substring, relative subpath (e.g. 'components'), or glob (e.g. '*.tsx')",
  },
  subpath: {
    type: "string",
    description:
      "Optional relative subfolder inside search root (e.g. 'src/client/components'). Verify nested paths via list_dir before guessing.",
  },
  type: {
    type: "string",
    enum: [...SEARCH_FILE_TYPES],
    description: "Optional file kind or category",
  },
  ext: {
    type: "array",
    items: { type: "string" },
    description: "Optional lowercase extensions without dot (e.g. ['ts', 'tsx'])",
  },
  newerThan: {
    type: "string",
    description: "Relative duration ('today', '24h', '7d', '2w', '1mo', '1y') or YYYY-MM-DD",
  },
  olderThan: {
    type: "string",
    description: "Relative duration ('7d', '30d', '1y') or YYYY-MM-DD",
  },
  minSize: { type: "string", description: "Minimum size like '1mb', '100kb', '1gb'" },
  maxSize: { type: "string", description: "Maximum size like '500kb', '10mb'" },
  content: { type: "string", description: "Optional case-insensitive text substring inside files" },
  sortBy: { type: "string", enum: ["name", "mtime", "size"] },
  sortDir: { type: "string", enum: ["asc", "desc"] },
  hidden: { type: "boolean", description: "Include dotfiles (omit to use user default)" },
  ignored: { type: "boolean", description: "Include node_modules/.git/dist/target" },
};

const TOOLS = [
  {
    type: "function",
    function: {
      name: "apply_file_filter",
      description:
        "Use immediately when the user wants to find or filter files/folders by metadata (type, extension, date, size, filename, text content, sort). Do not use for open-ended questions that require reading/explaining files.",
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "Short label for this search (3-6 words)" },
          ...FILTER_PROPERTIES,
        },
        required: ["label"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List entries in a folder inside the search root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Folder path (defaults to search root)" },
          hidden: { type: "boolean", description: "Include dotfiles" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search files/folders inside the search root by name, type, age, size, or text content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Folder path to search within (defaults to root)" },
          ...FILTER_PROPERTIES,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a bounded text slice of a file inside the search root.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or relative file path inside search root",
          },
          startLine: { type: "integer", description: "1-indexed start line (default 1)" },
          maxLines: { type: "integer", description: "Max lines to return (default 120, max 200)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "present_answer",
      description:
        "Return the final Markdown answer and relevant file/folder paths to show to the user.",
      parameters: {
        type: "object",
        properties: {
          answer: { type: "string", description: "Concise Markdown answer" },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Relevant file or folder paths referenced in the answer",
          },
        },
        required: ["answer"],
      },
    },
  },
];

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

async function callChatCompletion(
  llm: LlmConfig,
  messages: ChatMessage[],
  fetchFn: AiFetchFn,
  signal?: AbortSignal,
): Promise<{ content: string | null; toolCalls: ChatToolCall[] }> {
  const endpoint = llm.url.endsWith("/chat/completions") ? llm.url : `${llm.url}/chat/completions`;
  const timeout = AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llm.apiKey}`,
    },
    body: JSON.stringify({
      model: llm.model,
      messages,
      tools: TOOLS,
      tool_choice: "auto",
      temperature: 0.1,
    }),
    signal: combined,
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string } | string;
      message?: string;
    } | null;
    const msg =
      (typeof errBody?.error === "object" ? errBody.error?.message : errBody?.error) ||
      errBody?.message ||
      `LLM request failed (${res.status})`;
    throw new PathError(502, msg);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null; tool_calls?: ChatToolCall[] } }>;
  };
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new PathError(502, "Empty response from LLM");
  return {
    content: typeof msg.content === "string" ? msg.content : null,
    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
  };
}

function sliceLines(text: string, startLineRaw?: number, maxLinesRaw?: number) {
  const lines = text.split(/\r?\n/);
  const startLine = Math.max(1, Math.trunc(startLineRaw ?? 1));
  const maxLines = Math.min(MAX_READ_LINES, Math.max(1, Math.trunc(maxLinesRaw ?? 120)));
  const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);
  let content = slice.join("\n");
  let truncated = startLine - 1 + maxLines < lines.length;
  if (content.length > MAX_READ_CHARS) {
    content = content.slice(0, MAX_READ_CHARS);
    truncated = true;
  }
  return {
    startLine,
    endLine: startLine + slice.length - 1,
    totalLines: lines.length,
    truncated,
    content,
  };
}

export async function runAiSearch(
  params: {
    serverId: string;
    dir: string;
    prompt: string;
    showHidden?: boolean;
    includeIgnored?: boolean;
  },
  deps: {
    config: IoConfigStore;
    remotes: RemoteServerManager;
    fetchFn?: AiFetchFn;
    signal?: AbortSignal;
  },
): Promise<AiSearchResponse> {
  throwIfAborted(deps.signal);
  const prompt = params.prompt.trim();
  if (!prompt) throw new PathError(400, "Prompt is required");

  const llm = await deps.config.getLlmConfig();
  if (!llm) throw new PathError(400, "LLM is not configured in ~/.io/config.json");

  const serverId = params.serverId.trim() || LOCAL_SERVER_ID;
  const rootDir = normalizeTargetPath(serverId, params.dir);
  const target = createAiTarget(serverId, rootDir, deps.remotes, deps.config.path, deps.signal);

  const defaultHidden = params.showHidden ?? true;
  const defaultIgnored = params.includeIgnored ?? false;
  const fetchFn: AiFetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  const seenEntries = new Map<string, FsEntry>();

  // Validate search root exists and capture top-level structure for prompt grounding
  const rootListing = await target.ls(rootDir, defaultHidden);
  if (rootListing.error) throw new PathError(400, rootListing.error);
  const topLevelSummary = rootListing.entries
    .slice(0, 40)
    .map((e) => (e.kind === "dir" ? `${e.name}/` : e.name))
    .join(", ");

  const recordEntries = (entries: readonly FsEntry[]) => {
    for (const entry of entries) seenEntries.set(entry.path, entry);
  };

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        "You are a fast, concise filesystem assistant inside the 'io' file manager.",
        `Search root: ${rootDir} (server: ${serverId}). Current UTC time: ${new Date().toISOString()}.`,
        `Top-level items in root: ${topLevelSummary || "(empty)"}`,
        `Defaults: showHidden=${defaultHidden}, includeIgnored=${defaultIgnored}.`,
        "1) If the user wants to find or filter files/folders (e.g. 'all images newer than 7 days', 'videos > 50MB', 'ts files in components'), use `apply_file_filter`. When narrowing to a nested subfolder whose exact path isn't listed above, inspect first with `list_dir` so `subpath` is exact.",
        "2) If the user asks a question about the contents or structure of files/folders (e.g. 'where is X configured?', 'summarize recent logs', 'which project uses Y?'), inspect using `list_dir`, `search_files`, and `read_file`, then finish by calling `present_answer` (or replying concisely in Markdown).",
        "Never invent file paths or contents you did not observe from tools.",
      ].join("\n"),
    },
    { role: "user", content: prompt },
  ];

  const resolveEntries = async (paths: readonly string[]): Promise<FsEntry[]> => {
    const out: FsEntry[] = [];
    const seen = new Set<string>();
    for (const raw of paths) {
      if (out.length >= MAX_REFERENCED_ENTRIES) break;
      let abs: string;
      try {
        abs = resolveScopedPath(serverId, rootDir, raw);
      } catch {
        continue;
      }
      if (seen.has(abs)) continue;
      seen.add(abs);
      const cached = seenEntries.get(abs);
      if (cached) {
        out.push(cached);
        continue;
      }
      const statted = await target.stat(abs).catch(() => null);
      if (statted) {
        seenEntries.set(statted.path, statted);
        out.push(statted);
      }
    }
    return out;
  };

  const answerFromText = async (text: string): Promise<AiSearchResponse> => {
    const mentioned = [...seenEntries.keys()].filter((p) => lastAssistantText.includes(p));
    return {
      kind: "answer",
      answer: text,
      entries: await resolveEntries(mentioned),
    };
  };

  let lastAssistantText = "";

  for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
    throwIfAborted(deps.signal);
    const reply = await callChatCompletion(llm, messages, fetchFn, deps.signal);
    if (reply.content) lastAssistantText = reply.content;

    if (reply.toolCalls.length === 0) {
      return answerFromText(lastAssistantText.trim() || "No response.");
    }

    messages.push({
      role: "assistant",
      content: reply.content,
      tool_calls: reply.toolCalls,
    });

    for (const call of reply.toolCalls) {
      throwIfAborted(deps.signal);
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.function.arguments || "{}") as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = {};
      }

      if (call.function.name === "apply_file_filter") {
        const { filter, label } = parseFilterArgs(args);
        if (hasSearchCriteria(filter)) {
          const search = await target.search(
            rootDir,
            filter,
            filter.hidden ?? defaultHidden,
            filter.ignored ?? defaultIgnored,
          );
          const query = formatSearchQuery(filter);
          return {
            kind: "filter",
            query: query || prompt,
            ...(label && { label }),
            filter,
            search,
          };
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({
            error:
              "At least one filter criterion (q, subpath, type, ext, newerThan, olderThan, minSize, maxSize, content, or sortBy) is required.",
          }),
        });
        continue;
      }

      if (call.function.name === "present_answer") {
        const answer =
          typeof args.answer === "string" && args.answer.trim()
            ? args.answer.trim()
            : lastAssistantText.trim() || "Done.";
        const rawPaths = Array.isArray(args.paths)
          ? args.paths.filter((p): p is string => typeof p === "string")
          : [];
        return {
          kind: "answer",
          answer,
          entries: await resolveEntries(rawPaths),
        };
      }

      let toolOutput: unknown;
      try {
        if (call.function.name === "list_dir") {
          const dir = resolveScopedPath(
            serverId,
            rootDir,
            typeof args.path === "string" ? args.path : undefined,
          );
          const hidden = typeof args.hidden === "boolean" ? args.hidden : defaultHidden;
          const listing = await target.ls(dir, hidden);
          if (listing.error) {
            toolOutput = { error: listing.error };
          } else {
            const slice = listing.entries.slice(0, MAX_DIR_ENTRIES_FOR_AI);
            recordEntries(slice);
            toolOutput = {
              path: listing.path,
              totalEntries: listing.entries.length,
              truncated: listing.entries.length > slice.length,
              entries: slice.map(summarizeEntryForAi),
            };
          }
        } else if (call.function.name === "search_files") {
          const dir = resolveScopedPath(
            serverId,
            rootDir,
            typeof args.path === "string" ? args.path : undefined,
          );
          const { filter } = parseFilterArgs(args);
          const searchRes = await target.search(
            dir,
            filter,
            filter.hidden ?? defaultHidden,
            filter.ignored ?? defaultIgnored,
          );
          const slice = searchRes.results.slice(0, MAX_SEARCH_ENTRIES_FOR_AI);
          recordEntries(slice);
          toolOutput = {
            dir: searchRes.dir,
            capped: searchRes.capped || searchRes.results.length > slice.length,
            results: slice.map(summarizeEntryForAi),
          };
        } else if (call.function.name === "read_file") {
          const rawPath = typeof args.path === "string" ? args.path : "";
          const filePath = resolveScopedPath(serverId, rootDir, rawPath);
          const preview = await target.readText(filePath);
          if (preview.binary) {
            toolOutput = { path: preview.path, binary: true, size: preview.size };
          } else {
            const st = await target.stat(filePath).catch(() => null);
            if (st) seenEntries.set(st.path, st);
            toolOutput = {
              path: preview.path,
              size: preview.size,
              fileTruncated: preview.truncated,
              ...sliceLines(
                preview.content,
                typeof args.startLine === "number" ? args.startLine : undefined,
                typeof args.maxLines === "number" ? args.maxLines : undefined,
              ),
            };
          }
        } else {
          toolOutput = { error: `Unknown tool: ${call.function.name}` };
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        if (err instanceof PathError && err.status === 499) throw err;
        toolOutput = { error: err instanceof Error ? err.message : "Tool execution failed" };
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(toolOutput),
      });
    }
  }

  return answerFromText(
    lastAssistantText.trim() ||
      "Reached the step limit before completing the answer. Try narrowing your folder or question.",
  );
}
