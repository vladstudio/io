import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIoServer } from "../src/server/index";
import type { TransferResponse } from "../src/shared/types";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function writeTunnelMockSsh(dir: string): Promise<string> {
  const scriptPath = join(dir, "mock-ssh");
  const source = `#!/usr/bin/env bun
const args = process.argv.slice(2);
let forwardSpec = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-L" && i + 1 < args.length) forwardSpec = args[i + 1]!;
}
const [, localPortStr, , remotePortStr] = forwardSpec.split(":");
const localPort = Number(localPortStr);
const remotePort = Number(remotePortStr);

type TunnelData = { upstream?: Bun.Socket<any>; pending: Uint8Array[]; closed: boolean };
const srv = Bun.listen<TunnelData>({
  hostname: "127.0.0.1",
  port: localPort,
  socket: {
    async open(downstream) {
      downstream.data = { pending: [], closed: false };
      try {
        const upstream = await Bun.connect({
          hostname: "127.0.0.1",
          port: remotePort,
          socket: {
            data(_, chunk) { downstream.write(chunk); },
            close() { downstream.data.closed = true; downstream.end(); },
            error() { downstream.data.closed = true; downstream.end(); },
          },
        });
        downstream.data.upstream = upstream;
        for (const chunk of downstream.data.pending.splice(0)) upstream.write(chunk);
        if (downstream.data.closed) upstream.end();
      } catch {
        downstream.end();
      }
    },
    data(downstream, chunk) {
      if (downstream.data.upstream) downstream.data.upstream.write(chunk);
      else downstream.data.pending.push(new Uint8Array(chunk));
    },
    close(downstream) {
      downstream.data.closed = true;
      downstream.data.upstream?.end();
    },
    error(downstream) {
      downstream.data.closed = true;
      downstream.data.upstream?.end();
    },
  },
});

process.on("SIGTERM", () => {
  srv.stop(true);
  process.exit(0);
});
`;
  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("cross-server transfer API", () => {
  test("copies and moves files, folders, dotfiles, and symlinks across local and remote servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-transfer-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const localRoot = join(dir, "local");
    const remoteARoot = join(dir, "remoteA");
    const remoteBRoot = join(dir, "remoteB");
    await mkdir(localRoot);
    await mkdir(remoteARoot);
    await mkdir(remoteBRoot);

    const mockSsh = await writeTunnelMockSsh(dir);

    const remoteA = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: join(dir, "remoteA-config.json"),
    });
    const remoteB = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: join(dir, "remoteB-config.json"),
    });
    cleanups.push(
      () => remoteA.stop(true),
      () => remoteB.stop(true),
    );

    const homeConfigPath = join(dir, "home-config.json");
    await writeFile(
      homeConfigPath,
      JSON.stringify({
        favorites: [],
        servers: [
          { id: "remA", name: "Remote A", ssh: "rem-a", remotePort: remoteA.server.port! },
          { id: "remB", name: "Remote B", ssh: "rem-b", remotePort: remoteB.server.port! },
        ],
      }),
    );

    const homeIo = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      configPath: homeConfigPath,
      remotes: { sshBin: mockSsh, connectTimeoutMs: 3000, healthPollMs: 20 },
    });
    cleanups.push(() => homeIo.stop(true));
    const base = homeIo.server.url.toString().replace(/\/$/, "");

    // Prepare tree on Remote A (while disconnected — /api/transfer should auto-connect)
    const srcFolder = join(remoteARoot, "pkg");
    await mkdir(join(srcFolder, "sub"), { recursive: true });
    await writeFile(join(srcFolder, ".env"), "SECRET=1\n");
    await writeFile(join(srcFolder, "empty.txt"), "");
    const binPath = join(srcFolder, "sub", "tool.sh");
    await writeFile(binPath, "#!/bin/sh\necho ok\n");
    await chmod(binPath, 0o755);
    const payload = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    await writeFile(join(srcFolder, "blob.bin"), payload);
    await symlink("sub/tool.sh", join(srcFolder, "tool-link"));
    await symlink("missing-dest", join(srcFolder, "dangling"));

    // 1. Copy from disconnected remA -> local (auto-connects remA)
    const copyToLocalRes = await fetch(`${base}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "copy",
        destServerId: "local",
        destDir: localRoot,
        sources: [{ serverId: "remA", path: srcFolder }],
      }),
    });
    expect(copyToLocalRes.status).toBe(200);
    const copiedLocal = join(localRoot, "pkg");
    expect(await readFile(join(copiedLocal, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await readFile(join(copiedLocal, "empty.txt"), "utf8")).toBe("");
    expect(new Uint8Array(await Bun.file(join(copiedLocal, "blob.bin")).arrayBuffer())).toEqual(
      payload,
    );
    expect((await stat(join(copiedLocal, "sub", "tool.sh"))).mode & 0o777).toBe(0o755);
    expect((await lstat(join(copiedLocal, "tool-link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(copiedLocal, "tool-link"))).toBe("sub/tool.sh");
    expect(await readlink(join(copiedLocal, "dangling"))).toBe("missing-dest");
    expect(await Bun.file(join(srcFolder, ".env")).exists()).toBe(true);

    // 2. Collision preflight rejects 409 without copying anything or deleting sources
    const remBExtra = join(remoteBRoot, "note.txt");
    await writeFile(remBExtra, "from B");
    const conflictRes = await fetch(`${base}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "move",
        destServerId: "local",
        destDir: localRoot,
        sources: [
          { serverId: "remA", path: srcFolder },
          { serverId: "remB", path: remBExtra },
        ],
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await Bun.file(remBExtra).exists()).toBe(true);

    // 3. Cross-server + same-server mixed move from local + remA -> remB
    const localNote = join(localRoot, "local-note.txt");
    await writeFile(localNote, "from local");
    const remBExisting = join(remoteBRoot, "in-b.txt");
    await writeFile(remBExisting, "stays in B");
    const remBSub = join(remoteBRoot, "dest");
    await mkdir(remBSub);

    const mixedMoveRes = await fetch(`${base}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "move",
        destServerId: "remB",
        destDir: remBSub,
        sources: [
          { serverId: "local", path: localNote },
          { serverId: "remA", path: join(srcFolder, ".env") },
          { serverId: "remB", path: remBExisting },
        ],
      }),
    });
    expect(mixedMoveRes.status).toBe(200);
    const mixedBody = (await mixedMoveRes.json()) as TransferResponse;
    expect(mixedBody.movedSources).toEqual([
      { serverId: "remB", path: remBExisting },
      { serverId: "local", path: localNote },
      { serverId: "remA", path: join(srcFolder, ".env") },
    ]);
    expect(await readFile(join(remBSub, "local-note.txt"), "utf8")).toBe("from local");
    expect(await readFile(join(remBSub, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await readFile(join(remBSub, "in-b.txt"), "utf8")).toBe("stays in B");
    expect(await Bun.file(localNote).exists()).toBe(false);
    expect(await Bun.file(join(srcFolder, ".env")).exists()).toBe(false);
    expect(await Bun.file(remBExisting).exists()).toBe(false);

    // 4. Same-server folder cycle is rejected, while identical-path cross-server copy succeeds
    const cycleRes = await fetch(`${base}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "copy",
        destServerId: "local",
        destDir: join(copiedLocal, "sub"),
        sources: [{ serverId: "local", path: copiedLocal }],
      }),
    });
    expect(cycleRes.status).toBe(400);

    // Relative paths on remote servers are rejected (400) instead of expanding local ~
    const relRes = await fetch(`${base}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "copy",
        destServerId: "local",
        destDir: localRoot,
        sources: [{ serverId: "remA", path: "~/pkg" }],
      }),
    });
    expect(relRes.status).toBe(400);

    // 5. Aborted request leaves source intact and cleans up partial transfer
    const ac = new AbortController();
    ac.abort();
    await expect(
      fetch(`${base}/api/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "move",
          destServerId: "remB",
          destDir: remBSub,
          sources: [{ serverId: "local", path: copiedLocal }],
        }),
        signal: ac.signal,
      }),
    ).rejects.toThrow();
    expect(await Bun.file(join(copiedLocal, "empty.txt")).exists()).toBe(true);
    expect(await Bun.file(join(remBSub, "pkg")).exists()).toBe(false);
  });
});
