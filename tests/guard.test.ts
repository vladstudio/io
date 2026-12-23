import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuard } from "../src/server/guard";
import { bundlePage, createIoServer } from "../src/server/index";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("request guard", () => {
  const request = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1:10101/api/ls?path=/", { headers });

  test("allows the configured host on io's port or default HTTPS port, rejecting rebound hosts and wrong ports", () => {
    const localGuard = createGuard({ host: "127.0.0.1", port: 10101 });
    const ztGuard = createGuard({ host: "192.0.2.1", port: 10101 });

    expect(
      ztGuard(request({ host: "192.0.2.1:10101", origin: "https://192.0.2.1:10101" })),
    ).toBeNull();
    expect(ztGuard(request({ host: "192.0.2.1", origin: "https://192.0.2.1" }))).toBeNull();
    expect(
      ztGuard(request({ host: "127.0.0.1:10101", origin: "http://127.0.0.1:10101" })),
    ).toBeNull();
    expect(
      ztGuard(request({ host: "localhost:10101", origin: "http://localhost:10101" })),
    ).toBeNull();

    expect(localGuard(request({ host: "192.0.2.1:10101" }))).toContain("unexpected host");
    expect(ztGuard(request({ host: "192.0.2.1:10102" }))).toContain("unexpected host");
    expect(ztGuard(request({ host: "evil.example:10101" }))).toContain("unexpected host");
  });

  test("rejects cross-site and opaque origins as well as Sec-Fetch-Site from other sites", () => {
    const guard = createGuard({ host: "192.0.2.1", port: 10101 });

    expect(guard(request({ host: "192.0.2.1:10101", "sec-fetch-site": "same-origin" }))).toBeNull();
    expect(guard(request({ host: "192.0.2.1:10101", "sec-fetch-site": "none" }))).toBeNull();
    expect(guard(request({ host: "192.0.2.1:10101", "sec-fetch-site": "cross-site" }))).toContain(
      "unexpected site",
    );
    expect(guard(request({ host: "192.0.2.1:10101", "sec-fetch-site": "same-site" }))).toContain(
      "unexpected site",
    );

    expect(guard(request({ host: "192.0.2.1:10101", origin: "https://evil.example" }))).toContain(
      "unexpected origin",
    );
    expect(guard(request({ host: "192.0.2.1:10101", origin: "null" }))).toContain(
      "unexpected origin",
    );
  });

  test("enforces guard across HTTP GET, API, and WS while serving static PWA assets and gzipped prod bundles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "io-guard-srv-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sample = join(dir, "big.txt");
    await writeFile(sample, "hello zerotier ".repeat(100));

    const pageRoutes = await bundlePage();
    const io = createIoServer({
      port: 0,
      hostname: "127.0.0.1",
      host: "192.0.2.1",
      configPath: join(dir, "config.json"),
      pageRoutes,
    });
    cleanups.push(() => io.stop(true));

    const port = io.server.port!;
    const base = `http://127.0.0.1:${port}`;

    // Root HTML, PWA manifest, and icons load cleanly with gzip + cache headers
    const htmlRes = await fetch(`${base}/`, { headers: { "Accept-Encoding": "gzip" } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("cache-control")).toBe("no-cache");
    const html = await htmlRes.text();
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('rel="apple-touch-icon"');

    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");

    const iconRes = await fetch(`${base}/icon-192.png`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toBe("image/png");

    // Reverse-proxied Host + Origin for configured ZeroTier host pass; cross-site GETs fail
    const okZTHost = await fetch(`${base}/api/text?path=${encodeURIComponent(sample)}`, {
      headers: {
        Host: `192.0.2.1:${port}`,
        Origin: `https://192.0.2.1:${port}`,
        "Sec-Fetch-Site": "same-origin",
        "Accept-Encoding": "gzip",
      },
    });
    expect(okZTHost.status).toBe(200);
    expect(okZTHost.headers.get("cache-control")).toBe("no-store");
    const textPayload = (await okZTHost.json()) as { content: string };
    expect(textPayload.content).toContain("hello zerotier");

    const badSiteGet = await fetch(`${base}/api/file?path=${encodeURIComponent(sample)}`, {
      headers: {
        Host: `192.0.2.1:${port}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(badSiteGet.status).toBe(403);

    const badHostGet = await fetch(`${base}/api/health`, {
      headers: { Host: `evil.example:${port}` },
    });
    expect(badHostGet.status).toBe(403);

    // WebSocket upgrade enforces Host, Origin, and Sec-Fetch-Site too
    const badWsSite = await fetch(`${base}/ws`, {
      headers: {
        Host: `192.0.2.1:${port}`,
        Origin: `https://192.0.2.1:${port}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(badWsSite.status).toBe(403);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: {
        Host: `192.0.2.1:${port}`,
        Origin: `https://192.0.2.1:${port}`,
        "Sec-Fetch-Site": "same-origin",
      },
    } as never);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open for allowed ZeroTier origin"));
    });
  });
});
