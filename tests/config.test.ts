import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IoConfigStore } from "../src/server/config";
import { createIoServer } from "../src/server/index";
import {
  filterEntries,
  type FavoriteEntry,
  type FavoritesResponse,
  type ServerWsMessage,
} from "../src/shared/types";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("io config & favorites", () => {
  test("creates config file on init, preserves extra fields, deduplicates, and handles missing entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-config-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const configPath = join(dir, "nested", "config.json");
    const store = new IoConfigStore(configPath);

    // Auto-created on instantiation
    const initialRaw = JSON.parse(await readFile(configPath, "utf8")) as { favorites: string[] };
    expect(initialRaw).toEqual({ favorites: [] });

    // Preserves unknown config properties on writes
    await writeFile(configPath, JSON.stringify({ theme: "dark", favorites: [] }, null, 2));

    const folder = join(dir, "docs");
    const file = join(dir, "notes.md");
    await mkdir(folder);
    await writeFile(file, "# notes");

    // Concurrent adds are serialized without clobbering
    await Promise.all([store.addFavorites([folder]), store.addFavorites([file, folder])]);

    const afterAdd = await store.getFavorites();
    expect(afterAdd.favorites.map((f) => f.path)).toEqual([folder, file]);
    expect(afterAdd.favorites[0]?.entry?.kind).toBe("dir");
    expect(afterAdd.favorites[1]?.entry?.kind).toBe("file");

    const persisted = JSON.parse(await readFile(configPath, "utf8")) as {
      theme: string;
      favorites: string[];
    };
    expect(persisted.theme).toBe("dark");
    expect(persisted.favorites).toEqual([folder, file]);

    // Missing paths stay listed with entry: null and can still be removed
    await rm(file);
    const withMissing = await store.getFavorites();
    expect(withMissing.favorites.find((f) => f.path === file)?.entry).toBeNull();

    const afterRemove = await store.removeFavorites([file]);
    expect(afterRemove.favorites.map((f) => f.path)).toEqual([folder]);
  });

  test("rejects corrupted config JSON without overwriting it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-config-bad-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const configPath = join(dir, "config.json");
    await writeFile(configPath, "{ bad json");
    const store = new IoConfigStore(configPath);

    await expect(store.getFavorites()).rejects.toThrow("Invalid JSON");
    expect(await readFile(configPath, "utf8")).toBe("{ bad json");

    await rm(configPath);
    expect(await store.getFavorites()).toEqual({ favorites: [] });
  });

  test("parses ssh servers config, validates entries, surfaces configError, and preserves servers on favorite writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-config-servers-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const configPath = join(dir, "config.json");
    const folder = join(dir, "docs");
    await mkdir(folder);

    await writeFile(
      configPath,
      JSON.stringify(
        {
          favorites: [],
          servers: [
            "zack@203.0.113.10",
            {
              name: "Prod Box",
              ssh: "prod",
              remotePort: 10202,
              sshPort: 2222,
              identityFile: "~/keys/id_ed25519",
              path: "/srv/app",
            },
            {
              name: "Prod Box",
              ssh: "prod-2",
            },
          ],
        },
        null,
        2,
      ),
    );

    const store = new IoConfigStore(configPath);
    const parsed = await store.getServersConfig();
    expect(parsed.configError).toBeUndefined();
    expect(parsed.servers).toEqual([
      {
        id: "zack-203.0.113.10",
        name: "zack@203.0.113.10",
        ssh: "zack@203.0.113.10",
        remotePort: 10101,
      },
      {
        id: "prod-box",
        name: "Prod Box",
        ssh: "prod",
        remotePort: 10202,
        sshPort: 2222,
        identityFile: `${process.env.HOME}/keys/id_ed25519`,
        defaultPath: "/srv/app",
      },
      {
        id: "prod-box-2",
        name: "Prod Box",
        ssh: "prod-2",
        remotePort: 10101,
      },
    ]);

    // Favorite mutations preserve servers verbatim
    await store.addFavorites([folder]);
    const saved = JSON.parse(await readFile(configPath, "utf8")) as {
      favorites: string[];
      servers: unknown[];
    };
    expect(saved.favorites).toEqual([folder]);
    expect(saved.servers).toHaveLength(3);

    // Invalid server entries surface configError while keeping valid servers
    await writeFile(
      configPath,
      JSON.stringify({
        favorites: [],
        servers: [
          { id: "local", ssh: "bad" },
          { ssh: "-oProxyCommand=evil" },
          { ssh: "ssh zack@host" },
          { id: "good", ssh: "good-host" },
        ],
      }),
    );
    const withErrors = await store.getServersConfig();
    expect(withErrors.configError).toContain("reserved");
    expect(withErrors.servers.map((s) => s.id)).toEqual(["good"]);

    // Subsequent edits invalidate the raw-text cache and clear configError
    await writeFile(configPath, JSON.stringify({ favorites: [], servers: ["fresh-host"] }));
    const reloaded = await store.getServersConfig();
    expect(reloaded.configError).toBeUndefined();
    expect(reloaded.servers.map((s) => s.ssh)).toEqual(["fresh-host"]);
  });

  test("serves /api/favorites CRUD and broadcasts WebSocket favoritesChanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-fav-api-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const configPath = join(dir, "config.json");
    const alpha = join(dir, "alpha");
    const readme = join(dir, "README.md");
    await mkdir(alpha);
    await writeFile(readme, "hello");

    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      watchDebounceMs: 25,
      configPath,
    });
    cleanups.push(() => io.stop(true));

    const base = io.server.url.toString().replace(/\/$/, "");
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

    const emptyRes = (await (await fetch(`${base}/api/favorites`)).json()) as FavoritesResponse;
    expect(emptyRes.favorites).toEqual([]);

    // Adding nonexistent path returns 404
    const missingAdd = await fetch(`${base}/api/favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: join(dir, "does-not-exist") }),
    });
    expect(missingAdd.status).toBe(404);

    // Add favorites
    const addRes = await fetch(`${base}/api/favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: [alpha, readme] }),
    });
    expect(addRes.status).toBe(200);
    const added = (await addRes.json()) as FavoritesResponse;
    expect(added.favorites.map((f) => f.name)).toEqual(["alpha", "README.md"]);

    await expect
      .poll(() => events.some((e) => e.type === "favoritesChanged"), { timeout: 2000 })
      .toBe(true);

    // Delete via query param
    const delQuery = await fetch(`${base}/api/favorites?path=${encodeURIComponent(alpha)}`, {
      method: "DELETE",
    });
    expect(delQuery.status).toBe(200);
    const afterDel1 = (await delQuery.json()) as FavoritesResponse;
    expect(afterDel1.favorites.map((f) => f.path)).toEqual([readme]);

    // Delete via JSON body
    const delBody = await fetch(`${base}/api/favorites`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: [readme] }),
    });
    expect(delBody.status).toBe(200);
    const afterDel2 = (await delBody.json()) as FavoritesResponse;
    expect(afterDel2.favorites).toEqual([]);
  });

  test("filterEntries filters favorite items using the same panel matching logic", () => {
    const items: FavoriteEntry[] = [
      { path: "/home/zack/Code/io", name: "io", entry: null },
      { path: "/home/zack/Documents/notes.md", name: "notes.md", entry: null },
      { path: "/home/zack/Code/vui", name: "vui", entry: null },
    ];
    expect(filterEntries(items, "IO").map((i) => i.name)).toEqual(["io"]);
    expect(filterEntries(items, "  no ").map((i) => i.name)).toEqual(["notes.md"]);
    expect(filterEntries(items, "").length).toBe(3);
  });
});
