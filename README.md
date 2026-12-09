# zcode-tui

ZCode, the AI coding assistant from Z.ai, ships as a desktop app, which is useless the moment you
are over SSH or simply live in a terminal. zcode-tui does not fake a clone. It boots the engine
already bundled inside ZCode, headless, and speaks the same protocol the desktop app does, so your
sign-in, history and sessions stay shared: a conversation started in one opens in the other. The
look and keys follow the OpenCode terminal interface, including its full set of colour themes.

<!-- TODO: screenshot of zcode-tui streaming a reply in the OpenCode-style layout -->

## Start using it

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

## Sharp edges

- This is an unofficial client. It depends on the private protocol the desktop app uses
  internally, so a ZCode update can break it until zcode-tui catches up.
- It expects the Linux install path `/opt/ZCode`. Other platforms are untested.
- The copy published on the public npm registry is old. Use one of the routes above.

## Where to go next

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
