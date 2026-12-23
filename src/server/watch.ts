import { watch, type FSWatcher } from "node:fs";
import type { Server, ServerWebSocket } from "bun";
import type { ServerWsMessage } from "../shared/types";
import { normalizePath } from "./fs";

const MAX_DIRS_PER_CLIENT = 64;

interface WatchedDir {
  watcher: FSWatcher;
  refs: number;
  timer?: ReturnType<typeof setTimeout>;
  lastEvent: string;
  lastFilename: string | null;
}

function topicForDir(dir: string): string {
  return `dir:${dir}`;
}

export class DirWatchManager {
  private watched = new Map<string, WatchedDir>();
  private clientDirs = new WeakMap<ServerWebSocket<unknown>, Set<string>>();
  private server: Server<unknown> | null = null;
  private debounceMs: number;

  constructor(debounceMs = 80) {
    this.debounceMs = debounceMs;
  }

  attachServer(server: Server<unknown>): void {
    this.server = server;
  }

  setClientDirs(ws: ServerWebSocket<unknown>, dirs: string[]): string[] {
    const next = new Set<string>();
    for (const raw of dirs) {
      if (next.size >= MAX_DIRS_PER_CLIENT) break;
      try {
        next.add(normalizePath(raw));
      } catch {
        // Ignore malformed paths
      }
    }

    const prev = this.clientDirs.get(ws) ?? new Set<string>();
    for (const dir of prev) {
      if (!next.has(dir)) {
        ws.unsubscribe(topicForDir(dir));
        this.releaseDir(dir);
      }
    }
    for (const dir of next) {
      if (!prev.has(dir)) {
        ws.subscribe(topicForDir(dir));
        this.retainDir(dir);
      }
    }

    this.clientDirs.set(ws, next);
    return [...next];
  }

  removeClient(ws: ServerWebSocket<unknown>): void {
    const prev = this.clientDirs.get(ws);
    if (!prev) return;
    for (const dir of prev) {
      ws.unsubscribe(topicForDir(dir));
      this.releaseDir(dir);
    }
    this.clientDirs.delete(ws);
  }

  closeAll(): void {
    for (const entry of this.watched.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.watcher.close();
    }
    this.watched.clear();
  }

  get watchedCount(): number {
    return this.watched.size;
  }

  private retainDir(dir: string): void {
    const existing = this.watched.get(dir);
    if (existing) {
      existing.refs += 1;
      return;
    }

    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (event, filename) => {
        this.schedulePublish(dir, event, filename ? String(filename) : null);
      });
    } catch (err) {
      const msg: ServerWsMessage = {
        type: "error",
        dir,
        message: err instanceof Error ? err.message : "Watch failed",
      };
      this.server?.publish(topicForDir(dir), JSON.stringify(msg));
      return;
    }

    const record: WatchedDir = {
      watcher,
      refs: 1,
      lastEvent: "change",
      lastFilename: null,
    };

    watcher.on("error", () => {
      // Directory deleted or inaccessible: emit one final change so open UI reconciles.
      this.publishNow(dir, "rename", null);
      this.closeWatcher(dir);
    });

    this.watched.set(dir, record);
  }

  private releaseDir(dir: string): void {
    const entry = this.watched.get(dir);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs <= 0) {
      this.closeWatcher(dir);
    }
  }

  private closeWatcher(dir: string): void {
    const entry = this.watched.get(dir);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      // ignore close errors
    }
    this.watched.delete(dir);
  }

  private schedulePublish(dir: string, event: string, filename: string | null): void {
    const entry = this.watched.get(dir);
    if (!entry) return;
    entry.lastEvent = event;
    entry.lastFilename = filename;
    // Coalesce bursts without starving continuous writes.
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      this.publishNow(dir, entry.lastEvent, entry.lastFilename);
    }, this.debounceMs);
  }

  private publishNow(dir: string, event: string, filename: string | null): void {
    const msg: ServerWsMessage = { type: "changed", dir, event, filename };
    this.server?.publish(topicForDir(dir), JSON.stringify(msg));
  }
}
