import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import React, { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { CLIPBOX_STORAGE_KEY } from "../src/client/clipbox";
import { getColumnVisibleEntries } from "../src/client/hooks/columnFilters";
import { resetSelection } from "../src/client/hooks/selection";
import type { ActivityContext, ActivityResult } from "../src/client/hooks/useActivities";
import {
  createInitialLocation,
  deriveColumnLayout,
  reconcileWatchedDir,
  useWorkspace,
} from "../src/client/hooks/useWorkspace";
import {
  createIoQueryClient,
  evictCachedSubtree,
  patchCachedEntry,
  queryKeys,
  resolveCachedEntry,
  seedCachedEntry,
  upsertCachedDirEntries,
} from "../src/client/query";
import { readUrlLocation, writeUrlLocation } from "../src/client/store";
import type {
  AiSearchResponse,
  ColumnsResponse,
  DirListing,
  FsEntry,
  SearchResponse,
  ServerInfo,
} from "../src/shared/types";

function makeEntry(path: string, overrides: Partial<FsEntry> = {}): FsEntry {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind: "file",
    size: 42,
    mtimeMs: 1000,
    mode: 0o644,
    isHidden: name.startsWith("."),
    ...overrides,
  };
}

function makeDir(path: string, entries: FsEntry[] = [], error?: string): DirListing {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
  return { path, name, parent, entries, error };
}

function columnsPayload(target: string, extraLeafEntries: FsEntry[] = []): ColumnsResponse {
  const parts = target.split("/").filter(Boolean);
  const dirs = ["/"];
  for (const seg of parts) dirs.push(`${dirs.at(-1) === "/" ? "" : dirs.at(-1)}/${seg}`);
  return {
    activePath: target,
    selected: makeEntry(target, { kind: "dir" }),
    columns: dirs.map((dirPath, idx) =>
      makeDir(
        dirPath,
        dirs[idx + 1] ? [makeEntry(dirs[idx + 1]!, { kind: "dir" })] : extraLeafEntries,
      ),
    ),
  };
}

interface MockSocket {
  url: string;
  readyState: number;
  sent: string[];
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close: () => void;
}

class FakeNode {
  nodeType = 1;
  tagName = "DIV";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  childNodes: FakeNode[] = [];
  style: Record<string, unknown> = {};
  ownerDocument: unknown;
  appendChild(child: FakeNode) {
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((x) => x !== child);
    return child;
  }
  addEventListener() {}
  removeEventListener() {}
}

function setupWorkspaceHarness(
  initialHref: string,
  options?: { strictMode?: boolean; gcTime?: number },
) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevFetch = globalThis.fetch;
  const prevWebSocket = globalThis.WebSocket;
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;

  let href = initialHref;
  let reloads = 0;
  const listeners = new Map<string, Set<EventListener>>();
  const pushHistory: string[] = [];
  const storageMap = new Map<string, string>();
  const sockets: MockSocket[] = [];

  const historyObj = {
    state: null as unknown,
    pushState(state: unknown, _title: string, nextUrl: string) {
      historyObj.state = state;
      href = new URL(nextUrl, href).toString();
      pushHistory.push(href);
    },
    replaceState(state: unknown, _title: string, nextUrl: string) {
      historyObj.state = state;
      href = new URL(nextUrl, href).toString();
    },
  };

  const fakeWindow = {
    HTMLIFrameElement: class {},
    get location() {
      const u = new URL(href);
      return {
        pathname: u.pathname,
        search: u.search,
        protocol: u.protocol,
        host: u.host,
        reload: () => {
          reloads += 1;
        },
      };
    },
    history: historyObj,
    addEventListener(type: string, fn: EventListener) {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of listeners.get(type) ?? []) fn({ type } as Event);
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };

  const fakeDoc: {
    nodeType: number;
    documentElement: FakeNode;
    createElement: () => FakeNode;
    addEventListener: () => void;
    removeEventListener: () => void;
  } = {
    nodeType: 9,
    documentElement: new FakeNode(),
    createElement: () => {
      const node = new FakeNode();
      node.ownerDocument = fakeDoc;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.documentElement.ownerDocument = fakeDoc;

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(public url: string) {
      sockets.push(this as unknown as MockSocket);
      queueMicrotask(() => {
        if (this.readyState !== FakeWebSocket.CONNECTING) return;
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.();
    }
  }

  (globalThis as { window: unknown }).window = fakeWindow;
  (globalThis as { document: unknown }).document = fakeDoc;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  (globalThis as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, val: string) => storageMap.set(key, val),
    removeItem: (key: string) => storageMap.delete(key),
  };

  const runActivity = async <T>({
    run,
  }: {
    summary: string;
    errorLabel?: string;
    run: (ctx: ActivityContext) => Promise<T>;
  }): Promise<ActivityResult<T>> => {
    const value = await run({
      signal: new AbortController().signal,
      setSummary: () => {},
      setProgress: () => {},
    });
    return { ok: true, value };
  };

  let latest!: ReturnType<typeof useWorkspace>;
  let qc!: QueryClient;

  function Probe() {
    latest = useWorkspace({ runActivity, queryClient: qc });
    return null;
  }

  const mount = async () => {
    qc = createIoQueryClient(() => {
      void latest?.session.actions.refreshServers();
    }, options?.gcTime);
    const root = createRoot(fakeDoc.createElement() as unknown as Element);
    const tree = React.createElement(
      QueryClientProvider,
      { client: qc },
      options?.strictMode
        ? React.createElement(StrictMode, null, React.createElement(Probe))
        : React.createElement(Probe),
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      root.render(tree);
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    return async () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      await act(async () => {
        root.unmount();
      });
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      qc.clear();
    };
  };

  const sync = <T>(fn: () => T): T => {
    let out!: T;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => {
      out = fn();
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    return out;
  };

  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    let out!: T;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      out = await fn();
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    return out;
  };

  const cleanup = () => {
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    globalThis.fetch = prevFetch;
    globalThis.WebSocket = prevWebSocket;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window: unknown }).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document: unknown }).document = prevDocument;
    if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage: unknown }).localStorage = prevStorage;
  };

  return {
    get ws() {
      return latest;
    },
    mount,
    sync,
    run,
    setHref: (next: string) => {
      href = next;
    },
    getReloads: () => reloads,
    pushHistory,
    storageMap,
    sockets,
    fakeWindow,
    cleanup,
  };
}

describe("url, query cache & pure navigation transitions", () => {
  test("reconcileWatchedDir updates inspector, truncates vanished children, preserves search suffix on prefix events, and handles vanished focused fallback", () => {
    const a = makeEntry("/dir/a.txt", { size: 10 });
    const aUpdated = makeEntry("/dir/a.txt", { size: 99, mtimeMs: 2000 });
    const b = makeEntry("/dir/b.txt", { size: 20 });
    const dirEntry = makeEntry("/dir", { kind: "dir" });
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const subUpdated = makeEntry("/dir/sub", { kind: "dir", mtimeMs: 3000 });
    const prevCol = makeDir("/dir", [sub, a, b]);
    const base = {
      ...createInitialLocation(),
      openDir: "/dir",
      focusedPath: a.path,
      selection: resetSelection(a.path),
      inspectPath: sub.path,
    };

    // Normal refresh preserves open columns, focus path, and inspector path
    const res1 = reconcileWatchedDir(
      base,
      "/dir",
      prevCol,
      makeDir("/dir", [subUpdated, aUpdated, b]),
    );
    expect(res1?.refreshInspectPath).toBeUndefined();
    expect(deriveColumnLayout(res1!.location).dirPaths).toEqual(["/", "/dir"]);
    expect(res1?.location.focusedPath).toBe(a.path);
    expect(res1?.location.inspectPath).toBe(sub.path);

    // Self-inspected directory triggers stat refresh
    const selfInspectRes = reconcileWatchedDir(
      { ...base, inspectPath: dirEntry.path },
      "/dir",
      prevCol,
      makeDir("/dir", [sub, a, b]),
    );
    expect(selfInspectRes?.refreshInspectPath).toBe("/dir");

    // Vanished focused entry falls back to sibling at same index
    const res2 = reconcileWatchedDir(base, "/dir", prevCol, makeDir("/dir", [sub, b]));
    expect(res2?.location.focusedPath).toBe(b.path);
    expect(res2?.location.selection.selectedPaths).toEqual([b.path]);
    expect(res2?.location.inspectPath).toBeNull();

    // Vanished open child column truncates columns and falls back inside parent
    const nested = {
      ...createInitialLocation(),
      openDir: "/dir/sub",
      focusedPath: "/dir/sub/x.txt",
      selection: resetSelection("/dir/sub/x.txt"),
      inspectPath: sub.path,
    };
    const res3 = reconcileWatchedDir(nested, "/dir", prevCol, makeDir("/dir", [a, b]));
    expect(deriveColumnLayout(res3!.location).dirPaths).toEqual(["/", "/dir"]);
    expect(res3?.location.focusedPath).toBe(a.path);
    expect(res3?.location.inspectPath).toBeNull();

    // Prefix column watch update does not wrongly treat discontiguous search suffix branch as vanished child
    const searchWithDeepBranch = {
      ...createInitialLocation(),
      openDir: "/home/docs/sub",
      focusedPath: "/home/docs/sub/app.ts",
      selection: resetSelection("/home/docs/sub/app.ts"),
      search: {
        rootPath: "/home",
        branchRoot: "/home/docs/sub",
        query: "sub",
        kind: "filter" as const,
        regex: false,
        ignored: false,
      },
    };
    const rootUpdated = makeDir("/", [
      makeEntry("/home", { kind: "dir" }),
      makeEntry("/etc", { kind: "dir" }),
    ]);
    const res4 = reconcileWatchedDir(searchWithDeepBranch, "/", rootUpdated, rootUpdated);
    expect(res4?.vanishedPaths).toEqual([]);
    expect(res4?.searchLost).toBe(false);
    expect(deriveColumnLayout(res4!.location).dirPaths).toEqual(["/", "/home/docs/sub"]);
    expect(res4?.location.focusedPath).toBe("/home/docs/sub/app.ts");
  });

  test("readUrlLocation and writeUrlLocation track serverId, path, search params, and history prevHref state", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    let href = "http://127.0.0.1:10101/?path=%2Fsrc&root=%2Fignored";
    const historyObj = {
      state: null as unknown,
      pushState(state: unknown, _title: string, nextUrl: string) {
        historyObj.state = state;
        href = new URL(nextUrl, href).toString();
      },
      replaceState(state: unknown, _title: string, nextUrl: string) {
        historyObj.state = state;
        href = new URL(nextUrl, href).toString();
      },
    };
    (globalThis as { window: unknown }).window = {
      get location() {
        const u = new URL(href);
        return { pathname: u.pathname, search: u.search };
      },
      history: historyObj,
    };

    try {
      expect(readUrlLocation()).toEqual({ serverId: "local", path: "/src" });

      writeUrlLocation("/srv/app", "nas", false);
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/srv/app" });
      expect(new URL(href).searchParams.get("root")).toBeNull();
      expect(historyObj.state).toEqual({ prevHref: "/?path=%2Fsrc&root=%2Fignored" });

      writeUrlLocation("/srv/next", "nas", true);
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/srv/next" });
      expect(historyObj.state).toEqual({ prevHref: "/?path=%2Fsrc&root=%2Fignored" });

      writeUrlLocation("/home", "local", false);
      expect(new URL(href).searchParams.has("server")).toBe(false);
      expect(readUrlLocation()).toEqual({ serverId: "local", path: "/home" });
      expect(historyObj.state).toEqual({ prevHref: "/?path=%2Fsrv%2Fnext&server=nas" });

      writeUrlLocation("/home/docs", "local", false, {
        root: "/home/docs",
        query: "*.ts",
        kind: "filter",
      });
      expect(new URL(href).searchParams.get("search")).toBe("1");
      expect(new URL(href).searchParams.get("q")).toBe("*.ts");
      expect(readUrlLocation()).toEqual({
        serverId: "local",
        path: "/home/docs",
        search: { root: "/home/docs", query: "*.ts", kind: "filter" },
      });

      writeUrlLocation("/home/docs/app.ts", "nas", false, {
        root: "/home/docs",
        open: "/home/docs",
        query: "^app",
        kind: "filter",
        regex: true,
        ignored: true,
      });
      expect(new URL(href).searchParams.get("search")).toBe("/home/docs");
      expect(new URL(href).searchParams.get("open")).toBe("/home/docs");
      expect(readUrlLocation()).toEqual({
        serverId: "nas",
        path: "/home/docs/app.ts",
        search: {
          root: "/home/docs",
          open: "/home/docs",
          query: "^app",
          kind: "filter",
          regex: true,
          ignored: true,
        },
      });

      writeUrlLocation("/home/docs/sub", "nas", true, {
        root: "/home/docs",
        open: "/home/docs/sub",
        query: "sub",
        kind: "filter",
      });
      expect(new URL(href).searchParams.has("open")).toBe(false);
      expect(readUrlLocation()).toEqual({
        serverId: "nas",
        path: "/home/docs/sub",
        search: { root: "/home/docs", query: "sub", kind: "filter" },
      });

      writeUrlLocation("/home/docs", "nas", false, null);
      for (const k of ["search", "open", "q", "regex", "ai", "ignored"]) {
        expect(new URL(href).searchParams.has(k)).toBe(false);
      }
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/home/docs" });
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window: unknown }).window = prevWindow;
    }
  });

  test("query cache helpers isolate servers, patch & upsert parent listings, and evict subtrees cleanly", () => {
    const qc = createIoQueryClient();
    try {
      const localA = makeEntry("/dir/a.txt", { mtimeMs: 100 });
      const nasA = makeEntry("/dir/a.txt", { mtimeMs: 200 });
      qc.setQueryData(queryKeys.ls("local", "/dir"), makeDir("/dir", [localA]));
      qc.setQueryData(queryKeys.ls("nas", "/dir"), makeDir("/dir", [nasA]));
      qc.setQueryData(queryKeys.ls("local", "/dir/sub"), makeDir("/dir/sub", []));
      qc.setQueryData(queryKeys.text("local", "/dir/a.txt", 100), { content: "hi" });
      seedCachedEntry(qc, "local", makeEntry("/restricted/secret.txt"));

      const updatedLocalA = makeEntry("/dir/a.txt", { mtimeMs: 999 });
      patchCachedEntry(qc, "local", updatedLocalA);
      expect(resolveCachedEntry(qc, "local", "/dir/a.txt")).toBe(updatedLocalA);
      expect(resolveCachedEntry(qc, "nas", "/dir/a.txt")).toBe(nasA);
      expect(resolveCachedEntry(qc, "local", "/restricted/secret.txt")?.path).toBe(
        "/restricted/secret.txt",
      );

      const createdFolder = makeEntry("/dir/alpha", { kind: "dir" });
      upsertCachedDirEntries(qc, "local", "/dir", [createdFolder], ["/dir/a.txt"]);
      expect(
        qc.getQueryData<DirListing>(queryKeys.ls("local", "/dir"))?.entries.map((e) => e.name),
      ).toEqual(["alpha"]);

      evictCachedSubtree(qc, "local", ["/dir"]);
      expect(qc.getQueryData(queryKeys.ls("local", "/dir"))).toBeUndefined();
      expect(qc.getQueryData(queryKeys.ls("local", "/dir/sub"))).toBeUndefined();
      expect(qc.getQueryData(queryKeys.text("local", "/dir/a.txt", 100))).toBeUndefined();
      expect(resolveCachedEntry(qc, "nas", "/dir/a.txt")).toBe(nasA);
    } finally {
      qc.clear();
    }
  });
});

describe("declarative workspace hooks & observers", () => {
  test("active QueryObservers keep open columns, focused stat, servers, favorites, and searches alive past gcTime", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?server=nas&path=%2Fsrv%2Fapp", {
      gcTime: 35,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Response.json({
          servers: [
            { id: "local", name: "Local", kind: "local", status: "connected" },
            { id: "nas", name: "NAS", kind: "ssh", status: "connected", ssh: "user@nas" },
          ],
        });
      }
      if (url === "/api/searches") {
        return Response.json({
          searches: [{ id: "s1", name: "TS", kind: "filter", query: "*.ts" }],
          aiConfigured: true,
        });
      }
      if (url === "/api/s/nas/favorites") {
        return Response.json({
          favorites: [
            { path: "/srv/app", name: "app", entry: makeEntry("/srv/app", { kind: "dir" }) },
          ],
        });
      }
      if (url.startsWith("/api/s/nas/columns?")) {
        return Response.json(columnsPayload("/srv/app", [makeEntry("/srv/app/index.ts")]));
      }
      return Response.json({ error: `Unhandled ${url}` }, { status: 404 });
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/srv/app");
      await expect.poll(() => harness.ws.favorites.items.length, { timeout: 1000 }).toBe(1);
      await expect.poll(() => harness.ws.searches.aiConfigured, { timeout: 1000 }).toBe(true);

      // Wait well past gcTime (35ms): live useQuery/useQueries observers must prevent garbage collection!
      await Bun.sleep(90);

      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/srv", "/srv/app"]);
      expect(harness.ws.nav.focused?.path).toBe("/srv/app");
      expect(harness.ws.session.activeServer?.id).toBe("nas");
      expect(harness.ws.session.serversLoading).toBe(false);
      expect(harness.ws.favorites.items.map((f) => f.path)).toEqual(["/srv/app"]);
      expect(harness.ws.searches.aiConfigured).toBe(true);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("session serializes favorite mutations and suppresses stale GET refreshes", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome");
    const favOrder: string[] = [];
    let releaseFirstPost: (() => void) | null = null;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/columns?")) {
        return Promise.resolve(Response.json(columnsPayload("/home")));
      }
      if (url === "/api/favorites") {
        favOrder.push(method);
        if (method === "POST" && !releaseFirstPost) {
          return new Promise<Response>((resolve) => {
            releaseFirstPost = () =>
              resolve(
                Response.json({ favorites: [{ path: "/a", name: "a", entry: makeEntry("/a") }] }),
              );
          });
        }
        return Promise.resolve(
          Response.json({
            favorites:
              method === "GET"
                ? []
                : [
                    { path: "/a", name: "a", entry: makeEntry("/a") },
                    { path: "/b", name: "b", entry: makeEntry("/b") },
                  ],
          }),
        );
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");
      favOrder.length = 0;

      const first = harness.ws.favorites.actions.toggleFavorites(["/a"], true);
      const second = harness.ws.favorites.actions.toggleFavorites(["/b"], true);
      await Bun.sleep(5);
      await harness.ws.favorites.actions.refreshFavorites();
      expect(favOrder).toEqual(["POST"]);

      releaseFirstPost!();
      await Promise.all([first, second]);
      expect(favOrder).toEqual(["POST", "POST"]);
      await expect
        .poll(() => harness.ws.favorites.items.map((f) => f.path), { timeout: 1000 })
        .toEqual(["/a", "/b"]);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("syncs history, client-side prefs, cache hits, watches, single-dir mutations without /api/columns, and clipbox across servers", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome", {
      strictMode: true,
    });
    harness.storageMap.set(
      CLIPBOX_STORAGE_KEY,
      JSON.stringify([
        { serverId: "local", path: "/home/a.txt" },
        { serverId: "nas", path: "/srv/app/note.txt" },
      ]),
    );

    let nasStatus: ServerInfo = {
      id: "nas",
      name: "NAS",
      kind: "ssh",
      status: "connected",
      ssh: "user@nas",
      defaultPath: "/srv/app",
    };
    const requestedUrls: string[] = [];
    let docsVersion = 1;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url === "/api/servers") {
        return Response.json({
          servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }, nasStatus],
        });
      }
      if (url === "/api/searches") {
        return Response.json({ searches: [], aiConfigured: false });
      }
      if (url.startsWith("/api/columns?") || url.startsWith("/api/s/nas/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        const extras =
          path === "/home"
            ? [
                makeEntry("/home/.env"),
                makeEntry("/home/docs", { kind: "dir" }),
                makeEntry("/home/a.txt", { size: 100 }),
              ]
            : [];
        return Response.json(columnsPayload(path, extras));
      }
      if (url.startsWith("/api/ls?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/home/docs") {
          const entries =
            docsVersion === 1
              ? [makeEntry("/home/docs/readme.md")]
              : [makeEntry("/home/docs/readme.md"), makeEntry("/home/docs/new.md")];
          return Response.json(makeDir(path, entries));
        }
        if (path === "/home") {
          return Response.json(
            makeDir("/home", [
              makeEntry("/home/.env"),
              makeEntry("/home/created.txt"),
              makeEntry("/home/docs", { kind: "dir" }),
              makeEntry("/home/a.txt", { size: 100 }),
            ]),
          );
        }
        return Response.json(makeDir(path, [makeEntry(`${path}/readme.md`)]));
      }
      if (url === "/api/favorites" || url === "/api/s/nas/favorites") {
        return Response.json({ favorites: [] });
      }
      if (url.startsWith("/api/stat?") || url.startsWith("/api/s/nas/stat?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Response.json(makeEntry(path));
      }
      return Response.json({ error: `Unhandled ${url}` }, { status: 404 });
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");
      expect(harness.fakeWindow.listenerCount("popstate")).toBe(1);

      // Both local and already-connected NAS clipbox items resolve via useQueries
      await expect
        .poll(() => harness.ws.clipbox.items.every((item) => item.entry !== null), {
          timeout: 1000,
        })
        .toBe(true);

      // Toggling dotfiles & sort runs synchronously client-side with 0 HTTP requests
      const reqCountBeforePrefs = requestedUrls.length;
      harness.sync(() => {
        harness.ws.nav.actions.setShowHidden(false);
        harness.ws.nav.actions.setSortBy("size");
      });
      expect(requestedUrls.length).toBe(reqCountBeforePrefs);
      const homeCol = harness.ws.nav.columns.find((c) => c.path === "/home")!;
      expect(getColumnVisibleEntries(homeCol, {}, harness.ws.nav.prefs).map((e) => e.name)).toEqual(
        ["docs", "a.txt"],
      );

      // Opening a dotfolder then hiding dotfiles collapses synchronously with 0 HTTP requests
      harness.sync(() => harness.ws.nav.actions.setShowHidden(true));
      await harness.ws.nav.actions.openEntry(makeEntry("/home/.git", { kind: "dir" }), 1, "single");
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home", "/home/.git"]);
      const reqsBeforeHideDotdir = requestedUrls.length;
      harness.sync(() => harness.ws.nav.actions.setShowHidden(false));
      expect(requestedUrls.length).toBe(reqsBeforeHideDotdir);
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(harness.ws.nav.activePath).toBe("/home");
      expect(harness.ws.nav.focused).toBeNull();

      // Revisiting a closed folder paints optimistically at 0ms AND revalidates via /api/ls
      const docsEntry = makeEntry("/home/docs", { kind: "dir" });
      await harness.ws.nav.actions.openEntry(docsEntry, 1, "single");
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home", "/home/docs"]);
      expect(harness.ws.nav.columns[2]!.entries.map((e) => e.name)).toEqual(["readme.md"]);

      harness.sync(() => {
        void harness.ws.nav.actions.openEntry(makeEntry("/home/a.txt"), 1, "single");
      });
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home"]);

      docsVersion = 2;
      const lsBeforeRevisit = requestedUrls.filter((u) => u.startsWith("/api/ls?")).length;
      harness.sync(() => {
        void harness.ws.nav.actions.openEntry(docsEntry, 1, "single");
      });
      // Optimistic preview mounts synchronously on frame 0 before /api/ls resolves
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home", "/home/docs"]);
      await expect
        .poll(() => harness.ws.nav.columns[2]?.entries.map((e) => e.name), { timeout: 1000 })
        .toEqual(["readme.md", "new.md"]);
      expect(requestedUrls.filter((u) => u.startsWith("/api/ls?")).length).toBeGreaterThan(
        lsBeforeRevisit,
      );

      // Single-folder create/rename mutation updates focus & listing with 0 calls to /api/columns!
      const colsCallsBeforeMutation = requestedUrls.filter((u) =>
        u.startsWith("/api/columns?"),
      ).length;
      const createdFile = makeEntry("/home/created.txt");
      await harness.run(() =>
        harness.ws.nav.actions.applyMutation({
          dirs: ["/home"],
          selectPath: createdFile.path,
          entries: [createdFile],
        }),
      );
      expect(requestedUrls.filter((u) => u.startsWith("/api/columns?")).length).toBe(
        colsCallsBeforeMutation,
      );
      expect(harness.ws.nav.focused?.path).toBe("/home/created.txt");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home"]);

      // Reopen /home/docs before switching servers so lastPathByServer remembers /home/docs
      await harness.ws.nav.actions.openEntry(docsEntry, 1, "single");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home/docs");

      // Switching to NAS pushes the resolved URL once and preserves client prefs
      await harness.ws.session.actions.switchServer("nas");
      expect(harness.pushHistory.at(-1)).toBe(
        "http://127.0.0.1:10101/?path=%2Fsrv%2Fapp&server=nas",
      );
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/srv/app");
      expect(harness.ws.nav.prefs).toEqual({
        showHidden: false,
        sortBy: "size",
        sortDir: "asc",
      });

      const nasSocket = harness.sockets.at(-1)!;
      await expect
        .poll(() => nasSocket.sent.at(-1), { timeout: 1000 })
        .toBe(JSON.stringify({ type: "watch", dirs: ["/", "/srv", "/srv/app"] }));

      // Metadata-only column updates patch columns/focused/inspectFolder without emitting redundant watch frames
      const watchCountBefore = nasSocket.sent.length;
      const rootColBefore = harness.ws.nav.columns[0];
      const inspectedApp = makeEntry("/srv/app", { kind: "dir", mtimeMs: 1234 });
      harness.sync(() => harness.ws.nav.actions.setInspectFolder(inspectedApp));
      expect(harness.ws.nav.focused).toBe(inspectedApp);
      const patchedApp = makeEntry("/srv/app", { kind: "dir", mtimeMs: 9999 });
      await harness.run(async () => {
        harness.ws.nav.actions.updateEntry(patchedApp);
        await Bun.sleep(0);
      });
      expect(nasSocket.sent.length).toBe(watchCountBefore);
      expect(harness.ws.nav.columns[0]).toBe(rootColBefore);
      expect(harness.ws.nav.focused).toBe(patchedApp);
      expect(harness.ws.nav.inspectFolder).toBe(patchedApp);
      expect(harness.ws.nav.columns[1]!.entries.find((e) => e.path === "/srv/app")).toBe(
        patchedApp,
      );

      // Stale entry updates from another server are ignored
      await harness.run(async () => {
        harness.ws.nav.actions.updateEntry(
          makeEntry("/srv/app", { kind: "dir", mtimeMs: 1 }),
          "local",
        );
        await Bun.sleep(0);
      });
      expect(harness.ws.nav.focused).toBe(patchedApp);
      expect(harness.ws.nav.inspectFolder).toBe(patchedApp);

      // Remote WS close marks wsConnected false and refreshes server status
      nasStatus = { ...nasStatus, status: "error", error: "tunnel lost" };
      nasSocket.close();
      await expect.poll(() => harness.ws.session.wsConnected, { timeout: 1000 }).toBe(false);
      await expect
        .poll(() => harness.ws.session.servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("error");

      // Switching back to Local restores lastPathByServer (/home/docs)
      await harness.ws.session.actions.switchServer("local");
      expect(harness.pushHistory.at(-1)).toBe("http://127.0.0.1:10101/?path=%2Fhome%2Fdocs");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home/docs");
    } finally {
      await unmount();
      expect(harness.fakeWindow.listenerCount("popstate")).toBe(0);
      harness.cleanup();
    }
  });

  test("clears clipbox after successful copy and move", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome");
    harness.storageMap.set(
      CLIPBOX_STORAGE_KEY,
      JSON.stringify([{ serverId: "local", path: "/home/a.txt" }]),
    );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Response.json({
          servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
        });
      }
      if (url === "/api/searches") {
        return Response.json({ searches: [], aiConfigured: false });
      }
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        const extras =
          path === "/home"
            ? [
                makeEntry("/home/a.txt", { size: 100 }),
                makeEntry("/home/b.txt"),
                makeEntry("/home/docs", { kind: "dir" }),
              ]
            : [];
        return Response.json(columnsPayload(path, extras));
      }
      if (url.startsWith("/api/ls?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Response.json(makeDir(path, []));
      }
      if (url === "/api/favorites") {
        return Response.json({ favorites: [] });
      }
      if (url.startsWith("/api/stat?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Response.json(makeEntry(path));
      }
      if (url === "/api/transfer") {
        const body = JSON.parse(String(init?.body)) as {
          mode: string;
          sources: { serverId: string; path: string }[];
        };
        return Response.json(
          body.mode === "move" ? { entries: [], movedSources: body.sources } : { entries: [] },
        );
      }
      return Response.json({ error: `Unhandled ${url}` }, { status: 404 });
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");
      await expect.poll(() => harness.ws.clipbox.items.length, { timeout: 1000 }).toBe(1);

      await harness.run(() =>
        harness.ws.clipbox.actions.applyClipbox("copy", "local", "/home/docs"),
      );
      expect(harness.ws.clipbox.items).toEqual([]);
      expect(harness.storageMap.has(CLIPBOX_STORAGE_KEY)).toBe(false);

      harness.sync(() =>
        harness.ws.clipbox.actions.toggleClipbox("local", [makeEntry("/home/b.txt")], true),
      );
      expect(harness.ws.clipbox.items.map((item) => item.path)).toEqual(["/home/b.txt"]);
      await harness.run(() =>
        harness.ws.clipbox.actions.applyClipbox("move", "local", "/home/docs"),
      );
      expect(harness.ws.clipbox.items).toEqual([]);
      expect(harness.storageMap.has(CLIPBOX_STORAGE_KEY)).toBe(false);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("preserves defaultPath across failed connect retry, isolates stale server mutations, aborts connect on switch, and handles popstate", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?server=nas");
    harness.storageMap.set(
      CLIPBOX_STORAGE_KEY,
      JSON.stringify([{ serverId: "nas", path: "/srv/app/old.txt" }]),
    );

    const nasDisconnected: ServerInfo = {
      id: "nas",
      name: "NAS",
      kind: "ssh",
      status: "disconnected",
      ssh: "user@nas",
      defaultPath: "/srv/app",
    };

    let failNextConnect = true;
    let connectAborted = false;
    let holdConnect = false;
    let releaseConnect: (() => void) | null = null;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [
              { id: "local", name: "Local", kind: "local", status: "connected" },
              nasDisconnected,
            ],
          }),
        );
      }
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url === "/api/servers/nas/connect") {
        if (holdConnect) {
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              connectAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) return onAbort();
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            releaseConnect = () => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve(Response.json({ server: { ...nasDisconnected, status: "connected" } }));
            };
          });
        }
        if (failNextConnect) {
          failNextConnect = false;
          return Promise.resolve(
            Response.json({ server: { ...nasDisconnected, status: "error", error: "SSH failed" } }),
          );
        }
        return Promise.resolve(
          Response.json({ server: { ...nasDisconnected, status: "connected" } }),
        );
      }
      if (url.startsWith("/api/columns?") || url.startsWith("/api/s/nas/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Promise.resolve(Response.json(columnsPayload(path)));
      }
      if (url === "/api/favorites" || url === "/api/s/nas/favorites") {
        return Promise.resolve(Response.json({ favorites: [] }));
      }
      if (url.startsWith("/api/s/nas/stat?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Promise.resolve(Response.json(makeEntry(path)));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect
        .poll(() => harness.ws.session.servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("error");
      await harness.ws.session.actions.reconnectServer();
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/srv/app");

      harness.sockets.at(-1)!.close();
      await expect
        .poll(() => harness.ws.session.servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("disconnected");

      await harness.ws.session.actions.switchServer("local");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/");
      await harness.ws.nav.actions.applyMutation(
        {
          dirs: ["/srv/app"],
          selectPath: "/srv/app/renamed.txt",
          removedPaths: ["/srv/app/old.txt"],
        },
        "nas",
      );
      expect(harness.ws.session.serverId).toBe("local");
      expect(harness.ws.nav.activePath).toBe("/");
      await expect
        .poll(() => harness.ws.clipbox.items[0]?.path, { timeout: 1000 })
        .toBe("/srv/app/renamed.txt");

      holdConnect = true;
      const switchNas = harness.ws.session.actions.switchServer("nas");
      await expect
        .poll(() => harness.ws.session.servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("connecting");
      await harness.run(() => harness.ws.session.actions.switchServer("local"));
      await harness.run(() => switchNas);
      expect(connectAborted).toBe(true);
      expect(harness.ws.session.servers.find((s) => s.id === "nas")?.status).toBe("disconnected");

      harness.setHref("http://127.0.0.1:10101/?path=%2Fetc");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/etc");

      harness.setHref("http://127.0.0.1:10101/?server=nas&path=%2Fsrv%2Fsub");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => releaseConnect !== null, { timeout: 1000 }).toBe(true);
      releaseConnect!();
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/srv/sub");
      expect(harness.ws.session.serverId).toBe("nas");
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("aborts overlapping dir refreshes, drops stale sibling columns immediately on uncached open, renders inline error on 502, and preserves focused outside readable parents", async () => {
    const harness = setupWorkspaceHarness(
      "http://127.0.0.1:10101/?path=%2Frestricted%2Fsecret.txt",
    );

    const secretFile = makeEntry("/restricted/secret.txt", { size: 77 });
    let serversCalls = 0;
    let firstLsAborted = false;
    let lsAttempt = 0;
    let failStatWith502 = false;
    let failBrokenDirWith502 = false;
    let releaseSecondLs: (() => void) | null = null;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        serversCalls += 1;
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/restricted/secret.txt") {
          return Promise.resolve(
            Response.json({
              activePath: secretFile.path,
              selected: secretFile,
              columns: [
                makeDir("/", [makeEntry("/restricted", { kind: "dir" })]),
                makeDir("/restricted", [], "Permission denied"),
              ],
            } satisfies ColumnsResponse),
          );
        }
        return Promise.resolve(Response.json(columnsPayload(path)));
      }
      if (url.startsWith("/api/ls?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/home/broken" && failBrokenDirWith502) {
          return Promise.resolve(Response.json({ error: "Tunnel lost" }, { status: 502 }));
        }
        if (path === "/home/fast") {
          return Promise.resolve(
            Response.json(makeDir("/home/fast", [makeEntry("/home/fast/x.txt")])),
          );
        }
        if (path === "/home/slow") {
          return new Promise<Response>((resolve) => {
            releaseSecondLs = () =>
              resolve(Response.json(makeDir("/home/slow", [makeEntry("/home/slow/a.txt")])));
          });
        }
        lsAttempt += 1;
        const attempt = lsAttempt;
        if (attempt === 1) {
          return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                firstLsAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
            setTimeout(
              () => resolve(Response.json(makeDir("/home", [makeEntry("/home/stale.txt")]))),
              200,
            );
          });
        }
        return new Promise<Response>((resolve) => {
          releaseSecondLs = () =>
            resolve(Response.json(makeDir("/home", [makeEntry("/home/fresh.txt")])));
        });
      }
      if (url === "/api/favorites") {
        return Promise.resolve(Response.json({ favorites: [] }));
      }
      if (url.startsWith("/api/stat?")) {
        if (failStatWith502) {
          return Promise.resolve(Response.json({ error: "Lost connection" }, { status: 502 }));
        }
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Promise.resolve(Response.json(makeEntry(path, { kind: "dir" })));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect
        .poll(() => harness.ws.nav.focused?.path, { timeout: 1000 })
        .toBe("/restricted/secret.txt");
      expect(harness.ws.nav.focused).toEqual(secretFile);

      await harness.ws.nav.actions.navigateTo("/");
      await expect.poll(() => harness.ws.nav.focused?.path, { timeout: 1000 }).toBe("/");

      await harness.ws.nav.actions.navigateTo("/home");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");
      const r1 = harness.ws.nav.actions.refreshWatchedDir("/home");
      const r2 = harness.ws.nav.actions.refreshWatchedDir("/home");
      expect(firstLsAborted).toBe(true);
      releaseSecondLs!();
      await Promise.all([r1, r2]);
      await expect
        .poll(() => harness.ws.nav.columns[1]?.entries.map((e) => e.name), { timeout: 1000 })
        .toEqual(["fresh.txt"]);

      // Open /home/fast, then click uncached /home/slow: /home/fast closes immediately on frame 0!
      await harness.ws.nav.actions.openEntry(makeEntry("/home/fast", { kind: "dir" }), 1, "single");
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home", "/home/fast"]);

      releaseSecondLs = null;
      harness.sync(() => {
        void harness.ws.nav.actions.openEntry(
          makeEntry("/home/slow", { kind: "dir" }),
          1,
          "single",
        );
      });
      // Stale sibling /home/fast is immediately removed while /home/slow loads
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(harness.ws.nav.loading).toBe(true);

      // Opening folder info while /home/slow is loading does not cancel or stall loading
      await expect.poll(() => releaseSecondLs !== null, { timeout: 1000 }).toBe(true);
      await harness.ws.nav.actions.openFolderInfo("/home");
      await expect.poll(() => harness.ws.nav.inspectFolder?.path, { timeout: 1000 }).toBe("/home");
      releaseSecondLs!();
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home", "/home/slow"]);
      expect(harness.ws.nav.loading).toBe(false);

      // If an uncached folder fails with HTTP 502, an inline error column renders instead of stale siblings
      failBrokenDirWith502 = true;
      const serversBefore502 = serversCalls;
      await harness.ws.nav.actions.openEntry(
        makeEntry("/home/broken", { kind: "dir" }),
        1,
        "single",
      );
      await expect
        .poll(() => harness.ws.nav.columns.at(-1), { timeout: 1000 })
        .toMatchObject({ path: "/home/broken", error: "Tunnel lost" });
      await expect.poll(() => serversCalls, { timeout: 1000 }).toBeGreaterThan(serversBefore502);

      failStatWith502 = true;
      const serversBeforeStat502 = serversCalls;
      await harness.ws.nav.actions.openFolderInfo("/home/slow");
      await expect.poll(() => serversCalls, { timeout: 1000 }).toBe(serversBeforeStat502 + 1);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("selectAll selects visible entries in active panel and skips filtered or error columns", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fa.txt");
    const homeEntries = [
      makeEntry("/home/.env"),
      makeEntry("/home/docs", { kind: "dir" }),
      makeEntry("/home/a.txt", { size: 10 }),
      makeEntry("/home/b.txt", { size: 20 }),
    ];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/locked/item") {
          return Promise.resolve(
            Response.json({
              activePath: path,
              selected: makeEntry(path),
              columns: [
                makeDir("/", [makeEntry("/locked", { kind: "dir" })]),
                makeDir("/locked", [], "Permission denied"),
              ],
            } satisfies ColumnsResponse),
          );
        }
        return Promise.resolve(
          Response.json({
            activePath: "/home/a.txt",
            selected: homeEntries[2]!,
            columns: [
              makeDir("/", [makeEntry("/home", { kind: "dir" })]),
              makeDir("/home", homeEntries),
            ],
          } satisfies ColumnsResponse),
        );
      }
      if (url === "/api/favorites") {
        return Promise.resolve(Response.json({ favorites: [] }));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.focused?.path, { timeout: 1000 }).toBe("/home/a.txt");

      harness.sync(() => {
        harness.ws.nav.actions.setShowHidden(false);
        harness.ws.nav.actions.selectAll();
      });
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/docs", "/home/a.txt", "/home/b.txt"]);
      expect(harness.ws.nav.focused?.path).toBe("/home/a.txt");

      harness.sync(() => harness.ws.nav.actions.resetSelectionToFocused());
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/a.txt"]);

      harness.sync(() => {
        harness.ws.nav.actions.setFilter("b");
        harness.ws.nav.actions.selectAll();
      });
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/b.txt"]);
      harness.sync(() => harness.ws.nav.actions.clearFilter());

      harness.sync(() => {
        harness.ws.nav.actions.setShowHidden(true);
        harness.ws.nav.actions.selectAll();
      });
      expect(harness.ws.nav.selectedPaths).toEqual([
        "/home/docs",
        "/home/.env",
        "/home/a.txt",
        "/home/b.txt",
      ]);

      await harness.ws.nav.actions.navigateTo("/locked/item");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/locked/item");
      harness.sync(() => harness.ws.nav.actions.selectAll("/locked"));
      expect(harness.ws.nav.selectedPaths).toEqual(["/locked/item"]);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("moveFocus supports first/last jumps, paged steps, and shift range extension", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fb.txt");
    const entries = ["a", "b", "c", "d", "e", "f"].map((n) => makeEntry(`/home/${n}.txt`));

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/columns?")) {
        return Promise.resolve(
          Response.json({
            activePath: "/home/b.txt",
            selected: entries[1]!,
            columns: [
              makeDir("/", [makeEntry("/home", { kind: "dir" })]),
              makeDir("/home", entries),
            ],
          } satisfies ColumnsResponse),
        );
      }
      if (url === "/api/favorites") {
        return Promise.resolve(Response.json({ favorites: [] }));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.focused?.path, { timeout: 1000 }).toBe("/home/b.txt");

      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("down", false, 3))).toBe(
        "/home/e.txt",
      );
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/e.txt"]);

      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("up", true, 2))).toBe(
        "/home/c.txt",
      );
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/c.txt", "/home/d.txt", "/home/e.txt"]);

      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("last", true))).toBe(
        "/home/f.txt",
      );
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/e.txt", "/home/f.txt"]);
      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("last", true))).toBeNull();

      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("first", false))).toBe(
        "/home/a.txt",
      );
      expect(harness.ws.nav.focused?.path).toBe("/home/a.txt");
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/e.txt", "/home/f.txt"]);
      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("first", false))).toBeNull();

      harness.sync(() => harness.ws.nav.actions.resetSelectionToFocused());
      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("last", false))).toBe(
        "/home/f.txt",
      );
      expect(harness.ws.nav.selectedPaths).toEqual(["/home/f.txt"]);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("restartServer waits for a new bootId on local, recovers 502 on remote, and aborts on server switch", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome");
    const servers: ServerInfo[] = [
      { id: "local", name: "Local", kind: "local", status: "connected" },
      { id: "hp", name: "HP", kind: "ssh", status: "disconnected", ssh: "hp", defaultPath: "/srv" },
    ];
    const counts = {
      localRestart: 0,
      localHealth: 0,
      hpRestart: 0,
      hpHealth: 0,
      hpConnect: 0,
      hpColumns: 0,
    };

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/servers") return Promise.resolve(Response.json({ servers }));
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url === "/api/favorites" || url === "/api/s/hp/favorites") {
        return Promise.resolve(Response.json({ favorites: [] }));
      }
      if (url.startsWith("/api/columns?")) {
        return Promise.resolve(Response.json(columnsPayload("/home")));
      }
      if (url.startsWith("/api/s/hp/columns?")) {
        counts.hpColumns += 1;
        return Promise.resolve(Response.json(columnsPayload("/srv")));
      }
      if (url === "/api/restart" && method === "POST") {
        counts.localRestart += 1;
        return Promise.resolve(Response.json({ ok: true, bootId: "boot-1" }, { status: 202 }));
      }
      if (url === "/api/health") {
        counts.localHealth += 1;
        if (counts.localHealth === 1) {
          return Promise.resolve(Response.json({ ok: true, bootId: "boot-1" }));
        }
        if (counts.localHealth === 2) return Promise.reject(new TypeError("Connection refused"));
        return Promise.resolve(Response.json({ ok: true, bootId: "boot-2" }));
      }
      if (url === "/api/servers/hp/connect" && method === "POST") {
        counts.hpConnect += 1;
        servers[1] = { ...servers[1]!, status: "connected" };
        return Promise.resolve(Response.json({ server: servers[1] }));
      }
      if (url === "/api/s/hp/restart" && method === "POST") {
        counts.hpRestart += 1;
        return Promise.resolve(Response.json({ ok: true, bootId: "hp-1" }, { status: 202 }));
      }
      if (url === "/api/s/hp/health") {
        counts.hpHealth += 1;
        if (counts.hpHealth === 1) {
          return Promise.resolve(Response.json({ error: "Lost connection" }, { status: 502 }));
        }
        return Promise.resolve(Response.json({ ok: true, bootId: "hp-2" }));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");

      await Promise.all([
        harness.ws.session.actions.restartServer({ pollMs: 5, timeoutMs: 1000 }),
        harness.ws.session.actions.restartServer({ pollMs: 5, timeoutMs: 1000 }),
      ]);
      expect(counts.localRestart).toBe(1);
      expect(counts.localHealth).toBe(3);
      expect(harness.getReloads()).toBe(1);

      await harness.ws.session.actions.switchServer("hp");
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/srv");
      const colsBefore = counts.hpColumns;
      await harness.ws.session.actions.restartServer({ pollMs: 5, timeoutMs: 1000 });
      expect(counts.hpRestart).toBe(1);
      expect(counts.hpConnect).toBe(2);
      expect(counts.hpColumns).toBeGreaterThan(colsBefore);
      expect(harness.getReloads()).toBe(1);

      counts.hpHealth = 0;
      const colsAfter = counts.hpColumns;
      const pending = harness.ws.session.actions.restartServer({ pollMs: 25, timeoutMs: 1000 });
      await harness.run(() => harness.ws.session.actions.switchServer("local"));
      await harness.run(() => pending);
      expect(harness.ws.session.serverId).toBe("local");
      expect(counts.hpColumns).toBe(colsAfter);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("manages Magic Folder search query lifecycle, multi-select, mutation invalidation, and vanished-parent cleanup", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fdocs");
    const docsDeepFile = makeEntry("/home/docs/sub/app.ts");
    const docsDeepOther = makeEntry("/home/docs/other/util.ts");
    let homeEntries = [makeEntry("/home/docs", { kind: "dir" }), makeEntry("/home/a.txt")];
    let searchResults: FsEntry[] = [docsDeepFile, docsDeepOther];
    let searchFetches = 0;

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url.startsWith("/api/columns?")) {
        return Promise.resolve(Response.json(columnsPayload("/home/docs")));
      }
      if (url.startsWith("/api/ls?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/home") return Promise.resolve(Response.json(makeDir("/home", homeEntries)));
        return Promise.resolve(Response.json(makeDir(path, [])));
      }
      if (url.startsWith("/api/search?")) {
        searchFetches += 1;
        const q = new URL(url, "http://127.0.0.1").searchParams.get("q") ?? "";
        return Promise.resolve(
          Response.json({
            dir: "/home",
            query: q,
            results: searchResults,
            capped: false,
          } satisfies SearchResponse),
        );
      }
      if (url === "/api/favorites") return Promise.resolve(Response.json({ favorites: [] }));
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/stat?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Promise.resolve(Response.json(makeEntry(path)));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home/docs");

      harness.sync(() =>
        harness.ws.nav.actions.openSearch("/home", { kind: "filter", query: "*.ts" }),
      );
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/"]);
      expect(harness.ws.nav.focused?.path).toBe("/home");
      expect(harness.ws.nav.selectedPaths).toEqual(["/home"]);
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("1");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("q")).toBe("*.ts");

      // Search results populate declaratively from /api/search useQuery
      await expect
        .poll(() => harness.ws.nav.searchEntries.map((e) => e.path), { timeout: 1000 })
        .toEqual([docsDeepFile.path, docsDeepOther.path]);

      // Updating regex & ignored replaces URL in place
      harness.sync(() =>
        harness.ws.nav.actions.updateSearch({ query: "^app", regex: true, ignored: true }),
      );
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("regex")).toBe("1");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("ignored")).toBe("1");
      await expect.poll(() => searchFetches, { timeout: 1000 }).toBeGreaterThanOrEqual(2);

      // Select search entries (single + shift-range + selectAll)
      harness.sync(() => {
        harness.ws.nav.actions.selectSearchEntry(docsDeepFile, "single");
        harness.ws.nav.actions.selectSearchEntry(docsDeepOther, "range");
      });
      expect(harness.ws.nav.focused?.path).toBe(docsDeepOther.path);
      expect(harness.ws.nav.selectedPaths).toEqual([docsDeepFile.path, docsDeepOther.path]);
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("path")).toBe(
        docsDeepOther.path,
      );
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("/home");

      harness.sync(() => harness.ws.nav.actions.selectAll());
      expect(harness.ws.nav.selectedPaths).toEqual([docsDeepFile.path, docsDeepOther.path]);

      // Mutation inside search root invalidates searchQuery automatically and focuses renamed item
      const renamedFile = makeEntry("/home/docs/sub/app-renamed.ts");
      searchResults = [renamedFile, docsDeepOther];
      const fetchesBeforeMutation = searchFetches;
      await harness.run(() =>
        harness.ws.nav.actions.applyMutation({
          dirs: ["/home/docs/sub"],
          selectPath: renamedFile.path,
          removedPaths: [docsDeepFile.path],
          entries: [renamedFile],
        }),
      );
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.focused?.path).toBe("/home/docs/sub/app-renamed.ts");
      await expect
        .poll(() => searchFetches, { timeout: 1000 })
        .toBeGreaterThan(fetchesBeforeMutation);

      // Deleting the focused search result falls back focus to search root in parent panel
      searchResults = [docsDeepOther];
      await harness.run(() =>
        harness.ws.nav.actions.applyMutation({
          dirs: ["/home/docs/sub"],
          removedPaths: [renamedFile.path],
        }),
      );
      expect(harness.ws.nav.focused?.path).toBe("/home");
      expect(harness.ws.nav.selectedPaths).toEqual(["/home"]);

      // Close search restores /home column with /home focused and strips search URL params
      harness.sync(() => harness.ws.nav.actions.closeSearch());
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home"]);
      expect(harness.ws.nav.searchRootPath).toBeNull();
      expect(harness.ws.nav.focused?.path).toBe("/home");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("search")).toBe(false);

      // Browser popstate back into search URL restores search session & selected result
      harness.setHref(
        "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs%2Fother%2Futil.ts&search=%2Fhome&q=%5Eutil&regex=1",
      );
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => harness.ws.nav.searchRootPath, { timeout: 1000 }).toBe("/home");
      expect(harness.ws.nav.search).toMatchObject({
        rootPath: "/home",
        query: "^util",
        kind: "filter",
        regex: true,
        ignored: false,
      });
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/"]);
      expect(harness.ws.nav.focused?.path).toBe("/home/docs/other/util.ts");

      // Searching root "/" keeps "/" column since "/" has no parent panel
      harness.sync(() => harness.ws.nav.actions.openSearch("/"));
      expect(harness.ws.nav.searchRootPath).toBe("/");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/"]);

      // Vanishing search root closes search cleanly and focuses neighbor in parent panel
      harness.sync(() => harness.ws.nav.actions.openSearch("/home/docs"));
      await expect.poll(() => harness.ws.nav.searchRootPath, { timeout: 1000 }).toBe("/home/docs");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home"]);
      homeEntries = [makeEntry("/home/a.txt")];
      await harness.run(() => harness.ws.nav.actions.refreshWatchedDir("/home"));
      expect(harness.ws.nav.searchRootPath).toBeNull();
      expect(harness.ws.nav.focused?.path).toBe("/home/a.txt");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("search")).toBe(false);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("caches AI search answers across mobile/history navigation without re-billing and seeds filter translations cleanly", async () => {
    const harness = setupWorkspaceHarness(
      "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs&search=1&q=what+files&ai=1&ignored=1",
    );
    const refFile = makeEntry("/home/docs/guide.md");
    const imgFile = makeEntry("/home/docs/logo.png");
    let aiCalls = 0;
    let searchCalls = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        return Promise.resolve(Response.json(columnsPayload(path)));
      }
      if (url === "/api/favorites") return Promise.resolve(Response.json({ favorites: [] }));
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: true }));
      }
      if (url === "/api/ai/search") {
        aiCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
        if (body.prompt === "recent images") {
          return Promise.resolve(
            Response.json({
              kind: "filter",
              query: "type:image",
              filter: { type: "image" },
              search: { dir: "/home/docs", query: "type:image", results: [imgFile], capped: false },
            } satisfies AiSearchResponse),
          );
        }
        return Promise.resolve(
          Response.json({
            kind: "answer",
            answer: "Found `guide.md`.",
            entries: [refFile],
          } satisfies AiSearchResponse),
        );
      }
      if (url.startsWith("/api/search?")) {
        searchCalls += 1;
        return Promise.resolve(
          Response.json({
            dir: "/home/docs",
            query: "type:image",
            results: [imgFile],
            capped: false,
          }),
        );
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      // Cold URL with ai=1 auto-runs AI search once and populates cached answer + referenced entries
      await expect
        .poll(() => harness.ws.nav.searchPanel.aiAnswer?.answer, { timeout: 1000 })
        .toBe("Found `guide.md`.");
      expect(aiCalls).toBe(1);
      expect(harness.ws.nav.searchEntries.map((e) => e.path)).toEqual([refFile.path]);

      // Selecting referenced file (simulating mobile tap -> Inspector) then clearing selection (mobile Back)
      // keeps aiAnswer cached at 0ms with 0 extra LLM calls!
      harness.sync(() => harness.ws.nav.actions.selectSearchEntry(refFile, "single"));
      expect(harness.ws.nav.focused?.path).toBe(refFile.path);
      harness.sync(() => harness.ws.nav.actions.clearSearchSelection());
      expect(harness.ws.nav.searchPanel.aiAnswer?.answer).toBe("Found `guide.md`.");
      expect(aiCalls).toBe(1);

      // Navigating away and hitting browser Back (popstate) restores cached AI answer with 0 extra LLM calls!
      await harness.run(() => harness.ws.nav.actions.navigateTo("/home"));
      expect(harness.ws.nav.search).toBeNull();
      harness.setHref(
        "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs&search=1&q=what+files&ai=1&ignored=1",
      );
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => harness.ws.nav.searchRootPath, { timeout: 1000 }).toBe("/home/docs");
      expect(harness.ws.nav.searchPanel.aiAnswer?.answer).toBe("Found `guide.md`.");
      expect(aiCalls).toBe(1);

      // Editing & saving a search result updates focused + searchEntries immediately via patchCachedEntry
      harness.sync(() => harness.ws.nav.actions.selectSearchEntry(refFile, "single"));
      expect(harness.ws.nav.focused?.mtimeMs).toBe(1000);
      const savedRefFile = makeEntry(refFile.path, { mtimeMs: 9876, size: 256 });
      await harness.run(async () => {
        harness.ws.nav.actions.updateEntry(savedRefFile);
        await Bun.sleep(0);
      });
      expect(harness.ws.nav.focused).toBe(savedRefFile);
      expect(harness.ws.nav.searchEntries[0]).toBe(savedRefFile);

      // refreshAll / WS reconnect preserves cached AI answer without blanking or re-billing
      harness.sync(() => harness.ws.nav.actions.refreshAll());
      await expect.poll(() => harness.ws.nav.loading, { timeout: 1000 }).toBe(false);
      expect(harness.ws.nav.searchPanel.aiAnswer?.answer).toBe("Found `guide.md`.");
      expect(aiCalls).toBe(1);

      // Typing the same text in filter mode does not resurrect aiAnswer over deterministic search
      harness.sync(() => harness.ws.nav.searchPanel.setInput("what files"));
      expect(harness.ws.nav.search?.kind).toBe("filter");
      expect(harness.ws.nav.searchPanel.aiAnswer).toBeNull();

      // Re-invoking a preset AI search (e.g. from Command Palette) re-runs cleanly
      harness.sync(() =>
        harness.ws.nav.actions.openSearch("/home/docs", { kind: "ai", query: "what files" }),
      );
      await expect
        .poll(() => harness.ws.nav.searchPanel.aiAnswer?.answer, { timeout: 1000 })
        .toBe("Found `guide.md`.");
      expect(aiCalls).toBe(2);

      // AI filter translation seeds QueryClient search cache directly without firing a duplicate /api/search
      await harness.run(() => harness.ws.nav.searchPanel.runAi("recent images"));
      expect(aiCalls).toBe(3);
      expect(searchCalls).toBe(1);
      expect(harness.ws.nav.search?.kind).toBe("filter");
      expect(harness.ws.nav.search?.query).toBe("type:image");
      expect(harness.ws.nav.searchEntries.map((e) => e.path)).toEqual([imgFile.path]);
    } finally {
      await unmount();
      harness.cleanup();
    }
  });

  test("continues folder Miller-column navigation inside Magic Folder search and restores branch URLs", async () => {
    const harness = setupWorkspaceHarness("http://127.0.0.1:10101/?path=%2Fhome");
    const docsDir = makeEntry("/home/docs", { kind: "dir" });
    const subDir = makeEntry("/home/docs/sub", { kind: "dir" });
    const appFile = makeEntry("/home/docs/sub/app.ts");
    const looseFile = makeEntry("/home/notes.md");

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/servers") {
        return Promise.resolve(
          Response.json({
            servers: [{ id: "local", name: "Local", kind: "local", status: "connected" }],
          }),
        );
      }
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/home/docs/sub/app.ts") {
          return Promise.resolve(
            Response.json({
              activePath: path,
              selected: appFile,
              columns: [
                makeDir("/", [makeEntry("/home", { kind: "dir" })]),
                makeDir("/home", [docsDir, looseFile]),
                makeDir("/home/docs", [subDir]),
                makeDir("/home/docs/sub", [appFile]),
              ],
            } satisfies ColumnsResponse),
          );
        }
        return Promise.resolve(Response.json(columnsPayload(path)));
      }
      if (url.startsWith("/api/ls?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/home/docs") {
          return Promise.resolve(Response.json(makeDir("/home/docs", [subDir])));
        }
        if (path === "/home/docs/sub") {
          return Promise.resolve(Response.json(makeDir("/home/docs/sub", [appFile])));
        }
        return Promise.resolve(Response.json(makeDir(path, [])));
      }
      if (url.startsWith("/api/search?")) {
        return Promise.resolve(
          Response.json({
            dir: "/home",
            query: "docs",
            results: [docsDir, looseFile],
            capped: false,
          } satisfies SearchResponse),
        );
      }
      if (url === "/api/favorites") return Promise.resolve(Response.json({ favorites: [] }));
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: false }));
      }
      if (url.startsWith("/api/stat?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === docsDir.path) return Promise.resolve(Response.json(docsDir));
        return Promise.resolve(Response.json(makeEntry(path)));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const unmount = await harness.mount();
    try {
      await expect.poll(() => harness.ws.nav.activePath, { timeout: 1000 }).toBe("/home");

      harness.sync(() =>
        harness.ws.nav.actions.openSearch("/home", { kind: "filter", query: "docs" }),
      );
      await expect.poll(() => harness.ws.nav.searchEntries.length, { timeout: 1000 }).toBe(2);

      harness.sync(() => harness.ws.nav.actions.selectSearchEntry(docsDir, "single"));
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home/docs"]);
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.focused?.path).toBe("/home/docs");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("path")).toBe(
        "/home/docs",
      );
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("/home");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("open")).toBe(false);

      expect(harness.sync(() => harness.ws.nav.actions.stepIntoSearchFolder())).toBe(
        "/home/docs/sub",
      );
      await expect
        .poll(() => harness.ws.nav.columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home/docs", "/home/docs/sub"]);
      expect(harness.ws.nav.searchRootPath).toBe("/home");

      await harness.run(() => harness.ws.nav.actions.openEntry(appFile, 2, "single"));
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);
      expect(harness.ws.nav.focused?.path).toBe("/home/docs/sub/app.ts");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("open")).toBe(
        "/home/docs",
      );

      // Moving left from [docs/sub] -> [docs] -> Search panel stays inside Search
      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("left"))).toBe("/home/docs/sub");
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.sync(() => harness.ws.nav.actions.moveFocus("left"))).toBe("/home/docs");
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/", "/home/docs"]);

      // Selecting a file in Search collapses suffix columns back to prefix + file preview
      harness.sync(() => harness.ws.nav.actions.selectSearchEntry(looseFile, "single"));
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/"]);
      expect(harness.ws.nav.focused?.path).toBe("/home/notes.md");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("open")).toBe(false);

      // Reload/popstate of deep suffix URL restores prefix + suffix branch + focused item
      harness.setHref(
        "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs%2Fsub%2Fapp.ts&search=%2Fhome&open=%2Fhome%2Fdocs&q=docs",
      );
      harness.fakeWindow.dispatch("popstate");
      await expect
        .poll(() => harness.ws.nav.focused?.path, { timeout: 1000 })
        .toBe("/home/docs/sub/app.ts");
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);

      // Refresh preserves Search + open suffix branch
      harness.sync(() => harness.ws.nav.actions.refreshAll());
      await expect.poll(() => harness.ws.nav.loading, { timeout: 1000 }).toBe(false);
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);

      // Deleting the opened search-branch folder prunes suffix columns cleanly
      await harness.run(() =>
        harness.ws.nav.actions.applyMutation({
          dirs: ["/home"],
          removedPaths: ["/home/docs"],
        }),
      );
      expect(harness.ws.nav.searchRootPath).toBe("/home");
      expect(harness.ws.nav.columns.map((c) => c.path)).toEqual(["/"]);

      // Clicking a prefix column entry to the left of Search closes Search normally
      await harness.ws.nav.actions.openEntry(makeEntry("/home", { kind: "dir" }), 0, "single");
      await expect.poll(() => harness.ws.nav.searchRootPath, { timeout: 1000 }).toBeNull();
    } finally {
      await unmount();
      harness.cleanup();
    }
  });
});
