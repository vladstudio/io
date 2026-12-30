import { describe, expect, test } from "bun:test";
import { CLIPBOX_STORAGE_KEY } from "../src/client/clipbox";
import { resetSelection } from "../src/client/hooks/selection";
import type { ActivityContext, ActivityResult } from "../src/client/hooks/useActivities";
import {
  applyEntryUpdated,
  applyLoadedChain,
  applyWatchedDirUpdate,
  beginFocusEntry,
  createInitialColumnsState,
  createStore,
  createWorkspaceController,
  finishOpenDir,
  readUrlLocation,
  writeUrlLocation,
} from "../src/client/hooks/useColumns";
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

describe("columns store & transitions", () => {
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

  test("beginFocusEntry and finishOpenDir handle null, file, open dir, and new dir", () => {
    const file = makeEntry("/dir/a.txt");
    const openSub = makeEntry("/dir/sub", { kind: "dir" });
    const closedSub = makeEntry("/dir/other", { kind: "dir" });
    const rootCol = makeDir("/", [makeEntry("/dir", { kind: "dir" })]);
    const dirCol = makeDir("/dir", [openSub, closedSub, file]);
    const subCol = makeDir("/dir/sub", [makeEntry("/dir/sub/x.txt")]);

    const base = {
      ...createInitialColumnsState(false),
      columns: [rootCol, dirCol, subCol],
      focused: makeEntry("/dir/sub/x.txt"),
      activePath: "/dir/sub/x.txt",
      inspectFolder: makeEntry("/dir", { kind: "dir" }),
      filters: { "/dir": "s", "/dir/sub": "x" },
    };

    const nullRes = beginFocusEntry(base, null, 1, {
      colPath: "/dir",
      selection: resetSelection(null),
    });
    expect(nullRes.needsLs).toBe(false);
    expect(nullRes.state.focused).toBeNull();
    expect(nullRes.state.activePath).toBe("/dir");
    expect(nullRes.state.inspectFolder).toBeNull();
    expect(nullRes.state.columns.map((c) => c.path)).toEqual(["/", "/dir"]);
    expect(nullRes.state.filters).toEqual({ "/dir": "s" });

    const fileRes = beginFocusEntry(base, file, 1, {
      selection: resetSelection(file.path),
    });
    expect(fileRes.needsLs).toBe(false);
    expect(fileRes.state.loading).toBe(false);
    expect(fileRes.state.columns.map((c) => c.path)).toEqual(["/", "/dir"]);

    const openRes = beginFocusEntry(base, openSub, 1);
    expect(openRes.needsLs).toBe(false);
    expect(openRes.state.columns.map((c) => c.path)).toEqual(["/", "/dir", "/dir/sub"]);

    const dirRes = beginFocusEntry(base, closedSub, 1);
    expect(dirRes.needsLs).toBe(true);
    expect(dirRes.state.loading).toBe(true);

    const otherCol = makeDir("/dir/other", [makeEntry("/dir/other/new.md")]);
    const done = finishOpenDir(dirRes.state, 1, otherCol);
    expect(done.loading).toBe(false);
    expect(done.columns.map((c) => c.path)).toEqual(["/", "/dir", "/dir/other"]);
    expect(done.filters).toEqual({ "/dir": "s" });
  });

  test("applyEntryUpdated updates focused, inspectFolder, and column entries atomically", () => {
    const stale = makeEntry("/dir/a.txt", { size: 10, mtimeMs: 1000 });
    const fresh = makeEntry("/dir/a.txt", { size: 120, mtimeMs: 2000, mode: 0o644 });
    const dirEntry = makeEntry("/dir", { kind: "dir" });
    const state = {
      ...createInitialColumnsState(),
      columns: [makeDir("/", [dirEntry]), makeDir("/dir", [stale])],
      focused: stale,
      inspectFolder: stale,
      activePath: stale.path,
    };

    expect(applyEntryUpdated(state, makeEntry("/other/z.txt"))).toBe(state);

    const updated = applyEntryUpdated(state, fresh);
    expect(updated.focused).toBe(fresh);
    expect(updated.inspectFolder).toBe(fresh);
    expect(updated.columns[1]?.entries[0]).toBe(fresh);
    expect(applyEntryUpdated(updated, fresh)).toBe(updated);
  });

  test("applyLoadedChain handles keepNullFocus, keepInspect, preserveSelection, and truncated branches", () => {
    const homeDir = makeEntry("/home", { kind: "dir" });
    const dotDir = makeEntry("/home/.git", { kind: "dir", isHidden: true });
    const notes = makeEntry("/home/notes.md");
    const keepA = makeEntry("/home/a.txt");
    const hiddenB = makeEntry("/home/.env", { isHidden: true });
    const rootCol = makeDir("/", [homeDir]);
    const homeCol = makeDir("/home", [dotDir, keepA, hiddenB, notes]);

    const state = {
      ...createInitialColumnsState(),
      columns: [rootCol, homeCol],
      focused: null,
      activePath: "/home",
      selection: {
        selectedPaths: [keepA.path, hiddenB.path],
        anchorPath: keepA.path,
        shiftBasePaths: null,
      },
      inspectFolder: homeDir,
      filters: { "/home": "zzz" },
    };

    const nullKeep = applyLoadedChain(
      state,
      { activePath: "/home", selected: homeDir, columns: [rootCol, homeCol] },
      {
        prevFocusedNull: true,
        prevActivePath: "/home",
        query: { showHidden: true, sortBy: "name", sortDir: "asc" },
      },
    );
    expect(nullKeep.truncated).toBeUndefined();
    expect(nullKeep.state.focused).toBeNull();
    expect(nullKeep.state.inspectFolder).toBe(homeDir);

    const noHiddenHome = makeDir("/home", [keepA, notes]);
    const hiddenToggle = applyLoadedChain(
      {
        ...state,
        columns: [rootCol, homeCol, makeDir("/home/.git")],
        focused: keepA,
        activePath: keepA.path,
        inspectFolder: dotDir,
        filters: {},
      },
      {
        activePath: notes.path,
        selected: notes,
        columns: [rootCol, noHiddenHome, makeDir("/home/.git")],
      },
      {
        prevFocusedNull: false,
        prevActivePath: keepA.path,
        query: { showHidden: false, sortBy: "name", sortDir: "asc" },
        preserveSelection: state.selection,
      },
    );
    expect(hiddenToggle.truncated).toBeUndefined();
    expect(hiddenToggle.state.inspectFolder).toBeNull();
    expect(hiddenToggle.state.selection.selectedPaths).toEqual([keepA.path]);

    const truncated = applyLoadedChain(
      { ...state, filters: { "/": "ho", "/home": "no", "/home/.git": "co" } },
      {
        activePath: "/home/.git",
        selected: dotDir,
        columns: [rootCol, noHiddenHome, makeDir("/home/.git")],
      },
      {
        prevFocusedNull: false,
        prevActivePath: "/home/.git",
        query: { showHidden: false, sortBy: "name", sortDir: "asc" },
      },
    );
    expect(truncated.truncated?.fallback?.path).toBe(notes.path);
    expect(truncated.state.columns.map((c) => c.path)).toEqual(["/", "/home"]);
    expect(truncated.state.focused?.path).toBe(notes.path);
    expect(truncated.urlPath).toBe(notes.path);
  });

  test("applyWatchedDirUpdate updates focused and inspector, and handles vanished focused fallback", () => {
    const dirEntry = makeEntry("/dir", { kind: "dir" });
    const a = makeEntry("/dir/a.txt", { size: 10 });
    const b = makeEntry("/dir/b.txt", { size: 20 });
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const base = {
      ...createInitialColumnsState(false),
      columns: [makeDir("/", [dirEntry]), makeDir("/dir", [sub, a, b])],
      focused: a,
      activePath: a.path,
      selection: resetSelection(a.path),
      inspectFolder: sub,
    };

    const aUpdated = makeEntry("/dir/a.txt", { size: 15, mtimeMs: 2000 });
    const bUpdated = makeEntry("/dir/b.txt", { size: 25, mtimeMs: 2000 });
    const subUpdated = makeEntry("/dir/sub", { kind: "dir", mtimeMs: 2000 });
    const res1 = applyWatchedDirUpdate(
      base,
      "/dir",
      makeDir("/dir", [subUpdated, aUpdated, bUpdated]),
    );
    expect(res1?.refreshInspectPath).toBeUndefined();
    expect(res1?.state.focused).toBe(aUpdated);
    expect(res1?.state.inspectFolder).toBe(subUpdated);

    const selfInspectRes = applyWatchedDirUpdate(
      { ...base, inspectFolder: dirEntry },
      "/dir",
      makeDir("/dir", [sub, a, b]),
    );
    expect(selfInspectRes?.refreshInspectPath).toBe("/dir");

    const res2 = applyWatchedDirUpdate(base, "/dir", makeDir("/dir", [sub, b]));
    expect(res2?.focusFallback?.entry?.path).toBe(b.path);
    expect(res2?.state.focused?.path).toBe(b.path);
    expect(res2?.state.selection.selectedPaths).toEqual([b.path]);
    expect(res2?.state.inspectFolder).toBeNull();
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

function columnsPayload(target: string): ColumnsResponse {
  const parts = target.split("/").filter(Boolean);
  const dirs = ["/"];
  for (const seg of parts) dirs.push(`${dirs.at(-1) === "/" ? "" : dirs.at(-1)}/${seg}`);
  return {
    activePath: target,
    selected: makeEntry(target, { kind: "dir" }),
    columns: dirs.map((dirPath, idx) =>
      makeDir(dirPath, dirs[idx + 1] ? [makeEntry(dirs[idx + 1]!, { kind: "dir" })] : []),
    ),
  };
}

describe("unified workspace controller", () => {
  test("syncs history, prefs, watches, clipbox across all connected servers, and remounts cleanly", async () => {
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
        return Response.json(columnsPayload(path));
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
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/home");
      expect(harness.fakeWindow.listenerCount("popstate")).toBe(1);

      // Both local and already-connected NAS clipbox items finish refreshing without aborting each other
      await expect
        .poll(() => ctrl.clipboxStore.get().every((item) => item.entry !== null), { timeout: 1000 })
        .toBe(true);

      // Prefs update is preserved across server switches
      ctrl.actions.setShowHidden(false);
      await expect
        .poll(() => requestedUrls.some((u) => u.includes("hidden=0")), { timeout: 1000 })
        .toBe(true);

      // Switching to NAS pushes the resolved URL once (no intermediate pathless ?server=nas push)
      await ctrl.actions.switchServer("nas");
      expect(harness.pushHistory).toEqual(["http://127.0.0.1:10101/?path=%2Fsrv%2Fapp&server=nas"]);
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/srv/app");
      expect(
        requestedUrls.some((u) => u.startsWith("/api/s/nas/columns?") && u.includes("hidden=0")),
      ).toBe(true);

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
      await expect.poll(() => ctrl.store.get().wsConnected, { timeout: 1000 }).toBe(false);
      await expect
        .poll(() => ctrl.store.get().servers.find((s) => s.id === "nas")?.status, { timeout: 1000 })
        .toBe("error");

      // Switching back to Local restores lastPathByServer (/home)
      await ctrl.actions.switchServer("local");
      expect(harness.pushHistory.at(-1)).toBe("http://127.0.0.1:10101/?path=%2Fhome");
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/home");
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
        .poll(() => ctrl.store.get().servers.find((s) => s.id === "nas")?.status, { timeout: 1000 })
        .toBe("error");
      await ctrl.actions.reconnectServer();
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/srv/app");

      // Remote tunnel disconnects -> server state returns to disconnected
      harness.sockets.at(-1)!.close();
      await expect
        .poll(() => ctrl.store.get().servers.find((s) => s.id === "nas")?.status, { timeout: 1000 })
        .toBe("disconnected");

      // Switch to Local, then apply a delayed NAS mutation: must update NAS clipbox without hijacking Local columns
      await ctrl.actions.switchServer("local");
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/");
      await ctrl.actions.applyMutation(
        {
          dirs: ["/srv/app"],
          selectPath: "/srv/app/renamed.txt",
          removedPaths: ["/srv/app/old.txt"],
        },
        "nas",
      );
      expect(ctrl.store.get().serverId).toBe("local");
      expect(ctrl.store.get().cols.activePath).toBe("/");
      expect(ctrl.clipboxStore.get()[0]?.path).toBe("/srv/app/renamed.txt");

      // Aborting an in-flight SSH connect on switch rolls NAS status back from connecting
      holdConnect = true;
      const switchNas = ctrl.actions.switchServer("nas");
      await expect
        .poll(() => ctrl.store.get().servers.find((s) => s.id === "nas")?.status, { timeout: 1000 })
        .toBe("connecting");
      await ctrl.actions.switchServer("local");
      await switchNas;
      expect(connectAborted).toBe(true);
      expect(ctrl.store.get().servers.find((s) => s.id === "nas")?.status).toBe("disconnected");

      // Same-server and cross-server popstate use the single listener cleanly
      harness.setHref("http://127.0.0.1:10101/?path=%2Fetc");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/etc");

      harness.setHref("http://127.0.0.1:10101/?server=nas&path=%2Fsrv%2Fsub");
      harness.fakeWindow.dispatch("popstate");
      await expect.poll(() => releaseConnect !== null, { timeout: 1000 }).toBe(true);
      releaseConnect!();
      await expect.poll(() => ctrl.store.get().cols.activePath, { timeout: 1000 }).toBe("/srv/sub");
      expect(ctrl.store.get().serverId).toBe("nas");
    } finally {
      unmount();
      harness.cleanup();
    }
  });
});
