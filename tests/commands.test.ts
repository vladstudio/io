import { describe, expect, test } from "bun:test";
import {
  COMMAND_KBDS,
  buildCommands,
  createFolderCommands,
  createGlobalCommands,
  createInspectorCommands,
  createSelectedCommands,
  type CommandActions,
  type CommandState,
} from "../src/client/commands";
import { filterCommandGroups } from "../src/client/components/CommandPalette";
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

function makeDir(path: string, entries: FsEntry[] = [], error?: string): DirListing {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
  return { path, name, parent, entries, error };
}

function makeRecorder() {
  const calls: [string, ...unknown[]][] = [];
  const actions: CommandActions = {
    select: (entry, colIdx, mode) => calls.push(["select", entry.path, colIdx, mode]),
    openDialog: (action) => calls.push(["openDialog", action]),
    duplicate: (entries) => calls.push(["duplicate", entries.map((e) => e.path)]),
    compress: (entries) => calls.push(["compress", entries.map((e) => e.path)]),
    unzip: (entries) => calls.push(["unzip", entries.map((e) => e.path)]),
    requestUpload: (dirPath) => calls.push(["requestUpload", dirPath]),
    inspectFolder: (dirPath) => calls.push(["inspectFolder", dirPath]),
    toggleFavorites: (paths, add) => calls.push(["toggleFavorites", paths, add]),
    toggleClipbox: (entries, add) => calls.push(["toggleClipbox", entries.map((e) => e.path), add]),
    applyClipbox: (mode, destDir) => calls.push(["applyClipbox", mode, destDir]),
    openSearch: (dirPath, preset) =>
      calls.push(preset ? ["openSearch", dirPath, preset] : ["openSearch", dirPath]),
    navigate: (path) => calls.push(["navigate", path]),
    refresh: () => calls.push(["refresh"]),
    setShowHidden: (updater) =>
      calls.push(["setShowHidden", typeof updater === "function" ? updater(true) : updater]),
    setSortBy: (sort) => calls.push(["setSortBy", sort]),
    setSortDir: (dir) => calls.push(["setSortDir", dir]),
    clearFilter: () => calls.push(["clearFilter"]),
    closeInspector: () => calls.push(["closeInspector"]),
    clearSelection: () => calls.push(["clearSelection"]),
    openFavorites: () => calls.push(["openFavorites"]),
    openClipbox: () => calls.push(["openClipbox"]),
    openActivities: () => calls.push(["openActivities"]),
    openServers: () => calls.push(["openServers"]),
    clearClipbox: () => calls.push(["clearClipbox"]),
    copy: (text, label) => calls.push(["copy", text, label]),
    download: (url) => calls.push(["download", url]),
    downloadArchive: (paths) => calls.push(["downloadArchive", paths]),
  };
  return { calls, actions };
}

function makeState(overrides: Partial<CommandState> = {}): CommandState {
  return {
    activeColumn: undefined,
    activeColIdx: -1,
    batchSelectedEntries: [],
    favoritePaths: new Set(),
    clipbox: [],
    showHidden: true,
    sortDir: "asc",
    filter: "",
    inspectFolder: null,
    focused: null,
    selectedPaths: [],
    ...overrides,
  };
}

describe("command registry", () => {
  test("combines global and selected scopes with unique IDs and dispatches run()", () => {
    const { calls, actions } = makeRecorder();
    const file = makeEntry("/src/app.ts");
    const sub = makeEntry("/src/sub", { kind: "dir" });
    const col = makeDir("/src", [sub, file]);

    const commands = buildCommands(
      makeState({
        activeColumn: col,
        activeColIdx: 1,
        batchSelectedEntries: [file],
        favoritePaths: new Set(["/src/app.ts"]),
        clipbox: [{ serverId: "local", path: "/other/data.txt" }],
        focused: file,
        selectedPaths: [file.path],
      }),
      actions,
    );

    expect(commands.all.length).toBe(
      commands.selected.length + commands.focused.length + commands.global.length,
    );
    expect(commands.selected.every((c) => c.scope === "selected")).toBe(true);
    expect(commands.focused).toEqual([]);
    expect(commands.global.every((c) => c.scope === "global")).toBe(true);

    const ids = commands.all.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);

    expect(commands.byId.get("global.search")?.kbd).toBe(COMMAND_KBDS.search);
    expect(commands.byId.get("global.toggle-hidden")?.kbd).toBe("⌘.");
    expect(commands.byId.get("global.go-root")?.kbd).toBe(COMMAND_KBDS.goRoot);
    expect(commands.byId.get("global.new-folder")?.kbd).toBe(COMMAND_KBDS.newFolder);
    expect(commands.byId.get("global.new-file")?.kbd).toBe(COMMAND_KBDS.newFile);
    expect(commands.byId.get("global.upload")?.immediate).toBe(true);
    expect(commands.byId.get("global.upload")?.kbd).toBe(COMMAND_KBDS.upload);
    expect(commands.byId.get("global.open-favorites")?.kbd).toBe(COMMAND_KBDS.openFavorites);
    expect(commands.byId.get("global.open-servers")?.kbd).toBe(COMMAND_KBDS.openServers);
    expect(commands.byId.get("selected.rename")?.kbd).toBe(COMMAND_KBDS.rename);
    expect(commands.byId.get("selected.duplicate")?.kbd).toBe(COMMAND_KBDS.duplicate);
    expect(commands.byId.get("selected.copy-path")?.kbd).toBe(COMMAND_KBDS.copyPath);
    expect(commands.byId.get("selected.toggle-clipbox")?.kbd).toBe(COMMAND_KBDS.stageClipbox);
    expect(commands.byId.get("selected.delete")?.kbd).toBe(COMMAND_KBDS.delete);

    expect(commands.run("global.search")).toBe(true);
    expect(commands.run("global.open-servers")).toBe(true);
    expect(commands.run(["nonexistent.id", "selected.delete", "global.refresh"])).toBe(true);
    expect(commands.run("selected.download")).toBe(true);
    expect(commands.run("global.download-folder")).toBe(true);
    expect(commands.run("selected.copy-path")).toBe(true);
    expect(commands.run("global.copy-folder-path")).toBe(true);
    expect(commands.run("nonexistent.id")).toBe(false);
    expect(commands.run(["nonexistent.a", "nonexistent.b"])).toBe(false);

    expect(calls).toEqual([
      ["openSearch", "/src"],
      ["openServers"],
      ["openDialog", { kind: "delete", entries: [file] }],
      ["download", "/api/file?path=%2Fsrc%2Fapp.ts&download=1"],
      ["downloadArchive", ["/src"]],
      ["copy", "/src/app.ts", "path"],
      ["copy", "/src", "path"],
    ]);

    // Staged clipbox item hides stage hotkey hint on Remove from Clipbox
    const stagedCmds = buildCommands(
      makeState({
        activeColumn: col,
        activeColIdx: 1,
        batchSelectedEntries: [file],
        clipbox: [{ serverId: "local", path: file.path }],
        focused: file,
        selectedPaths: [file.path],
      }),
      actions,
    );
    expect(stagedCmds.byId.get("selected.toggle-clipbox")?.kbd).toBeUndefined();
  });

  test("routes folder/batch downloads via downloadArchive and shows Open Activities when active", () => {
    const { calls, actions } = makeRecorder();
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/dir/b.txt");
    const sub = makeEntry("/dir/sub", { kind: "dir" });
    const col = makeDir("/dir", [sub, a, b]);

    const batchCmds = createSelectedCommands(
      [a, b],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    batchCmds.find((c) => c.id === "selected.download")?.run();

    const dirCmds = createSelectedCommands(
      [sub],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    dirCmds.find((c) => c.id === "selected.download")?.run();

    const noneActive = createGlobalCommands(
      makeState({ activeColumn: col, activitiesCount: 0 }),
      actions,
    );
    expect(noneActive.some((c) => c.id === "global.open-activities")).toBe(false);

    const withActive = createGlobalCommands(
      makeState({ activeColumn: col, activitiesCount: 2 }),
      actions,
    );
    const openAct = withActive.find((c) => c.id === "global.open-activities");
    expect(openAct?.hint).toBe("2");
    openAct?.run();

    expect(calls).toEqual([
      ["downloadArchive", ["/dir/a.txt", "/dir/b.txt"]],
      ["downloadArchive", ["/dir/sub"]],
      ["openActivities"],
    ]);
  });

  test("exposes Compress to zip for valid entries and Unzip only when all selected entries are zip files", () => {
    const { calls, actions } = makeRecorder();
    const txt = makeEntry("/dir/a.txt");
    const z1 = makeEntry("/dir/one.zip");
    const z2 = makeEntry("/dir/two.ZIP");
    const zipLink = makeEntry("/dir/link.zip", { kind: "symlink", targetKind: "file" });
    const zipDir = makeEntry("/dir/folder.zip", { kind: "dir" });
    const brokenZip = makeEntry("/dir/broken.zip", { kind: "symlink", broken: true });

    const singleZip = createSelectedCommands(
      [z1],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(singleZip.find((c) => c.id === "selected.compress")?.label).toBe("Compress to zip");
    expect(singleZip.find((c) => c.id === "selected.unzip")?.label).toBe("Unzip");
    singleZip.find((c) => c.id === "selected.compress")?.run();
    singleZip.find((c) => c.id === "selected.unzip")?.run();

    const multiZip = createSelectedCommands(
      [z1, z2, zipLink],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(multiZip.some((c) => c.id === "selected.unzip")).toBe(true);
    multiZip.find((c) => c.id === "selected.unzip")?.run();

    const mixed = createSelectedCommands(
      [z1, txt],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(mixed.some((c) => c.id === "selected.compress")).toBe(true);
    expect(mixed.some((c) => c.id === "selected.unzip")).toBe(false);

    const dirNamedZip = createSelectedCommands(
      [zipDir],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(dirNamedZip.some((c) => c.id === "selected.compress")).toBe(true);
    expect(dirNamedZip.some((c) => c.id === "selected.unzip")).toBe(false);

    const broken = createSelectedCommands(
      [brokenZip],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(broken.some((c) => c.id === "selected.compress")).toBe(false);
    expect(broken.some((c) => c.id === "selected.unzip")).toBe(false);

    expect(calls).toEqual([
      ["compress", ["/dir/one.zip"]],
      ["unzip", ["/dir/one.zip"]],
      ["unzip", ["/dir/one.zip", "/dir/two.ZIP", "/dir/link.zip"]],
    ]);
  });

  test("handles empty selection, batch multi-select, and broken symlinks", () => {
    const { calls, actions } = makeRecorder();
    const a = makeEntry("/dir/a.txt");
    const b = makeEntry("/dir/b.txt");
    const broken = makeEntry("/dir/link", { kind: "symlink", broken: true });

    expect(
      createSelectedCommands([], 0, { favoritePaths: new Set(), clipbox: [] }, actions),
    ).toEqual([]);

    const batchCmds = createSelectedCommands(
      [a, b],
      0,
      {
        favoritePaths: new Set([a.path, b.path]),
        clipbox: [{ serverId: "local", path: a.path }],
      },
      actions,
    );
    const batchIds = batchCmds.map((c) => c.id);
    expect(batchIds).not.toContain("selected.open");
    expect(batchIds).not.toContain("selected.info");
    expect(batchIds).not.toContain("selected.rename");
    expect(batchCmds.find((c) => c.id === "selected.toggle-favorites")?.label).toBe(
      "Remove 2 from Favorites",
    );
    expect(batchCmds.find((c) => c.id === "selected.toggle-clipbox")?.label).toBe(
      "Add 2 to Clipbox",
    );
    expect(batchCmds.find((c) => c.id === "selected.download")?.label).toBe("Download 2 as .zip");
    expect(batchCmds.find((c) => c.id === "selected.delete")?.label).toBe("Delete 2 items");

    batchCmds.find((c) => c.id === "selected.copy-path")?.run();
    expect(calls[0]).toEqual(["copy", "/dir/a.txt\n/dir/b.txt", "paths"]);

    const brokenCmds = createSelectedCommands(
      [broken],
      0,
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(brokenCmds.some((c) => c.id === "selected.download")).toBe(false);
    expect(brokenCmds.some((c) => c.id === "selected.copy-clipbox-here")).toBe(false);
  });

  test("guards root directory, folder errors, clipbox destinations, and redundant open", () => {
    const { actions } = makeRecorder();
    const root = makeDir("/");
    const rootEntry = makeEntry("/", { kind: "dir" });

    const rootGlobal = createGlobalCommands(
      makeState({
        activeColumn: root,
        clipbox: [{ serverId: "local", path: "/a/file.txt" }],
        showHidden: false,
        sortDir: "desc",
        filter: "foo",
        inspectFolder: rootEntry,
        focused: makeEntry("/a"),
        selectedPaths: [],
      }),
      actions,
    );
    const rootIds = rootGlobal.map((c) => c.id);
    expect(rootIds).not.toContain("global.download-folder");
    expect(rootIds).not.toContain("global.go-root");
    expect(rootIds).not.toContain("global.folder-info");
    expect(rootIds).toContain("global.close-inspector");
    expect(rootIds).toContain("global.clear-filter");
    expect(rootIds).toContain("global.clear-selection");
    expect(rootIds).toContain("global.copy-clipbox-here");
    expect(rootIds).toContain("global.move-clipbox-here");

    const errCol = makeDir("/locked", [], "Permission denied");
    const errGlobal = createFolderCommands(
      errCol,
      { favoritePaths: new Set(), clipbox: [{ serverId: "local", path: "/a/file.txt" }] },
      actions,
    );
    expect(errGlobal.some((c) => c.id === "global.toggle-favorite-folder")).toBe(false);
    expect(errGlobal.some((c) => c.id === "global.copy-clipbox-here")).toBe(false);
    expect(errGlobal.some((c) => c.id === "global.refresh")).toBe(false);

    // Cross-server clipbox items allow pasting into identical path on another server and don't show Remove on current server
    const dirOnNas = makeEntry("/a/folder", { kind: "dir" });
    const crossCmds = createSelectedCommands(
      [dirOnNas],
      0,
      {
        serverId: "nas",
        favoritePaths: new Set(),
        clipbox: [{ serverId: "local", path: "/a/folder" }],
      },
      actions,
    );
    expect(crossCmds.find((c) => c.id === "selected.toggle-clipbox")?.label).toBe("Add to Clipbox");
    expect(crossCmds.some((c) => c.id === "selected.copy-clipbox-here")).toBe(true);
    expect(crossCmds.some((c) => c.id === "selected.move-clipbox-here")).toBe(true);

    const file = makeEntry("/src/a.ts");
    const paletteCmds = buildCommands(
      makeState({
        activeColumn: makeDir("/src", [file]),
        activeColIdx: 1,
        batchSelectedEntries: [file],
        focused: file,
        selectedPaths: [file.path],
      }),
      actions,
    );
    expect(paletteCmds.selected.some((c) => c.id === "selected.open")).toBe(false);

    const menuCmds = createSelectedCommands(
      [file],
      1,
      {
        favoritePaths: new Set(),
        clipbox: [],
        includeRedundantOpen: true,
      },
      actions,
    );
    expect(menuCmds.some((c) => c.id === "selected.open")).toBe(true);
  });

  test("builds Selected, Focused, Global palette groups, hides empty groups, and preserves titles when filtering", () => {
    const { actions } = makeRecorder();
    const file = makeEntry("/src/app.ts");
    const sub = makeEntry("/src/sub", { kind: "dir" });
    const col = makeDir("/src", [sub, file]);

    // Multi-select + focused dir -> Selected, then Focused, then Global
    const multiState = makeState({
      activeColumn: col,
      activeColIdx: 1,
      nextColumnPath: "/src/sub",
      batchSelectedEntries: [file, sub],
      focused: sub,
      selectedPaths: [file.path, sub.path],
    });
    const multiCmds = buildCommands(multiState, actions);
    expect(multiCmds.all.length).toBe(
      multiCmds.selected.length + multiCmds.focused.length + multiCmds.global.length,
    );
    expect(new Set(multiCmds.all.map((c) => c.id)).size).toBe(multiCmds.all.length);
    expect(multiCmds.focused.every((c) => c.scope === "focused")).toBe(true);
    expect(multiCmds.byId.get("focused.info")?.label).toBe("Focused Folder Info");
    expect(multiCmds.byId.get("focused.open")).toBeUndefined();
    expect(multiCmds.byId.get("focused.delete")?.kbd).toBeUndefined();
    expect(multiCmds.byId.get("focused.rename")?.kbd).toBeUndefined();
    expect(multiCmds.byId.get("focused.duplicate")?.kbd).toBeUndefined();
    expect(multiCmds.byId.get("focused.copy-path")?.kbd).toBeUndefined();

    const multiGroups = multiCmds.groups;
    expect(multiGroups.map((g) => g.id)).toEqual(["selected", "focused", "global"]);
    expect(multiGroups.map((g) => g.label)).toEqual([
      "Selected · 2 items",
      "Focused · sub",
      "Global · src",
    ]);

    // Filtering keeps group titles and order, and hides groups with no matches
    const copyFiltered = filterCommandGroups(multiGroups, "copy path");
    expect(copyFiltered.map((g) => [g.id, g.label])).toEqual([
      ["selected", "Selected · 2 items"],
      ["focused", "Focused · sub"],
      ["global", "Global · src"],
    ]);
    expect(copyFiltered[0]!.items.map((c) => c.id)).toEqual(["selected.copy-path"]);
    expect(copyFiltered[1]!.items.map((c) => c.id)).toEqual(["focused.copy-path"]);
    expect(copyFiltered[2]!.items.map((c) => c.id)).toEqual(["global.copy-folder-path"]);

    const renameFiltered = filterCommandGroups(multiGroups, "rename");
    expect(renameFiltered.map((g) => [g.id, g.label])).toEqual([["focused", "Focused · sub"]]);
    expect(renameFiltered[0]!.items.map((c) => c.id)).toEqual(["focused.rename"]);

    const refreshFiltered = filterCommandGroups(multiGroups, "refresh");
    expect(refreshFiltered.map((g) => [g.id, g.label])).toEqual([["global", "Global · src"]]);

    expect(filterCommandGroups(multiGroups, "no-such-command")).toEqual([]);
    expect(filterCommandGroups(multiGroups, "   ").map((g) => g.id)).toEqual([
      "selected",
      "focused",
      "global",
    ]);
    expect(filterCommandGroups(multiGroups, "a", 2).flatMap((g) => g.items).length).toBe(2);

    // Deselected focused item -> Selected hidden, Focused + Global shown
    const focusedOnlyGroups = buildCommands(
      makeState({
        activeColumn: col,
        activeColIdx: 1,
        batchSelectedEntries: [],
        focused: file,
        selectedPaths: [],
      }),
      actions,
    ).groups;
    expect(focusedOnlyGroups.map((g) => [g.id, g.label])).toEqual([
      ["focused", "Focused · app.ts"],
      ["global", "Global · src"],
    ]);

    // Detached single selection -> both Selected and Focused shown
    const detachedGroups = buildCommands(
      makeState({
        activeColumn: col,
        activeColIdx: 1,
        batchSelectedEntries: [file],
        focused: sub,
        selectedPaths: [file.path],
      }),
      actions,
    ).groups;
    expect(detachedGroups.map((g) => [g.id, g.label])).toEqual([
      ["selected", "Selected · app.ts"],
      ["focused", "Focused · sub"],
      ["global", "Global · src"],
    ]);

    // Empty group passed directly is hidden even without a search query
    expect(
      filterCommandGroups([{ id: "empty", label: "Empty", items: [] }, ...multiGroups], "").map(
        (g) => g.id,
      ),
    ).toEqual(["selected", "focused", "global"]);

    // Root / null focus -> Selected and Focused hidden
    const rootFocusedCmds = buildCommands(
      makeState({
        activeColumn: makeDir("/"),
        activeColIdx: 0,
        focused: makeEntry("/", { kind: "dir" }),
      }),
      actions,
    );
    expect(rootFocusedCmds.focused).toEqual([]);
    expect(rootFocusedCmds.groups.map((g) => [g.id, g.label])).toEqual([["global", "Global · /"]]);

    const globalOnlyGroups = buildCommands(
      makeState({
        activeColumn: makeDir("/"),
        activeColIdx: 0,
        focused: null,
      }),
      actions,
    ).groups;
    expect(globalOnlyGroups.map((g) => [g.id, g.label])).toEqual([["global", "Global · /"]]);
  });

  test("createInspectorCommands mirrors item context menu minus info/preview and redundant open", () => {
    const { actions } = makeRecorder();
    const file = makeEntry("/boot/vmlinuz");
    const efi = makeEntry("/boot/efi", { kind: "dir" });
    const grub = makeEntry("/boot/grub", { kind: "dir" });
    const rootEntry = makeEntry("/", { kind: "dir" });
    const rootCol = makeDir("/", [makeEntry("/boot", { kind: "dir" })]);
    const bootCol = makeDir("/boot", [efi, grub, file]);
    const efiCol = makeDir("/boot/efi");
    const opts = { favoritePaths: new Set<string>(), clipbox: [] };

    // File: excludes Preview (selected.open), keeps Download/Copy Path/Delete/etc.
    const fileCmds = createInspectorCommands(file, [rootCol, bootCol], opts, actions);
    const expectedFileIds = createSelectedCommands(
      [file],
      1,
      { ...opts, includeRedundantOpen: true },
      actions,
    )
      .filter((c) => c.id !== "selected.open")
      .map((c) => c.id);
    expect(fileCmds.map((c) => c.id)).toEqual(expectedFileIds);

    // Open folder: excludes both Info and Open
    const openDirCmds = createInspectorCommands(efi, [rootCol, bootCol, efiCol], opts, actions);
    expect(openDirCmds.map((c) => c.id)).not.toContain("selected.info");
    expect(openDirCmds.map((c) => c.id)).not.toContain("selected.open");
    expect(openDirCmds.map((c) => c.id)).toContain("selected.download");
    expect(openDirCmds.map((c) => c.id)).toContain("selected.copy-path");

    // Closed folder: excludes Info, keeps Open so user can open it from its Info card
    const closedDirCmds = createInspectorCommands(grub, [rootCol, bootCol, efiCol], opts, actions);
    expect(closedDirCmds.map((c) => c.id)).not.toContain("selected.info");
    expect(closedDirCmds.map((c) => c.id)).toContain("selected.open");

    // Root folder: uses folder commands minus Folder Info
    const rootCmds = createInspectorCommands(rootEntry, [rootCol, bootCol], opts, actions);
    expect(rootCmds.map((c) => c.id)).not.toContain("global.folder-info");
    expect(rootCmds.map((c) => c.id)).toContain("global.new-folder");
    expect(rootCmds.map((c) => c.id)).toContain("global.copy-folder-path");
  });

  test("exposes every favorite as a command in the Favorites palette group", () => {
    const { calls, actions } = makeRecorder();
    const zackEntry = makeEntry("/home/zack", { kind: "dir" });
    const rootEntry = makeEntry("/", { kind: "dir" });
    const notesEntry = makeEntry("/home/zack/notes.md");

    const cmds = buildCommands(
      makeState({
        activeColumn: makeDir("/tmp"),
        activeColIdx: 0,
        favorites: [
          { path: "/home/zack/notes.md", name: "notes.md", entry: notesEntry },
          { path: "/home/zack", name: "zack", entry: zackEntry },
          { path: "/", name: "/", entry: rootEntry },
          { path: "/missing/file", name: "file", entry: null },
        ],
        favoritePaths: new Set(["/home/zack/notes.md", "/home/zack", "/", "/missing/file"]),
      }),
      actions,
    );

    const favGroup = cmds.groups.find((g) => g.id === "favorites");
    expect(favGroup?.label).toBe("Favorites");
    expect(favGroup?.items.map((c) => c.label)).toEqual(["notes.md", "zack", "/", "file"]);
    expect(favGroup?.items.map((c) => c.hint)).toEqual([
      "/home/zack",
      "/home",
      undefined,
      "/missing",
    ]);
    expect(favGroup?.items[3]?.danger).toBe(true);

    // Direct label match "zack" ranks ahead of path-keyword match "/home/zack/notes.md"
    const filtered = filterCommandGroups(cmds.groups, "zack");
    expect(filtered.map((g) => g.id)).toEqual(["favorites"]);
    expect(filtered[0]?.items.map((c) => c.label)).toEqual(["zack", "notes.md"]);

    expect(cmds.run("favorite:/home/zack")).toBe(true);
    expect(cmds.run("favorite:/home/zack/notes.md")).toBe(true);
    expect(calls).toEqual([
      ["navigate", "/home/zack"],
      ["navigate", "/home/zack/notes.md"],
    ]);
  });

  test("scopes download URLs in selected and inspector menus and gates server commands by state", () => {
    const { calls, actions } = makeRecorder();
    const switchCalls: string[] = [];
    let reconnects = 0;
    const file = makeEntry("/srv/data.txt");
    const srvCol = makeDir("/srv", [file]);
    const servers = [
      { id: "local", name: "Local", kind: "local" as const, status: "connected" as const },
      {
        id: "prod",
        name: "Prod",
        kind: "ssh" as const,
        ssh: "zack@203.0.113.10",
        status: "error" as const,
        error: "Connection lost",
      },
    ];
    const wiredActions: CommandActions = {
      ...actions,
      switchServer: (id) => switchCalls.push(id),
      reconnectServer: () => {
        reconnects += 1;
      },
      restart: () => calls.push(["restart"]),
    };

    const cmds = buildCommands(
      makeState({
        serverId: "prod",
        servers,
        activeColumn: srvCol,
        activeColIdx: 0,
        batchSelectedEntries: [file],
      }),
      wiredActions,
    );

    expect(cmds.run("selected.download")).toBe(true);
    expect(cmds.run("global.reconnect-server")).toBe(true);
    expect(cmds.run("global.restart")).toBe(true);
    expect(cmds.run("global.switch-server:local")).toBe(true);
    expect(cmds.byId.has("global.switch-server:prod")).toBe(false);
    expect(reconnects).toBe(1);
    expect(switchCalls).toEqual(["local"]);

    const inspectorCmds = createInspectorCommands(
      file,
      [srvCol],
      { serverId: "prod", favoritePaths: new Set(), clipbox: [] },
      wiredActions,
    );
    void inspectorCmds.find((c) => c.id === "selected.download")?.run();
    expect(calls).toEqual([
      ["download", "/api/s/prod/file?path=%2Fsrv%2Fdata.txt&download=1"],
      ["restart"],
      ["download", "/api/s/prod/file?path=%2Fsrv%2Fdata.txt&download=1"],
    ]);

    const connectedCmds = buildCommands(
      makeState({
        serverId: "prod",
        servers: [servers[0]!, { ...servers[1]!, status: "connected", error: undefined }],
        activeColumn: srvCol,
        activeColIdx: 0,
      }),
      wiredActions,
    );
    expect(connectedCmds.byId.has("global.reconnect-server")).toBe(false);

    const disconnectedCmds = buildCommands(
      makeState({
        serverId: "prod",
        servers: [servers[0]!, { ...servers[1]!, status: "disconnected", error: undefined }],
        activeColumn: srvCol,
        activeColIdx: 0,
      }),
      wiredActions,
    );
    expect(disconnectedCmds.byId.has("global.reconnect-server")).toBe(true);
  });

  test("exposes global.select-all only when relevant and dispatches selectAll", () => {
    const { actions } = makeRecorder();
    let selectAllCalls = 0;
    const wiredActions: CommandActions = {
      ...actions,
      selectAll: () => {
        selectAllCalls += 1;
      },
    };
    const dotfile = makeEntry("/src/.env");
    const a = makeEntry("/src/a.ts");
    const b = makeEntry("/src/b.ts");
    const col = makeDir("/src", [dotfile, a, b]);

    const ready = buildCommands(
      makeState({
        activeColumn: col,
        activeColIdx: 1,
        batchSelectedEntries: [a],
        focused: a,
        selectedPaths: [a.path],
      }),
      wiredActions,
    );
    const cmd = ready.byId.get("global.select-all");
    expect(cmd?.kbd).toBe(COMMAND_KBDS.selectAll);
    expect(ready.run("global.select-all")).toBe(true);
    expect(selectAllCalls).toBe(1);

    // Hidden when filtering is active, when all visible entries are selected, on error, or when disabled
    const filtered = buildCommands(
      makeState({ activeColumn: col, filter: "a", batchSelectedEntries: [a] }),
      wiredActions,
    );
    expect(filtered.byId.has("global.select-all")).toBe(false);

    const allVisibleSelected = buildCommands(
      makeState({
        activeColumn: col,
        showHidden: false,
        batchSelectedEntries: [a, b],
        selectedPaths: [a.path, b.path],
      }),
      wiredActions,
    );
    expect(allVisibleSelected.byId.has("global.select-all")).toBe(false);

    const errCol = buildCommands(
      makeState({ activeColumn: makeDir("/src", [], "Permission denied") }),
      wiredActions,
    );
    expect(errCol.byId.has("global.select-all")).toBe(false);

    const blocked = buildCommands(
      makeState({ activeColumn: col, canSelectAll: false }),
      wiredActions,
    );
    expect(blocked.byId.has("global.select-all")).toBe(false);
  });

  test("exposes global.toggle-full when inspector can toggle full view", () => {
    const { actions } = makeRecorder();
    let toggleCalls = 0;
    const wiredActions: CommandActions = {
      ...actions,
      toggleFull: () => {
        toggleCalls += 1;
      },
    };
    const col = makeDir("/src", [makeEntry("/src/a.ts")]);

    const hidden = buildCommands(
      makeState({ activeColumn: col, canToggleFull: false }),
      wiredActions,
    );
    expect(hidden.byId.has("global.toggle-full")).toBe(false);

    const closed = buildCommands(
      makeState({ activeColumn: col, canToggleFull: true, inspectorFull: false }),
      wiredActions,
    );
    const enterCmd = closed.byId.get("global.toggle-full");
    expect(enterCmd?.label).toBe("Full View");
    expect(enterCmd?.kbd).toBe(COMMAND_KBDS.toggleFull);
    expect(closed.run("global.toggle-full")).toBe(true);
    expect(toggleCalls).toBe(1);

    const full = buildCommands(
      makeState({ activeColumn: col, canToggleFull: true, inspectorFull: true }),
      wiredActions,
    );
    expect(full.byId.get("global.toggle-full")?.label).toBe("Exit Full View");
  });

  test("shows Copy Content right after Copy Path for single text and image files only", () => {
    const { actions } = makeRecorder();
    const copied: [string, string, string][] = [];
    const wiredActions: CommandActions = {
      ...actions,
      copyContent: (entry, kind, serverId) => {
        copied.push([entry.path, kind, serverId]);
      },
    };
    const md = makeEntry("/src/dupes.md", { mime: "text/markdown" });
    const png = makeEntry("/src/shot.png", { mime: "image/png" });
    const zip = makeEntry("/src/archive.zip", { mime: "application/zip" });
    const dir = makeEntry("/src/sub", { kind: "dir" });
    const col = makeDir("/src", [dir, md, png, zip]);
    const opts = {
      serverId: "hp",
      favoritePaths: new Set<string>(),
      clipbox: [],
    };

    const mdCmds = createSelectedCommands([md], 1, opts, wiredActions);
    const copyPathIdx = mdCmds.findIndex((c) => c.id === "selected.copy-path");
    const copyContentIdx = mdCmds.findIndex((c) => c.id === "selected.copy-content");
    expect(copyContentIdx).toBe(copyPathIdx + 1);
    expect(mdCmds[copyContentIdx]?.label).toBe("Copy Content");
    expect(mdCmds[copyContentIdx]?.immediate).toBe(true);
    void mdCmds[copyContentIdx]?.run();

    const pngCmds = createSelectedCommands([png], 1, opts, wiredActions);
    const pngCopyCmd = pngCmds.find((c) => c.id === "selected.copy-content");
    expect(pngCopyCmd?.label).toBe("Copy Content");
    void pngCopyCmd?.run();

    expect(copied).toEqual([
      ["/src/dupes.md", "text", "hp"],
      ["/src/shot.png", "image", "hp"],
    ]);

    // Inspector menu also includes Copy Content for applicable files
    const inspectorCmds = createInspectorCommands(md, [makeDir("/", []), col], opts, wiredActions);
    expect(inspectorCmds.some((c) => c.id === "selected.copy-content")).toBe(true);

    // Omitted for non-applicable files, folders, and multi-select batches
    expect(
      createSelectedCommands([zip], 1, opts, wiredActions).some(
        (c) => c.id === "selected.copy-content",
      ),
    ).toBe(false);
    expect(
      createSelectedCommands([dir], 1, opts, wiredActions).some(
        (c) => c.id === "selected.copy-content",
      ),
    ).toBe(false);
    expect(
      createSelectedCommands([md, png], 1, opts, wiredActions).some(
        (c) => c.id === "selected.copy-content",
      ),
    ).toBe(false);
  });

  test("exposes saved searches in palette and supports inspector commands for search results outside open columns", () => {
    const { calls, actions } = makeRecorder();
    const rootCol = makeDir("/", [makeEntry("/projects", { kind: "dir" })]);
    const projCol = makeDir("/projects");
    const deepFile = makeEntry("/projects/app/src/index.ts");
    const deepDir = makeEntry("/projects/app/src", { kind: "dir" });

    const cmds = buildCommands(
      makeState({
        activeColumn: projCol,
        activeColIdx: 1,
        savedSearches: [
          { id: "s1", name: "Recent images", kind: "filter", query: "type:image newer:7d" },
          { id: "s2", name: "Summarize", kind: "ai", query: "summarize this folder" },
        ],
      }),
      actions,
    );
    const savedGroup = cmds.groups.find((g) => g.id === "saved");
    expect(savedGroup?.items.map((c) => c.id)).toEqual(["saved:s1", "saved:s2"]);
    expect(cmds.run("saved:s1")).toBe(true);
    expect(cmds.run("saved:s2")).toBe(true);

    const fileInspector = createInspectorCommands(
      deepFile,
      [rootCol, projCol],
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    expect(fileInspector.some((c) => c.id === "selected.copy-path")).toBe(true);
    expect(fileInspector.some((c) => c.id === "selected.delete")).toBe(true);

    const dirInspector = createInspectorCommands(
      deepDir,
      [rootCol, projCol],
      { favoritePaths: new Set(), clipbox: [] },
      actions,
    );
    dirInspector.find((c) => c.id === "selected.open")?.run();

    expect(calls).toEqual([
      ["openSearch", "/projects", { kind: "filter", query: "type:image newer:7d" }],
      ["openSearch", "/projects", { kind: "ai", query: "summarize this folder" }],
      ["navigate", "/projects/app/src"],
    ]);
  });

  test("exposes Search in folder entry context menu and targets focused folder before parent column", () => {
    const { calls, actions } = makeRecorder();
    const usersCol = makeDir("/Users", [
      makeEntry("/Users/Shared", { kind: "dir" }),
      makeEntry("/Users/vlad", { kind: "dir" }),
      makeEntry("/Users/.localized"),
    ]);
    const vlad = usersCol.entries[1]!;
    const shared = usersCol.entries[0]!;
    const dotLocalized = usersCol.entries[2]!;

    // Single focused folder: selected.search targets /Users/vlad (not parent /Users) and shows in menu
    const focusedDirCmds = buildCommands(
      makeState({
        activeColumn: usersCol,
        activeColIdx: 1,
        batchSelectedEntries: [vlad],
        focused: vlad,
        selectedPaths: [vlad.path],
        savedSearches: [{ id: "s1", name: "Recent", kind: "filter", query: "newer:7d" }],
      }),
      actions,
    );
    expect(focusedDirCmds.byId.get("selected.search")?.menuLabel).toBe("Search");
    expect(focusedDirCmds.byId.get("selected.search")?.kbd).toBe(COMMAND_KBDS.search);
    expect(focusedDirCmds.groups.find((g) => g.id === "saved")?.label).toBe(
      "Saved Searches · vlad",
    );
    expect(focusedDirCmds.run(["selected.search", "focused.search", "global.search"])).toBe(true);
    expect(focusedDirCmds.run("saved:s1")).toBe(true);

    // Multi-select ending on folder: falls back to focused.search -> /Users/vlad
    const batchCmds = buildCommands(
      makeState({
        activeColumn: usersCol,
        activeColIdx: 1,
        batchSelectedEntries: [shared, vlad],
        focused: vlad,
        selectedPaths: [shared.path, vlad.path],
      }),
      actions,
    );
    expect(batchCmds.byId.has("selected.search")).toBe(false);
    expect(batchCmds.byId.get("focused.search")?.menuLabel).toBe("Search");
    expect(batchCmds.run(["selected.search", "focused.search", "global.search"])).toBe(true);

    // Focused file: falls back to global.search -> parent /Users
    const fileCmds = buildCommands(
      makeState({
        activeColumn: usersCol,
        activeColIdx: 1,
        batchSelectedEntries: [dotLocalized],
        focused: dotLocalized,
        selectedPaths: [dotLocalized.path],
      }),
      actions,
    );
    expect(fileCmds.byId.has("selected.search")).toBe(false);
    expect(fileCmds.run(["selected.search", "focused.search", "global.search"])).toBe(true);

    // Entry context menu includes Search for non-broken dirs, omits for broken dir symlinks
    const brokenDir = makeEntry("/Users/broken-link", { kind: "symlink", broken: true });
    expect(
      createSelectedCommands([vlad], 1, { favoritePaths: new Set(), clipbox: [] }, actions).some(
        (c) => c.id === "selected.search",
      ),
    ).toBe(true);
    expect(
      createSelectedCommands(
        [brokenDir],
        1,
        { favoritePaths: new Set(), clipbox: [] },
        actions,
      ).some((c) => c.id === "selected.search"),
    ).toBe(false);

    expect(calls).toEqual([
      ["openSearch", "/Users/vlad"],
      ["openSearch", "/Users/vlad", { kind: "filter", query: "newer:7d" }],
      ["openSearch", "/Users/vlad"],
      ["openSearch", "/Users"],
    ]);

    const regexCalls = makeRecorder();
    const regexCmds = buildCommands(
      makeState({
        activeColumn: usersCol,
        activeColIdx: 1,
        batchSelectedEntries: [vlad],
        focused: vlad,
        selectedPaths: [vlad.path],
        savedSearches: [
          { id: "s-re", name: "Regex", kind: "filter", query: "^app.*\\.tsx$", regex: true },
        ],
      }),
      regexCalls.actions,
    );
    expect(regexCmds.run("saved:s-re")).toBe(true);
    expect(regexCalls.calls).toEqual([
      ["openSearch", "/Users/vlad", { kind: "filter", query: "^app.*\\.tsx$", regex: true }],
    ]);
  });
});
