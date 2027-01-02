import { describe, expect, test } from "bun:test";
import { CLIPBOX_STORAGE_KEY } from "../src/client/clipbox";
import { getColumnVisibleEntries } from "../src/client/hooks/columnFilters";
import { resetSelection } from "../src/client/hooks/selection";
import type { ActivityContext, ActivityResult } from "../src/client/hooks/useActivities";
import { createInitialCursor, reconcileWatchedDir } from "../src/client/hooks/useNavigation";
import { createWorkspaceController } from "../src/client/hooks/useWorkspace";
import {
  createIoQueryClient,
  evictCachedSubtree,
  patchCachedEntry,
  queryKeys,
  resolveCachedEntry,
  seedCachedEntry,
} from "../src/client/query";
import { createStore, readUrlLocation, writeUrlLocation } from "../src/client/store";
import type { ColumnsResponse, DirListing, FsEntry, ServerInfo } from "../src/shared/types";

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

describe("store, url & navigation transitions", () => {
  test("createStore notifies on change, skips no-op updates, and supports unsubscribe", () => {
    const store = createStore({ count: 1 });
    let calls = 0;
    const unsub = store.subscribe(() => {
      calls += 1;
    });

    store.set((s) => s);
    expect(calls).toBe(0);

    store.set({ count: 2 });
    expect(store.get().count).toBe(2);
    expect(calls).toBe(1);

    unsub();
    store.set({ count: 3 });
    expect(calls).toBe(1);
  });

  test("session serializes favorite mutations and suppresses stale GET refreshes", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome");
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/home");
      favOrder.length = 0;

      const first = ctrl.actions.toggleFavorites(["/a"], true);
      const second = ctrl.actions.toggleFavorites(["/b"], true);
      // Refresh while mutations are queued must be skipped rather than clobbering state
      await ctrl.actions.refreshFavorites();
      expect(favOrder).toEqual(["POST"]);

      releaseFirstPost!();
      await Promise.all([first, second]);
      expect(favOrder).toEqual(["POST", "POST"]);
      expect(ctrl.session.store.get().favorites.map((f) => f.path)).toEqual(["/a", "/b"]);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("reconcileWatchedDir updates inspector, truncates vanished children, and handles vanished focused fallback", () => {
    const a = makeEntry("/dir/a.txt", { size: 10 });
    const aUpdated = makeEntry("/dir/a.txt", { size: 99, mtimeMs: 2000 });
    const b = makeEntry("/dir/b.txt", { size: 20 });
    const dirEntry = makeEntry("/dir", { kind: "dir" });
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const subUpdated = makeEntry("/dir/sub", { kind: "dir", mtimeMs: 3000 });
    const prevCol = makeDir("/dir", [sub, a, b]);
    const base = {
      ...createInitialCursor(false),
      dirPaths: ["/", "/dir"],
      focusedPath: a.path,
      activePath: a.path,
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
    expect(res1?.cursor.dirPaths).toEqual(["/", "/dir"]);
    expect(res1?.cursor.focusedPath).toBe(a.path);
    expect(res1?.cursor.inspectPath).toBe(sub.path);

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
    expect(res2?.focusFallback?.colIdx).toBe(1);
    expect(res2?.focusFallback?.entry?.path).toBe(b.path);
    expect(res2?.cursor.focusedPath).toBe(b.path);
    expect(res2?.cursor.selection.selectedPaths).toEqual([b.path]);
    expect(res2?.cursor.inspectPath).toBeNull();

    // Vanished open child column truncates columns and falls back inside parent
    const nested = {
      ...createInitialCursor(false),
      dirPaths: ["/", "/dir", "/dir/sub"],
      focusedPath: "/dir/sub/x.txt",
      activePath: "/dir/sub/x.txt",
      selection: resetSelection("/dir/sub/x.txt"),
      inspectPath: sub.path,
    };
    const res3 = reconcileWatchedDir(nested, "/dir", prevCol, makeDir("/dir", [a, b]));
    expect(res3?.cursor.dirPaths).toEqual(["/", "/dir"]);
    expect(res3?.focusFallback?.colIdx).toBe(1);
    expect(res3?.focusFallback?.entry?.path).toBe(a.path);
    expect(res3?.cursor.focusedPath).toBe(a.path);
    expect(res3?.cursor.inspectPath).toBeNull();
  });

  test("readUrlLocation and writeUrlLocation track serverId, path, and history ioPrev state", () => {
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
    const fakeWindow = {
      get location() {
        const u = new URL(href);
        return { pathname: u.pathname, search: u.search };
      },
      history: historyObj,
    };
    (globalThis as { window: unknown }).window = fakeWindow;

    try {
      expect(readUrlLocation()).toEqual({ serverId: "local", path: "/src" });

      writeUrlLocation("/srv/app", "nas", false);
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/srv/app" });
      expect(new URL(href).searchParams.get("root")).toBeNull();
      expect(historyObj.state).toEqual({
        ioPath: "/srv/app",
        ioServerId: "nas",
        ioPrevPath: "/src",
        ioPrevServerId: "local",
      });

      writeUrlLocation("/srv/next", "nas", true);
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/srv/next" });
      expect(historyObj.state).toEqual({
        ioPath: "/srv/next",
        ioServerId: "nas",
        ioPrevPath: "/src",
        ioPrevServerId: "local",
      });

      writeUrlLocation("/home", "local", false);
      expect(new URL(href).searchParams.has("server")).toBe(false);
      expect(readUrlLocation()).toEqual({ serverId: "local", path: "/home" });

      // Search state serialization & restoration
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
      expect(historyObj.state).toMatchObject({
        ioPath: "/home/docs/app.ts",
        ioServerId: "nas",
        ioPrevPath: "/home/docs",
        ioPrevServerId: "local",
        ioPrevSearch: { root: "/home/docs", query: "*.ts", kind: "filter" },
      });

      // Redundant open === path is omitted cleanly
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

      // Clearing search removes search/open/q/regex/ai/ignored params cleanly
      writeUrlLocation("/home/docs", "nas", false, null);
      for (const k of ["search", "open", "q", "regex", "ai", "ignored"]) {
        expect(new URL(href).searchParams.has(k)).toBe(false);
      }
      expect(readUrlLocation()).toEqual({ serverId: "nas", path: "/home/docs" });
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = prevWindow;
      }
    }
  });

  test("query cache helpers isolate servers, patch parent listings, and evict subtrees cleanly", () => {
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

      evictCachedSubtree(qc, "local", ["/dir"]);
      expect(qc.getQueryData(queryKeys.ls("local", "/dir"))).toBeUndefined();
      expect(qc.getQueryData(queryKeys.ls("local", "/dir/sub"))).toBeUndefined();
      expect(qc.getQueryData(queryKeys.text("local", "/dir/a.txt", 100))).toBeUndefined();
      // Other server's identical path is untouched
      expect(resolveCachedEntry(qc, "nas", "/dir/a.txt")).toBe(nasA);
    } finally {
      qc.clear();
    }
  });
});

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

function setupControllerHarness(initialHref: string) {
  const prevWindow = (globalThis as { window?: unknown }).window;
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

  const cleanup = () => {
    globalThis.fetch = prevFetch;
    globalThis.WebSocket = prevWebSocket;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window: unknown }).window = prevWindow;
    if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage: unknown }).localStorage = prevStorage;
  };

  return {
    setHref: (next: string) => {
      href = next;
    },
    getReloads: () => reloads,
    pushHistory,
    storageMap,
    sockets,
    fakeWindow,
    runActivity,
    cleanup,
  };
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

describe("unified workspace controller", () => {
  test("syncs history, client-side prefs, cache hits, watches, clipbox across servers, and remounts cleanly", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome");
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    // Simulate StrictMode double-mount: unmount must drop listeners/state before second mount
    const unmountFirst = ctrl.mount();
    unmountFirst();
    expect(harness.fakeWindow.listenerCount("popstate")).toBe(0);

    const unmount = ctrl.mount();
    try {
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/home");
      expect(harness.fakeWindow.listenerCount("popstate")).toBe(1);

      // Both local and already-connected NAS clipbox items finish refreshing without aborting each other
      await expect
        .poll(() => ctrl.clipbox.store.get().every((item) => item.entry !== null), {
          timeout: 1000,
        })
        .toBe(true);

      // Toggling dotfiles & sort runs synchronously client-side with 0 HTTP requests
      const reqCountBeforePrefs = requestedUrls.length;
      ctrl.actions.setShowHidden(false);
      ctrl.actions.setSortBy("size");
      expect(requestedUrls.length).toBe(reqCountBeforePrefs);
      const homeCol = ctrl.nav.store.get().columns.find((c) => c.path === "/home")!;
      expect(
        getColumnVisibleEntries(homeCol, {}, ctrl.nav.store.get().prefs).map((e) => e.name),
      ).toEqual(["docs", "a.txt"]);

      // Opening a dotfolder then hiding dotfiles collapses synchronously with 0 HTTP requests
      ctrl.actions.setShowHidden(true);
      await ctrl.actions.openEntry(makeEntry("/home/.git", { kind: "dir" }), 1, "single");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home", "/home/.git"]);
      const reqsBeforeHideDotdir = requestedUrls.length;
      ctrl.actions.setShowHidden(false);
      expect(requestedUrls.length).toBe(reqsBeforeHideDotdir);
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(ctrl.nav.store.get().activePath).toBe("/home");
      expect(ctrl.nav.store.get().focused).toBeNull();

      // Revisiting a closed folder paints optimistically at 0ms AND revalidates via /api/ls so external changes appear
      const docsEntry = makeEntry("/home/docs", { kind: "dir" });
      await ctrl.actions.openEntry(docsEntry, 1, "single");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home", "/home/docs"]);
      expect(ctrl.nav.store.get().columns[2]!.entries.map((e) => e.name)).toEqual(["readme.md"]);

      await ctrl.actions.openEntry(makeEntry("/home/a.txt"), 1, "single");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home"]);

      docsVersion = 2;
      const lsBeforeRevisit = requestedUrls.filter((u) => u.startsWith("/api/ls?")).length;
      const revisitPromise = ctrl.actions.openEntry(docsEntry, 1, "single");
      // Optimistic preview mounts synchronously before /api/ls resolves
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home", "/home/docs"]);
      await revisitPromise;
      await expect
        .poll(() => ctrl.nav.store.get().columns[2]?.entries.map((e) => e.name), { timeout: 1000 })
        .toEqual(["readme.md", "new.md"]);
      expect(requestedUrls.filter((u) => u.startsWith("/api/ls?")).length).toBe(
        lsBeforeRevisit + 1,
      );

      // Switching to NAS pushes the resolved URL once and preserves client prefs
      await ctrl.actions.switchServer("nas");
      expect(harness.pushHistory.at(-1)).toBe(
        "http://127.0.0.1:10101/?path=%2Fsrv%2Fapp&server=nas",
      );
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/srv/app");
      expect(ctrl.nav.store.get().prefs).toEqual({
        showHidden: false,
        sortBy: "size",
        sortDir: "asc",
      });

      const nasSocket = harness.sockets.at(-1)!;
      expect(nasSocket.sent.at(-1)).toBe(
        JSON.stringify({ type: "watch", dirs: ["/", "/srv", "/srv/app"] }),
      );

      // Metadata-only column updates patch columns/focused/inspectFolder without emitting redundant watch frames
      const watchCountBefore = nasSocket.sent.length;
      const rootColBefore = ctrl.nav.store.get().columns[0];
      const inspectedApp = makeEntry("/srv/app", { kind: "dir", mtimeMs: 1234 });
      ctrl.actions.setInspectFolder(inspectedApp);
      expect(ctrl.nav.store.get().focused).toBe(inspectedApp);
      const patchedApp = makeEntry("/srv/app", { kind: "dir", mtimeMs: 9999 });
      ctrl.actions.updateEntry(patchedApp);
      expect(nasSocket.sent.length).toBe(watchCountBefore);
      expect(ctrl.nav.store.get().columns[0]).toBe(rootColBefore);
      expect(ctrl.nav.store.get().focused).toBe(patchedApp);
      expect(ctrl.nav.store.get().inspectFolder).toBe(patchedApp);
      expect(ctrl.nav.store.get().columns[1]!.entries.find((e) => e.path === "/srv/app")).toBe(
        patchedApp,
      );

      // Stale entry updates from another server are ignored
      ctrl.actions.updateEntry(makeEntry("/srv/app", { kind: "dir", mtimeMs: 1 }), "local");
      expect(ctrl.nav.store.get().focused).toBe(patchedApp);
      expect(ctrl.nav.store.get().inspectFolder).toBe(patchedApp);

      // Remote WS close marks wsConnected false and refreshes server status
      nasStatus = { ...nasStatus, status: "error", error: "tunnel lost" };
      nasSocket.close();
      await expect.poll(() => ctrl.session.store.get().wsConnected, { timeout: 1000 }).toBe(false);
      await expect
        .poll(() => ctrl.session.store.get().servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("error");

      // Switching back to Local restores lastPathByServer (/home/docs)
      await ctrl.actions.switchServer("local");
      expect(harness.pushHistory.at(-1)).toBe("http://127.0.0.1:10101/?path=%2Fhome%2Fdocs");
      await expect
        .poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 })
        .toBe("/home/docs");
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("preserves defaultPath across failed connect retry, isolates stale server mutations, aborts connect on switch, and handles popstate", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?server=nas");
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();

    try {
      // Initial remote connect fails; retrying must still load nas.defaultPath (/srv/app)
      await expect
        .poll(() => ctrl.session.store.get().servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("error");
      await ctrl.actions.reconnectServer();
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/srv/app");

      // Remote tunnel disconnects -> server state returns to disconnected
      harness.sockets.at(-1)!.close();
      await expect
        .poll(() => ctrl.session.store.get().servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("disconnected");

      // Switch to Local, then apply a delayed NAS mutation: must update NAS clipbox without hijacking Local
      await ctrl.actions.switchServer("local");
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/");
      await ctrl.actions.applyMutation(
        {
          dirs: ["/srv/app"],
          selectPath: "/srv/app/renamed.txt",
          removedPaths: ["/srv/app/old.txt"],
        },
        "nas",
      );
      expect(ctrl.session.store.get().serverId).toBe("local");
      expect(ctrl.nav.store.get().activePath).toBe("/");
      expect(ctrl.clipbox.store.get()[0]?.path).toBe("/srv/app/renamed.txt");

      // Aborting an in-flight SSH connect on switch rolls NAS status back from connecting
      holdConnect = true;
      const switchNas = ctrl.actions.switchServer("nas");
      await expect
        .poll(() => ctrl.session.store.get().servers.find((s) => s.id === "nas")?.status, {
          timeout: 1000,
        })
        .toBe("connecting");
      await ctrl.actions.switchServer("local");
      await switchNas;
      expect(connectAborted).toBe(true);
      expect(ctrl.session.store.get().servers.find((s) => s.id === "nas")?.status).toBe(
        "disconnected",
      );

      // Same-server and cross-server popstate use the single listener cleanly
      harness.setHref("http://127.0.0.1:10101/?path=%2Fetc");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/etc");

      harness.setHref("http://127.0.0.1:10101/?server=nas&path=%2Fsrv%2Fsub");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => releaseConnect !== null, { timeout: 1000 }).toBe(true);
      releaseConnect!();
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/srv/sub");
      expect(ctrl.session.store.get().serverId).toBe("nas");
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("aborts overlapping dir refreshes, reports 502 to refreshServers, and preserves focused outside readable parents", async () => {
    const harness = setupControllerHarness(
      "http://127.0.0.1:10101/?path=%2Frestricted%2Fsecret.txt",
    );

    const secretFile = makeEntry("/restricted/secret.txt", { size: 77 });
    let serversCalls = 0;
    let firstLsAborted = false;
    let lsAttempt = 0;
    let failStatWith502 = false;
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
      if (url.startsWith("/api/columns?")) {
        const path = new URL(url, "http://127.0.0.1").searchParams.get("path") || "/";
        if (path === "/restricted/secret.txt") {
          // Execute-only parent dir: stat(target) succeeds while readdir(parent) returns Permission denied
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      // Focused entry is preserved even when its parent column failed with Permission denied
      await expect
        .poll(() => ctrl.nav.store.get().focused?.path, { timeout: 1000 })
        .toBe("/restricted/secret.txt");
      expect(ctrl.nav.store.get().focused).toEqual(secretFile);

      // Root focus is also preserved directly in NavigationState
      await ctrl.actions.navigateTo("/");
      expect(ctrl.nav.store.get().focused?.path).toBe("/");

      // Overlapping refreshWatchedDir calls abort the older in-flight /api/ls so latest wins
      await ctrl.actions.navigateTo("/home");
      const r1 = ctrl.nav.refreshWatchedDir("/home");
      const r2 = ctrl.nav.refreshWatchedDir("/home");
      expect(firstLsAborted).toBe(true);
      releaseSecondLs!();
      await Promise.all([r1, r2]);
      expect(ctrl.nav.store.get().columns[1]!.entries.map((e) => e.name)).toEqual(["fresh.txt"]);

      // Opening folder info while a folder column is still loading must not cancel or stall loading
      releaseSecondLs = null;
      const openSlow = ctrl.actions.openEntry(
        makeEntry("/home/slow", { kind: "dir" }),
        1,
        "single",
      );
      await expect.poll(() => releaseSecondLs !== null, { timeout: 1000 }).toBe(true);
      await ctrl.actions.openFolderInfo("/home");
      expect(ctrl.nav.store.get().inspectFolder?.path).toBe("/home");
      releaseSecondLs!();
      await openSlow;
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home", "/home/slow"]);
      expect(ctrl.nav.store.get().loading).toBe(false);

      // HTTP 502 from navigation requests triggers refreshServers
      const serversBefore502 = serversCalls;
      failStatWith502 = true;
      await ctrl.actions.openFolderInfo("/home/slow");
      await expect.poll(() => serversCalls, { timeout: 1000 }).toBe(serversBefore502 + 1);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("selectAll selects visible entries in active panel and skips filtered or error columns", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fa.txt");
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect
        .poll(() => ctrl.nav.store.get().focused?.path, { timeout: 1000 })
        .toBe("/home/a.txt");

      // Respects hidden-files preference and preserves focused item
      ctrl.actions.setShowHidden(false);
      ctrl.actions.selectAll();
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual([
        "/home/docs",
        "/home/a.txt",
        "/home/b.txt",
      ]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/a.txt");

      // Esc / resetSelectionToFocused returns selection back to focused entry
      ctrl.actions.resetSelectionToFocused();
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/a.txt"]);

      // Skips when the target column has an active filter
      ctrl.actions.setFilter("b");
      ctrl.actions.selectAll();
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/b.txt"]);
      ctrl.actions.clearFilter();

      // Re-showing dotfiles includes them in selectAll
      ctrl.actions.setShowHidden(true);
      ctrl.actions.selectAll();
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual([
        "/home/docs",
        "/home/.env",
        "/home/a.txt",
        "/home/b.txt",
      ]);

      // Skips columns with inline errors
      await ctrl.actions.navigateTo("/locked/item");
      ctrl.actions.selectAll("/locked");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/locked/item"]);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("moveFocus supports first/last jumps, paged steps, and shift range extension", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fb.txt");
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect
        .poll(() => ctrl.nav.store.get().focused?.path, { timeout: 1000 })
        .toBe("/home/b.txt");

      // Paged step clamps cleanly and expands range with Shift
      expect(ctrl.actions.moveFocus("down", false, 3)).toBe("/home/e.txt");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/e.txt"]);

      expect(ctrl.actions.moveFocus("up", true, 2)).toBe("/home/c.txt");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual([
        "/home/c.txt",
        "/home/d.txt",
        "/home/e.txt",
      ]);

      // Shift+End / Shift+Home jump to boundaries while extending from anchor (/home/e.txt)
      expect(ctrl.actions.moveFocus("last", true)).toBe("/home/f.txt");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/e.txt", "/home/f.txt"]);
      expect(ctrl.actions.moveFocus("last", true)).toBeNull();

      // Plain Home moves focus to /home/a.txt while preserving multi-selection until reset
      expect(ctrl.actions.moveFocus("first", false)).toBe("/home/a.txt");
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/a.txt");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/e.txt", "/home/f.txt"]);
      expect(ctrl.actions.moveFocus("first", false)).toBeNull();

      ctrl.actions.resetSelectionToFocused();
      expect(ctrl.actions.moveFocus("last", false)).toBe("/home/f.txt");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home/f.txt"]);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("restartServer waits for a new bootId on local, recovers 502 on remote, and aborts on server switch", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome");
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
        // First poll sees old bootId, second sees server down, third sees new bootId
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
        // First poll hits 502 (tunnel dropped mid-restart); after reconnect, returns new bootId
        if (counts.hpHealth === 1) {
          return Promise.resolve(Response.json({ error: "Lost connection" }, { status: 502 }));
        }
        return Promise.resolve(Response.json({ ok: true, bootId: "hp-2" }));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/home");

      // Overlapping local restart calls coalesce; reload runs only after bootId changes
      await Promise.all([
        ctrl.actions.restartServer({ pollMs: 5, timeoutMs: 1000 }),
        ctrl.actions.restartServer({ pollMs: 5, timeoutMs: 1000 }),
      ]);
      expect(counts.localRestart).toBe(1);
      expect(counts.localHealth).toBe(3);
      expect(harness.getReloads()).toBe(1);

      // Remote restart recovers from 502 by reconnecting and refreshing columns without reloading page
      await ctrl.actions.switchServer("hp");
      const colsBefore = counts.hpColumns;
      await ctrl.actions.restartServer({ pollMs: 5, timeoutMs: 1000 });
      expect(counts.hpRestart).toBe(1);
      expect(counts.hpConnect).toBe(2);
      expect(counts.hpColumns).toBeGreaterThan(colsBefore);
      expect(harness.getReloads()).toBe(1);

      // Switching away mid-remote-restart aborts polling cleanly without refreshing the old server
      counts.hpHealth = 0;
      const colsAfter = counts.hpColumns;
      const pending = ctrl.actions.restartServer({ pollMs: 25, timeoutMs: 1000 });
      await ctrl.actions.switchServer("local");
      await pending;
      expect(ctrl.session.store.get().serverId).toBe("local");
      expect(counts.hpColumns).toBe(colsAfter);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("manages Magic Folder search column lifecycle, multi-select, mutations, and vanished-parent cleanup", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome%2Fdocs");
    const docsDeepFile = makeEntry("/home/docs/sub/app.ts");
    const docsDeepOther = makeEntry("/home/docs/other/util.ts");
    let homeEntries = [makeEntry("/home/docs", { kind: "dir" }), makeEntry("/home/a.txt")];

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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect
        .poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 })
        .toBe("/home/docs");

      // Open search on /home: hides /home's children column, places search after / with /home focused
      ctrl.actions.openSearch("/home", { kind: "filter", query: "*.ts" });
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home"]);
      expect(ctrl.nav.store.get().search?.query).toBe("*.ts");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("1");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("q")).toBe("*.ts");

      // Updating regex & ignored replaces URL in place
      ctrl.actions.updateSearch({ query: "^app", regex: true, ignored: true });
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("regex")).toBe("1");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("ignored")).toBe("1");

      // Seed search results across subdirectories and select both
      ctrl.actions.setSearchEntries([docsDeepFile, docsDeepOther]);
      ctrl.actions.selectSearchEntry(docsDeepFile, "single");
      ctrl.actions.selectSearchEntry(docsDeepOther, "range");
      expect(ctrl.nav.store.get().focused?.path).toBe(docsDeepOther.path);
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual([
        docsDeepFile.path,
        docsDeepOther.path,
      ]);
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("path")).toBe(
        docsDeepOther.path,
      );
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("/home");

      // Select all works across search entries
      ctrl.actions.selectAll();
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual([
        docsDeepFile.path,
        docsDeepOther.path,
      ]);

      // Mutation inside search root keeps SearchColumn open and bumps refresh token
      const seqBefore = ctrl.nav.store.get().searchRefreshSeq;
      await ctrl.actions.applyMutation({
        dirs: ["/home/docs/sub"],
        selectPath: "/home/docs/sub/app-renamed.ts",
        removedPaths: [docsDeepFile.path],
      });
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().searchRefreshSeq).toBe(seqBefore + 1);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs/sub/app-renamed.ts");

      // Deleting the focused search result falls back focus to search root in parent panel
      await ctrl.actions.applyMutation({
        dirs: ["/home/docs/sub"],
        removedPaths: ["/home/docs/sub/app-renamed.ts"],
      });
      expect(ctrl.nav.store.get().focused?.path).toBe("/home");
      expect(ctrl.nav.store.get().selection.selectedPaths).toEqual(["/home"]);

      // Close search restores /home column with /home focused and strips search URL params
      ctrl.actions.closeSearch();
      expect(ctrl.nav.store.get().searchRootPath).toBeNull();
      expect(ctrl.nav.store.get().searchEntries).toEqual([]);
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("search")).toBe(false);
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("q")).toBe(false);

      // Browser popstate back into search URL restores search session & selected result
      harness.setHref(
        "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs%2Fother%2Futil.ts&search=%2Fhome&q=%5Eutil&regex=1",
      );
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => ctrl.nav.store.get().searchRootPath, { timeout: 1000 }).toBe("/home");
      expect(ctrl.nav.store.get().search).toMatchObject({
        rootPath: "/home",
        query: "^util",
        kind: "filter",
        regex: true,
        ignored: false,
      });
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs/other/util.ts");

      // Searching root "/" keeps "/" column since "/" has no parent panel
      ctrl.actions.openSearch("/");
      expect(ctrl.nav.store.get().searchRootPath).toBe("/");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/"]);

      // Vanishing search root closes search cleanly and focuses neighbor in parent panel
      ctrl.actions.openSearch("/home/docs");
      await expect
        .poll(() => ctrl.nav.store.get().searchRootPath, { timeout: 1000 })
        .toBe("/home/docs");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs");
      homeEntries = [makeEntry("/home/a.txt")];
      await ctrl.nav.refreshWatchedDir("/home");
      expect(ctrl.nav.store.get().searchRootPath).toBeNull();
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/a.txt");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("search")).toBe(false);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("restores search state directly from initial URL on page load", async () => {
    const harness = setupControllerHarness(
      "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs&search=1&q=what+files&ai=1&ignored=1",
    );
    const colsRequested: string[] = [];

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
        colsRequested.push(path);
        return Promise.resolve(Response.json(columnsPayload(path)));
      }
      if (url === "/api/favorites") return Promise.resolve(Response.json({ favorites: [] }));
      if (url === "/api/searches") {
        return Promise.resolve(Response.json({ searches: [], aiConfigured: true }));
      }
      return Promise.resolve(Response.json({ error: `Unhandled ${url}` }, { status: 404 }));
    }) as typeof fetch;

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect
        .poll(() => ctrl.nav.store.get().searchRootPath, { timeout: 1000 })
        .toBe("/home/docs");
      expect(colsRequested).toEqual(["/home/docs"]);
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs");
      expect(ctrl.nav.store.get().search).toMatchObject({
        rootPath: "/home/docs",
        query: "what files",
        kind: "ai",
        regex: false,
        ignored: true,
      });
      expect(ctrl.nav.store.get().search?.aiRunSeq).toBeGreaterThan(0);
    } finally {
      unmount();
      harness.cleanup();
    }
  });

  test("continues folder Miller-column navigation inside Magic Folder search and restores branch URLs", async () => {
    const harness = setupControllerHarness("http://127.0.0.1:10101/?path=%2Fhome");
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
        if (path === "/home/docs")
          return Promise.resolve(Response.json(makeDir("/home/docs", [subDir])));
        if (path === "/home/docs/sub") {
          return Promise.resolve(Response.json(makeDir("/home/docs/sub", [appFile])));
        }
        if (path === "/home/docs/other") return Promise.resolve(Response.json(makeDir(path, [])));
        return Promise.resolve(Response.json(makeDir(path, [])));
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

    const ctrl = createWorkspaceController({ runActivity: harness.runActivity });
    const unmount = ctrl.mount();
    try {
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/home");

      ctrl.actions.openSearch("/home", { kind: "filter", query: "docs" });
      ctrl.actions.setSearchEntries([docsDir, looseFile]);

      // Selecting a folder match in Search opens its column to the right without closing Search
      ctrl.actions.selectSearchEntry(docsDir, "single");
      await expect
        .poll(() => ctrl.nav.store.get().columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home/docs"]);
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("path")).toBe(
        "/home/docs",
      );
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("search")).toBe("/home");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("open")).toBe(false);

      // Stepping into the suffix folder and drilling down preserves Search and encodes &open=
      expect(ctrl.actions.stepIntoSearchFolder()).toBe("/home/docs/sub");
      await expect
        .poll(() => ctrl.nav.store.get().columns.map((c) => c.path), { timeout: 1000 })
        .toEqual(["/", "/home/docs", "/home/docs/sub"]);
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");

      await ctrl.actions.openEntry(appFile, 2, "single");
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/docs/sub/app.ts");
      expect(new URLSearchParams(harness.fakeWindow.location.search).get("open")).toBe(
        "/home/docs",
      );

      // Moving left from [docs/sub] -> [docs] -> Search panel stays inside Search
      expect(ctrl.actions.moveFocus("left")).toBe("/home/docs/sub");
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.actions.moveFocus("left")).toBe("/home/docs");
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/", "/home/docs"]);

      // Selecting a file in Search collapses suffix columns back to prefix + file preview
      ctrl.actions.selectSearchEntry(looseFile, "single");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/"]);
      expect(ctrl.nav.store.get().focused?.path).toBe("/home/notes.md");
      expect(new URLSearchParams(harness.fakeWindow.location.search).has("open")).toBe(false);

      // Reload/popstate of deep suffix URL restores prefix + suffix branch + focused item
      harness.setHref(
        "http://127.0.0.1:10101/?path=%2Fhome%2Fdocs%2Fsub%2Fapp.ts&search=%2Fhome&open=%2Fhome%2Fdocs&q=docs",
      );
      harness.fakeWindow.dispatch("popstate");
      await expect
        .poll(() => ctrl.nav.store.get().focused?.path, { timeout: 1000 })
        .toBe("/home/docs/sub/app.ts");
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);

      // Refresh preserves Search + open suffix branch
      ctrl.actions.refreshAll();
      await expect.poll(() => ctrl.nav.store.get().loading, { timeout: 1000 }).toBe(false);
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual([
        "/",
        "/home/docs",
        "/home/docs/sub",
      ]);

      // Deleting the opened search-branch folder prunes suffix columns cleanly
      await ctrl.actions.applyMutation({
        dirs: ["/home"],
        removedPaths: ["/home/docs"],
      });
      expect(ctrl.nav.store.get().searchRootPath).toBe("/home");
      expect(ctrl.nav.store.get().columns.map((c) => c.path)).toEqual(["/"]);

      // Clicking a prefix column entry to the left of Search closes Search normally
      await ctrl.actions.openEntry(makeEntry("/home", { kind: "dir" }), 0, "single");
      expect(ctrl.nav.store.get().searchRootPath).toBeNull();
    } finally {
      unmount();
      harness.cleanup();
    }
  });
});
