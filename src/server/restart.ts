import { spawn, spawnSync } from "node:child_process";

export type RestartPlan =
  | { kind: "launchd"; domainTarget: string; label: string }
  | { kind: "systemd-user"; unit: string; env: NodeJS.ProcessEnv }
  | { kind: "systemd-exit" }
  | { kind: "respawn"; command: string[]; cwd: string; env: NodeJS.ProcessEnv };

export interface ResolveRestartOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  uid?: number;
  execPath?: string;
  execArgv?: string[];
  argv?: string[];
  cwd?: string;
  detectSystemdUserUnit?: (pid: number) => string | undefined;
}

export interface ExecuteRestartDeps {
  stop: (closeActiveConnections?: boolean) => void;
  exit?: (code: number) => void;
  spawnProcess?: typeof spawn;
}

export function detectSystemdUserUnit(pid = process.pid): string | undefined {
  const res = spawnSync("ps", ["-p", String(pid), "-o", "uunit="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0) return undefined;
  const unit = res.stdout.trim();
  if (!unit || unit === "-") return undefined;
  return unit;
}

function resolveLaunchdLabel(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.IO_LAUNCHD_LABEL?.trim();
  if (explicit) return explicit;
  const xpc = env.XPC_SERVICE_NAME?.trim();
  if (!xpc || xpc === "0" || xpc.startsWith("application.")) return undefined;
  return xpc;
}

export function resolveRestartPlan(options: ResolveRestartOptions = {}): RestartPlan {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const uid = options.uid ?? process.getuid?.();
  const execPath = options.execPath ?? process.execPath;
  const execArgv = options.execArgv ?? process.execArgv;
  const argv = options.argv ?? process.argv;
  const cwd = options.cwd ?? process.cwd();

  if (platform === "darwin") {
    const label = resolveLaunchdLabel(env);
    if (label && typeof uid === "number") {
      return {
        kind: "launchd",
        label,
        domainTarget: `gui/${uid}/${label}`,
      };
    }
  }

  if (platform === "linux") {
    const explicitUnit = env.IO_SYSTEMD_UNIT?.trim();
    const inSystemd = Boolean(explicitUnit || env.INVOCATION_ID);
    if (inSystemd) {
      const unit = explicitUnit || (options.detectSystemdUserUnit ?? detectSystemdUserUnit)(pid);
      if (unit) {
        const xdgRuntimeDir =
          env.XDG_RUNTIME_DIR || (typeof uid === "number" ? `/run/user/${uid}` : undefined);
        const systemdEnv: NodeJS.ProcessEnv = {
          ...env,
          ...(xdgRuntimeDir ? { XDG_RUNTIME_DIR: xdgRuntimeDir } : {}),
          ...(xdgRuntimeDir && !env.DBUS_SESSION_BUS_ADDRESS
            ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${xdgRuntimeDir}/bus` }
            : {}),
        };
        return { kind: "systemd-user", unit, env: systemdEnv };
      }
      return { kind: "systemd-exit" };
    }
  }

  return {
    kind: "respawn",
    command: [execPath, ...execArgv, ...argv.slice(1)],
    cwd,
    env,
  };
}

export function executeRestartPlan(plan: RestartPlan, deps: ExecuteRestartDeps): void {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const spawnProcess = deps.spawnProcess ?? spawn;

  const fallbackExit = () => {
    deps.stop(true);
    exit(1);
  };

  const spawnSupervised = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => {
    const child = spawnProcess(cmd, args, {
      detached: true,
      stdio: "ignore",
      ...(env ? { env } : {}),
    });
    let handled = false;
    const onFailure = () => {
      if (handled) return;
      handled = true;
      fallbackExit();
    };
    child.once("error", onFailure);
    child.once("exit", (code) => {
      if (code !== 0) onFailure();
    });
    child.unref();
  };

  if (plan.kind === "launchd") {
    spawnSupervised("launchctl", ["kickstart", "-k", plan.domainTarget]);
    return;
  }

  if (plan.kind === "systemd-user") {
    spawnSupervised("systemctl", ["--user", "--no-block", "restart", plan.unit], plan.env);
    return;
  }

  if (plan.kind === "systemd-exit") {
    fallbackExit();
    return;
  }

  deps.stop(true);
  const [cmd, ...args] = plan.command;
  if (!cmd) {
    exit(1);
    return;
  }
  const child = spawnProcess(cmd, args, {
    cwd: plan.cwd,
    env: plan.env,
    detached: true,
    stdio: "inherit",
  });
  child.unref();
  exit(0);
}

export function restartServerProcess(
  stop: (closeActiveConnections?: boolean) => void,
  options?: ResolveRestartOptions,
): void {
  executeRestartPlan(resolveRestartPlan(options), { stop });
}
