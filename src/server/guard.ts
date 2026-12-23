import { parseAllowedHosts } from "./host";

/**
 * Only io's own page may call its filesystem API and WebSocket.
 * - Host blocks DNS rebinding.
 * - Origin blocks cross-origin scripts, mutations, and sockets.
 * - Sec-Fetch-Site blocks cross-site GETs (e.g., <img>, <video>, <iframe>) that omit Origin.
 */
export function createGuard({
  host,
  port,
}: {
  host: string;
  port: number | (() => number);
}): (req: Request) => string | null {
  const configuredHosts = parseAllowedHosts(host);
  const resolvePort = typeof port === "function" ? port : () => port;

  let cachedPort: number | undefined;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  const ensureSets = () => {
    const currentPort = resolvePort();
    if (cachedPort === currentPort) return;
    cachedPort = currentPort;

    const hosts = new Set<string>(["localhost", "127.0.0.1", ...configuredHosts]);
    allowedHosts = new Set<string>();
    allowedOrigins = new Set<string>();

    for (const h of hosts) {
      allowedHosts.add(`${h}:${currentPort}`);
      allowedOrigins.add(`http://${h}:${currentPort}`);
      allowedOrigins.add(`https://${h}:${currentPort}`);
    }
    // Behind a reverse proxy on the default HTTPS port (443), requests omit :port.
    for (const h of configuredHosts) {
      allowedHosts.add(h);
      allowedOrigins.add(`https://${h}`);
    }
  };

  return (req: Request): string | null => {
    ensureSets();

    const reqHost = req.headers.get("host");
    if (!reqHost || !allowedHosts.has(reqHost)) {
      return `unexpected host: ${reqHost}`;
    }

    const origin = req.headers.get("origin");
    if (origin && !allowedOrigins.has(origin)) {
      return `unexpected origin: ${origin}`;
    }

    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") {
      return `unexpected site: ${site}`;
    }

    return null;
  };
}
