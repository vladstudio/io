import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { createIoServer } from "../src/server/index";
import { executeRestartPlan, resolveRestartPlan } from "../src/server/restart";

function makeFakeChild() {
  const emitter = new EventEmitter() as ChildProcess & { unreffed: boolean };
  emitter.unreffed = false;
  emitter.unref = () => {
    emitter.unreffed = true;
    return emitter;
  };
  return emitter;
}

describe("restart", () => {
  test("resolveRestartPlan handles launchd, systemd user/system units, and standalone fallback", () => {
    expect(
      resolveRestartPlan({
        platform: "darwin",
        uid: 501,
        env: { XPC_SERVICE_NAME: "studio.vlad.io" },
      }),
    ).toEqual({
      kind: "launchd",
      label: "studio.vlad.io",
      domainTarget: "gui/501/studio.vlad.io",
    });

    for (const xpc of ["0", "application.com.apple.Terminal.1234", ""]) {
      expect(
        resolveRestartPlan({
          platform: "darwin",
          uid: 501,
          env: { XPC_SERVICE_NAME: xpc },
          execPath: "/usr/local/bin/bun",
          execArgv: [],
          argv: ["/usr/local/bin/bun", "src/server/index.ts"],
          cwd: "/tmp/io",
        }).kind,
      ).toBe("respawn");
    }

    const linuxUser = resolveRestartPlan({
      platform: "linux",
      uid: 1000,
      pid: 4242,
      env: { INVOCATION_ID: "abc123", PATH: "/usr/bin:/bin" },
      detectSystemdUserUnit: (pid) => (pid === 4242 ? "io.service" : undefined),
    });
    expect(linuxUser.kind).toBe("systemd-user");
    if (linuxUser.kind === "systemd-user") {
      expect(linuxUser.unit).toBe("io.service");
      expect(linuxUser.env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
      expect(linuxUser.env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    }

    expect(
      resolveRestartPlan({
        platform: "linux",
        uid: 0,
        pid: 99,
        env: { INVOCATION_ID: "sys123" },
        detectSystemdUserUnit: () => undefined,
      }),
    ).toEqual({ kind: "systemd-exit" });

    expect(
      resolveRestartPlan({
        platform: "linux",
        uid: 1000,
        env: {},
        execPath: "/home/vlad/.bun/bin/bun",
        execArgv: ["--hot"],
        argv: ["/home/vlad/.bun/bin/bun", "src/server/index.ts"],
        cwd: "/home/vlad/Code/web/io",
      }),
    ).toEqual({
      kind: "respawn",
      command: ["/home/vlad/.bun/bin/bun", "--hot", "src/server/index.ts"],
      cwd: "/home/vlad/Code/web/io",
      env: {},
    });
  });

  test("executeRestartPlan falls back to stop+exit(1) on supervisor error/failure and stops before standalone respawn", () => {
    const run = (plan: Parameters<typeof executeRestartPlan>[0]) => {
      const events: string[] = [];
      const child = makeFakeChild();
      executeRestartPlan(plan, {
        stop: () => events.push("stop"),
        exit: (code) => events.push(`exit:${code}`),
        spawnProcess: ((cmd: string, args: string[]) => {
          events.push(`spawn:${cmd} ${args.join(" ")}`);
          return child;
        }) as unknown as typeof spawn,
      });
      return { events, child };
    };

    // Supervised failure (spawn error + non-zero exit) triggers fallback once; exit 0 does not
    const failed = run({
      kind: "launchd",
      label: "studio.vlad.io",
      domainTarget: "gui/501/studio.vlad.io",
    });
    expect(failed.events).toEqual(["spawn:launchctl kickstart -k gui/501/studio.vlad.io"]);
    failed.child.emit("error", new Error("ENOENT"));
    failed.child.emit("exit", 1);
    expect(failed.events).toEqual([
      "spawn:launchctl kickstart -k gui/501/studio.vlad.io",
      "stop",
      "exit:1",
    ]);

    const ok = run({ kind: "systemd-user", unit: "io.service", env: {} });
    ok.child.emit("exit", 0);
    expect(ok.events).toEqual(["spawn:systemctl --user --no-block restart io.service"]);

    // Standalone respawn frees the listening port before spawning replacement
    const respawn = run({
      kind: "respawn",
      command: ["/usr/local/bin/bun", "src/server/index.ts"],
      cwd: "/tmp/io",
      env: {},
    });
    expect(respawn.events).toEqual([
      "stop",
      "spawn:/usr/local/bin/bun src/server/index.ts",
      "exit:0",
    ]);
  });

  test("POST /api/restart enforces guard, returns 501/202 with bootId, coalesces calls, and cancels on stop()", async () => {
    const unsupported = createIoServer({ port: 0, hostname: "127.0.0.1", host: "127.0.0.1" });
    try {
      const base = unsupported.server.url.toString().replace(/\/$/, "");
      expect((await fetch(`${base}/api/restart`, { method: "POST" })).status).toBe(501);
    } finally {
      unsupported.stop(true);
    }

    let restartCalls = 0;
    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      host: "127.0.0.1",
      restartDelayMs: 15,
      onRestart: () => {
        restartCalls += 1;
      },
    });
    try {
      const base = io.server.url.toString().replace(/\/$/, "");
      const health = (await (await fetch(`${base}/api/health`)).json()) as {
        ok: boolean;
        bootId: string;
      };
      expect(health.ok).toBe(true);
      expect(health.bootId.length).toBeGreaterThan(0);

      // Cross-origin POST is rejected without triggering restart
      const bad = await fetch(`${base}/api/restart`, {
        method: "POST",
        headers: { Origin: "https://evil.example", Host: new URL(base).host },
      });
      expect(bad.status).toBe(403);

      const [r1, r2] = await Promise.all([
        fetch(`${base}/api/restart`, { method: "POST" }),
        fetch(`${base}/api/restart`, { method: "POST" }),
      ]);
      expect(r1.status).toBe(202);
      expect(r2.status).toBe(202);
      expect(await r1.json()).toEqual({ ok: true, bootId: health.bootId });

      await Bun.sleep(40);
      expect(restartCalls).toBe(1);
    } finally {
      io.stop(true);
    }

    // stop() cancels any pending restart timer
    let cancelledCalls = 0;
    const cancelling = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      host: "127.0.0.1",
      restartDelayMs: 30,
      onRestart: () => {
        cancelledCalls += 1;
      },
    });
    const base = cancelling.server.url.toString().replace(/\/$/, "");
    expect((await fetch(`${base}/api/restart`, { method: "POST" })).status).toBe(202);
    cancelling.stop(true);
    await Bun.sleep(50);
    expect(cancelledCalls).toBe(0);
  });
});
