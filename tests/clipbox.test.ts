import { describe, expect, test } from "bun:test";
import {
  addClipboxEntries,
  areClipboxEntriesEqual,
  canCopyClipboxTo,
  canMoveClipboxTo,
  entryNameFromPath,
  normalizeClipboxPaths,
  reconcileClipboxMutation,
  removeClipboxPaths,
  syncClipboxDirEntries,
} from "../src/client/clipbox";
import type { ClipboxEntry, FsEntry } from "../src/shared/types";

function makeEntry(path: string, kind: FsEntry["kind"] = "file"): FsEntry {
  return {
    name: entryNameFromPath(path),
    path,
    kind,
    size: 0,
    mtimeMs: 0,
    mode: 0o644,
    isHidden: entryNameFromPath(path).startsWith("."),
  };
}

function makeClip(path: string, kind: FsEntry["kind"] = "file"): ClipboxEntry {
  const entry = makeEntry(path, kind);
  return { path: entry.path, name: entry.name, entry };
}

describe("clipbox helpers", () => {
  test("normalizeClipboxPaths filters invalid paths, root, and duplicates", () => {
    expect(normalizeClipboxPaths(["/", "", "relative", " /a/b ", "/a/b", 123, "/c/d"])).toEqual([
      "/a/b",
      "/c/d",
    ]);
    expect(normalizeClipboxPaths(null)).toEqual([]);
  });

  test("addClipboxEntries and removeClipboxPaths preserve order and ignore root", () => {
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/dir/b", "dir");
    const root = makeEntry("/", "dir");

    const added = addClipboxEntries([], [root, a, b]);
    expect(added.map((c) => c.path)).toEqual(["/dir/a.txt", "/dir/b"]);

    // Adding the same entry reference is a no-op
    expect(addClipboxEntries(added, [a])).toBe(added);

    const removed = removeClipboxPaths(added, ["/dir/a.txt"]);
    expect(removed.map((c) => c.path)).toEqual(["/dir/b"]);
    expect(removeClipboxPaths(removed, ["/nonexistent"])).toBe(removed);
  });

  test("areClipboxEntriesEqual detects unchanged stats vs metadata changes", () => {
    const a1 = makeClip("/dir/a.txt");
    const a2 = makeClip("/dir/a.txt");
    expect(areClipboxEntriesEqual([a1], [a2])).toBe(true);

    const a3 = { ...a2, entry: { ...a2.entry!, size: 42 } };
    expect(areClipboxEntriesEqual([a1], [a3])).toBe(false);
    expect(areClipboxEntriesEqual([a1], [{ ...a1, entry: null }])).toBe(false);
  });

  test("reconcileClipboxMutation rewrites renamed prefixes and prunes deleted/moved paths", () => {
    const items = [makeClip("/src/sub", "dir"), makeClip("/src/sub/file.txt"), makeClip("/other")];

    const renamed = reconcileClipboxMutation(items, {
      removedPaths: ["/src/sub"],
      selectPath: "/src/renamed",
    });
    expect(renamed.map((c) => c.path)).toEqual(["/src/renamed", "/src/renamed/file.txt", "/other"]);
    expect(renamed[0]?.name).toBe("renamed");
    expect(renamed[1]?.name).toBe("file.txt");
    expect(renamed[1]?.entry?.path).toBe("/src/renamed/file.txt");

    const pruned = reconcileClipboxMutation(items, { removedPaths: ["/src/sub"] });
    expect(pruned.map((c) => c.path)).toEqual(["/other"]);
  });

  test("canCopyClipboxTo and canMoveClipboxTo validate destination folders", () => {
    const dirClip = new Set(["/a/folder"]);
    expect(canCopyClipboxTo(new Set(), "/dest")).toBe(false);
    expect(canMoveClipboxTo(new Set(), "/dest")).toBe(false);

    // Cannot copy or move a folder into itself or a descendant
    expect(canCopyClipboxTo(dirClip, "/a/folder")).toBe(false);
    expect(canCopyClipboxTo(dirClip, "/a/folder/nested")).toBe(false);
    expect(canMoveClipboxTo(dirClip, "/a/folder/nested")).toBe(false);

    // Sibling prefix (/a/folder2) is valid
    expect(canCopyClipboxTo(dirClip, "/a/folder2")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "/a/folder2")).toBe(true);

    // Same parent folder allows copy (duplicate here) but disables no-op move
    expect(canCopyClipboxTo(dirClip, "/a")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "/a")).toBe(false);

    // Mixed sources allow move if at least one item comes from outside destDir
    const mixed = new Set(["/a/one.txt", "/b/two.txt"]);
    expect(canMoveClipboxTo(mixed, "/a")).toBe(true);
  });

  test("syncClipboxDirEntries refreshes metadata for items inside changedDir without changing unrelated items", () => {
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/other/b.txt");
    const initial = addClipboxEntries([], [a, b]);

    // Unrelated directory is a reference no-op
    expect(syncClipboxDirEntries(initial, "/unrelated", [])).toBe(initial);

    // Same metadata is a reference no-op
    expect(syncClipboxDirEntries(initial, "/dir", [{ ...a }])).toBe(initial);

    // Updated mtime/size refreshes only matching entries and keeps missing stubs intact
    const aUpdated = { ...a, size: 128, mtimeMs: 2000 };
    const next = syncClipboxDirEntries(initial, "/dir", [aUpdated]);
    expect(next).not.toBe(initial);
    expect(next[0]?.entry).toBe(aUpdated);
    expect(next[1]?.entry).toBe(b);
  });
});
