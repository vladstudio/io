import { describe, expect, test } from "bun:test";
import { createDirCache } from "../src/client/cache/dirCache";
import { CLIPBOX_STORAGE_KEY } from "../src/client/clipbox";
import { getColumnVisibleEntries } from "../src/client/hooks/columnFilters";
import { resetSelection } from "../src/client/hooks/selection";
import type { ActivityContext, ActivityResult } from "../src/client/hooks/useActivities";
import {
  createInitialNavigationState,
  reconcileWatchedDir,
} from "../src/client/hooks/useNavigation";
import { createWorkspaceController } from "../src/client/hooks/useWorkspace";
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

describe("store, dirCache, url & navigation transitions", () => {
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

  test("dirCache patches entries atomically, syncs stat updates to parent, marks error listings stale, and evicts subtrees", () => {
    const cache = createDirCache();
    const stale = makeEntry("/dir/a.txt", { size: 10, mtimeMs: 1000 });
    const fresh = makeEntry("/dir/a.txt", { size: 120, mtimeMs: 2000 });
    const statUpdated = makeEntry("/dir/a.txt", { size: 150, mtimeMs: 3000 });
    const rootEntry = makeEntry("/", { kind: "dir", mtimeMs: 500 });

    cache.seedDir("local", makeDir("/dir", [stale]));
    cache.seedDir("local", makeDir("/dir/sub", [makeEntry("/dir/sub/nested.txt")]));
    cache.seedStat("local", rootEntry);

    expect(cache.patchEntry("local", makeEntry("/other/z.txt"))).toBe(false);
    expect(cache.patchEntry("local", fresh)).toBe(true);
    expect(cache.lookupEntry("local", "/dir/a.txt")).toBe(fresh);
    expect(cache.lookupEntry("local", "/")).toBe(rootEntry);
    expect(cache.patchEntry("local", fresh)).toBe(false);

    // seedStat must also refresh the parent directory listing so lookupEntry never returns stale metadata
    cache.seedStat("local", statUpdated);
    expect(cache.lookupEntry("local", "/dir/a.txt")).toBe(statUpdated);

    // Error listings are never cached as fresh
    cache.seedDir("local", makeDir("/denied", [], "Permission denied"));
    expect(cache.isStale("local", "/denied")).toBe(true);

    // evictSubtree removes deleted/renamed folder and nested cached descendants
    cache.evictSubtree("local", ["/dir/sub"]);
    expect(cache.getDir("local", "/dir/sub")).toBeUndefined();
    expect(cache.getDir("local", "/dir")).toBeDefined();
  });

  test("dirCache deduplicates concurrent fetches, isolates single-caller aborts, and pins active dirs during LRU eviction", async () => {
    const prevFetch = globalThis.fetch;
    let lsCalls = 0;
    let releaseLs: (() => void) | null = null;
    globalThis.fetch = ((_input: RequestInfo | URL) => {
      lsCalls += 1;
      return new Promise<Response>((resolve) => {
        releaseLs = () => resolve(Response.json(makeDir("/work", [makeEntry("/work/a.txt")])));
      });
    }) as typeof fetch;

    try {
      const pinned = new Set(["/pinned"]);
      const cache = createDirCache({
        isPinned: (srv, path) => srv === "local" && pinned.has(path),
      });

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = cache.fetchDir("local", "/work", { signal: ac1.signal });
      const p2 = cache.fetchDir("local", "/work", { signal: ac2.signal });
      expect(lsCalls).toBe(1);

      // Aborting one waiter must not abort the shared request while another waiter remains
      ac1.abort();
      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      releaseLs!();
      const listing = await p2;
      expect(listing.path).toBe("/work");

      // LRU eviction preserves pinned directories beyond MAX_CACHED_DIRS (200)
      cache.seedDir("local", makeDir("/pinned"));
      for (let i = 0; i < 210; i += 1) {
        cache.seedDir("local", makeDir(`/tmp/d-${i}`));
      }
      expect(cache.getDir("local", "/pinned")).toBeDefined();
      expect(cache.getDir("local", "/tmp/d-0")).toBeUndefined();
    } finally {
      globalThis.fetch = prevFetch;
    }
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
    const b = makeEntry("/dir/b.txt", { size: 20 });
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const prevCol = makeDir("/dir", [sub, a, b]);
    const base = {
      ...createInitialNavigationState(false),
      dirPaths: ["/", "/dir"],
      focusedPath: a.path,
      activePath: a.path,
      selection: resetSelection(a.path),
      inspectPath: sub.path,
    };

    // Normal refresh preserves focus & inspector
    const res1 = reconcileWatchedDir(base, "/dir", prevCol, makeDir("/dir", [sub, a, b]));
    expect(res1?.refreshInspectPath).toBeUndefined();
    expect(res1?.state.focusedPath).toBe(a.path);
    expect(res1?.state.inspectPath).toBe(sub.path);

    // Self-inspected directory triggers stat refresh
    const selfInspectRes = reconcileWatchedDir(
      { ...base, inspectPath: "/dir" },
      "/dir",
      prevCol,
      makeDir("/dir", [sub, a, b]),
    );
    expect(selfInspectRes?.refreshInspectPath).toBe("/dir");

    // Vanished focused entry falls back to sibling at same index
    const res2 = reconcileWatchedDir(base, "/dir", prevCol, makeDir("/dir", [sub, b]));
    expect(res2?.focusFallback?.entry?.path).toBe(b.path);
    expect(res2?.state.focusedPath).toBe(b.path);
    expect(res2?.state.selection.selectedPaths).toEqual([b.path]);
    expect(res2?.state.inspectPath).toBeNull();

    // Vanished open child column truncates dirPaths and falls back inside parent
    const nested = {
      ...createInitialNavigationState(false),
      dirPaths: ["/", "/dir", "/dir/sub"],
      focusedPath: "/dir/sub/x.txt",
      activePath: "/dir/sub/x.txt",
      selection: resetSelection("/dir/sub/x.txt"),
      inspectPath: "/dir/sub",
    };
    const res3 = reconcileWatchedDir(nested, "/dir", prevCol, makeDir("/dir", [a, b]));
    expect(res3?.state.dirPaths).toEqual(["/", "/dir"]);
    expect(res3?.focusFallback?.entry?.path).toBe(a.path);
    expect(res3?.state.focusedPath).toBe(a.path);
    expect(res3?.state.inspectPath).toBeNull();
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
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = prevWindow;
      }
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
      return { pathname: u.pathname, search: u.search, protocol: u.protocol, host: u.host };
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
      const homeCol = ctrl.dirCache.getDir("local", "/home")!;
      expect(
        getColumnVisibleEntries(homeCol, {}, ctrl.nav.store.get().prefs).map((e) => e.name),
      ).toEqual(["docs", "a.txt"]);

      // Opening a dotfolder then hiding dotfiles collapses synchronously with 0 HTTP requests
      ctrl.actions.setShowHidden(true);
      await ctrl.actions.openEntry(makeEntry("/home/.git", { kind: "dir" }), 1, "single");
      expect(ctrl.nav.store.get().dirPaths).toEqual(["/", "/home", "/home/.git"]);
      const reqsBeforeHideDotdir = requestedUrls.length;
      ctrl.actions.setShowHidden(false);
      expect(requestedUrls.length).toBe(reqsBeforeHideDotdir);
      expect(ctrl.nav.store.get().dirPaths).toEqual(["/", "/home"]);
      expect(ctrl.nav.store.get().activePath).toBe("/home");
      expect(ctrl.nav.store.get().focusedPath).toBeNull();

      // Opening a folder once caches it; revisiting serves instantly with 0 extra /api/ls requests
      const docsEntry = makeEntry("/home/docs", { kind: "dir" });
      await ctrl.actions.openEntry(docsEntry, 1, "single");
      expect(ctrl.nav.store.get().dirPaths).toEqual(["/", "/home", "/home/docs"]);
      const lsCallsAfterFirstOpen = requestedUrls.filter((u) => u.startsWith("/api/ls?")).length;
      expect(lsCallsAfterFirstOpen).toBe(2);

      await ctrl.actions.openEntry(makeEntry("/home/a.txt"), 1, "single");
      expect(ctrl.nav.store.get().dirPaths).toEqual(["/", "/home"]);
      await ctrl.actions.openEntry(docsEntry, 1, "single");
      expect(ctrl.nav.store.get().dirPaths).toEqual(["/", "/home", "/home/docs"]);
      expect(requestedUrls.filter((u) => u.startsWith("/api/ls?")).length).toBe(2);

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

      // Metadata-only column updates do not emit redundant watch frames
      const watchCountBefore = nasSocket.sent.length;
      ctrl.actions.updateEntry(makeEntry("/srv/app", { kind: "dir", mtimeMs: 9999 }));
      expect(nasSocket.sent.length).toBe(watchCountBefore);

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

      // Switch to Local, then apply a delayed NAS mutation: must update NAS clipbox, evict removed subtree, and mark parent stale without hijacking Local
      await ctrl.actions.switchServer("local");
      await expect.poll(() => ctrl.nav.store.get().activePath, { timeout: 1000 }).toBe("/");
      ctrl.dirCache.seedDir("nas", makeDir("/srv/app/old.txt"));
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
      expect(ctrl.dirCache.isStale("nas", "/srv/app")).toBe(true);
      expect(ctrl.dirCache.getDir("nas", "/srv/app/old.txt")).toBeUndefined();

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
});
