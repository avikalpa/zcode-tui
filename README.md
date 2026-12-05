# zcode-tui

A terminal app for using ZCode, the AI coding assistant from Z.ai, without opening its desktop window.

ZCode ships as a desktop application. I spend most of my day in terminals and over SSH,
where a desktop window is awkward or impossible, so I wanted the same assistant in a
text interface. zcode-tui does not reimplement the assistant. It starts the engine that
the desktop app already contains and talks to it the way the desktop app does. Your
sessions, settings and sign-in are shared, so a conversation started in one opens in
the other.

The look and keys follow the OpenCode terminal interface, including its full set of
colour themes.

## Try it

You need ZCode installed in its default location (`/opt/ZCode`) and signed in, plus
[Bun](https://bun.sh) 1.1 or newer.

From source:

```sh
git clone https://github.com/avikalpa/zcode-tui && cd zcode-tui
bun install
bun run tui
```

Packaged builds are distributed through the ynpm installer from the
[yggterm](https://github.com/yggdrasilhq/yggterm) project:

```sh
curl -fsSL https://raw.githubusercontent.com/yggdrasilhq/yggterm/main/scripts/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"   # the installer puts ynpx here
ynpx @avikalpa/zcode-tui
```

When it opens, type a prompt and press Enter to start a session, or type `/sessions`
to pick up an old one. `Ctrl+P` opens a searchable list of every command.

## What works

- Listing, resuming, starting and forking sessions, with replies streaming in as they arrive.
- Switching model, reasoning effort and working mode (plan, build, edit and others).
- Answering the assistant's permission requests from the keyboard.
- A headless `run` command and a small job queue for running prompts without the interface.

## Limits

- This is an unofficial client. It depends on the private protocol the desktop app uses
  internally, so a ZCode update can break it until zcode-tui catches up.
- It expects the Linux install path `/opt/ZCode`. Other platforms are untested.
- The copy published on the public npm registry is old. Use one of the routes above.

## More

- [docs/README.md](docs/README.md): every documentation page, including [installing and sign-in](docs/installing.md),
  [the full key list](docs/keys.md) and [how it works](docs/overview.md)
- [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/protocol.md](docs/protocol.md): how it talks to ZCode
- [docs/queue.md](docs/queue.md): the job queue
- [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md)

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE](NOTICE); third-party notices are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

ZCode is a trademark of Z.ai. zcode-tui is an unofficial, independent client for a
locally installed ZCode runtime; it is not affiliated with or endorsed by Z.ai. See
[TRADEMARKS.md](TRADEMARKS.md).
