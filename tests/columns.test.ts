import { describe, expect, test } from "bun:test";
import { resetSelection } from "../src/client/hooks/selection";
import {
  applyEntryUpdated,
  applyLoadedChain,
  applyWatchedDirUpdate,
  beginFocusEntry,
  createInitialColumnsState,
  createStore,
  finishOpenDir,
} from "../src/client/hooks/useColumns";
import type { DirListing, FsEntry } from "../src/shared/types";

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
      ...createInitialColumnsState([]),
      columns: [rootCol, dirCol, subCol],
      focused: makeEntry("/dir/sub/x.txt"),
      activePath: "/dir/sub/x.txt",
      inspectFolder: makeEntry("/dir", { kind: "dir" }),
      filters: { "/dir": "s", "/dir/sub": "x" },
      loading: false,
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
      ...createInitialColumnsState([]),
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
      ...createInitialColumnsState([]),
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

  test("applyWatchedDirUpdate updates focused, clipbox, and inspector, and handles vanished focused fallback", () => {
    const dirEntry = makeEntry("/dir", { kind: "dir" });
    const a = makeEntry("/dir/a.txt", { size: 10 });
    const b = makeEntry("/dir/b.txt", { size: 20 });
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const base = {
      ...createInitialColumnsState(["/dir/b.txt"]),
      columns: [makeDir("/", [dirEntry]), makeDir("/dir", [sub, a, b])],
      focused: a,
      activePath: a.path,
      selection: resetSelection(a.path),
      inspectFolder: sub,
      clipbox: [{ path: b.path, name: b.name, entry: b }],
      loading: false,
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
    expect(res1?.state.clipbox[0]?.entry).toBe(bUpdated);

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
});
