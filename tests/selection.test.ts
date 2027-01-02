import { describe, expect, test } from "bun:test";
import {
  expandShiftSelection,
  isHiddenPath,
  pruneSelectionForDir,
  pruneSelectionToFilter,
  rangeSelectToPath,
  reconcileSelectionToColumns,
  resetSelection,
  resolveHiddenToggle,
  selectAllPaths,
  stepFocusSelection,
  toggleSelectionPath,
} from "../src/client/hooks/selection";

const ITEMS = ["/a", "/b", "/c", "/d", "/e"];
const EMPTY = resetSelection(null);

describe("selection & focus helpers", () => {
  test("resetSelection initializes and resets selection to the focused path", () => {
    expect(resetSelection("/b")).toEqual({
      selectedPaths: ["/b"],
      anchorPath: "/b",
      shiftBasePaths: null,
    });
    expect(EMPTY).toEqual({
      selectedPaths: [],
      anchorPath: null,
      shiftBasePaths: null,
    });
  });

  test("toggleSelectionPath adds, removes, and scopes paths to visible column items", () => {
    let state = resetSelection("/a");
    state = toggleSelectionPath(state, "/a", ITEMS);
    expect(state.selectedPaths).toEqual([]);
    expect(state.anchorPath).toBeNull();

    state = toggleSelectionPath(state, "/c", ITEMS);
    expect(state.selectedPaths).toEqual(["/c"]);
    expect(state.anchorPath).toBe("/c");

    state = toggleSelectionPath(state, "/a", ITEMS);
    expect(state.selectedPaths).toEqual(["/c", "/a"]);
    expect(state.anchorPath).toBe("/a");

    // Ignores paths outside the visible column items
    expect(toggleSelectionPath(state, "/missing", ITEMS)).toBe(state);

    // Switching to another column drops paths from the previous column
    expect(toggleSelectionPath(state, "/y", ["/x", "/y"])).toEqual({
      selectedPaths: ["/y"],
      anchorPath: "/y",
      shiftBasePaths: null,
    });
  });

  test("rangeSelectToPath selects contiguous slice from anchor or focused fallback", () => {
    const fromAnchor = rangeSelectToPath(resetSelection("/b"), "/d", ITEMS);
    expect(fromAnchor.selectedPaths).toEqual(["/b", "/c", "/d"]);
    expect(fromAnchor.anchorPath).toBe("/b");

    // Reverse direction keeps original anchor
    const reversed = rangeSelectToPath(fromAnchor, "/a", ITEMS);
    expect(reversed.selectedPaths).toEqual(["/a", "/b"]);
    expect(reversed.anchorPath).toBe("/b");

    // Missing anchor falls back to current focused item
    const noAnchor = rangeSelectToPath(EMPTY, "/d", ITEMS, "/b");
    expect(noAnchor.selectedPaths).toEqual(["/b", "/c", "/d"]);
  });

  test("expandShiftSelection expands, reverses, and preserves prior non-contiguous selection", () => {
    let state = resetSelection("/b");
    state = expandShiftSelection(state, "/b", "/c", ITEMS);
    expect(state.selectedPaths).toEqual(["/b", "/c"]);
    state = expandShiftSelection(state, "/c", "/d", ITEMS);
    expect(state.selectedPaths).toEqual(["/b", "/c", "/d"]);
    state = expandShiftSelection(state, "/d", "/c", ITEMS);
    expect(state.selectedPaths).toEqual(["/b", "/c"]);
    state = expandShiftSelection(state, "/c", "/a", ITEMS);
    expect(state.selectedPaths).toEqual(["/a", "/b"]);

    // Plain arrow follows focus only when the sole selected item was focused
    expect(stepFocusSelection(resetSelection("/a"), "/a", "/b")).toEqual(resetSelection("/b"));
    expect(stepFocusSelection(EMPTY, "/a", "/b")).toEqual(EMPTY);
    expect(stepFocusSelection(resetSelection("/a"), "/c", "/d")).toEqual({
      selectedPaths: ["/a"],
      anchorPath: "/a",
      shiftBasePaths: null,
    });

    // Plain arrow navigation clears shift run while preserving selected items;
    // subsequent Shift+Down keeps earlier selection and expands from current focus
    state = stepFocusSelection(
      { selectedPaths: ["/a"], anchorPath: "/a", shiftBasePaths: ["/a"] },
      "/b",
      "/c",
    );
    expect(state.shiftBasePaths).toBeNull();
    state = expandShiftSelection(state, "/c", "/d", ITEMS);
    expect(state.selectedPaths).toEqual(["/a", "/c", "/d"]);
    state = expandShiftSelection(state, "/d", "/e", ITEMS);
    expect(state.selectedPaths).toEqual(["/a", "/c", "/d", "/e"]);
    state = expandShiftSelection(state, "/e", "/d", ITEMS);
    expect(state.selectedPaths).toEqual(["/a", "/c", "/d"]);

    // Pressing Shift+Down at boundary when focused item is unselected still selects it
    const boundary = expandShiftSelection(EMPTY, "/e", "/e", ITEMS);
    expect(boundary.selectedPaths).toEqual(["/e"]);
  });

  test("pruneSelectionToFilter keeps matching multi-select and resets when filtered out", () => {
    const multi = {
      selectedPaths: ["/b", "/d"],
      anchorPath: "/b",
      shiftBasePaths: null,
    };
    expect(pruneSelectionToFilter(multi, ["/b", "/d"], "/b", true)).toEqual({
      selectedPaths: ["/b", "/d"],
      anchorPath: "/b",
      shiftBasePaths: null,
    });

    expect(pruneSelectionToFilter(resetSelection("/a"), ["/c", "/d"], "/c", true)).toEqual(
      resetSelection("/c"),
    );

    expect(pruneSelectionToFilter(EMPTY, ["/a", "/b"], "/a", false)).toEqual(EMPTY);
  });

  test("pruneSelectionForDir prunes removed entries and resets to fallback when needed", () => {
    const valid = new Set(["/dir/b", "/dir/c"]);
    expect(pruneSelectionForDir(resetSelection("/dir/a"), "/dir", valid, "/dir/b", true)).toEqual(
      resetSelection("/dir/b"),
    );
    expect(pruneSelectionForDir(EMPTY, "/dir", valid, "/dir/b", true)).toEqual(EMPTY);
    expect(pruneSelectionForDir(resetSelection("/dir/b"), "/dir", valid, null, false)).toBeNull();
    expect(pruneSelectionForDir(resetSelection("/dir/a"), "/dir", valid, null, false)).toEqual(
      EMPTY,
    );
  });

  test("resolveHiddenToggle finds earliest affected panel when hiding focused, selected, or open dotfolders", () => {
    const cols = [
      { path: "/", name: "/" },
      { path: "/tmp", name: "tmp" },
      { path: "/tmp/dir", name: "dir" },
    ];

    expect(isHiddenPath("/")).toBe(false);
    expect(isHiddenPath("/tmp/dir/a.txt")).toBe(false);
    expect(isHiddenPath("/tmp/.git/config")).toBe(true);

    // Visible focused and visible multi-selection are unaffected
    expect(
      resolveHiddenToggle({
        columns: cols,
        focused: { path: "/tmp/dir/a.txt", isHidden: false },
        selectedPaths: ["/tmp/dir/a.txt", "/tmp/dir/b.txt"],
      }),
    ).toBeNull();

    // Hidden focused item resets its parent panel
    expect(
      resolveHiddenToggle({
        columns: cols,
        focused: { path: "/tmp/dir/.env", isHidden: true },
        selectedPaths: ["/tmp/dir/.env"],
      }),
    ).toBe("/tmp/dir");

    // Multi-selection containing a hidden item resets the panel even if focused is visible
    expect(
      resolveHiddenToggle({
        columns: cols,
        focused: { path: "/tmp/dir/a.txt", isHidden: false },
        selectedPaths: ["/tmp/dir/.env", "/tmp/dir/a.txt"],
      }),
    ).toBe("/tmp/dir");

    // Open dotfolder collapses back to its parent panel even when focused file inside is non-hidden
    const dotCols = [...cols, { path: "/tmp/dir/.git", name: ".git" }];
    expect(
      resolveHiddenToggle({
        columns: dotCols,
        focused: { path: "/tmp/dir/.git/config", isHidden: false },
        selectedPaths: ["/tmp/dir/.git/config"],
      }),
    ).toBe("/tmp/dir");

    // Selection mixing a dotfolder and normal folder in ancestor panel resets that ancestor panel
    expect(
      resolveHiddenToggle({
        columns: cols,
        focused: { path: "/tmp/dir", isHidden: false },
        selectedPaths: ["/tmp/dir", "/tmp/.hidden"],
      }),
    ).toBe("/tmp");
  });

  test("reconcileSelectionToColumns keeps visible multi-selection and prunes vanished items", () => {
    const cols = [{ path: "/dir" }];
    const visible = [[{ path: "/dir/a.txt" }, { path: "/dir/b.txt" }]];
    expect(
      reconcileSelectionToColumns(
        {
          selectedPaths: ["/dir/a.txt", "/dir/b.txt"],
          anchorPath: "/dir/a.txt",
          shiftBasePaths: null,
        },
        cols,
        visible,
      ),
    ).toEqual({
      selectedPaths: ["/dir/a.txt", "/dir/b.txt"],
      anchorPath: "/dir/a.txt",
      shiftBasePaths: null,
    });
    expect(reconcileSelectionToColumns(resetSelection("/dir/.secret"), cols, visible)).toEqual(
      EMPTY,
    );
  });

  test("selectAllPaths selects all visible paths, preserves anchor, and is idempotent", () => {
    expect(selectAllPaths(EMPTY, [], null)).toBe(EMPTY);

    const fromFocused = selectAllPaths(resetSelection("/c"), ITEMS, "/c");
    expect(fromFocused).toEqual({
      selectedPaths: ITEMS,
      anchorPath: "/c",
      shiftBasePaths: null,
    });
    expect(selectAllPaths(fromFocused, ITEMS, "/c")).toBe(fromFocused);

    // Null/external focus preserves existing valid anchor or falls back to first visible item
    expect(
      selectAllPaths(
        { selectedPaths: ["/b"], anchorPath: "/b", shiftBasePaths: ["/b"] },
        ITEMS,
        null,
      ),
    ).toEqual({
      selectedPaths: ITEMS,
      anchorPath: "/b",
      shiftBasePaths: null,
    });

    expect(selectAllPaths(EMPTY, ITEMS, "/")).toEqual({
      selectedPaths: ITEMS,
      anchorPath: "/a",
      shiftBasePaths: null,
    });
  });
});
