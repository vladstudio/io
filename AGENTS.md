# io

Keyboard-friendly Miller-columns file manager for the browser built with Bun, React 19, and `vui`.

## Layout

- `src/server/` — Bun HTTP/WebSocket server, filesystem API, config store (`~/.io/config.json`), host/origin guard, SSH remote manager, directory watcher
- `src/client/` — React client (`App.tsx`, components, hooks, commands, mobile helpers)
- `src/shared/` — shared types and URL/path helpers
- `tests/` — Bun tests

## Commands

- `bun run check` — run lint (`oxlint src/ tests/`), typecheck (`tsc --noEmit`), format check (`oxfmt --check src/ tests/`), and tests (`bun test`)
- `bun run fmt` — format `src/` and `tests/` with `oxfmt`
- `bun run dev` — run server in watch mode (`--hot`)

## Local Service

After every change, restart the local `io` service so it rebuilds the production client bundle and picks up server/client updates:

- **Linux (systemd):**
  ```bash
  systemctl --user restart io.service
  ```
- **macOS (launchd):**
  ```bash
  launchctl kickstart -k gui/$(id -u)/studio.vlad.io
  ```

## UI Conventions

- Use `vui` components and style props rather than raw HTML or custom CSS wherever `vui` supports it (see `node_modules/vui/AGENTS.md`).
- In `vui`, `pad={[vertical, horizontal]}` takes vertical first and horizontal second; `<Line />` renders an `<hr>` with `align-self: stretch`, so wrap `<Line />` in `<VGroup noShrink ...>` (not horizontal `<Group>`) when adding wrapper padding.
