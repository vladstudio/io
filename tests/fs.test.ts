import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildColumnChain,
  compressEntries,
  copyEntries,
  createSymlink,
  deleteEntries,
  moveEntries,
  normalizePath,
  readDirListing,
  resolveColumns,
  statEntry,
  unzipEntries,
  uploadFiles,
  writeFileStream,
} from "../src/server/fs";
import { isDirEntry, isFileEntry, isPathWithinRoot } from "../src/shared/types";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "io-fs-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("fs helpers", () => {
  test("normalizePath expands ~ and rejects null bytes", () => {
    expect(normalizePath("/a/b/../c")).toBe("/a/c");
    expect(() => normalizePath("/tmp/bad\0path")).toThrow();
  });

  test("shared predicates handle roots and symlinks accurately", () => {
    expect(isPathWithinRoot("/home/zack/Code", "/home/zack")).toBe(true);
    expect(isPathWithinRoot("/home/zack2", "/home/zack")).toBe(false);
    expect(isPathWithinRoot("/etc", "/")).toBe(true);
    expect(isDirEntry({ kind: "dir" })).toBe(true);
    expect(isDirEntry({ kind: "symlink", targetKind: "dir" })).toBe(true);
    expect(isDirEntry({ kind: "symlink", targetKind: "file" })).toBe(false);
    expect(isFileEntry({ kind: "file" })).toBe(true);
    expect(isFileEntry({ kind: "symlink", targetKind: "file" })).toBe(true);
    expect(isFileEntry({ kind: "dir" })).toBe(false);
  });

  test("buildColumnChain builds chain starting from /", () => {
    expect(buildColumnChain("/")).toEqual(["/"]);
    expect(buildColumnChain("/etc/caddy")).toEqual(["/", "/etc", "/etc/caddy"]);
    expect(buildColumnChain("/home/zack/Code/web/io")).toEqual([
      "/",
      "/home",
      "/home/zack",
      "/home/zack/Code",
      "/home/zack/Code/web",
      "/home/zack/Code/web/io",
    ]);
  });

  test("readDirListing sorts folders first then files, handles dotfiles and broken symlinks", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "zeta"));
    await mkdir(join(dir, "alpha"));
    await mkdir(join(dir, ".git"));
    await writeFile(join(dir, "file10.txt"), "ten");
    await writeFile(join(dir, "file2.txt"), "two");
    await writeFile(join(dir, ".gitignore"), "node_modules");
    await symlink(join(dir, "alpha"), join(dir, "link-to-dir"));
    await symlink(join(dir, "missing-target"), join(dir, "broken-link"));

    const all = await readDirListing(dir, { showHidden: true, sortBy: "name", sortDir: "asc" });
    expect(all.error).toBeUndefined();
    expect(all.entries.map((e) => e.name)).toEqual([
      ".git",
      "alpha",
      "link-to-dir",
      "zeta",
      ".gitignore",
      "broken-link",
      "file2.txt",
      "file10.txt",
    ]);
    const file2 = all.entries.find((e) => e.name === "file2.txt");
    expect(file2?.size).toBe(3);
    expect(file2?.mtimeMs).toBeGreaterThan(0);
    expect(file2?.mode).toBeGreaterThan(0);
    const linkDir = all.entries.find((e) => e.name === "link-to-dir");
    expect(linkDir?.kind).toBe("symlink");
    expect(linkDir?.targetKind).toBe("dir");

    const broken = all.entries.find((e) => e.name === "broken-link");
    expect(broken?.kind).toBe("symlink");
    expect(broken?.broken).toBe(true);

    const noHidden = await readDirListing(dir, { showHidden: false });
    expect(noHidden.entries.map((e) => e.name)).toEqual([
      "alpha",
      "link-to-dir",
      "zeta",
      "broken-link",
      "file2.txt",
      "file10.txt",
    ]);
  });

  test("readDirListing supports size and mtime sorting", async () => {
    const dir = await makeTempDir();
    const small = join(dir, "small.txt");
    const large = join(dir, "large.txt");
    await writeFile(small, "a");
    await writeFile(large, "abcdef");
    await utimes(small, 1000, 1000);
    await utimes(large, 2000, 2000);

    const bySizeDesc = await readDirListing(dir, { sortBy: "size", sortDir: "desc" });
    expect(bySizeDesc.entries.map((e) => e.name)).toEqual(["large.txt", "small.txt"]);

    const byMtimeAsc = await readDirListing(dir, { sortBy: "mtime", sortDir: "asc" });
    expect(byMtimeAsc.entries.map((e) => e.name)).toEqual(["small.txt", "large.txt"]);
  });

  test("readDirListing returns inline error on missing dir", async () => {
    const res = await readDirListing("/nonexistent-io-test-path-xyz");
    expect(res.entries).toEqual([]);
    expect(res.error).toBe("Folder not found");
  });

  test("resolveColumns resolves file target to parent column plus selected stat", async () => {
    const dir = await makeTempDir();
    const sub = join(dir, "sub");
    const file = join(sub, "hello.md");
    await mkdir(sub);
    await writeFile(file, "# hi");

    const cols = await resolveColumns(file);
    expect(cols.activePath).toBe(file);
    expect(cols.selected?.path).toBe(file);
    expect(cols.columns[0]?.path).toBe("/");
    expect(cols.columns.slice(-2).map((c) => c.path)).toEqual([dir, sub]);

    const rootCols = await resolveColumns(null);
    expect(rootCols.activePath).toBe("/");
    expect(rootCols.columns.map((c) => c.path)).toEqual(["/"]);

    const st = await statEntry(file);
    expect(st.size).toBe(4);
  });

  test("copyEntries deduplicates sources and deleteEntries handles nested paths", async () => {
    const dir = await makeTempDir();
    const sub = join(dir, "sub");
    const dest = join(dir, "dest");
    const file = join(sub, "item.txt");
    await mkdir(sub);
    await mkdir(dest);
    await writeFile(file, "data");

    const copied = await copyEntries([file, file], dest);
    expect(copied.map((e) => e.name)).toEqual(["item.txt"]);
    expect(await Bun.file(join(dest, "item.txt")).text()).toBe("data");

    await deleteEntries([sub, file]);
    expect(await Bun.file(sub).exists()).toBe(false);
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test("copyEntries preserves metadata and respects AbortSignal across files, deletes, moves, and uploads", async () => {
    const dir = await makeTempDir();
    const srcDir = join(dir, "src");
    const destDir = join(dir, "dest");
    await mkdir(srcDir);
    await mkdir(destDir);

    const large = join(srcDir, "large.bin");
    const execFile = join(srcDir, "run.sh");
    await writeFile(large, new Uint8Array(5 * 1024 * 1024));
    await writeFile(execFile, "#!/bin/sh\n");
    await chmod(execFile, 0o755);
    await symlink("missing", join(srcDir, "broken-link"));

    const copied = await copyEntries([srcDir], destDir);
    expect(copied.map((e) => e.name)).toEqual(["src"]);
    expect((await stat(join(destDir, "src", "run.sh"))).mode & 0o777).toBe(0o755);
    expect((await stat(join(destDir, "src", "large.bin"))).size).toBe(5 * 1024 * 1024);

    // Pre-aborted signal leaves pre-existing targets untouched and aborts copy/move/delete/upload
    const ac = new AbortController();
    ac.abort();
    await expect(copyEntries([execFile], destDir, ac.signal)).rejects.toThrow("Request aborted");
    await expect(moveEntries([execFile], destDir, ac.signal)).rejects.toThrow("Request aborted");
    await expect(deleteEntries([execFile], ac.signal)).rejects.toThrow("Request aborted");
    expect(await Bun.file(execFile).exists()).toBe(true);

    const form = new FormData();
    form.append("files", new File(["abc"], "up.txt"));
    await expect(uploadFiles(destDir, form, "rename", ac.signal)).rejects.toThrow(
      "Request aborted",
    );
    expect(await Bun.file(join(destDir, "up.txt")).exists()).toBe(false);

    // Recursive delete with live signal removes files without throwing when not aborted
    const activeAc = new AbortController();
    await deleteEntries([join(destDir, "src")], activeAc.signal);
    expect(await Bun.file(join(destDir, "src")).exists()).toBe(false);
  });

  test("compressEntries and unzipEntries handle collisions, single-root unwrapping, errors, and AbortSignal", async () => {
    const dir = await makeTempDir();
    const docs = join(dir, "docs");
    await mkdir(join(docs, "docs"), { recursive: true });
    await writeFile(join(docs, "readme.txt"), "hello");
    await writeFile(join(docs, "docs", "nested.txt"), "inner");

    // Compress folder -> docs.zip, second time -> docs copy.zip
    const zip1 = await compressEntries([docs]);
    expect(zip1.name).toBe("docs.zip");
    const zip2 = await compressEntries([docs]);
    expect(zip2.name).toBe("docs copy.zip");

    // Unzip docs.zip when docs/ already exists -> docs copy/, single root unwrapped cleanly
    const [extracted] = await unzipEntries([zip1.path]);
    expect(extracted?.name).toBe("docs copy");
    expect(await Bun.file(join(extracted!.path, "readme.txt")).text()).toBe("hello");
    expect(await Bun.file(join(extracted!.path, "docs", "nested.txt")).text()).toBe("inner");

    // Compress multiple loose files -> parent-named zip; unzip into folder containing both
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    await writeFile(a, "A");
    await writeFile(b, "B");
    const multiZip = await compressEntries([a, b]);
    const [multiOut] = await unzipEntries([multiZip.path]);
    expect(await Bun.file(join(multiOut!.path, "a.txt")).text()).toBe("A");
    expect(await Bun.file(join(multiOut!.path, "b.txt")).text()).toBe("B");

    // Rejects non-zip files, corrupt zips (cleaning up dest dir), and aborted signals
    await expect(unzipEntries([a])).rejects.toThrow("Only .zip files can be unzipped");
    const badZip = join(dir, "bad.zip");
    await writeFile(badZip, "not a zip");
    await expect(unzipEntries([badZip])).rejects.toThrow();
    expect(await Bun.file(join(dir, "bad")).exists()).toBe(false);

    const ac = new AbortController();
    ac.abort();
    await expect(compressEntries([a], ac.signal)).rejects.toThrow("Request aborted");
    await expect(unzipEntries([zip1.path], ac.signal)).rejects.toThrow("Request aborted");
  });

  test("writeFileStream and createSymlink preserve metadata, reject conflicts, and clean up on abort", async () => {
    const dir = await makeTempDir();
    const target = join(dir, "script.sh");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("#!/bin/sh\necho hi\n"));
        controller.close();
      },
    });
    const entry = await writeFileStream(target, stream, { mode: 0o755, mtimeMs: 123_456_000 });
    expect(entry.mode & 0o777).toBe(0o755);
    expect(Math.trunc(entry.mtimeMs / 1000)).toBe(123_456);
    expect(await Bun.file(target).text()).toBe("#!/bin/sh\necho hi\n");

    await expect(writeFileStream(target, null, { conflict: "fail" })).rejects.toThrow(
      "Already exists",
    );

    const empty = await writeFileStream(join(dir, "empty.txt"), null);
    expect(empty.size).toBe(0);

    const abortTarget = join(dir, "aborted.bin");
    const ac = new AbortController();
    const slowStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        ac.abort();
      },
    });
    await expect(writeFileStream(abortTarget, slowStream, { signal: ac.signal })).rejects.toThrow(
      "Request aborted",
    );
    expect(await Bun.file(abortTarget).exists()).toBe(false);

    const link = await createSymlink(join(dir, "dangling"), "missing-target");
    expect(link.kind).toBe("symlink");
    expect(link.broken).toBe(true);
    expect(link.target).toBe("missing-target");
  });
});
