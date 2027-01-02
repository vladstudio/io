import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IoConfigStore } from "../src/server/config";
import { searchEntries } from "../src/server/fs";
import { createIoServer } from "../src/server/index";
import {
  describeSearchFilter,
  formatSearchQuery,
  groupSearchEntriesByParent,
  parseByteSize,
  parseDurationCutoffMs,
  parseSearchQuery,
  relativeSearchSubpath,
  searchFilterToParams,
  validateSearchRegex,
} from "../src/shared/search";
import type {
  AiSearchResponse,
  FsEntry,
  SearchesResponse,
  SearchResponse,
  ServerWsMessage,
} from "../src/shared/types";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function makeTempDir(prefix = "io-search-suite-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("search query parsing & formatting", () => {
  test("parses structured filter tokens alongside literal text and preserves unknown colons", () => {
    const parsed = parseSearchQuery(
      'type:images ext:.ts,tsx newer:7d older:1d >5mb <50mb content:"hello world" sort:-mtime hidden:0 ignored:1 app foo:bar',
    );
    expect(parsed).toEqual({
      type: "image",
      ext: ["ts", "tsx"],
      newerThan: "7d",
      olderThan: "1d",
      minSize: 5 * 1024 * 1024,
      maxSize: 50 * 1024 * 1024,
      content: "hello world",
      sortBy: "mtime",
      sortDir: "desc",
      hidden: false,
      ignored: true,
      q: "app foo:bar",
    });

    const formatted = formatSearchQuery(parsed);
    expect(parseSearchQuery(formatted)).toEqual(parsed);
    expect(describeSearchFilter(parsed)).toContain("Images");
    expect(describeSearchFilter(parsed)).toContain("Newer than 7d");
    expect(describeSearchFilter(parsed)).toContain("Newest first");
    expect(describeSearchFilter({ q: "*.tsx" })).toBeNull();
  });

  test("parses relative durations, dates, and byte sizes", () => {
    const now = new Date("2027-01-10T15:30:00Z").getTime();
    expect(parseDurationCutoffMs("7d", now)).toBe(now - 7 * 86_400_000);
    expect(parseDurationCutoffMs("24h", now)).toBe(now - 24 * 3_600_000);
    expect(parseDurationCutoffMs("2w", now)).toBe(now - 14 * 86_400_000);
    expect(parseDurationCutoffMs("2027-01-01", now)).not.toBeNull();
    expect(parseDurationCutoffMs("bogus", now)).toBeNull();

    expect(parseByteSize("512")).toBe(512);
    expect(parseByteSize("10kb")).toBe(10 * 1024);
    expect(parseByteSize("2.5mb")).toBe(Math.round(2.5 * 1024 * 1024));
    expect(parseByteSize("1gb")).toBe(1024 ** 3);
    expect(parseByteSize("invalid")).toBeNull();

    expect(validateSearchRegex("^recent\\.png$")).toBeNull();
    expect(validateSearchRegex("[unterminated")).toContain("Invalid regular expression:");

    expect(searchFilterToParams({ q: "^recent", regex: true }).toString()).toBe(
      "q=%5Erecent&regex=1&hidden=1&ignored=0",
    );
    expect(searchFilterToParams({ q: "recent" }).toString()).toBe("q=recent&hidden=1&ignored=0");
  });

  test("groups search entries by relative parent path while preserving first-seen group order", () => {
    const entry = (path: string, kind: FsEntry["kind"] = "dir"): FsEntry => ({
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      kind,
      size: 0,
      mtimeMs: 0,
      mode: 0o755,
      isHidden: false,
    });
    expect(relativeSearchSubpath("/Users/vlad", "/Users/vlad/Code/io")).toBe("Code");
    expect(relativeSearchSubpath("/Users/vlad", "/Users/vlad/notes.txt")).toBe("");
    expect(relativeSearchSubpath("/", "/Users/vlad")).toBe("Users");

    const grouped = groupSearchEntriesByParent("/Users/vlad", [
      entry("/Users/vlad/Code/Apps"),
      entry("/Users/vlad/.local/bin/io", "file"),
      entry("/Users/vlad/Code/io"),
      entry("/Users/vlad/notes.txt", "file"),
    ]);
    expect(grouped.map((g) => [g.subPath, g.entries.map((e) => e.name)])).toEqual([
      ["Code", ["Apps", "io"]],
      [".local/bin", ["io"]],
      ["", ["notes.txt"]],
    ]);
  });
});

describe("searchEntries filters, sorting, and /api/search", () => {
  test("filters by type, extension, mtime, size, content, and sort order", async () => {
    const dir = await makeTempDir();
    const sub = join(dir, "photos");
    await mkdir(sub);

    const nowMs = new Date("2027-01-10T12:00:00Z").getTime();
    const recentImg = join(sub, "recent.png");
    const oldImg = join(sub, "old.jpg");
    const largeCode = join(dir, "big.ts");
    const smallDoc = join(dir, "notes.md");
    const binFile = join(dir, "blob.bin");

    await writeFile(recentImg, new Uint8Array(100));
    await writeFile(oldImg, new Uint8Array(200));
    await writeFile(largeCode, "export const PORT = 10101;\n" + "x".repeat(4096));
    await writeFile(smallDoc, "Meeting notes about images");
    await writeFile(binFile, new Uint8Array([0x00, 0x01, 0x50, 0x4f, 0x52, 0x54]));

    await utimes(recentImg, new Date(nowMs - 2 * 86_400_000), new Date(nowMs - 2 * 86_400_000));
    await utimes(oldImg, new Date(nowMs - 30 * 86_400_000), new Date(nowMs - 30 * 86_400_000));
    await utimes(largeCode, new Date(nowMs - 1 * 86_400_000), new Date(nowMs - 1 * 86_400_000));

    // Images newer than 7 days
    const recentImages = await searchEntries(dir, { type: "image", newerThan: "7d" }, { nowMs });
    expect(recentImages.results.map((r) => r.name)).toEqual(["recent.png"]);

    // All images sorted newest first
    const allImagesNewest = await searchEntries(
      dir,
      { type: "image", sortBy: "mtime", sortDir: "desc" },
      { nowMs },
    );
    expect(allImagesNewest.results.map((r) => r.name)).toEqual(["recent.png", "old.jpg"]);

    // Min size excludes small files & folders
    const largeFiles = await searchEntries(dir, { minSize: 2048 });
    expect(largeFiles.results.map((r) => r.name)).toEqual(["big.ts"]);

    // Content search matches text files and skips binaries
    const portMatches = await searchEntries(dir, { content: "port" });
    expect(portMatches.results.map((r) => r.name)).toEqual(["big.ts"]);

    // Subpath & slash-separated q scope cleanly
    const subOnly = await searchEntries(dir, { subpath: "photos", type: "image" });
    expect(subOnly.results.map((r) => r.name)).toEqual(["old.jpg", "recent.png"]);
    const relPathMatch = await searchEntries(dir, { q: "photos/recent" });
    expect(relPathMatch.results.map((r) => r.name)).toEqual(["recent.png"]);

    // HTTP /api/search rejects invalid duration/size params cleanly
    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: join(dir, "config.json"),
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    const badNewer = await fetch(`${base}/api/search?path=${encodeURIComponent(dir)}&newer=bad`);
    expect(badNewer.status).toBe(400);

    const badSize = await fetch(`${base}/api/search?path=${encodeURIComponent(dir)}&minSize=nope`);
    expect(badSize.status).toBe(400);

    const okApi = (await (
      await fetch(`${base}/api/search?path=${encodeURIComponent(dir)}&ext=ts,md&sort=size&dir=desc`)
    ).json()) as SearchResponse;
    expect(okApi.results.map((r) => r.name)).toEqual(["big.ts", "notes.md"]);

    // Regex search supports filename, relative path, structured filters, and content matching
    const regexEmpty = await searchEntries(dir, { regex: true });
    expect(regexEmpty.results).toEqual([]);

    const regexFiles = await searchEntries(dir, {
      q: "^(recent|big)\\.(png|ts)$",
      regex: true,
    });
    expect(regexFiles.results.map((r) => r.name)).toEqual(["big.ts", "recent.png"]);

    const regexRel = await searchEntries(dir, {
      q: "^photos/[a-z]+\\.(png|jpg)$",
      regex: true,
      sortBy: "name",
      sortDir: "asc",
    });
    expect(regexRel.results.map((r) => r.name)).toEqual(["old.jpg", "recent.png"]);

    const regexContent = await searchEntries(dir, {
      content: "port\\s*=\\s*\\d+",
      regex: true,
    });
    expect(regexContent.results.map((r) => r.name)).toEqual(["big.ts"]);

    const okRegexApi = (await (
      await fetch(
        `${base}/api/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent("^big\\.[a-z]{2}$")}&regex=1`,
      )
    ).json()) as SearchResponse;
    expect(okRegexApi.results.map((r) => r.name)).toEqual(["big.ts"]);

    const badRegexApi = await fetch(
      `${base}/api/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent("[unterminated")}&regex=1`,
    );
    expect(badRegexApi.status).toBe(400);

    // Symlink subpath that escapes search root is rejected
    const outsideDir = await makeTempDir("io-search-outside-");
    await writeFile(join(outsideDir, "secret.txt"), "top secret");
    await symlink(outsideDir, join(dir, "escape-link"));
    const escapeRes = await fetch(
      `${base}/api/search?path=${encodeURIComponent(dir)}&subpath=escape-link&q=secret`,
    );
    expect(escapeRes.status).toBe(400);

    // Trash directories are never searched even with showHidden & includeIgnored, while plain "Trash" elsewhere works
    await mkdir(join(dir, ".Trash/sub"), { recursive: true });
    await mkdir(join(dir, ".Trashes/501"), { recursive: true });
    await mkdir(join(dir, ".Trash-1000"), { recursive: true });
    await mkdir(join(dir, ".local/share/Trash/files"), { recursive: true });
    await mkdir(join(dir, "docs/Trash"), { recursive: true });
    await writeFile(join(dir, ".Trash/sub/trashed.png"), new Uint8Array(16));
    await writeFile(join(dir, ".Trashes/501/trashed-vol.png"), new Uint8Array(16));
    await writeFile(join(dir, ".Trash-1000/trashed-linux.png"), new Uint8Array(16));
    await writeFile(join(dir, ".local/share/Trash/files/trashed-xdg.png"), new Uint8Array(16));
    await writeFile(join(dir, "docs/Trash/kept.png"), new Uint8Array(16));

    const trashCheck = await searchEntries(
      dir,
      { type: "image" },
      { showHidden: true, includeIgnored: true },
    );
    expect(trashCheck.results.map((r) => r.name)).toEqual(["kept.png", "old.jpg", "recent.png"]);

    const directTrash = await searchEntries(join(dir, ".Trash"), { q: "trashed" });
    expect(directTrash.results).toEqual([]);
  });
});

describe("saved searches & llm config", () => {
  test("persists saved searches, broadcasts searchesChanged, preserves extra fields, and hides llm api-key", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        favorites: ["/tmp"],
        llm: {
          url: "https://api.example.com/v1/",
          model: "test-model",
          "api-key": "sk-secret-value-never-expose",
        },
      }),
    );

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath,
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    const events: ServerWsMessage[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WS failed"));
    });
    ws.onmessage = (ev) => events.push(JSON.parse(String(ev.data)) as ServerWsMessage);

    const initialRes = await fetch(`${base}/api/searches`);
    const initialBody = await initialRes.text();
    expect(initialBody).not.toContain("sk-secret-value-never-expose");
    const initial = JSON.parse(initialBody) as SearchesResponse;
    expect(initial).toEqual({
      searches: [],
      aiConfigured: true,
      aiModel: "test-model",
    });

    const addRes = await fetch(`${base}/api/searches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Recent images",
        kind: "filter",
        query: "type:image newer:7d",
      }),
    });
    expect(addRes.status).toBe(200);
    const added = (await addRes.json()) as SearchesResponse;
    expect(added.searches).toHaveLength(1);
    expect(added.searches[0]?.name).toBe("Recent images");

    await expect
      .poll(() => events.some((e) => e.type === "searchesChanged"), { timeout: 2000 })
      .toBe(true);

    // Updating same kind+query renames in place instead of duplicating
    const updateRes = await fetch(`${base}/api/searches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Images < 7d",
        kind: "filter",
        query: "type:image newer:7d",
      }),
    });
    const updated = (await updateRes.json()) as SearchesResponse;
    expect(updated.searches).toHaveLength(1);
    expect(updated.searches[0]?.name).toBe("Images < 7d");

    // Extra config fields (favorites, llm) remain intact on disk
    const rawOnDisk = JSON.parse(await readFile(configPath, "utf8")) as {
      favorites: string[];
      llm: { "api-key": string };
    };
    expect(rawOnDisk.favorites).toEqual(["/tmp"]);
    expect(rawOnDisk.llm["api-key"]).toBe("sk-secret-value-never-expose");

    // Regex filter searches persist separately from non-regex searches with the same query
    const regexSaveRes = await fetch(`${base}/api/searches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Regex images",
        kind: "filter",
        query: "type:image newer:7d",
        regex: true,
      }),
    });
    const withRegexSaved = (await regexSaveRes.json()) as SearchesResponse;
    expect(withRegexSaved.searches).toHaveLength(2);
    expect(withRegexSaved.searches[0]).toMatchObject({
      name: "Regex images",
      kind: "filter",
      query: "type:image newer:7d",
      regex: true,
    });
    expect(withRegexSaved.searches[1]).toMatchObject({
      name: "Images < 7d",
      kind: "filter",
      query: "type:image newer:7d",
    });
    expect(withRegexSaved.searches[1]).not.toHaveProperty("regex");

    // Delete saved searches
    for (const item of withRegexSaved.searches) {
      await fetch(`${base}/api/searches?id=${encodeURIComponent(item.id)}`, { method: "DELETE" });
    }
    const afterDel = (await (await fetch(`${base}/api/searches`)).json()) as SearchesResponse;
    expect(afterDel.searches).toEqual([]);

    // Invalid LLM URL is rejected gracefully
    const badCfgPath = join(dir, "bad-llm.json");
    await writeFile(
      badCfgPath,
      JSON.stringify({ llm: { url: "ftp://bad", model: "m", "api-key": "k" } }),
    );
    const badStore = new IoConfigStore(badCfgPath);
    expect(await badStore.getLlmConfig()).toBeNull();
  });
});

describe("AI search & filesystem Q&A (/api/ai/search)", () => {
  test("translates natural-language filter queries, runs tool-based Q&A safely, and blocks config reads", async () => {
    const dir = await makeTempDir();
    const docsDir = join(dir, "docs");
    const imgsDir = join(dir, "pics");
    await mkdir(docsDir);
    await mkdir(imgsDir);
    const shot = join(imgsDir, "shot.png");
    const guide = join(docsDir, "guide.md");
    await writeFile(shot, new Uint8Array(64));
    await writeFile(guide, "The server listens on port 10101 by default.");

    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        favorites: [],
        llm: {
          url: "https://mock-llm.local/v1",
          model: "mock-flash",
          "api-key": "sk-mock-secret",
        },
      }),
    );

    const seenToolResults: unknown[] = [];
    let scenario: "filter" | "qa" | "plain-qa" = "filter";
    let step = 0;

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath,
      aiFetch: async (url, init) => {
        expect(url).toBe("https://mock-llm.local/v1/chat/completions");
        const headers = init.headers as Record<string, string>;
        expect(headers.Authorization).toBe("Bearer sk-mock-secret");
        const payload = JSON.parse(String(init.body)) as {
          messages: Array<{ role: string; content: string | null }>;
        };

        if (scenario === "filter") {
          return Response.json({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "apply_file_filter",
                        arguments: JSON.stringify({
                          type: "image",
                          newerThan: "7d",
                          sortBy: "mtime",
                          sortDir: "desc",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }

        step += 1;
        if (scenario === "qa") {
          if (step === 1) {
            return Response.json({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "t1",
                        type: "function",
                        function: { name: "list_dir", arguments: JSON.stringify({}) },
                      },
                      {
                        id: "t2",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: configPath }),
                        },
                      },
                      {
                        id: "t3",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "/etc/passwd" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          if (step === 2) {
            for (const m of payload.messages) {
              if (m.role === "tool" && m.content) seenToolResults.push(JSON.parse(m.content));
            }
            return Response.json({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "t4",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "docs/guide.md" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return Response.json({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "t5",
                      type: "function",
                      function: {
                        name: "present_answer",
                        arguments: JSON.stringify({
                          answer: "It listens on port `10101`.",
                          paths: [guide, "/etc/passwd"],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }

        // plain-qa fallback without present_answer
        if (step === 1) {
          return Response.json({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "p1",
                      type: "function",
                      function: {
                        name: "search_files",
                        arguments: JSON.stringify({ content: "10101" }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          choices: [{ message: { content: `Found port in ${guide}` } }],
        });
      },
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    // 1. NL -> Filter translation
    const filterRes = await fetch(`${base}/api/ai/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, prompt: "all images newer than 7 days" }),
    });
    expect(filterRes.status).toBe(200);
    const filterBody = (await filterRes.json()) as AiSearchResponse;
    expect(filterBody.kind).toBe("filter");
    if (filterBody.kind === "filter") {
      expect(filterBody.query).toBe("type:image newer:7d sort:mtime-desc");
      expect("label" in filterBody).toBe(false);
      expect(filterBody.search.results.map((e) => e.name)).toEqual(["shot.png"]);
    }

    // 2. Multi-step Q&A with security guardrails
    scenario = "qa";
    step = 0;
    const qaRes = await fetch(`${base}/api/ai/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, prompt: "what port does it use?" }),
    });
    expect(qaRes.status).toBe(200);
    const qaBody = (await qaRes.json()) as AiSearchResponse;
    expect(qaBody.kind).toBe("answer");
    if (qaBody.kind === "answer") {
      expect(qaBody.answer).toBe("It listens on port `10101`.");
      expect(qaBody.entries.map((e) => e.path)).toEqual([guide]);
    }
    // Verify config.json and outside-root read_file calls were rejected
    const errors = seenToolResults
      .map((r) => (r as { error?: string }).error)
      .filter((e): e is string => Boolean(e));
    expect(errors.some((e) => e.includes("config file is disabled"))).toBe(true);
    expect(errors.some((e) => e.includes("outside search root"))).toBe(true);

    // 3. Plain markdown reply still resolves referenced paths
    scenario = "plain-qa";
    step = 0;
    const plainRes = await fetch(`${base}/api/ai/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, prompt: "where is 10101?" }),
    });
    const plainBody = (await plainRes.json()) as AiSearchResponse;
    expect(plainBody.kind).toBe("answer");
    if (plainBody.kind === "answer") {
      expect(plainBody.entries.map((e) => e.path)).toEqual([guide]);
    }
  });

  test("executes AI search over remote SSH servers using local LLM config", async () => {
    const dir = await makeTempDir("io-ai-remote-");
    const remoteFiles = join(dir, "remote-files");
    await mkdir(remoteFiles);
    const remoteTxt = join(remoteFiles, "remote-info.txt");
    await writeFile(remoteTxt, "remote secret keyword: zulu");

    const remoteIo = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: join(dir, "remote-config.json"),
    });
    cleanups.push(() => remoteIo.stop(true));
    const remotePort = remoteIo.server.port!;

    const sshBin = join(dir, "mock-ssh");
    await writeFile(
      sshBin,
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
let forwardSpec = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-L" && i + 1 < args.length) forwardSpec = args[i + 1];
}
const parts = forwardSpec.split(":");
const localPort = Number(parts[1]);
const remotePort = Number(parts[3]);
const srv = Bun.listen({
  hostname: "127.0.0.1",
  port: localPort,
  socket: {
    async open(downstream) {
      downstream.data = { pending: [] };
      const upstream = await Bun.connect({
        hostname: "127.0.0.1",
        port: remotePort,
        socket: {
          data(_, chunk) { downstream.write(chunk); },
          close() { downstream.end(); },
          error() { downstream.end(); },
        },
      });
      downstream.data.upstream = upstream;
      for (const p of downstream.data.pending) upstream.write(p);
      downstream.data.pending = [];
    },
    data(downstream, chunk) {
      if (downstream.data.upstream) downstream.data.upstream.write(chunk);
      else downstream.data.pending.push(chunk);
    },
    close(downstream) { downstream.data.upstream?.end(); },
  },
});
process.on("SIGTERM", () => { srv.stop(true); process.exit(0); });
`,
    );
    await chmod(sshBin, 0o755);

    const localConfigPath = join(dir, "local-config.json");
    await writeFile(
      localConfigPath,
      JSON.stringify({
        favorites: [],
        servers: [{ id: "hp", name: "HP", ssh: "hp-host", remotePort }],
        llm: {
          url: "https://mock-llm.local/v1",
          model: "mock-flash",
          "api-key": "sk-local-only",
        },
      }),
    );

    let step = 0;
    const localIo = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: localConfigPath,
      remotes: { sshBin, connectTimeoutMs: 3000, healthPollMs: 20 },
      aiFetch: async () => {
        step += 1;
        if (step === 1) {
          return Response.json({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "r1",
                      type: "function",
                      function: {
                        name: "search_files",
                        arguments: JSON.stringify({ content: "zulu" }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "r2",
                    type: "function",
                    function: {
                      name: "present_answer",
                      arguments: JSON.stringify({
                        answer: "Found `zulu` on HP.",
                        paths: [remoteTxt],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    cleanups.push(() => localIo.stop(true));
    const base = localIo.server.url.toString().replace(/\/$/, "");

    const connRes = await fetch(`${base}/api/servers/hp/connect`, { method: "POST" });
    expect(connRes.status).toBe(200);

    const aiRes = await fetch(`${base}/api/ai/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serverId: "hp",
        dir: remoteFiles,
        prompt: "find zulu",
      }),
    });
    expect(aiRes.status).toBe(200);
    const body = (await aiRes.json()) as AiSearchResponse;
    expect(body.kind).toBe("answer");
    if (body.kind === "answer") {
      expect(body.answer).toBe("Found `zulu` on HP.");
      expect(body.entries.map((e) => e.path)).toEqual([remoteTxt]);
    }
  });
});
