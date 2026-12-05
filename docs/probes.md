# Integration probes for yggterm

This page is for people working on how zcode-tui runs inside the yggterm terminal, and for anyone
debugging a session that starts, attaches or quits wrongly there. It explains how zcode-tui announces
its own milestones, how yggterm records what it observes, and how comparing the two tells you which
side is broken. Outside yggterm none of this is visible and nothing changes.

## Why both ends report

A failure between two programs is hard to place: did the terminal app never start, or did the
terminal fail to notice that it had? So every milestone in zcode-tui's life is reported by both ends.
zcode-tui announces what it did, and yggterm records what it saw. When one half of a pair is missing,
the missing half points at the side with the bug.

| end | channel | what it reports |
|---|---|---|
| zcode-tui | the terminal title sequence `ESC ]0;zcode-tui\|<milestone>\|<detail> BEL`, written to `/dev/tty` | its own milestones, listed below, only when `YGGTERM_SESSION_ID` is set |
| yggterm | its own trace records: following the title, polling identity, scanning the store, launching and attaching, and the terminal attach and detach events it already emits | what it observed the session doing |

The terminal title was chosen because it travels in the same byte stream as everything else, so it
works the same for local and remote sessions with no changes on the remote machine, and an ordinary
terminal silently ignores it. The bytes go straight to `/dev/tty` rather than through standard output,
because OpenTUI owns standard output and swallows anything written there.

zcode-tui also appends every milestone to `~/.yggterm/cli-trace/zcode-tui.jsonl` as
`{ts, pid, event, detail}`, whenever that directory exists, inside yggterm or not. That file is the
complete offline record; the title is the live view of it.

## The milestones and what a broken pair means

| milestone | pairs with, in yggterm | if the pair breaks |
|---|---|---|
| `boot` | the launch event for the session | the launch fired but the app never started (a dead session or the wrong binary) |
| `backend-spawn` | the terminal attach | the attach raced the engine start |
| `backend-live`, then `list-ok\|N sessions` | the store scan sees the session | attaching worked but yggterm cannot see the store |
| `resume\|<sessionId>` | the resume decision | the wrong session was resumed |
| `turn-start`, then `turn-end\|tokens=N` | working-state detection (the sidebar dot) | the session shows idle while working, or the reverse |
| `permission-ask`, then `permission-answered` | question detection | a question prompt is swallowing input unnoticed |

zcode-tui also emits `auth-sync` at start-up (whether the older sign-in sync ran, or which local
settings are in use) and `turn-stop` when `Esc` interrupts a turn. The milestone list in
`src/tui/probes.ts` also declares `renderer-live` (first frame drawn) and `quit`, to pair with the
first paint and with the terminal closing, but the current code does not emit them yet.

## Comparing the two sides

```sh
# what yggterm saw
yggterm server trace tail --json | jq 'select(.event | test("cli/|agent_cli"))'
# what zcode-tui announced
tail -f ~/.yggterm/cli-trace/zcode-tui.jsonl
```

A milestone that zcode-tui announced and yggterm did not record is a yggterm integration bug. A
record in yggterm with no announcement from zcode-tui means the session is dead or reporting falsely.
One line from each side is usually enough to say which one broke.

## Status

zcode-tui's half shipped in 0.5.3 and was checked in a real terminal: five milestones appeared on the
title channel with `YGGTERM_SESSION_ID` set, and the JSON lines file is always written. On the yggterm
side the existing trace records do the reading; a dedicated command that checks every pair over one
launch-to-quit window has not been built yet.

## See also

- [How zcode-tui is tested](verification.md)
- [How zcode-tui works](overview.md)
- [Documentation index](README.md)
