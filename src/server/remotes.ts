import type { ServerWebSocket, Subprocess } from "bun";
import {
  LOCAL_SERVER,
  LOCAL_SERVER_ID,
  type ServerInfo,
  type ServersResponse,
} from "../shared/types";
import type { IoConfigStore, RemoteServerConfig } from "./config";
import { PathError } from "./fs";

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_HEALTH_POLL_MS = 80;
const MAX_BIND_RETRIES = 3;
const MAX_STDERR_BYTES = 4096;

const FORWARDED_HEADERS = [
  "content-type",
  "content-length",
  "accept",
  "accept-encoding",
  "cache-control",
  "range",
  "if-none-match",
  "user-agent",
] as const;

export interface ProxySocketHandlers {
  open(socket: ServerWebSocket<unknown>): void;
  message(socket: ServerWebSocket<unknown>, raw: string | Buffer): void;
  close(socket: ServerWebSocket<unknown>): void;
}

export interface RemoteManagerOptions {
  sshBin?: string;
  connectTimeoutMs?: number;
  healthPollMs?: number;
}

interface RemoteRecord {
  config: RemoteServerConfig;
  status: ServerInfo["status"];
  error?: string;
  localPort?: number;
  proc?: Subprocess<"ignore", "pipe", "pipe">;
  abort?: AbortController;
  connectPromise?: Promise<ServerInfo>;
  waiters: number;
  stderrTail: string;
}

function toServerInfo(record: RemoteRecord): ServerInfo {
  return {
    id: record.config.id,
    name: record.config.name,
    kind: "ssh",
    status: record.status,
    ssh: record.config.ssh,
    ...(record.config.defaultPath && { defaultPath: record.config.defaultPath }),
    ...(record.error && { error: record.error }),
  };
}

function sameConfig(a: RemoteServerConfig, b: RemoteServerConfig): boolean {
  return (
    a.ssh === b.ssh &&
    a.remotePort === b.remotePort &&
    a.sshPort === b.sshPort &&
    a.identityFile === b.identityFile
  );
}

function allocateLoopbackPort(): number {
  const srv = Bun.listen({
    port: 0,
    hostname: "127.0.0.1",
    socket: {
      data() {},
    },
  });
  const port = srv.port;
  srv.stop(true);
  return port;
}

function extractSshError(stderr: string, exitCode: number | null, sshTarget: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1);
  if (last) return last;
  return exitCode !== null
    ? `SSH connection to ${sshTarget} exited (${exitCode})`
    : `SSH connection to ${sshTarget} failed`;
}

function isBindCollision(stderr: string): boolean {
  return /address already in use|could not request local forwarding|cannot listen to port/i.test(
    stderr,
  );
}

function isRemoteRefused(stderr: string): boolean {
  return /open failed:.*connection refused|connect failed:.*connection refused/i.test(stderr);
}

function isSocketResetError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  if (code === "ECONNRESET") return true;
  const msg = err instanceof Error ? err.message : "";
  return /socket connection was closed|connection reset/i.test(msg);
}

function forwardedHeaders(req: Request, remotePort: number): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const val = req.headers.get(name);
    if (val !== null) headers.set(name, val);
  }
  headers.set("host", `127.0.0.1:${remotePort}`);
  return headers;
}

function closeCode(code: number): number {
  return code === 1005 || code === 1006 ? 1011 : code;
}

async function drainStream(
  stream: ReadableStream<Uint8Array> | null | undefined,
  onChunk?: (text: string) => void,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (onChunk && value.byteLength > 0) {
        onChunk(decoder.decode(value, { stream: true }));
      }
    }
    if (onChunk) {
      const rest = decoder.decode();
      if (rest) onChunk(rest);
    }
  } catch {
    // ignore stream read termination on shutdown
  } finally {
    reader.releaseLock();
  }
}

export class RemoteServerManager {
  private readonly configStore: IoConfigStore;
  private readonly sshBin: string;
  private readonly connectTimeoutMs: number;
  private readonly healthPollMs: number;
  private records = new Map<string, RemoteRecord>();
  private configError: string | undefined;
  private syncQueue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(configStore: IoConfigStore, options: RemoteManagerOptions = {}) {
    this.configStore = configStore;
    this.sshBin = options.sshBin ?? process.env.IO_SSH_BIN?.trim() ?? "ssh";
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.healthPollMs = options.healthPollMs ?? DEFAULT_HEALTH_POLL_MS;
  }

  private async syncConfig(): Promise<void> {
    const run = this.syncQueue.then(async () => {
      if (this.stopped) return;
      const { servers, configError } = await this.configStore.getServersConfig();
      this.configError = configError;

      const nextRecords = new Map<string, RemoteRecord>();
      for (const cfg of servers) {
        const existing = this.records.get(cfg.id);
        if (existing) {
          if (!sameConfig(existing.config, cfg)) {
            this.teardownRecord(existing, "disconnected");
          }
          existing.config = cfg;
          nextRecords.set(cfg.id, existing);
        } else {
          nextRecords.set(cfg.id, {
            config: cfg,
            status: "disconnected",
            waiters: 0,
            stderrTail: "",
          });
        }
      }
      for (const [id, rec] of this.records) {
        if (!nextRecords.has(id)) this.teardownRecord(rec, "disconnected");
      }
      this.records = nextRecords;
    });
    this.syncQueue = run.catch(() => {});
    return run;
  }

  async listServers(): Promise<ServersResponse> {
    await this.syncConfig();
    return {
      servers: [{ ...LOCAL_SERVER }, ...[...this.records.values()].map(toServerInfo)],
      ...(this.configError && { configError: this.configError }),
    };
  }

  async connect(id: string, signal?: AbortSignal): Promise<ServerInfo> {
    if (id === LOCAL_SERVER_ID) return { ...LOCAL_SERVER };
    await this.syncConfig();
    const record = this.records.get(id);
    if (!record) throw new PathError(404, `Unknown server: ${id}`);

    if (record.status === "connected" && record.localPort) {
      const proc = record.proc;
      const alive = await this.checkHealth(
        record.localPort,
        record.config.remotePort,
        2000,
        signal,
      );
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (alive === "ok") return toServerInfo(record);
      if (record.proc === proc && record.status === "connected") {
        this.teardownRecord(record, "disconnected");
      } else if (record.status === "connected") {
        return toServerInfo(record);
      }
    }

    if (record.status === "connecting" && record.connectPromise) {
      return this.awaitConnect(record, signal);
    }

    record.status = "connecting";
    record.error = undefined;
    record.stderrTail = "";
    const attemptPromise = this.runConnect(record)
      .catch((err) => {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        const message = err instanceof Error ? err.message : "Failed to connect";
        if (record.status === "connecting") {
          this.teardownRecord(record, "error", message);
        }
        return toServerInfo(record);
      })
      .finally(() => {
        if (record.connectPromise === attemptPromise) {
          record.connectPromise = undefined;
        }
      });
    record.connectPromise = attemptPromise;
    // Waiters may reject early on AbortSignal before runConnect settles; prevent unhandled rejection.
    attemptPromise.catch(() => {});
    return this.awaitConnect(record, signal);
  }

  private async awaitConnect(record: RemoteRecord, signal?: AbortSignal): Promise<ServerInfo> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    record.waiters += 1;
    try {
      if (!signal) return await record.connectPromise!;
      return await new Promise<ServerInfo>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        record.connectPromise!.then(
          (info) => {
            signal.removeEventListener("abort", onAbort);
            resolve(info);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } finally {
      record.waiters = Math.max(0, record.waiters - 1);
      if (record.waiters === 0 && record.status === "connecting") {
        this.teardownRecord(record, "disconnected");
      }
    }
  }

  private async runConnect(record: RemoteRecord): Promise<ServerInfo> {
    for (let attempt = 1; attempt <= MAX_BIND_RETRIES; attempt += 1) {
      if (this.stopped || record.status !== "connecting") {
        throw new DOMException("Aborted", "AbortError");
      }

      const localPort = allocateLoopbackPort();
      const abort = new AbortController();
      record.abort = abort;
      record.localPort = localPort;
      record.stderrTail = "";

      const sshConnectTimeout = Math.max(1, Math.ceil(this.connectTimeoutMs / 1000));
      const args = [
        "-N",
        "-T",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        `ConnectTimeout=${sshConnectTimeout}`,
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        ...(record.config.sshPort ? ["-p", String(record.config.sshPort)] : []),
        ...(record.config.identityFile ? ["-i", record.config.identityFile] : []),
        "-L",
        `127.0.0.1:${localPort}:127.0.0.1:${record.config.remotePort}`,
        "--",
        record.config.ssh,
      ];

      let proc: Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = Bun.spawn([this.sshBin, ...args], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : "Failed to launch ssh");
      }

      record.proc = proc;
      let exitCode: number | null = null;
      let exited = false;

      void drainStream(proc.stdout);
      const stderrDone = drainStream(proc.stderr, (chunk) => {
        const combined = record.stderrTail + chunk;
        record.stderrTail =
          combined.length > MAX_STDERR_BYTES ? combined.slice(-MAX_STDERR_BYTES) : combined;
      });

      const exitWatcher = proc.exited.then((code) => {
        exited = true;
        exitCode = code;
        if (record.proc === proc && record.status === "connected") {
          void stderrDone.then(() => {
            if (record.proc === proc && record.status === "connected") {
              const reason = extractSshError(record.stderrTail, code, record.config.ssh);
              this.teardownRecord(record, "error", reason);
            }
          });
        }
      });

      const assertActive = () => {
        if (this.stopped || abort.signal.aborted || record.proc !== proc) {
          throw new DOMException("Aborted", "AbortError");
        }
      };

      const deadline = Date.now() + this.connectTimeoutMs;
      let retryBind = false;
      let resetCount = 0;

      while (Date.now() < deadline) {
        assertActive();

        if (exited) {
          await Promise.all([exitWatcher, stderrDone]);
          assertActive();
          if (attempt < MAX_BIND_RETRIES && isBindCollision(record.stderrTail)) {
            retryBind = true;
            break;
          }
          throw new Error(extractSshError(record.stderrTail, exitCode, record.config.ssh));
        }

        const health = await this.checkHealth(
          localPort,
          record.config.remotePort,
          Math.min(1500, Math.max(200, deadline - Date.now())),
          abort.signal,
        );
        assertActive();

        if (health === "ok") {
          record.status = "connected";
          record.error = undefined;
          return toServerInfo(record);
        }

        if (typeof health === "object") {
          throw new Error(health.error);
        }

        if (health === "reset" || isRemoteRefused(record.stderrTail)) {
          resetCount += health === "reset" ? 1 : 0;
          await Bun.sleep(100);
          assertActive();
          if (isRemoteRefused(record.stderrTail) || resetCount >= 3) {
            throw new Error(
              `Connected via SSH (${record.config.ssh}), but io is not running on remote port ${record.config.remotePort}`,
            );
          }
        } else {
          resetCount = 0;
        }

        await Bun.sleep(this.healthPollMs);
      }

      if (retryBind) {
        this.killProcess(proc);
        record.proc = undefined;
        record.localPort = undefined;
        continue;
      }

      throw new Error(`Timed out connecting to ${record.config.ssh}`);
    }

    throw new Error(`Failed to connect to ${record.config.ssh}`);
  }

  private async checkHealth(
    localPort: number,
    remotePort: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<"ok" | "refused" | "reset" | { error: string }> {
    const timer = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timer]) : timer;
    try {
      const res = await fetch(`http://127.0.0.1:${localPort}/api/health`, {
        headers: { host: `127.0.0.1:${remotePort}` },
        signal: combined,
      });
      if (!res.ok) {
        return { error: `Unexpected status ${res.status} from remote io` };
      }
      const data = (await res.json().catch(() => null)) as { ok?: unknown } | null;
      if (!data || data.ok !== true) {
        return { error: `Unexpected health response from remote port ${remotePort}` };
      }
      return "ok";
    } catch (err) {
      if (signal?.aborted) return { error: "Connection aborted" };
      if (isSocketResetError(err)) return "reset";
      return "refused";
    }
  }

  private async resolveReadyRecord(
    id: string,
    signal?: AbortSignal,
  ): Promise<RemoteRecord | Response> {
    if (!this.records.has(id)) {
      await this.syncConfig();
    }
    const record = this.records.get(id);
    if (!record) {
      return Response.json({ error: `Unknown server: ${id}` }, { status: 404 });
    }
    if (record.status === "connecting" && record.connectPromise) {
      try {
        await this.awaitConnect(record, signal);
      } catch (err) {
        if (signal?.aborted) return new Response(null, { status: 499 });
        return Response.json(
          { error: err instanceof Error ? err.message : "Connection failed" },
          { status: 502 },
        );
      }
    }
    if (record.status !== "connected" || !record.localPort || !record.abort) {
      return Response.json(
        { error: record.error || `Server ${record.config.name} is not connected` },
        { status: 502 },
      );
    }
    return record;
  }

  private async markIfUnhealthy(
    record: RemoteRecord,
    proc: Subprocess<"ignore", "pipe", "pipe"> | undefined,
    fallbackMessage: string,
  ): Promise<string> {
    if (record.error) return record.error;
    if (record.proc === proc && record.status === "connected" && record.localPort) {
      const alive = await this.checkHealth(record.localPort, record.config.remotePort, 1500);
      if (alive !== "ok") {
        const message = record.error || (typeof alive === "object" ? alive.error : fallbackMessage);
        if (record.proc === proc && record.status === "connected") {
          this.teardownRecord(record, "error", message);
        }
        return message;
      }
    }
    return fallbackMessage;
  }

  private async sendUpstream(
    resolved: RemoteRecord,
    upstreamPath: string,
    search: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    const proc = resolved.proc;
    const url = `http://127.0.0.1:${resolved.localPort}${upstreamPath}${search}`;
    const combined = AbortSignal.any([signal, resolved.abort!.signal]);
    try {
      return await fetch(url, {
        ...init,
        signal: combined,
        decompress: false,
      });
    } catch (err) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const fallback =
        isSocketResetError(err) || (err as { code?: string })?.code === "ECONNREFUSED"
          ? `Lost connection to ${resolved.config.name}`
          : err instanceof Error
            ? err.message
            : "Remote request failed";
      const message = await this.markIfUnhealthy(resolved, proc, fallback);
      throw new PathError(502, message);
    }
  }

  async fetchUpstream(
    serverId: string,
    upstreamPath: string,
    search = "",
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const resolved = await this.resolveReadyRecord(serverId, signal);
    if (resolved instanceof Response) {
      const body = (await resolved.json().catch(() => null)) as { error?: string } | null;
      throw new PathError(
        resolved.status === 499 ? 499 : resolved.status,
        body?.error || `Server ${serverId} is not ready`,
      );
    }
    const headers = new Headers(init.headers);
    headers.set("host", `127.0.0.1:${resolved.config.remotePort}`);
    return this.sendUpstream(
      resolved,
      upstreamPath,
      search,
      { ...init, headers },
      signal ?? new AbortController().signal,
    );
  }

  async proxyHttp(
    serverId: string,
    upstreamPath: string,
    search: string,
    req: Request,
  ): Promise<Response> {
    const resolved = await this.resolveReadyRecord(serverId, req.signal);
    if (resolved instanceof Response) return resolved;

    try {
      const upstream = await this.sendUpstream(
        resolved,
        upstreamPath,
        search,
        {
          method: req.method,
          headers: forwardedHeaders(req, resolved.config.remotePort),
          body: req.body,
        },
        req.signal,
      );
      return new Response(upstream.body, upstream);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return new Response(null, { status: 499 });
      }
      if (err instanceof PathError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      return Response.json(
        { error: err instanceof Error ? err.message : "Remote request failed" },
        { status: 502 },
      );
    }
  }

  async proxySocket(
    serverId: string,
    search: string,
    req: Request,
    upgrade: (handlers: ProxySocketHandlers) => boolean,
  ): Promise<Response | undefined> {
    const resolved = await this.resolveReadyRecord(serverId, req.signal);
    if (resolved instanceof Response) return resolved;

    const proc = resolved.proc;
    const abortSignal = AbortSignal.any([req.signal, resolved.abort!.signal]);
    const upstreamUrl = `ws://127.0.0.1:${resolved.localPort}/ws${search}`;
    const upstream = new WebSocket(upstreamUrl, {
      headers: { host: `127.0.0.1:${resolved.config.remotePort}` },
    } as never);
    upstream.binaryType = "arraybuffer";

    type BridgeState = "connecting" | "buffering" | "bridged" | "closed";
    let state: BridgeState = "connecting";
    const currentState = (): BridgeState => state;
    const pending: (string | ArrayBuffer)[] = [];
    let upstreamClose: { code: number; reason: string } | undefined;
    let downstream: ServerWebSocket<unknown> | undefined;

    const cleanup = () => {
      if (state === "closed") return;
      state = "closed";
      abortSignal.removeEventListener("abort", onAbort);
      downstream = undefined;
      pending.length = 0;
    };

    const onAbort = () => {
      const socket = downstream;
      cleanup();
      upstream.close();
      socket?.close(1011, "Server disconnected");
    };

    const unavailable = () =>
      Response.json(
        { error: resolved.error || `Unable to watch ${resolved.config.name}` },
        { status: 502 },
      );

    if (abortSignal.aborted) {
      onAbort();
      return unavailable();
    }
    abortSignal.addEventListener("abort", onAbort, { once: true });

    upstream.onmessage = ({ data }) => {
      if (state === "closed" || abortSignal.aborted) return;
      const frame = data as string | ArrayBuffer;
      if (state === "bridged") downstream?.send(frame);
      else pending.push(frame);
    };

    const opened = await new Promise<boolean>((resolve) => {
      let settled = false;
      const openSignal = AbortSignal.any([abortSignal, AbortSignal.timeout(this.connectTimeoutMs)]);
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        openSignal.removeEventListener("abort", onEarlyAbort);
        resolve(ok);
      };
      const onEarlyAbort = () => finish(false);
      openSignal.addEventListener("abort", onEarlyAbort, { once: true });

      upstream.onopen = () => {
        if (state !== "connecting") return finish(false);
        state = "buffering";
        finish(true);
      };
      upstream.onclose = ({ code, reason }) => {
        if (state === "connecting") {
          cleanup();
          return finish(false);
        }
        if (state === "bridged") {
          const socket = downstream;
          cleanup();
          socket?.close(closeCode(code), reason);
        } else if (state === "buffering") {
          abortSignal.removeEventListener("abort", onAbort);
          upstreamClose = { code, reason };
        }
      };
      upstream.onerror = () => {
        if (state === "connecting") finish(false);
      };
    });

    if (!opened || currentState() !== "buffering" || abortSignal.aborted) {
      cleanup();
      upstream.close();
      if (!req.signal.aborted) {
        const msg = await this.markIfUnhealthy(
          resolved,
          proc,
          `Unable to watch ${resolved.config.name}`,
        );
        return Response.json({ error: msg }, { status: 502 });
      }
      return unavailable();
    }

    const upgraded = upgrade({
      open(socket) {
        if (state !== "buffering" || abortSignal.aborted) {
          cleanup();
          upstream.close();
          socket.close(1011, "Server disconnected");
          return;
        }
        downstream = socket;
        state = "bridged";
        for (const frame of pending.splice(0)) socket.send(frame);
        if (upstreamClose) {
          const { code, reason } = upstreamClose;
          cleanup();
          socket.close(closeCode(code), reason);
        }
      },
      message(_, message) {
        if (state === "bridged" && !abortSignal.aborted && upstream.readyState === WebSocket.OPEN) {
          upstream.send(message as string | Uint8Array<ArrayBuffer>);
        }
      },
      close() {
        cleanup();
        upstream.close();
      },
    });

    if (!upgraded) {
      cleanup();
      upstream.close();
      return unavailable();
    }
    return undefined;
  }

  private killProcess(proc: Subprocess<"ignore", "pipe", "pipe"> | undefined): void {
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore if already exited
    }
  }

  private teardownRecord(
    record: RemoteRecord,
    nextStatus: "disconnected" | "error",
    error?: string,
  ): void {
    const proc = record.proc;
    record.proc = undefined;
    record.localPort = undefined;
    const abort = record.abort;
    record.abort = undefined;
    record.status = nextStatus;
    record.error = nextStatus === "error" ? error : undefined;
    abort?.abort();
    this.killProcess(proc);
  }

  stopAll(): void {
    this.stopped = true;
    for (const record of this.records.values()) {
      this.teardownRecord(record, "disconnected");
    }
    this.records.clear();
  }
}
