export interface HostConfig {
  /** Public host name(s) the page's requests may use (`IO_HOST`). */
  host: string;
  /** Address the HTTP server binds to (`IO_BIND`, defaults to `host`). */
  bind: string;
  /** Port the server listens on (`IO_PORT` or `PORT`, defaults to 10101). */
  port: number;
}

export function parseAllowedHosts(host: string): string[] {
  return host
    .split(",")
    .map((part) => part.trim())
    .filter((part) => Boolean(part) && part !== "0.0.0.0" && part !== "::");
}

export function resolveHostConfig(
  options: { host?: string; hostname?: string; port?: number } = {},
): HostConfig {
  const host = options.host?.trim() || process.env.IO_HOST?.trim() || "127.0.0.1";
  const defaultBind = host.includes(",") ? "127.0.0.1" : host;
  const bind = options.hostname?.trim() || process.env.IO_BIND?.trim() || defaultBind;
  const rawPort = options.port ?? Number(process.env.IO_PORT ?? process.env.PORT ?? 10101);
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 10101;
  return { host, bind, port };
}

export function pageUrlFor({ host, port }: Pick<HostConfig, "host" | "port">): string {
  const first = parseAllowedHosts(host)[0] ?? "127.0.0.1";
  const displayHost = first === "127.0.0.1" ? "localhost" : first;
  return `http://${displayHost}:${port}`;
}
