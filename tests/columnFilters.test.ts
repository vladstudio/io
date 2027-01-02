import { describe, expect, test } from "bun:test";
import {
  getColumnFilter,
  getColumnVisibleEntries,
  pruneFiltersToColumns,
  resolveActiveColIdx,
  setColumnFilter,
} from "../src/client/hooks/columnFilters";
import type { DirListing, FsEntry } from "../src/shared/types";

function makeEntry(
  path: string,
  kind: FsEntry["kind"] = "file",
  overrides: Partial<FsEntry> = {},
): FsEntry {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind,
    size: 0,
    mtimeMs: 0,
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

describe("column filter & client-side view helpers", () => {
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

  test("pruneFiltersToColumns drops closed columns and accepts paths or DirListings", () => {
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
    expect(pruneFiltersToColumns(filters, ["/home", "/home/zack"])).toEqual({
      "/home": "za",
      "/home/zack": "te",
    });
    expect(pruneFiltersToColumns(filters, [home, alice])).toEqual({
      "/home": "za",
    });
  });

  test("getColumnVisibleEntries filters, hides dotfiles, sorts client-side, and memoizes per column", () => {
    const zack = makeDir("/home/zack", [
      makeEntry("/home/zack/.kate", "dir", { size: 0, mtimeMs: 100 }),
      makeEntry("/home/zack/temp", "dir", { size: 0, mtimeMs: 300 }),
      makeEntry("/home/zack/a.txt", "file", { size: 500, mtimeMs: 100 }),
      makeEntry("/home/zack/b.txt", "file", { size: 100, mtimeMs: 500 }),
      makeEntry("/home/zack/.env", "file", { size: 50, mtimeMs: 900 }),
    ]);

    // Filter only (no prefs)
    const filters = { "/home/zack": "te" };
    const filtered = getColumnVisibleEntries(zack, filters);
    expect(filtered.map((e) => e.name)).toEqual([".kate", "temp"]);
    // Unrelated filter updates reuse cached reference
    expect(getColumnVisibleEntries(zack, setColumnFilter(filters, "/other", "x"))).toBe(filtered);

    // Hide dotfiles + sort by size desc (folders always first)
    const bySize = getColumnVisibleEntries(
      zack,
      {},
      {
        showHidden: false,
        sortBy: "size",
        sortDir: "desc",
      },
    );
    expect(bySize.map((e) => e.name)).toEqual(["temp", "a.txt", "b.txt"]);

    // Sort by mtime desc with dotfiles visible
    const byMtime = getColumnVisibleEntries(
      zack,
      {},
      {
        showHidden: true,
        sortBy: "mtime",
        sortDir: "desc",
      },
    );
    expect(byMtime.map((e) => e.name)).toEqual(["temp", ".kate", ".env", "b.txt", "a.txt"]);
  });
});
