# zcode-tui documentation

These pages cover installing zcode-tui, using its terminal interface, running prompts from scripts
and background jobs, and how it talks to the engine inside the ZCode desktop app. If you are new,
start with installing, then the keys page. The pages under Project notes are internal working notes
kept in the open; they record decisions and measurements and are not maintained as user
documentation.

## Using it

- [Installing, updating and signing in](installing.md): for anyone setting up a machine. Packaged
  and source installs, how sign-in is shared with the desktop app, the `install` command and
  updates.
- [Keys, commands and themes](keys.md): for everyday use of the interface.
- [Running prompts without the interface](queue.md): for scripts and background work. The `run`
  command, the job queue and its routes, peak hours, retries, idle-time tasks, AutoClaw and plan
  usage.
- [Key binding coverage against OpenCode](parity-keybinds.md): a generated table of which OpenCode
  key bindings zcode-tui supports and why the rest are missing.

## How it works

- [How zcode-tui works](overview.md): the design, where your data lives, the life of a session, a
  map of the source and the release history.
- [The ZCode protocol](protocol.md): for contributors to the protocol client. How the engine is
  launched and framed, the request API, events, permissions and tool calls, as measured.
- [ARCHITECTURE.md](../ARCHITECTURE.md): a module diagram of the client and the engine.

## Working on it

- [How zcode-tui is tested](verification.md): the type-check, test suite, protocol battery and
  screen checks, and what each proves.
- [Integration probes for yggterm](probes.md): how zcode-tui and yggterm each report milestones, so
  a broken pair points at the side with the bug.
- [CONTRIBUTING.md](../CONTRIBUTING.md) and [SECURITY.md](../SECURITY.md).

## Project notes

Internal working notes, listed for completeness. They use the project's own shorthand and may be out
of date.

- [parity-v2.md](parity-v2.md): internal. The ledger for matching the OpenCode 2 interface.
- [spec-zcode-feature-carryforward.md](spec-zcode-feature-carryforward.md): internal. A draft
  specification for bringing ZCode-only features, such as idle-time tasks, into zcode-tui.
- [pending-bugs.md](pending-bugs.md): internal. Open bugs and their investigation.
- [sol-tui-out.md](sol-tui-out.md): internal. A design review of adding an AutoClaw model switcher.
- [campaigns/2026-10-16-autoclaw-integration.md](campaigns/2026-10-16-autoclaw-integration.md):
  internal. Notes from the AutoClaw integration work.
- [evidence/2026-10-16-autoclaw-integration-measurements.md](evidence/2026-10-16-autoclaw-integration-measurements.md):
  internal. Measurements taken during that work.
- `consults/`: internal. Design review briefs and their answers for the AutoClaw integration:
  [model switcher brief](consults/2026-10-16-autoclaw-model-switcher-sol-brief.md),
  [model switcher review](consults/2026-10-16-autoclaw-model-switcher-sol.md),
  [integration brief](consults/2026-10-16-autoclaw-integration-round2-brief.md) and
  [integration review](consults/2026-10-16-autoclaw-integration-round2-sol.md).
- `evidence/frame-samples.jsonl` and `screenshots/sessions.charframe.txt`: captured frames used as
  test evidence.
