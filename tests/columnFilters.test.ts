import { describe, expect, test } from "bun:test";
import {
  getColumnFilter,
  getColumnVisibleEntries,
  pruneFiltersToColumns,
  reconcileFiltersOnLoad,
  resolveActiveColIdx,
  setColumnFilter,
} from "../src/client/hooks/columnFilters";
import type { DirListing, FsEntry } from "../src/shared/types";

function makeEntry(path: string, kind: FsEntry["kind"] = "file"): FsEntry {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind,
    size: 0,
    mtimeMs: 0,
    mode: 0o644,
    isHidden: name.startsWith("."),
  };
}

function makeDir(path: string, entries: FsEntry[] = []): DirListing {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
  return { path, name, parent, entries };
}

describe("column filter helpers", () => {
  test("resolveActiveColIdx targets the focused entry's column and falls back to the last column", () => {
    const root = makeDir("/", [makeEntry("/home", "dir")]);
    const home = makeDir("/home", [
      makeEntry("/home/zack", "dir"),
      makeEntry("/home/alice", "dir"),
    ]);
    const zack = makeDir("/home/zack", [makeEntry("/home/zack/temp", "dir")]);
    const cols = [root, home, zack];

    expect(resolveActiveColIdx([], null)).toBe(-1);
    expect(resolveActiveColIdx(cols, "/home/zack")).toBe(1);
    expect(resolveActiveColIdx(cols, "/home/zack/temp")).toBe(2);
    expect(resolveActiveColIdx(cols, null)).toBe(2);
    expect(resolveActiveColIdx(cols, "/missing")).toBe(2);
  });

  test("setColumnFilter updates, removes empty queries, and preserves reference on no-op", () => {
    const initial = {};
    expect(setColumnFilter(initial, "/home", "")).toBe(initial);

    const withHome = setColumnFilter(initial, "/home", "za");
    expect(withHome).toEqual({ "/home": "za" });
    expect(setColumnFilter(withHome, "/home", "za")).toBe(withHome);

    const withBoth = setColumnFilter(withHome, "/home/zack", "te");
    expect(withBoth).toEqual({ "/home": "za", "/home/zack": "te" });

    const clearedHome = setColumnFilter(withBoth, "/home", "");
    expect(clearedHome).toEqual({ "/home/zack": "te" });
    expect(getColumnFilter(clearedHome, "/home")).toBe("");
    expect(getColumnFilter(clearedHome, "/home/zack")).toBe("te");
  });

  test("pruneFiltersToColumns drops closed columns and keeps open panel filters", () => {
    const home = makeDir("/home");
    const zack = makeDir("/home/zack");
    const temp = makeDir("/home/zack/temp");
    const alice = makeDir("/home/alice");

    const filters = {
      "/home": "za",
      "/home/zack": "te",
      "/home/zack/temp": "md",
    };

    expect(pruneFiltersToColumns(filters, [home, zack, temp])).toBe(filters);
    expect(pruneFiltersToColumns(filters, [home, zack])).toEqual({
      "/home": "za",
      "/home/zack": "te",
    });
    expect(pruneFiltersToColumns(filters, [home, alice])).toEqual({
      "/home": "za",
    });
  });

  test("getColumnVisibleEntries filters multiple columns independently", () => {
    const home = makeDir("/home", [
      makeEntry("/home/alice", "dir"),
      makeEntry("/home/zack", "dir"),
    ]);
    const zack = makeDir("/home/zack", [
      makeEntry("/home/zack/.kate", "dir"),
      makeEntry("/home/zack/temp", "dir"),
      makeEntry("/home/zack/docs", "dir"),
    ]);
    const temp = makeDir("/home/zack/temp", [
      makeEntry("/home/zack/temp/temp.txt"),
      makeEntry("/home/zack/temp/test-1.md"),
    ]);

    const filters = {
      "/home": "za",
      "/home/zack": "te",
    };

    expect(getColumnVisibleEntries(home, filters).map((e) => e.name)).toEqual(["zack"]);
    expect(getColumnVisibleEntries(zack, filters).map((e) => e.name)).toEqual([".kate", "temp"]);
    expect(getColumnVisibleEntries(temp, filters)).toBe(temp.entries);

    // Unrelated filter updates reuse the cached array reference for unchanged columns
    const zackVisibleBefore = getColumnVisibleEntries(zack, filters);
    const updatedFilters = setColumnFilter(filters, "/home/zack/temp", "md");
    expect(getColumnVisibleEntries(zack, updatedFilters)).toBe(zackVisibleBefore);
  });

  test("reconcileFiltersOnLoad handles multi-column reloads, revealSelected, and broken branches", () => {
    const home = makeDir("/home", [makeEntry("/home/zack", "dir")]);
    const zack = makeDir("/home/zack", [
      makeEntry("/home/zack/.kate", "dir"),
      makeEntry("/home/zack/temp", "dir"),
    ]);
    const temp = makeDir("/home/zack/temp", [makeEntry("/home/zack/temp/test-1.md")]);
    const cols = [home, zack, temp];

    // Preserves all open column filters, including child preview column when parent folder is selected
    const allFilters = {
      "/home": "za",
      "/home/zack": "te",
      "/home/zack/temp": "md",
    };
    expect(
      reconcileFiltersOnLoad({
        filters: allFilters,
        columns: cols,
        selected: makeEntry("/home/zack/temp", "dir"),
        prevFocusedNull: false,
        prevActivePath: "/home/zack/temp",
      }),
    ).toEqual({ filters: allFilters });

    // clearFilter resets all active filters
    expect(
      reconcileFiltersOnLoad({
        filters: allFilters,
        columns: cols,
        selected: makeEntry("/home/zack/temp", "dir"),
        prevFocusedNull: false,
        prevActivePath: "/home/zack/temp",
        clearFilter: true,
      }),
    ).toEqual({ filters: {} });

    // revealSelected clears only the target column's filter when created/renamed entry wouldn't match
    const newEntry = makeEntry("/home/zack/archive", "dir");
    const zackWithArchive = makeDir("/home/zack", [...zack.entries, newEntry]);
    const archiveCol = makeDir("/home/zack/archive");
    expect(
      reconcileFiltersOnLoad({
        filters: allFilters,
        columns: [home, zackWithArchive, archiveCol],
        selected: newEntry,
        prevFocusedNull: false,
        prevActivePath: "/home/zack/archive",
        revealSelected: true,
      }),
    ).toEqual({ filters: { "/home": "za" } });

    // Truncates at the first broken ancestor filter (e.g. .kate hidden after toggle)
    const zackNoKate = makeDir("/home/zack", [makeEntry("/home/zack/temp", "dir")]);
    const kateCol = makeDir("/home/zack/.kate");
    const brokenRes = reconcileFiltersOnLoad({
      filters: { "/home": "za", "/home/zack": "ka", "/home/zack/.kate": "co" },
      columns: [home, zackNoKate, kateCol],
      selected: makeEntry("/home/zack/.kate", "dir"),
      prevFocusedNull: false,
      prevActivePath: "/home/zack/.kate",
    });
    expect(brokenRes.filters).toEqual({ "/home": "za", "/home/zack": "ka" });
    expect(brokenRes.truncated).toEqual({
      columns: [home, zackNoKate],
      colIdx: 1,
      colPath: "/home/zack",
      fallback: null,
    });

    // Keeps 0-match last column focus cleanly when still 0 matches (non-truncating)
    const zeroMatchStillEmpty = reconcileFiltersOnLoad({
      filters: { "/home": "za", "/home/zack": "zzz" },
      columns: [home, zack],
      selected: makeEntry("/home/zack", "dir"),
      prevFocusedNull: true,
      prevActivePath: "/home/zack",
    });
    expect(zeroMatchStillEmpty).toEqual({ filters: { "/home": "za", "/home/zack": "zzz" } });

    // Recovers fallback when a matching entry appears in a 0-match last column
    const zeroMatchRes = reconcileFiltersOnLoad({
      filters: { "/home": "za", "/home/zack": "ka" },
      columns: [home, zack],
      selected: makeEntry("/home/zack", "dir"),
      prevFocusedNull: true,
      prevActivePath: "/home/zack",
    });
    expect(zeroMatchRes.truncated).toEqual({
      columns: [home, zack],
      colIdx: 1,
      colPath: "/home/zack",
      fallback: makeEntry("/home/zack/.kate", "dir"),
    });
  });
});
