# Installing, updating and signing in

This page is for anyone setting zcode-tui up on a machine, whether a laptop with a desktop session
or a server reached over SSH. It covers the two ways to install it, how it finds the sign-in that
ZCode already holds, the `install` command that puts the official ZCode and AutoClaw apps in place,
and how to keep everything up to date. After reading it you should have a working `zcode-tui` and
know which file to look at when a machine says it is not signed in.

## What zcode-tui needs

zcode-tui is a front end, not a replacement. It starts the engine that ships inside the ZCode
desktop app and talks to it, so the machine needs:

- ZCode installed at its default Linux location, `/opt/ZCode`, and signed in once.
- [Bun](https://bun.sh) 1.1 or newer. The launcher prefers a compiled `dist/zcode-tui` binary when
  one exists and otherwise runs the source under Bun. The background commands (`run`, `queue`,
  `idle`, `plans`, `autoclaw`, `install`, `usage`) always run under Bun.

Run without a terminal attached, `zcode-tui` prints its version and exits instead of opening the
full-screen interface, so a health check or a script can never hang on it.

## Installing a packaged build

Packaged builds come through `ynpm`, the package manager installed with yggterm. It keeps a verified
copy of each version locally, which can then be copied to your other machines.

```sh
curl -fsSL https://raw.githubusercontent.com/yggdrasilhq/yggterm/main/scripts/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"   # the installer puts ynpx here
ynpx @avikalpa/zcode-tui
```

The copy on the public npm registry is old; use this route or a source checkout.

## Running from source

```sh
git clone https://github.com/avikalpa/zcode-tui && cd zcode-tui
bun install
bun run tui
```

`zcode-tui --resume <sessionId>` opens a session directly and `--model <modelId>` picks the model to
start with. To hand a development build to other machines, publish it with `ynpm dev`.

## How sign-in works

zcode-tui has no sign-in of its own. It uses whatever the ZCode desktop app on the same machine
already uses, which is why a session started in one opens in the other.

Since ZCode 3.12 the desktop keeps its sign-in in `~/.zcode/v2/`: `credentials.json` holds encrypted
values, and `provider_config.json` holds the provider settings, including the API key that actually
authenticates each turn. When zcode-tui starts the engine, it passes the local
`~/.zcode/v2/provider_config.json` through the `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` environment
variable. If a machine has no such file, zcode-tui says so and names the command that would fix it;
it never copies credentials on its own.

Signing in is something you do yourself, once per machine, inside the official app. zcode-tui ships
no logins and no copy of the vendor's application code.

### Copying a sign-in between machines

Moving sign-ins between your own machines is the job of `ygg-auth`, a separate tool from the yggterm
project, not of zcode-tui. Keeping one tool responsible means every copy has a recorded origin and
only one machine writes a given sign-in. It handles two sets of files:

| set | files |
|---|---|
| `ygg-auth --harness zcode` | `~/.zcode/v2/credentials.json` and the paired `~/.zcode/v2/provider_config.json` |
| `ygg-auth --harness autoclaw` | `~/.config/zcode-tui/autoclaw-plan.json`, written by `zcode-tui autoclaw setup` |

The usual sequence is `capture` on the machine with the freshest sign-in, then
`fetch <machine> <name> --activate` on each other machine, then a check of all machines and
`zcode-tui install doctor`. Check the result with those commands rather than trusting that a copied
file exists.

### The older startup sync

Before version 2.0.0, zcode-tui copied the provider config from a source machine at every start. That
behaviour is now off by default and survives only behind `ZCODE_TUI_AUTH_SYNC=1`, as a way through
the transition. When enabled, it:

- reads `~/.zcode/v2/provider_config.json` on the source machine (locally, or over `ssh <machine>`);
- stores it unchanged in `~/.config/zcode-tui/auth-provider-config.json` with mode 0600, with
  metadata in `auth.json` beside it;
- repairs the local `~/.zcode/v2/provider_config.json` and the API key field in
  `~/.zcode/cli/config.json`, keeping dated `.pre-authsync-<date>` backups;
- hands the stored copy to the engine.

The source is set in `~/.config/zcode-tui/config.json` as
`{"auth": {"source": "<machine>", "syncAtStartup": true}}`, or with `ZCODE_TUI_AUTH_SOURCE`. There is
no built-in source: with none configured, the sync prints a message naming both settings and does
nothing. Use `local` for this machine. A failed
sync never blocks start-up, and secrets never reach the log; only SHA-256 fingerprints do.
`zcode-tui autoclaw sync`, which copied files tool by tool, was removed in 2.0.0 and now prints the
`ygg-auth` command to use instead.

## Installing the official apps with `zcode-tui install`

The official ZCode and AutoClaw apps remain the source of truth for your plans and sign-ins. On a
machine with a display they run normally; on a server they run headless under a virtual display.
`zcode-tui install` puts them in place and checks them.

```sh
zcode-tui install doctor [--json]               # check everything below
zcode-tui install zcode --file ZCode.deb        # or --url URL
zcode-tui install autoclaw --file AutoClaw.AppImage
zcode-tui install autoclaw-headless [--port 9223] [--enable] [--dry-run]
zcode-tui install updater [--off] [--dry-run]
zcode-tui install selfupdate
```

- `doctor` checks the ZCode CLI, the sign-in, the app, its login, the AutoClaw plan file, the
  `ygg-auth` profiles and `xvfb-run`. Run it after any sign-in change.
- `zcode` installs the ZCode desktop and CLI from a `.deb`.
- `autoclaw` stages the AutoClaw AppImage at `~/.appimages/AutoClaw.AppImage` (override with
  `AUTOCLAW_APPIMAGE`).
- `autoclaw-headless` writes a systemd user unit that runs AutoClaw under a virtual display with its
  remote-debugging port on loopback (default 9223); `--enable` starts it.
- `updater` writes a daily systemd timer (04:15) that runs `selfupdate`; `--off` disables it.
- `selfupdate` fast-forwards the zcode-tui checkout (`~/gh/zcode-tui`, or `ZCODE_TUI_REPO`),
  restarts the related user services if the code changed (never while a queued task is running; the
  queue-serve unit is restarted only when `ZCODE_TUI_SERVE_UNIT` names it),
  and refreshes the apps when a download URL is configured.

Downloads happen only from a `--file` or `--url` you give, or from `ZCODE_INSTALL_URL` and
`AUTOCLAW_INSTALL_URL`. The tool never guesses a vendor download address.

## Where this is heading

zcode-tui schedules work around the official apps: the job queue, idle-time tickets and the
`usage` view of plan windows and reset tokens (see [Running prompts without the
interface](queue.md)). The intended next step is a local broker per app that drives it through its
debug port: submit a job, get a task id, poll status, fetch the result or cancel, with a durable
record of which job became which task, safe resubmission, a held state when it is unknown whether a
submission arrived, and one budget across the whole account, since more installations do not create
more entitlement. None of that broker is built yet.

## See also

- [Running prompts without the interface](queue.md)
- [How zcode-tui works](overview.md)
- [Documentation index](README.md)
