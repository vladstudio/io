import { describe, expect, test } from "bun:test";
import {
  canPopHistoryTo,
  computeKeyboardMetrics,
  resolveMobileUpTarget,
  resolveMobileViewState,
} from "../src/client/mobile";
import type { DirListing, FsEntry } from "../src/shared/types";

function makeEntry(path: string, overrides: Partial<FsEntry> = {}): FsEntry {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind: "file",
    size: 10,
    mtimeMs: 1000,
    mode: 0o644,
    isHidden: name.startsWith("."),
    ...overrides,
  };
}

function makeDir(path: string, entries: FsEntry[] = []): DirListing {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
  return { path, name, parent, entries };
}

describe("mobile helpers", () => {
  test("resolveMobileViewState scopes folder view to leaf column and drops parent focus", () => {
    const sub = makeEntry("/src/sub", { kind: "dir" });
    const fileA = makeEntry("/src/sub/a.ts");
    const fileB = makeEntry("/src/sub/b.ts");
    const root = makeDir("/", [makeEntry("/src", { kind: "dir" })]);
    const src = makeDir("/src", [sub]);
    const subDir = makeDir("/src/sub", [fileA, fileB]);

    // After drilling into /src/sub, desktop `focused` points to `sub` (inside /src).
    const state = resolveMobileViewState({
      columns: [root, src, subDir],
      focused: sub,
      inspectFolder: null,
      batchSelectedEntries: [sub],
      filters: { "/src": "s", "/src/sub": "a" },
    });

    expect(state.inspectorEntry).toBeNull();
    expect(state.leafColIdx).toBe(2);
    expect(state.activeColumn?.path).toBe("/src/sub");
    expect(state.activeColIdx).toBe(2);
    expect(state.focused).toBeNull();
    expect(state.batchSelectedEntries).toEqual([]);
    expect(state.selectedPaths).toEqual([]);
    expect(state.filter).toBe("a");
  });

  test("resolveMobileViewState keeps leaf multi-selection and handles file and folder inspector", () => {
    const fileA = makeEntry("/src/a.ts");
    const fileB = makeEntry("/src/b.ts");
    const srcEntry = makeEntry("/src", { kind: "dir" });
    const root = makeDir("/", [srcEntry]);
    const src = makeDir("/src", [fileA, fileB]);

    const leafSelected = resolveMobileViewState({
      columns: [root, src],
      focused: fileA,
      inspectFolder: null,
      batchSelectedEntries: [fileA, fileB],
      filters: {},
    });
    expect(leafSelected.inspectorEntry?.path).toBe("/src/a.ts");
    expect(leafSelected.leafSelectedEntries.map((e) => e.path)).toEqual(["/src/a.ts", "/src/b.ts"]);
    expect(leafSelected.batchSelectedEntries.map((e) => e.path)).toEqual(["/src/a.ts"]);

    const dirInspected = resolveMobileViewState({
      columns: [root, src],
      focused: srcEntry,
      inspectFolder: srcEntry,
      batchSelectedEntries: [srcEntry],
      filters: { "/src": "a" },
    });
    expect(dirInspected.inspectorEntry?.path).toBe("/src");
    expect(dirInspected.activeColumn?.path).toBe("/src");
    expect(dirInspected.filter).toBe("a");

    const rootInspected = resolveMobileViewState({
      columns: [root],
      focused: null,
      inspectFolder: makeEntry("/", { kind: "dir" }),
      batchSelectedEntries: [],
      filters: {},
    });
    expect(rootInspected.batchSelectedEntries).toEqual([]);
  });

  test("resolveMobileUpTarget closes folder info first, then navigates to parentDir", () => {
    const file = makeEntry("/src/a.ts");
    const srcDir = makeEntry("/src", { kind: "dir" });
    const root = makeDir("/");
    const src = makeDir("/src", [file]);

    expect(
      resolveMobileUpTarget({ inspectFolder: srcDir, inspectorEntry: srcDir, leafColumn: src }),
    ).toEqual({ kind: "close-inspect-folder" });
    expect(
      resolveMobileUpTarget({ inspectFolder: null, inspectorEntry: file, leafColumn: src }),
    ).toEqual({ kind: "navigate", path: "/src" });
    expect(
      resolveMobileUpTarget({ inspectFolder: null, inspectorEntry: null, leafColumn: src }),
    ).toEqual({ kind: "navigate", path: "/" });
    expect(
      resolveMobileUpTarget({ inspectFolder: null, inspectorEntry: null, leafColumn: root }),
    ).toBeNull();
    expect(
      resolveMobileUpTarget({
        inspectFolder: null,
        inspectorEntry: null,
        leafColumn: src,
        searchRootPath: "/src",
      }),
    ).toEqual({ kind: "close-search" });
    expect(
      resolveMobileUpTarget({
        inspectFolder: null,
        inspectorEntry: file,
        leafColumn: src,
        searchRootPath: "/src",
      }),
    ).toEqual({ kind: "close-search-inspector" });

    const searchView = resolveMobileViewState({
      columns: [root, src],
      focused: makeEntry("/src/nested/deep.ts"),
      inspectFolder: null,
      batchSelectedEntries: [makeEntry("/src/nested/deep.ts")],
      filters: {},
      searchRootPath: "/src",
    });
    expect(searchView.inspectorEntry?.path).toBe("/src/nested/deep.ts");

    const searchList = resolveMobileViewState({
      columns: [root, src],
      focused: srcDir,
      inspectFolder: null,
      batchSelectedEntries: [srcDir],
      filters: {},
      searchRootPath: "/src",
    });
    expect(searchList.inspectorEntry).toBeNull();
    expect(searchList.focused?.path).toBe("/src");

    // Folder opened from Magic Folder search on mobile renders suffix FolderColumn view & up navigation
    const subCol = makeDir("/src/sub", [file]);
    const sub2Col = makeDir("/src/sub/deep", [makeEntry("/src/sub/deep/x.ts")]);
    const suffixView = resolveMobileViewState({
      columns: [root, subCol],
      focused: makeEntry("/src/sub", { kind: "dir" }),
      inspectFolder: null,
      batchSelectedEntries: [makeEntry("/src/sub", { kind: "dir" })],
      filters: { "/src/sub": "a" },
      searchRootPath: "/src",
    });
    expect(suffixView.inspectorEntry).toBeNull();
    expect(suffixView.activeColumn?.path).toBe("/src/sub");
    expect(suffixView.focused).toBeNull();
    expect(suffixView.filter).toBe("a");

    expect(
      resolveMobileUpTarget({
        inspectFolder: null,
        inspectorEntry: null,
        leafColumn: subCol,
        columns: [root, subCol],
        searchRootPath: "/src",
      }),
    ).toEqual({ kind: "close-search-inspector" });
    expect(
      resolveMobileUpTarget({
        inspectFolder: null,
        inspectorEntry: null,
        leafColumn: sub2Col,
        columns: [root, subCol, sub2Col],
        searchRootPath: "/src",
      }),
    ).toEqual({ kind: "navigate", path: "/src/sub", preserveSearch: true });
    expect(
      resolveMobileUpTarget({
        inspectFolder: null,
        inspectorEntry: makeEntry("/src/sub/a.ts"),
        leafColumn: subCol,
        columns: [root, subCol],
        searchRootPath: "/src",
      }),
    ).toEqual({ kind: "navigate", path: "/src/sub", preserveSearch: true });
  });

  test("canPopHistoryTo detects matching history prevHref or Navigation API previous URL", () => {
    expect(canPopHistoryTo("/src", { prevHref: "/?path=%2Fsrc" })).toBe(true);
    expect(canPopHistoryTo("/src", { prevHref: "/?path=%2F" })).toBe(false);
    expect(canPopHistoryTo("/src", null)).toBe(false);
    expect(
      canPopHistoryTo(
        "/src",
        null,
        "http://127.0.0.1:10101/?path=%2Fsrc",
        "http://127.0.0.1:10101/?path=%2Fsrc%2Fa.ts",
      ),
    ).toBe(true);
    expect(
      canPopHistoryTo(
        "/src",
        null,
        "https://other.example/?path=%2Fsrc",
        "http://127.0.0.1:10101/?path=%2Fsrc%2Fa.ts",
      ),
    ).toBe(false);
    expect(canPopHistoryTo("/src", { prevHref: "/?path=%2Fsrc" }, null, undefined, "prod")).toBe(
      false,
    );
    expect(
      canPopHistoryTo(
        "/src",
        { prevHref: "/?server=prod&path=%2Fsrc" },
        null,
        "http://127.0.0.1:10101/?server=prod&path=%2Fsrc%2Fa.ts",
        "prod",
      ),
    ).toBe(true);
    expect(
      canPopHistoryTo(
        "/src",
        null,
        "http://127.0.0.1:10101/?path=%2Fsrc",
        "http://127.0.0.1:10101/?server=prod&path=%2Fsrc%2Fa.ts",
        "prod",
      ),
    ).toBe(false);
    expect(
      canPopHistoryTo(
        "/src",
        null,
        "http://127.0.0.1:10101/?server=prod&path=%2Fsrc",
        "http://127.0.0.1:10101/?server=prod&path=%2Fsrc%2Fa.ts",
        "prod",
      ),
    ).toBe(true);
  });

  test("computeKeyboardMetrics detects iOS overlay keyboards without false positives", () => {
    expect(computeKeyboardMetrics(844, 844, 0)).toEqual({ kbInset: 0, vvTop: 0, vvHeight: 844 });
    // Small browser bar delta (<80px) does not trigger keyboard inset.
    expect(computeKeyboardMetrics(844, 790, 0)).toEqual({ kbInset: 0, vvTop: 0, vvHeight: 790 });
    // iOS keyboard open: innerHeight stays 844 while visualViewport shrinks to 500.
    expect(computeKeyboardMetrics(844, 500, 0)).toEqual({ kbInset: 344, vvTop: 0, vvHeight: 500 });
  });
});
