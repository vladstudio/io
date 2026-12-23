import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TEXT_PREVIEW_BYTES } from "../src/server/fs";
import { createIoServer } from "../src/server/index";
import type {
  DirListing,
  FsEntry,
  PreparedArchiveResponse,
  SearchResponse,
  ServerWsMessage,
  TextPreviewResponse,
} from "../src/shared/types";

const cleanups: (() => Promise<void> | void)[] = [];

async function makeConfigPath(): Promise<string> {
  const cfgDir = await mkdtemp(join(tmpdir(), "io-test-cfg-"));
  cleanups.push(() => rm(cfgDir, { recursive: true, force: true }));
  return join(cfgDir, "config.json");
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("server API & live filesystem watch", () => {
  test("serves HTML bundle, API endpoints, and pushes WebSocket updates on fs changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-ws-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      watchDebounceMs: 25,
      configPath: await makeConfigPath(),
    });
    cleanups.push(() => io.stop(true));

    const base = io.server.url.toString().replace(/\/$/, "");

    // HTML entrypoint bundles cleanly
    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('<div id="root"></div>');

    // Health & listing endpoints set no-store
    const healthRes = await fetch(`${base}/api/health`);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    const health = (await healthRes.json()) as { ok: boolean };
    expect(health.ok).toBe(true);

    // Cross-origin guard rejects foreign-origin mutations and WebSocket upgrades
    const crossOrigin = await fetch(`${base}/api/ls`, {
      method: "POST",
      headers: { Origin: "https://evil.example", Host: new URL(base).host },
    });
    expect(crossOrigin.status).toBe(403);
    const crossOriginWs = await fetch(`${base}/ws`, {
      headers: { Origin: "https://evil.example", Host: new URL(base).host },
    });
    expect(crossOriginWs.status).toBe(403);

    const lsEmpty = (await (
      await fetch(`${base}/api/ls?path=${encodeURIComponent(dir)}`)
    ).json()) as DirListing;
    expect(lsEmpty.entries).toEqual([]);

    // Connect WebSocket and subscribe to dir
    const events: ServerWsMessage[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });

    ws.onmessage = (ev) => {
      events.push(JSON.parse(String(ev.data)) as ServerWsMessage);
    };

    ws.send(JSON.stringify({ type: "watch", dirs: [dir] }));
    await Bun.sleep(40);
    expect(io.watcher.watchedCount).toBe(1);

    // 1. Create file -> expect changed event -> listing includes it
    const filePath = join(dir, "live-created.txt");
    await writeFile(filePath, "hello");

    await expect
      .poll(() => events.some((e) => e.type === "changed" && e.dir === dir), {
        timeout: 2000,
      })
      .toBe(true);

    const lsAfterCreate = (await (
      await fetch(`${base}/api/ls?path=${encodeURIComponent(dir)}`)
    ).json()) as DirListing;
    expect(lsAfterCreate.entries.map((e) => e.name)).toEqual(["live-created.txt"]);

    // 2. Continuous burst writes still emit coalesced update without starving
    const prevCount = events.length;
    await mkdir(join(dir, "new-folder"));
    await writeFile(filePath, "1");
    await Bun.sleep(10);
    await writeFile(filePath, "12");
    await Bun.sleep(10);
    await rm(filePath);

    await expect.poll(() => events.length > prevCount, { timeout: 2000 }).toBe(true);

    const lsAfterUpdate = (await (
      await fetch(`${base}/api/ls?path=${encodeURIComponent(dir)}`)
    ).json()) as DirListing;
    expect(lsAfterUpdate.entries.map((e) => e.name)).toEqual(["new-folder"]);

    // Closing WebSocket cleans up watchers
    ws.close();
    await expect.poll(() => io.watcher.watchedCount, { timeout: 2000 }).toBe(0);
  });

  test("streams files with HTTP Range, previews text safely, and saves edits with conflict check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-file-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      watchDebounceMs: 25,
      configPath: await makeConfigPath(),
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    const sample = join(dir, "sample.txt");
    await writeFile(sample, "hello world!");
    await chmod(sample, 0o755);

    // 1. Full & download responses
    const inlineRes = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`);
    expect(inlineRes.status).toBe(200);
    expect(inlineRes.headers.get("accept-ranges")).toBe("bytes");
    expect(inlineRes.headers.get("content-disposition")).toContain("inline;");
    expect(await inlineRes.text()).toBe("hello world!");

    const dlRes = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}&download=1`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("attachment;");

    // 2. Range requests (206 & 416)
    const r1 = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "bytes=0-4" },
    });
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe("bytes 0-4/12");
    expect(await r1.text()).toBe("hello");

    const r2 = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "bytes=6-" },
    });
    expect(r2.status).toBe(206);
    expect(await r2.text()).toBe("world!");

    const r3 = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "bytes=-3" },
    });
    expect(r3.status).toBe(206);
    expect(await r3.text()).toBe("ld!");

    const rBad = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "bytes=999-1000" },
    });
    expect(rBad.status).toBe(416);

    const rHex = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "bytes=0x1-0x2" },
    });
    expect(rHex.status).toBe(416);

    const rUpper = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: { Range: "Bytes=0-4" },
    });
    expect(rUpper.status).toBe(206);
    expect(await rUpper.text()).toBe("hello");

    // HTML & SVG inline neutralized / sandboxed, directory rejected
    const htmlFile = join(dir, "page.html");
    await writeFile(htmlFile, "<script>alert(1)</script>");
    const htmlInline = await fetch(`${base}/api/file?path=${encodeURIComponent(htmlFile)}`);
    expect(htmlInline.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(htmlInline.headers.get("content-security-policy")).toBe("sandbox");

    const svgFile = join(dir, "icon.svg");
    await writeFile(svgFile, "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    const svgInline = await fetch(`${base}/api/file?path=${encodeURIComponent(svgFile)}`);
    expect(svgInline.headers.get("content-security-policy")).toBe("sandbox");

    const dirRes = await fetch(`${base}/api/file?path=${encodeURIComponent(dir)}`);
    expect(dirRes.status).toBe(400);

    // 3. Text preview: normal, binary, and large truncated
    const previewRes = await fetch(`${base}/api/text?path=${encodeURIComponent(sample)}`);
    const preview = (await previewRes.json()) as TextPreviewResponse;
    expect(preview.binary).toBe(false);
    expect(preview.truncated).toBe(false);
    expect(preview.content).toBe("hello world!");

    const binFile = join(dir, "blob.bin");
    await writeFile(binFile, new Uint8Array([0x89, 0x50, 0x4e, 0x00, 0x01]));
    const binPreview = (await (
      await fetch(`${base}/api/text?path=${encodeURIComponent(binFile)}`)
    ).json()) as TextPreviewResponse;
    expect(binPreview.binary).toBe(true);
    expect(binPreview.content).toBe("");

    const bigFile = join(dir, "big.log");
    await writeFile(bigFile, "x".repeat(MAX_TEXT_PREVIEW_BYTES + 128));
    const bigPreview = (await (
      await fetch(`${base}/api/text?path=${encodeURIComponent(bigFile)}`)
    ).json()) as TextPreviewResponse;
    expect(bigPreview.truncated).toBe(true);
    expect(bigPreview.content.length).toBe(MAX_TEXT_PREVIEW_BYTES);

    // 4. PUT /api/text saves content, preserves mode, and enforces expectedMtimeMs
    const conflictRes = await fetch(`${base}/api/text`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: sample,
        content: "stale write",
        expectedMtimeMs: preview.mtimeMs - 5000,
      }),
    });
    expect(conflictRes.status).toBe(409);

    const saveRes = await fetch(`${base}/api/text`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: sample,
        content: "updated content",
        expectedMtimeMs: preview.mtimeMs,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as FsEntry;
    expect(saved.size).toBe(15);
    expect(await Bun.file(sample).text()).toBe("updated content");
    expect((await stat(sample)).mode & 0o777).toBe(0o755);
  });

  test("handles mkdir, touch, rename, move, copy, upload, zip archive, and delete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-ops-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      watchDebounceMs: 25,
      configPath: await makeConfigPath(),
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    const post = (endpoint: string, body: unknown) =>
      fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. mkdir & touch + conflict checks
    const mkRes = await post("/api/mkdir", { path: dir, name: "alpha" });
    expect(mkRes.status).toBe(201);
    const alpha = (await mkRes.json()) as FsEntry;
    expect(alpha.kind).toBe("dir");
    expect((await post("/api/mkdir", { path: dir, name: "alpha" })).status).toBe(409);
    expect((await post("/api/mkdir", { path: dir, name: "bad/name" })).status).toBe(400);

    const touchRes = await post("/api/touch", { path: dir, name: "draft.txt" });
    expect(touchRes.status).toBe(201);
    expect((await post("/api/touch", { path: dir, name: "draft.txt" })).status).toBe(409);

    // 2. rename + copy (duplicate) + move
    const renRes = await post("/api/rename", { path: join(dir, "draft.txt"), name: "notes.txt" });
    expect(renRes.status).toBe(200);
    const notes = (await renRes.json()) as FsEntry;
    expect(notes.name).toBe("notes.txt");

    const dupRes = await post("/api/copy", { path: notes.path });
    expect(dupRes.status).toBe(201);
    const dup = (await dupRes.json()) as FsEntry;
    expect(dup.name).toBe("notes copy.txt");

    const moveRes = await post("/api/move", { path: dup.path, destDir: alpha.path });
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as FsEntry;
    expect(moved.path).toBe(join(alpha.path, "notes copy.txt"));

    // Prevent moving folder into itself
    expect((await post("/api/move", { path: alpha.path, destDir: alpha.path })).status).toBe(400);

    // 3. upload (including rename on collision)
    const form1 = new FormData();
    form1.set("dir", alpha.path);
    form1.append("files", new File(["hello upload"], "up.txt", { type: "text/plain" }));
    const up1 = await fetch(`${base}/api/upload`, { method: "POST", body: form1 });
    expect(up1.status).toBe(201);
    expect(await Bun.file(join(alpha.path, "up.txt")).text()).toBe("hello upload");

    const form2 = new FormData();
    form2.set("dir", alpha.path);
    form2.append("files", new File(["second upload"], "up.txt", { type: "text/plain" }));
    const up2 = await fetch(`${base}/api/upload`, { method: "POST", body: form2 });
    expect(up2.status).toBe(201);
    expect(await Bun.file(join(alpha.path, "up copy.txt")).text()).toBe("second upload");

    const badUpload = await fetch(`${base}/api/upload`, { method: "POST", body: "not-multipart" });
    expect(badUpload.status).toBe(400);

    // 4. zip archive download (including cyclic symlink safety via -y)
    await symlink(alpha.path, join(alpha.path, "self-loop"));
    const zipRes = await fetch(`${base}/api/archive?path=${encodeURIComponent(alpha.path)}`);
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    const zipOut = join(dir, "check.zip");
    await Bun.write(zipOut, zipBytes);
    const unzipCheck = Bun.spawnSync(["unzip", "-tq", zipOut]);
    expect(unzipCheck.exitCode).toBe(0);

    // 5. delete folder recursively + guard root
    expect((await fetch(`${base}/api/entry?path=/`, { method: "DELETE" })).status).toBe(400);
    const delRes = await fetch(`${base}/api/entry?path=${encodeURIComponent(alpha.path)}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(await Bun.file(join(alpha.path, "up.txt")).exists()).toBe(false);

    // 6. batch copy, move, multi-path zip archive, and batch delete
    const b1 = join(dir, "b1.txt");
    const b2 = join(dir, "b2.txt");
    const targetDir = join(dir, "target");
    await writeFile(b1, "one");
    await writeFile(b2, "two");
    await mkdir(targetDir);

    const batchZipRes = await fetch(
      `${base}/api/archive?path=${encodeURIComponent(b1)}&path=${encodeURIComponent(b2)}`,
    );
    expect(batchZipRes.status).toBe(200);
    const batchZipPath = join(dir, "batch.zip");
    await Bun.write(batchZipPath, new Uint8Array(await batchZipRes.arrayBuffer()));
    expect(Bun.spawnSync(["unzip", "-tq", batchZipPath]).exitCode).toBe(0);

    // Prepared archive staging + single-use download + abort cleanup
    const prepRes = await post("/api/archive/prepare", { paths: [b1, b2] });
    expect(prepRes.status).toBe(200);
    const prepared = (await prepRes.json()) as PreparedArchiveResponse;
    expect(prepared.filename.endsWith(".zip")).toBe(true);
    expect(prepared.size).toBeGreaterThan(0);

    const dlPrepRes = await fetch(
      `${base}/api/archive/download?id=${encodeURIComponent(prepared.id)}`,
    );
    expect(dlPrepRes.status).toBe(200);
    expect(dlPrepRes.headers.get("content-type")).toBe("application/zip");
    const prepBytes = new Uint8Array(await dlPrepRes.arrayBuffer());
    expect(prepBytes.byteLength).toBe(prepared.size);
    const prepZipPath = join(dir, "prepared.zip");
    await Bun.write(prepZipPath, prepBytes);
    expect(Bun.spawnSync(["unzip", "-tq", prepZipPath]).exitCode).toBe(0);

    // Reusing consumed or missing archive id returns 404
    expect(
      (await fetch(`${base}/api/archive/download?id=${encodeURIComponent(prepared.id)}`)).status,
    ).toBe(404);
    expect((await fetch(`${base}/api/archive/download?id=missing`)).status).toBe(404);

    // Aborting prepareArchive cleans up without returning an archive
    const prepAbort = new AbortController();
    prepAbort.abort();
    await expect(
      fetch(`${base}/api/archive/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [b1] }),
        signal: prepAbort.signal,
      }),
    ).rejects.toThrow();

    // Aborting multipart upload mid-body cleans up without leaking
    const uploadAbort = new AbortController();
    const slowBody = new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            '--b\r\nContent-Disposition: form-data; name="dir"\r\n\r\n' +
              `${dir}\r\n--b\r\nContent-Disposition: form-data; name="files"; filename="x.bin"\r\n\r\n`,
          ),
        );
      },
    });
    const abortedUpload = fetch(`${base}/api/upload`, {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=b" },
      body: slowBody,
      signal: uploadAbort.signal,
    }).catch(() => null);
    await Bun.sleep(20);
    uploadAbort.abort();
    await abortedUpload;
    expect(await Bun.file(join(dir, "x.bin")).exists()).toBe(false);

    const batchCopyRes = await post("/api/copy", { paths: [b1, b2], destDir: targetDir });
    expect(batchCopyRes.status).toBe(201);
    expect(await Bun.file(join(targetDir, "b1.txt")).text()).toBe("one");

    const batchDelRes = await post("/api/delete", {
      paths: [join(targetDir, "b1.txt"), join(targetDir, "b2.txt")],
    });
    expect(batchDelRes.status).toBe(200);
    expect(await Bun.file(join(targetDir, "b1.txt")).exists()).toBe(false);

    // Preflight rejects conflicting batch moves before moving earlier entries
    await writeFile(join(targetDir, "b2.txt"), "conflict");
    const conflictBatchMove = await post("/api/move", { paths: [b1, b2], destDir: targetDir });
    expect(conflictBatchMove.status).toBe(409);
    expect(await Bun.file(b1).exists()).toBe(true);
    expect(await Bun.file(join(targetDir, "b1.txt")).exists()).toBe(false);
    await rm(join(targetDir, "b2.txt"));

    const batchMoveRes = await post("/api/move", { paths: [b1, b2], destDir: targetDir });
    expect(batchMoveRes.status).toBe(200);
    expect(await Bun.file(join(targetDir, "b1.txt")).exists()).toBe(true);
    expect(await Bun.file(b1).exists()).toBe(false);

    // 7. compress and unzip endpoints
    const compRes = await post("/api/compress", { paths: [targetDir] });
    expect(compRes.status).toBe(201);
    const compEntry = (await compRes.json()) as FsEntry;
    expect(compEntry.name).toBe("target.zip");

    const unzipRes = await post("/api/unzip", { paths: [compEntry.path] });
    expect(unzipRes.status).toBe(201);
    const unzipBody = (await unzipRes.json()) as { entries: FsEntry[] };
    expect(unzipBody.entries[0]?.name).toBe("target copy");
    expect(await Bun.file(join(unzipBody.entries[0]!.path, "b1.txt")).text()).toBe("one");

    const badUnzipRes = await post("/api/unzip", { paths: [join(targetDir, "b1.txt")] });
    expect(badUnzipRes.status).toBe(400);
  });

  test("searches nested folders and files via substring and glob while respecting hidden and ignored toggles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-search-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    await mkdir(join(dir, "src", "components"), { recursive: true });
    await mkdir(join(dir, ".git"), { recursive: true });
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "src", "index.ts"), "export {};");
    await writeFile(join(dir, "src", "components", "App.tsx"), "export {};");
    await writeFile(join(dir, ".git", "config.ts"), "");
    await writeFile(join(dir, "node_modules", "pkg", "dep.ts"), "");

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: await makeConfigPath(),
    });
    cleanups.push(() => io.stop(true));
    const base = io.server.url.toString().replace(/\/$/, "");

    // Substring finds matching folders too
    const compRes = (await (
      await fetch(`${base}/api/search?path=${encodeURIComponent(dir)}&q=comp`)
    ).json()) as SearchResponse;
    expect(compRes.results.map((r) => r.name)).toEqual(["components"]);

    // Default skips .git & node_modules; ignored=1 includes them
    const globDefault = (await (
      await fetch(
        `${base}/api/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent("*.ts*")}&hidden=1`,
      )
    ).json()) as SearchResponse;
    expect(globDefault.results.map((r) => r.name)).toEqual(["App.tsx", "index.ts"]);

    const globIgnored = (await (
      await fetch(
        `${base}/api/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent("*.ts*")}&hidden=1&ignored=1`,
      )
    ).json()) as SearchResponse;
    expect(globIgnored.results.map((r) => r.name)).toEqual([
      "App.tsx",
      "config.ts",
      "dep.ts",
      "index.ts",
    ]);

    const globVisible = (await (
      await fetch(
        `${base}/api/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent("*.ts*")}&hidden=0&ignored=1`,
      )
    ).json()) as SearchResponse;
    expect(globVisible.results.map((r) => r.name)).toEqual(["App.tsx", "dep.ts", "index.ts"]);

    // Verify deterministic folder-first natural ordering on search results
    await mkdir(join(dir, "src", "item-folder"));
    await writeFile(join(dir, "src", "item-2.txt"), "");
    await writeFile(join(dir, "src", "item-10.txt"), "");
    const sortedRes = (await (
      await fetch(`${base}/api/search?path=${encodeURIComponent(dir)}&q=item-`)
    ).json()) as SearchResponse;
    expect(sortedRes.results.map((r) => r.name)).toEqual([
      "item-folder",
      "item-2.txt",
      "item-10.txt",
    ]);
  });
});
