# zcode-tui: architecture, auth, keys and status

This page holds the technical detail that used to live in the README.

## Architecture

```
┌──────────────┐  ZCode Protocol v4 (NDJSON/stdio)   ┌───────────────────┐
│ zcode-tui    │ ──────────────────────────────────► │ zcode … app-server │
│ (OpenTUI)    │ ◄────────────────────────────────── │ (Electron-as-node  │
└──────────────┘   v4/conversation/frame pushes      │  runtime, SAME     │
                                                     │  stores+identity)  │
                                                     └───────────────────┘
```

- Stack: **Bun + TypeScript + OpenTUI** (anomalyco/opentui — Zig core, TS
  bindings; the OpenCode production TUI stack).
- We do **not** reimplement the agent loop. The TUI is a frontend speaking
  the **ZCode Protocol v4** to `app-server` — the same wiring shape the
  Electron desktop uses (desktop → host → zcode-cli children).
- Same stores, same credentials, same identity as the desktop:
  `~/.zcode/cli/db/db.sqlite`, `~/.zcode/v2/*`, memories under
  `~/.zcode/cli/memories/`. Reflection TUI↔GUI falls out of shared stores.
- UX reference: the opencode2 TUI. Quality bar: beat ZCode's built-in
  default `tui` command (exists today; not polished).

See also [ARCHITECTURE.md](../ARCHITECTURE.md) and [protocol.md](protocol.md).

## Install and source development

```sh
curl -fsSL https://raw.githubusercontent.com/yggdrasilhq/yggterm/main/scripts/install.sh | sh
ynpx @avikalpa/zcode-tui
```

The package is managed by ynpm, so a verified generation is reused locally and
can be copied to your other machines. For source development,
run `bun install && bun run tui` (bun ≥ 1.1), then publish or distribute the
dev build with `ynpm dev`.

## Worker queue (0.7.2)

Headless verbs beyond `run`: the **worker queue** (`queue enqueue|list|status|serve`)
dispatches briefs across configured routes with fault tolerance (attempt cap 3,
refusal-cooldown parsing, 30/60/120s+jitter backoff, one in-flight per route),
and **idle** (`idle list|create`) speaks ZCode's Idle-time-task surface as an
unofficial client — `idle create` drives the runtime's own `OffPeakCreate`
tool; `idle list` is a read-only view of the Automations panel's table.
Peak-window law (Mon–Fri 11:30–15:30 IST blocks Z.AI subscription routes) is
enforced in the dispatcher. Serve installs as a systemd user unit
(`systemd/zcode-tui-queue.service`). Details: [queue.md](queue.md).

## Auth

zcode-tui's auth IS the zcode machine settings. At startup it syncs the
source-of-truth provider config (`~/.zcode/v2/provider_config.json`) — read
locally on the source host or over `ssh <host>` elsewhere — stores
it verbatim in `~/.config/zcode-tui/auth-provider-config.json` (0600, with
metadata in `auth.json`), heals the local machine settings from it
(`~/.zcode/v2/provider_config.json` + the api key field in
`~/.zcode/cli/config.json`, dated `.pre-authsync-<date>` backups), and hands
the stored copy to the spawned backend via
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`. Configure with
`~/.config/zcode-tui/config.json` → `{"auth": {"source": "<host>",
"syncAtStartup": true}}` or the `ZCODE_TUI_AUTH_SOURCE` env. Sync failure
never blocks the boot.

## Keys

Launch opens the centered `zcodetui` front page. Type a prompt and press Enter
to create a session, or type `/sessions` to open the session browser.

**Ctrl+X then a key** (the OpenCode leader): `b` sidebar · `t` themes ·
`l` sessions · `n` new · `c` compact · `q` quit. **Ctrl+P** (or Ctrl+K)
command palette (all verbs, type-to-filter) · **Shift+Tab** cycle mode
(plan/build/edit/yolo/auto) · `a` new session · `i` focus composer · Enter
open/send · `s` sessions · `m` model dialog · `t` themes · `e` reasoning
effort · `b` sidebar (session view) · `f` fork · `c` compact · `o` cycle
mode · `[`/`]` page conversation · `r` refresh/reconnect · `q` quit ·
permission asks: `y` allow · `a` always (project) · `n` deny

Dialogs follow OpenCode's selection pattern: type-to-filter, date-grouped
sessions, arrows, Enter, Esc, and compact footer hints. Themes are the 33
official OpenCode TUI palettes (ported verbatim from the upstream theme
assets, `tools/opencode-themes/`) plus Z.ai light/dark; markdown and syntax
colours follow the active theme. Status rides the composer underline and the
per-turn footer (mode · model · duration · tok/s) — there is no permanent
bottom bar.

Full keybind coverage against upstream: [parity-keybinds.md](parity-keybinds.md).

## Status history

**v0.6.0 — OpenCode visual parity (2026-09-10).** Composer with the
mode-tinted left accent and OpenCode status grammar, user message blocks,
per-turn footers, optional session sidebar, full official theme set.

**v0.5.7 — OpenCode-shaped UX (2026-09-08).** The TUI lists/resumes/streams/sends
against the real backend with the same store and identity as the desktop, with
an OpenCode-shaped home surface, `/sessions` browser, grouped session picker,
state-controlled composer, and theme arms.

- `bun run tui` — the TUI (keys: `a` new · `i` type · Enter send/open ·
  `m` model · `r` refresh · `q` quit)
- `bun run probe:battery` — protocol acceptance battery (no model calls)
- `bun run probe:live` — scripted create→subscribe→send with stream capture
- `bun run src/tui/live-smoke.tsx` — headless OpenTUI acceptance frame

Phases landed: protocol captured (docs/protocol.md) · full loop proven ·
TUI v0 read-only · send path + streaming · scrollbox/markdown polish ·
model switcher · acceptance battery · fork + compact verbs · theme arms ·
release v0.1.0.

## Layout

- `src/protocol/` — client + types for the v4 protocol (zero-dep).
- `src/auth/` — startup auth sync from the zcode machine settings (SSOT).
- `src/bin/` — probe, probe-script, live (stream capture), battery.
- `docs/screenshots/` — captured character frames (real app, real data).
- `docs/` — capture notes + evidence. `docs/evidence/strace-cli-50s.txt` is
  **local-only** (gitignored; contains private conversation data).
