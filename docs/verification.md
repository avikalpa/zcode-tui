# How zcode-tui is tested

This page is for contributors who need to know which checks exist, what each one proves, and which
are reliable enough to trust on their own. zcode-tui sits between a terminal and an engine it does
not control, so it is tested at three levels: the protocol, the client code, and the screen a person
actually sees. Each level catches mistakes the others cannot.

## The quick checks

```sh
bun run typecheck        # tsc --noEmit
bun test                 # the unit and integration suite
bun run probe:battery    # the protocol acceptance battery
```

`bun test` covers the client machinery against a fake server (message framing, matching replies to
requests, pushes) and, when ZCode is installed at `/opt/ZCode`, against the real packaged engine: a
session list, a request that times out, and an engine killed with SIGKILL that is reported lost,
started again and listed again. The integration tests are skipped on machines without ZCode. The
suite also covers the queue, `run`, the sign-in files and the AutoClaw path.

## The protocol battery

`bun run probe:battery` checks the protocol contract without calling a model, so it is fast,
deterministic and free. It covers `session/list`, the model catalogue from `workspace/readState`,
`session/create`, `session/subscribe`, `session/read`, that `session/fork` refuses a fresh session,
that `session/compact` accepts an empty one, `session/stop`, and the error for an unknown session
(-32004).

Three more probes help when working on the protocol:

```sh
bun run probe --method session/list --params '{}'   # one request, one response
bun run probe:script -- --script probes/readonly.json  # a batch of requests from JSON (edit the example workspace path and session id first)
bun run probe:live                                   # create, subscribe and send, capturing the stream
bun run src/tui/live-smoke.tsx                       # one headless OpenTUI frame as an acceptance check
```

`probe:live` makes a real model call; the others do not.

## Checking the real screen

Unit tests and protocol probes prove that bytes moved. They do not prove that a person sees the right
thing, so screen changes are checked by driving the real app in a pseudo-terminal:

```sh
bun run build                                                 # writes dist/zcode-tui
python3 tools/pty-proof.py dist/zcode-tui                     # the full run
python3 tools/pty-proof.py dist/zcode-tui --stage FAM --dumps /tmp/dumps
```

`tools/pty-proof.py` (it needs the Python `pyte` package) feeds the raw output through a terminal
emulator and checks the assembled screen, so a partial repaint cannot fake a pass or hide a failure.
Checks that need a reply use one minimal real turn in a throwaway session that the script closes
afterwards. `--stage` runs one group of checks and `--dumps` saves a screen dump at every change.

### Why the earlier approach was replaced

An earlier script drove every command in one pseudo-terminal session and searched the raw capture for
text markers. It was timing-sensitive, and what it taught still applies:

- A raw capture is a series of differences, not screens: only changed cells are redrawn, and cursor
  moves are interleaved. When stripping escape codes, insert a space, or adjacent fragments run
  together. Status text redrawn cell by cell defeats text searches.
- One long combined run produces overlapping noise; checking one command at a time is reliable.
- Themes have no text marker at all, because colours are invisible in a character capture.
- The engine reconnects every MCP server each time it starts, so start-up time depends on the network.
  This is not a fault in the interface; allow 8 to 25 seconds.

Its last combined run passed 4 of 8 stages, and each failing stage was proven separately: the
filter and the mode switch in isolated runs, sending in several runs that showed the reply and a
"turn done" line with its token count, and the theme switch by type-check and crash-free runs.

That script also found a real bug. A focused text input that was removed when a dialog closed left
OpenTUI's focus on a detached element, and every keystroke after that vanished. The selection dialog
now uses the global keyboard handler, with no focused input at all.

Visual details such as theme colours still need a person to look at a real terminal before a change
is declared finished.

## See also

- [The ZCode protocol](protocol.md)
- [Integration probes for yggterm](probes.md)
- [How zcode-tui works](overview.md)
- [Documentation index](README.md)
