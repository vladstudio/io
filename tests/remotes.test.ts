import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIoServer } from "../src/server/index";
import type { ServersResponse, ServerWsMessage } from "../src/shared/types";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function writeMockSsh(dir: string, pidDir: string): Promise<string> {
  const scriptPath = join(dir, "mock-ssh");
  const source = `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
let forwardSpec = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-L" && i + 1 < args.length) {
    forwardSpec = args[i + 1]!;
  }
}
const target = args.at(-1) ?? "";
const parts = forwardSpec.split(":");
const localPort = Number(parts[1]);
const remotePort = Number(parts[3]);
writeFileSync(join(${JSON.stringify(pidDir)}, target + ".pid"), String(process.pid));

if (target === "auth-fail") {
  process.stderr.write("Permission denied (publickey).\\n");
  process.exit(255);
} else if (target === "slow-host") {
  // Accept connections without replying so checkHealth is in-flight when the waiter aborts.
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: localPort,
    socket: {
      data() {},
    },
  });
  process.on("SIGTERM", () => {
    srv.stop(true);
    process.exit(0);
  });
} else if (target === "no-io") {
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: localPort,
    socket: {
      open(socket) {
        process.stderr.write("channel 1: open failed: connect failed: Connection refused\\n");
        socket.end();
      },
      data() {},
    },
  });
  process.on("SIGTERM", () => {
    srv.stop(true);
    process.exit(0);
  });
} else {
  type TunnelData = {
    upstream?: Bun.Socket<any>;
    pending: Uint8Array[];
    closed: boolean;
  };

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
              data(_, chunk) {
                downstream.write(chunk);
              },
              close() {
                downstream.data.closed = true;
                downstream.end();
              },
              error() {
                downstream.data.closed = true;
                downstream.end();
              },
            },
          });
          downstream.data.upstream = upstream;
          for (const chunk of downstream.data.pending.splice(0)) {
            upstream.write(chunk);
          }
          if (downstream.data.closed) upstream.end();
        } catch {
          process.stderr.write("channel 1: open failed: connect failed: Connection refused\\n");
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
}
`;
  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("remote SSH servers & proxy", () => {
  test("proxies HTTP/Range/upload/WS/favorites over SSH tunnels and handles failures, aborts, and config changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-remotes-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const localRoot = join(dir, "local-files");
    const remoteRoot = join(dir, "remote-files");
    const pidDir = join(dir, "pids");
    await mkdir(localRoot);
    await mkdir(remoteRoot);
    await mkdir(pidDir);

    const remoteFile = join(remoteRoot, "hello.txt");
    await writeFile(remoteFile, "0123456789abcdef");

    const homeConfigPath = join(dir, "home-config.json");
    const remoteConfigPath = join(dir, "remote-config.json");
    const mockSsh = await writeMockSsh(dir, pidDir);

    // Upstream remote io configured with a different IO_HOST to verify Host rewriting passes guard
    const remoteIo = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      host: "192.0.2.1",
      watchDebounceMs: 25,
      configPath: remoteConfigPath,
    });
    cleanups.push(() => remoteIo.stop(true));
    const remotePort = remoteIo.server.port!;

    const baseServers = [
      { id: "ok", name: "OK Server", ssh: "ok-target", remotePort, path: remoteRoot },
      { id: "auth", name: "Auth Fail", ssh: "auth-fail", remotePort },
      { id: "noio", name: "No IO", ssh: "no-io", remotePort },
      { id: "slow", name: "Slow", ssh: "slow-host", remotePort },
      { id: "drop", name: "Dropper", ssh: "drop-target", remotePort },
    ];
    await writeFile(
      homeConfigPath,
      JSON.stringify({ favorites: [localRoot], servers: baseServers }, null, 2),
    );

    const homeIo = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      watchDebounceMs: 25,
      configPath: homeConfigPath,
      remotes: {
        sshBin: mockSsh,
        connectTimeoutMs: 3000,
        healthPollMs: 20,
      },
    });
    cleanups.push(() => homeIo.stop(true));
    const base = homeIo.server.url.toString().replace(/\/$/, "");

    // 1. Passive requests to disconnected servers fail fast without spawning SSH; guard & 404 hold
    expect((await fetch(`${base}/api/s/ok/ls?path=${encodeURIComponent(remoteRoot)}`)).status).toBe(
      502,
    );
    expect(
      (await fetch(`${base}/api/servers`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
    ).toBe(403);
    expect((await fetch(`${base}/api/servers/missing/connect`, { method: "POST" })).status).toBe(
      404,
    );

    // 2. Connect to working server; an aborted health re-check must NOT tear down the live tunnel
    const connectRes = await fetch(`${base}/api/servers/ok/connect`, { method: "POST" });
    expect(connectRes.status).toBe(200);
    expect(((await connectRes.json()) as { server: { status: string } }).server.status).toBe(
      "connected",
    );

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(homeIo.remotes.connect("ok", preAborted.signal)).rejects.toThrow("Aborted");
    expect((await fetch(`${base}/api/s/ok/ls?path=${encodeURIComponent(remoteRoot)}`)).status).toBe(
      200,
    );

    // 3. Proxied Range GET, PUT /api/text, multipart upload, and scoped favorites
    const rangeRes = await fetch(`${base}/api/s/ok/file?path=${encodeURIComponent(remoteFile)}`, {
      headers: { Range: "bytes=2-5" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(await rangeRes.text()).toBe("2345");

    const putRes = await fetch(`${base}/api/s/ok/text`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: remoteFile, content: "updated remotely" }),
    });
    expect(putRes.status).toBe(200);
    expect(await readFile(remoteFile, "utf8")).toBe("updated remotely");

    const form = new FormData();
    form.set("dir", remoteRoot);
    form.append("files", new File(["upload payload"], "uploaded.txt"));
    expect((await fetch(`${base}/api/s/ok/upload`, { method: "POST", body: form })).status).toBe(
      201,
    );
    expect(await readFile(join(remoteRoot, "uploaded.txt"), "utf8")).toBe("upload payload");

    await fetch(`${base}/api/s/ok/favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: remoteFile }),
    });
    const localFavs = (await (await fetch(`${base}/api/s/local/favorites`)).json()) as {
      favorites: { path: string }[];
    };
    const remoteFavs = (await (await fetch(`${base}/api/s/ok/favorites`)).json()) as {
      favorites: { path: string }[];
    };
    expect(localFavs.favorites.map((f) => f.path)).toEqual([localRoot]);
    expect(remoteFavs.favorites.map((f) => f.path)).toEqual([remoteFile]);

    // 4. Proxied WebSocket forwards watch events from remote io
    const wsEvents: ServerWsMessage[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/s/ok/ws`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("Proxied WS failed to open"));
    });
    ws.onmessage = (ev) => {
      wsEvents.push(JSON.parse(String(ev.data)) as ServerWsMessage);
    };
    ws.send(JSON.stringify({ type: "watch", dirs: [remoteRoot] }));
    await Bun.sleep(60);
    await writeFile(join(remoteRoot, "watched.txt"), "hi");
    await expect
      .poll(() => wsEvents.some((e) => e.type === "changed" && e.dir === remoteRoot), {
        timeout: 2500,
      })
      .toBe(true);

    // 5. Aborting the sole waiter while checkHealth is in-flight kills ssh and keeps status disconnected
    const slowPidPath = join(pidDir, "slow-host.pid");
    const slowAbort = new AbortController();
    const slowPromise = homeIo.remotes.connect("slow", slowAbort.signal);
    await expect.poll(() => existsSync(slowPidPath), { timeout: 2000 }).toBe(true);
    const slowPid = Number((await readFile(slowPidPath, "utf8")).trim());
    await Bun.sleep(50);
    slowAbort.abort();
    await expect(slowPromise).rejects.toThrow("Aborted");
    await expect.poll(() => isProcessAlive(slowPid), { timeout: 2000 }).toBe(false);
    const afterSlowAbort = (await (await fetch(`${base}/api/servers`)).json()) as ServersResponse;
    const slowInfo = afterSlowAbort.servers.find((s) => s.id === "slow");
    expect(slowInfo?.status).toBe("disconnected");
    expect(slowInfo?.error).toBeUndefined();

    // 6. SSH auth failure surfaces stderr; refused remote port fails fast
    const authBody = (await (
      await fetch(`${base}/api/servers/auth/connect`, { method: "POST" })
    ).json()) as { server: { status: string; error?: string } };
    expect(authBody.server.status).toBe("error");
    expect(authBody.server.error).toContain("Permission denied");

    const t0 = Date.now();
    const noIoBody = (await (
      await fetch(`${base}/api/servers/noio/connect`, { method: "POST" })
    ).json()) as { server: { status: string; error?: string } };
    expect(noIoBody.server.status).toBe("error");
    expect(noIoBody.server.error).toContain(`io is not running on remote port ${remotePort}`);
    expect(Date.now() - t0).toBeLessThan(2000);

    // 7. Mid-session tunnel drop closes proxied WS and flips server status to error
    expect((await fetch(`${base}/api/servers/drop/connect`, { method: "POST" })).status).toBe(200);
    const dropWs = new WebSocket(`${base.replace("http", "ws")}/api/s/drop/ws`);
    cleanups.push(() => dropWs.close());
    await new Promise<void>((resolve, reject) => {
      dropWs.onopen = () => resolve();
      dropWs.onerror = () => reject(new Error("drop WS failed"));
    });
    const closedPromise = new Promise<number>((resolve) => {
      dropWs.onclose = (ev) => resolve(ev.code);
    });
    const dropPid = Number((await readFile(join(pidDir, "drop-target.pid"), "utf8")).trim());
    process.kill(dropPid, "SIGTERM");
    await closedPromise;

    await expect
      .poll(
        async () => {
          const srvs = (await (await fetch(`${base}/api/servers`)).json()) as ServersResponse;
          return srvs.servers.find((s) => s.id === "drop")?.status;
        },
        { timeout: 2000 },
      )
      .toBe("error");

    // 8. Editing config.json to remove a connected server tears down its tunnel and closes bridged WS
    const okWsClosed = new Promise<number>((resolve) => {
      ws.onclose = (ev) => resolve(ev.code);
    });
    const okPid = Number((await readFile(join(pidDir, "ok-target.pid"), "utf8")).trim());
    await writeFile(homeConfigPath, JSON.stringify({ favorites: [localRoot], servers: [] }));
    const updatedServers = (await (await fetch(`${base}/api/servers`)).json()) as ServersResponse;
    expect(updatedServers.servers.map((s) => s.id)).toEqual(["local"]);
    await okWsClosed;
    await expect.poll(() => isProcessAlive(okPid), { timeout: 2000 }).toBe(false);
  });
});
