# How zcode-tui works

A conversation started in the terminal shows up in the desktop app, and the other way round, because zcode-tui does not have sessions of its own. It drives the engine bundled inside ZCode and reads the same stores. Below: what zcode-tui is made of and why, where your sessions live, the life of a session, and a map of the source. Installing is in [Installing, updating and signing in](installing.md); the keys are in [Keys, commands and themes](keys.md).

## A front end for the engine ZCode already ships

ZCode is a desktop app, but most of its work happens in a bundled engine: the desktop starts it as
a child process and talks to it over a private protocol. zcode-tui starts the same engine in its
headless server mode and talks to it the same way. It does not reimplement the assistant, the tool
loop or the model calls.

```
+--------------+   ZCode protocol v4 (JSON lines over stdio)   +----------------------+
| zcode-tui    | ----------------------------------------------> | zcode ... app-server |
| (OpenTUI)    | <---------------------------------------------- | (Electron running as |
+--------------+         session events and pushes              |  Node, same stores   |
                                                                |  and sign-in)        |
                                                                +----------------------+
```

Three reasons drive this shape:

- **The engine is the exact code the desktop runs.** Starting it in protocol mode is the same
  relationship the desktop has with its own engine processes, so zcode-tui inherits the desktop's
  behaviour instead of approximating it.
- **Sharing the stores is free.** The engine reads and writes the same files the desktop does, so
  sessions created here appear in the desktop and the other way round, and memories and credentials
  are shared. The terminal is just another view onto one store.
- **What only the desktop can do stays an honest gap.** Live updates of the session list and file
  attachments depend on hooks the desktop supplies to its engine. Without them zcode-tui takes a
  snapshot when it subscribes, refreshes the list every 20 seconds, and does not offer attachments.

The interface is built with Bun, TypeScript and OpenTUI (`anomalyco/opentui`, a terminal UI library with a Zig core and
TypeScript bindings, the same stack the OpenCode interface uses). The look and keys follow the
OpenCode interface. ZCode's engine also ships its own simple built-in `tui` command; zcode-tui aims
to be better than that.

## Where your data lives

| what | where |
|---|---|
| sessions, messages and their parts | `~/.zcode/cli/db/db.sqlite` (SQLite in WAL mode, shared with the desktop) |
| sign-in and provider settings | `~/.zcode/v2/` |
| memories | `~/.zcode/cli/memories/` |
| zcode-tui's own settings | `~/.config/zcode-tui/` |
| the job queue | `~/.local/state/zcode-tui/queue/` |

zcode-tui keeps its database transactions short, because the desktop may be using the same file at
the same moment.

## How a session moves through its life

1. **List.** The session list is read from the shared store.
2. **Resume or create.** Either one makes the session active in zcode-tui's own engine. A session
   that is active in another engine, such as the desktop's, answers with error -32004 until it is
   resumed here.
3. **Subscribe.** Subscribing is required: without it a sent prompt runs on the server but the
   interface never sees an event.
4. **Send.** Pushes from the engine reshape the end of the conversation as the reply streams in.
5. **Finish.** The turn ends on its own, or `Esc` stops it.

When the engine needs an answer, such as a permission request, it asks the client. zcode-tui answers
each ask with a handler; a reply that does not match the ask's strict schema is recorded as a
denial. If the engine exits unexpectedly, zcode-tui reports it, and `r` starts a new engine and
refreshes. Resuming the session reattaches it, because the store holds everything.

The full protocol, with the evidence for each of these rules, is in [The ZCode protocol](protocol.md).

## Finding your way around the source

| path | what is there |
|---|---|
| `src/tui/` | the interface: `main.tsx` starts the engine and renders the app, `app.tsx` is the main React surface |
| `src/protocol/` | the protocol client and its types, with no dependencies; `client.ts` starts the engine, frames messages and matches replies to requests |
| `src/bin/` | the command-line tools: `run`, `queue`, `idle`, `install`, `usage` and the probes |
| `src/queue/` | the job queue's core logic |
| `src/auth/` | the optional older sign-in sync |
| `src/autoclaw/` | the AutoClaw plan reader and signing proxy |
| `tools/` | generators for themes and key coverage, the pinned OpenCode reference, and test tools |
| `docs/screenshots/` | character frames captured from the real app |

[ARCHITECTURE.md](../ARCHITECTURE.md) has a module diagram. A raw system-call capture used while
working out the protocol, `docs/evidence/strace-cli-50s.txt`, is kept local and ignored by git,
because it contains private conversation data.

## Release history

- **0.1.0 to 0.5.7 (September 2026).** The protocol was captured and the full loop proven, then came
  a read-only interface, sending with streaming replies, markdown and scrolling, a model switcher, an
  acceptance battery, fork and compact, and themes. By 0.5.7 the interface listed, resumed, streamed
  and sent against the real engine, with the same store and sign-in as the desktop, an OpenCode-style
  home screen, the `/sessions` browser and a grouped session picker.
- **0.6.0 (10 September 2026): OpenCode look.** A composer with an accent tinted by the working
  mode, OpenCode's status wording, message blocks, a footer after each turn, an optional session
  sidebar and the full set of official themes.
- **0.7 and later (October 2026).** The headless `run` command and the job queue with retries and rate-limit
  handling, followed by idle-time tasks and AutoClaw support.
- **2.0.0 (October 2026).** The official apps became the source of truth for sign-in and plans; the
  `install` and `usage` commands were added, `queue ls` became the everyday view, and the automatic
  sign-in sync was turned off by default. See [Installing, updating and signing in](installing.md).

## See also

- [The ZCode protocol](protocol.md)
- [Running prompts without the interface](queue.md)
- [How zcode-tui is tested](verification.md)
- [Documentation index](README.md)
