# io

A keyboard-friendly, column-based file manager for the browser, built with Bun and React. Browse and manage files on the local machine or over SSH, with live filesystem updates, a command palette, favorites, a clipbox, and a mobile/PWA layout.

## Features

- Miller-columns file browser with type-ahead filtering, sorting, hidden-file toggle, and search (substring and glob)
- File operations: new folder, new file, upload, rename, move, copy, delete, compress (zip), extract, and download
- Text preview and editor with external-change detection and conflict checks; streamed file downloads with HTTP Range
- Live directory watching over WebSocket
- Favorites, global clipbox (with cross-server copy and move), cancellable activity popover, and command palette
- Remote servers over SSH port forwarding, switchable from the UI
- Responsive mobile UI with selection mode, inspector navigation, and installable PWA manifest

## Requirements

- [Bun](https://bun.sh) (used for the server, bundler, tests, and tooling)
- `ssh` for remote server support

## Quick start

```bash
bun install
cp .env.example .env.local   # optional; edit as needed
bun run dev                  # http://localhost:10101
```

For a production run that bundles the client:

```bash
bun run start
```

## Configuration

Environment variables (Bun loads `.env.local` automatically):

| Variable | Default | Description |
| --- | --- | --- |
| `IO_HOST` | `127.0.0.1` | Public host name(s) the browser page may use, comma-separated. Requests with any other `Host`/`Origin` are rejected. |
| `IO_BIND` | same as `IO_HOST` | Address the HTTP server binds to. |
| `IO_PORT` (or `PORT`) | `10101` | Port the server listens on. |
| `IO_CONFIG` | `~/.io/config.json` | Config file path. |
| `IO_MAX_UPLOAD_BYTES` | `4294967296` (4 GiB) | Maximum request body size. |
| `IO_SSH_BIN` | `ssh` | SSH binary used for remote servers. |

The config file (`~/.io/config.json` by default) stores favorites and remote servers:

```json
{
  "favorites": ["~/Projects", "/etc"],
  "servers": [
    {
      "id": "nas",
      "name": "NAS",
      "ssh": "user@nas.example.com",
      "sshPort": 22,
      "identityFile": "~/.ssh/id_ed25519",
      "remotePort": 10101,
      "path": "/srv/files"
    }
  ]
}
```

`servers` entries may also be plain strings like `"user@host"`; options such as `id`, `name`, `sshPort`, `identityFile`, `remotePort`, and `path` are optional. SSH connections use `BatchMode=yes` (key-based auth, no password prompts).

### Remote servers

A remote server entry forwards a local loopback port to `127.0.0.1:<remotePort>` on the SSH host. `io` must already be running on the remote host at that port, for example:

```bash
IO_BIND=127.0.0.1 IO_PORT=10101 bun src/server/index.ts
```

(Use `bun run start` from an `io` checkout on the remote host.)

## Security

`io` has **no authentication or authorization** and can read, write, move, and delete files that its process can access. The default `IO_HOST=127.0.0.1` binds to loopback only, and `src/server/guard.ts` rejects cross-origin requests and unexpected `Host` headers to block DNS rebinding and CSRF. Do not expose it directly to the public internet: reach it through an SSH tunnel or an authenticated reverse proxy with HTTPS. `IO_HOST` must include the hostname you access it by (for example, a reverse-proxy domain or Tailscale hostname).

## Scripts

| Script | Description |
| --- | --- |
| `bun run dev` | Run the server in watch mode (`--hot`) |
| `bun run start` | Run the server with a bundled production client |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run lint` | Lint `src/` and `tests/` with oxlint |
| `bun run fmt` | Format `src/` and `tests/` with oxfmt |
| `bun run fmt:check` | Check formatting |
| `bun run test` | Run the Bun test suite |
| `bun run check` | Lint, typecheck, format check, and test |

CI runs `bun run check` on pushes and pull requests.

## Project layout

- `src/server/` — Bun HTTP/WebSocket server, filesystem API, config store, host/origin guard, SSH remote manager, directory watcher
- `src/client/` — React client: columns, inspector, command palette, dialogs, popovers, mobile helpers, hooks
- `src/shared/` — shared types
- `public/` — PWA manifest and icons
- `tests/` — server and client logic tests

## License

MIT — see [LICENSE](LICENSE).
