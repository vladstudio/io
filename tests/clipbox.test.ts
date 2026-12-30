import { describe, expect, test } from "bun:test";
import {
  addClipboxEntries,
  areClipboxEntriesEqual,
  canCopyClipboxTo,
  canMoveClipboxTo,
  clipboxPathsForServer,
  entryNameFromPath,
  normalizeClipboxItems,
  reconcileClipboxMutation,
  removeClipboxItems,
  syncClipboxDirEntries,
} from "../src/client/clipbox";
import { LOCAL_SERVER_ID, type ClipboxEntry, type FsEntry } from "../src/shared/types";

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

function makeClip(
  path: string,
  kind: FsEntry["kind"] = "file",
  serverId = LOCAL_SERVER_ID,
): ClipboxEntry {
  const entry = makeEntry(path, kind);
  return { serverId, path: entry.path, name: entry.name, entry };
}

describe("clipbox helpers", () => {
  test("normalizeClipboxItems validates serverId/path, migrates legacy strings, and dedupes per server", () => {
    expect(
      normalizeClipboxItems([
        "/",
        "",
        "relative",
        " /legacy/a ",
        { serverId: "local", path: "/legacy/a" },
        { serverId: "nas", path: "/legacy/a" },
        { serverId: "nas", path: "/legacy/a" },
        { serverId: "", path: "/bad" },
        { serverId: "nas", path: "/bad\0path" },
        123,
        { serverId: "prod", path: " /srv/app " },
      ]),
    ).toEqual([
      { serverId: "local", path: "/legacy/a" },
      { serverId: "nas", path: "/legacy/a" },
      { serverId: "prod", path: "/srv/app" },
    ]);
    expect(normalizeClipboxItems(null)).toEqual([]);
  });

  test("addClipboxEntries and removeClipboxItems scope by serverId and ignore root", () => {
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/dir/b", "dir");
    const root = makeEntry("/", "dir");

    const localAdded = addClipboxEntries([], "local", [root, a, b]);
    expect(localAdded.map((c) => [c.serverId, c.path])).toEqual([
      ["local", "/dir/a.txt"],
      ["local", "/dir/b"],
    ]);

    // Same path on another server is tracked independently
    const bothAdded = addClipboxEntries(localAdded, "nas", [a]);
    expect(bothAdded.map((c) => [c.serverId, c.path])).toEqual([
      ["local", "/dir/a.txt"],
      ["local", "/dir/b"],
      ["nas", "/dir/a.txt"],
    ]);

    // Adding the same entry reference is a no-op
    expect(addClipboxEntries(bothAdded, "local", [a])).toBe(bothAdded);

    const removed = removeClipboxItems(bothAdded, [{ serverId: "local", path: "/dir/a.txt" }]);
    expect(removed.map((c) => [c.serverId, c.path])).toEqual([
      ["local", "/dir/b"],
      ["nas", "/dir/a.txt"],
    ]);
    expect(removeClipboxItems(removed, [{ serverId: "local", path: "/nonexistent" }])).toBe(
      removed,
    );
    expect([...clipboxPathsForServer(removed, "nas")]).toEqual(["/dir/a.txt"]);
  });

  test("areClipboxEntriesEqual detects server, missing, and metadata changes", () => {
    const a1 = makeClip("/dir/a.txt", "file", "local");
    const a2 = makeClip("/dir/a.txt", "file", "local");
    expect(areClipboxEntriesEqual([a1], [a2])).toBe(true);

    expect(areClipboxEntriesEqual([a1], [makeClip("/dir/a.txt", "file", "nas")])).toBe(false);
    expect(areClipboxEntriesEqual([a1], [{ ...a2, entry: { ...a2.entry!, size: 42 } }])).toBe(
      false,
    );
    expect(areClipboxEntriesEqual([a1], [{ ...a1, entry: null, missing: true }])).toBe(false);
  });

  test("reconcileClipboxMutation updates only matching serverId on rename or removal", () => {
    const items = [
      makeClip("/src/sub", "dir", "local"),
      makeClip("/src/sub/file.txt", "file", "local"),
      makeClip("/src/sub/file.txt", "file", "nas"),
      makeClip("/other", "file", "local"),
    ];

    const renamed = reconcileClipboxMutation(items, "local", {
      removedPaths: ["/src/sub"],
      selectPath: "/src/renamed",
    });
    expect(renamed.map((c) => [c.serverId, c.path])).toEqual([
      ["local", "/src/renamed"],
      ["local", "/src/renamed/file.txt"],
      ["nas", "/src/sub/file.txt"],
      ["local", "/other"],
    ]);
    expect(renamed[0]?.name).toBe("renamed");
    expect(renamed[1]?.name).toBe("file.txt");
    expect(renamed[1]?.entry?.path).toBe("/src/renamed/file.txt");

    const pruned = reconcileClipboxMutation(items, "local", { removedPaths: ["/src/sub"] });
    expect(pruned.map((c) => [c.serverId, c.path])).toEqual([
      ["nas", "/src/sub/file.txt"],
      ["local", "/other"],
    ]);
  });

  test("canCopyClipboxTo and canMoveClipboxTo support cross-server destinations", () => {
    const dirClip = [{ serverId: "local", path: "/a/folder" }];
    expect(canCopyClipboxTo([], "local", "/dest")).toBe(false);
    expect(canMoveClipboxTo([], "local", "/dest")).toBe(false);

    // Same-server cycle checks hold
    expect(canCopyClipboxTo(dirClip, "local", "/a/folder")).toBe(false);
    expect(canCopyClipboxTo(dirClip, "local", "/a/folder/nested")).toBe(false);
    expect(canMoveClipboxTo(dirClip, "local", "/a/folder/nested")).toBe(false);

    // Cross-server copy/move into identical path on another server IS allowed
    expect(canCopyClipboxTo(dirClip, "nas", "/a/folder")).toBe(true);
    expect(canCopyClipboxTo(dirClip, "nas", "/a/folder/nested")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "nas", "/a/folder")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "nas", "/a")).toBe(true);

    // Same-server sibling prefix (/a/folder2) is valid
    expect(canCopyClipboxTo(dirClip, "local", "/a/folder2")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "local", "/a/folder2")).toBe(true);

    // Same-server same parent folder allows copy (duplicate here) but disables no-op move
    expect(canCopyClipboxTo(dirClip, "local", "/a")).toBe(true);
    expect(canMoveClipboxTo(dirClip, "local", "/a")).toBe(false);

    // Mixed sources allow move if at least one item moves or comes from another server
    const mixed = [
      { serverId: "local", path: "/a/one.txt" },
      { serverId: "nas", path: "/a/two.txt" },
    ];
    expect(canMoveClipboxTo(mixed, "local", "/a")).toBe(true);
  });

  test("syncClipboxDirEntries refreshes metadata only for matching serverId and changedDir", () => {
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/other/b.txt");
    const initial = addClipboxEntries(addClipboxEntries([], "local", [a, b]), "nas", [a]);

    expect(syncClipboxDirEntries(initial, "local", "/unrelated", [])).toBe(initial);
    expect(syncClipboxDirEntries(initial, "local", "/dir", [{ ...a }])).toBe(initial);

    const aUpdated = { ...a, size: 128, mtimeMs: 2000 };
    const next = syncClipboxDirEntries(initial, "local", "/dir", [aUpdated]);
    expect(next).not.toBe(initial);
    expect(next[0]?.entry).toBe(aUpdated);
    expect(next[1]?.entry).toBe(b);
    expect(next[2]?.serverId).toBe("nas");
    expect(next[2]?.entry).toBe(a);
  });
});
