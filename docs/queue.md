# Running prompts without the interface

zcode-tui can do work without its full-screen interface: run a single prompt from a script, keep a
queue of prompts and dispatch them across several model services, and create ZCode idle-time tasks.
This page is for anyone automating prompts or keeping a background worker running. It explains each
command, where state lives, how failures and rate limits are handled, and what a finished task does
and does not prove. All of these are unofficial client features: they speak the same protocol the
desktop app speaks and never reimplement the service.

## Running one prompt with `run`

`run` starts a session on the engine, sends one prompt, approves tool use inside its own workspace,
waits until the turn settles, and writes a transcript of the events.

```sh
zcode-tui run --content-file brief.md --workspace ~/src/project --model GLM-5.3-Flash
```

| flag | meaning | default |
|---|---|---|
| `--content-file F` | the prompt; required | none |
| `--workspace DIR` | the directory the session works in | current directory |
| `--model ID` | a model id, or a JSON model reference | the engine's default |
| `--provider ID` | the provider for a bare model id | `zai-api` |
| `--out F` | where the transcript is written | `/tmp/zt-run-transcript.json` |
| `--collect-ms N` | the longest time to collect events | 900000 (15 minutes) |
| `--quiet-sec N` | silence that counts as the turn having settled | 150 |
| `--tool-quiet-sec N` | silence allowed while a tool is running | 600 |
| `--max-events N` | the most events to collect | 20000 |
| `--max-run-min N` | a budget in minutes; 0 means none | 0 |
| `--continues N` | how many "Continue" nudges to send after recoverable errors | 3 |
| `--resilient` | for services that drop connections midway: 5 nudges instead of 3 | off |
| `--unattended` | prefix the prompt with instructions not to ask questions or enter plan mode | off |

Model references default to the highest reasoning level. Engine versions disagree on how that level
is spelled, so `run` tries each known shape and falls back to setting it after the session is
created.

When the model or the connection fails, `run` may send "Continue" to the same session, backing off
30, 60 and then 120 seconds plus jitter. It never does so after authentication, quota, permission
or cancellation errors, because replaying work that may already have completed is worse than
stopping. A quota refusal never switches to a different model or plan.

The exit status says how the run ended:

| exit | outcome |
|---|---|
| 0 | the turn settled |
| 1 | no events, or an error |
| 4 | the `--max-run-min` budget ran out |
| 5 | cut off in the middle of a tool call |
| 6 | the collection time or event limit was reached |

## The job queue

The queue holds prompts and dispatches them to model services, which it calls routes, with retries
and rate-limit handling. It is native TypeScript in this repository.

```sh
zcode-tui queue enqueue --prompt-file F --workspace W --route R \
    [--title T] [--model M] [--priority N] [--max-attempts N] \
    [--eligible-at TS] [--expect-file F]
zcode-tui queue list [--json]          # also: queue ls
zcode-tui queue status [--json]
zcode-tui queue serve [--routes A,B] [--poll-ms N] [--metrics-ms N] [--dry-run] [--state-dir D]
zcode-tui queue rm <task-id> [--json]
zcode-tui queue reroute <task-id> --to <route> [--json]
zcode-tui queue hold <task-id> --until-min N [--json]
zcode-tui queue revoke <task-id> --reason R [--json]
```

- `serve` runs the dispatcher. It polls every 10 seconds by default (minimum 1) and writes metrics
  every 30 seconds (minimum 5). Only one `serve` may use a state directory: a second one refuses
  with exit 3, because two dispatchers would run the same task twice. A lock left by a process that
  has died is taken over.
- `rm` cancels a task that is `queued`, `retry_wait` or `cooldown_wait`; its status becomes
  `cancelled`. It refuses running or finished tasks (exit 1) and unknown ids (exit 2).
- `reroute` moves a task to another route, requeued with its attempts reset.
- `hold` delays a task for N minutes (60 if not given).
- `revoke` marks a recorded completion as false and requeues the task with attempts reset.

### Where the queue keeps its state

State lives in a directory owned by zcode-tui, by default `~/.local/state/zcode-tui/queue/`
(override with `ZCODE_TUI_QUEUE_DIR` or `--state-dir`):

- `queue.sqlite3`, a SQLite database in WAL mode, so a crash cannot corrupt it;
- `runs/`, one transcript per attempt;
- `metrics.jsonl`, the drain metric described below.

When `serve` starts after a crash, tasks left `running` are requeued, or failed if they have reached
their attempt limit.

### Routes

| route | runs the prompt with | peak hours |
|---|---|---|
| `zai-coding-plan` | `zcode-tui run` on the Z.AI Coding Plan, which is metered | held |
| `zai-offpeak` | a ZCode idle-time ticket, created with `zcode-tui idle create --direct` over SSH on the machine running the ZCode desktop, which then executes it | exempt |
| `opencode-free` | `opencode run`, free tier (default model `opencode/glm-5.3-flash-free`) | exempt |
| `codex` | `codex exec`, for overflow | exempt |
| `autoclaw` | a local signing proxy (`src/autoclaw/proxy.ts`) and the pi coding agent, using the plan read from your own AutoClaw install | held |

Routes that need no model of their own get a default: `zai-coding-plan` and `zai-offpeak` use
GLM-5.3-Flash at the highest reasoning level, and `autoclaw` uses `zai_glm-5.3-flash`. The
dispatcher fills these in itself, because a task with an empty model was once silently run on the
engine's own default instead.

The `zai-offpeak` route and the older `autoclaw` path reach the desktop machine over SSH; the ssh host
name comes from the `ZCODE_TUI_REMOTE_HOST` environment variable (there is no default, and a
dispatch to these routes fails with a message naming the variable when it is unset). The `autoclaw` route runs locally when
`~/.config/zcode-tui/autoclaw-plan.json` exists, and is marked unavailable otherwise; the plan file
comes from `zcode-tui autoclaw setup` on a machine where the official app is signed in, and this
repository ships no logins or application code. When the AutoClaw service answers that it is busy
(HTTP 403 with code 810001, or a bare 406), the route is parked for 10 minutes.

### Peak hours

Z.AI meters its coding plan at full rate during peak hours and at half rate outside them, so the
plan routes (`zai-coding-plan` and `autoclaw`) are held from Monday to Friday, 11:30 to 15:30 India
Standard Time. A task also waits when fewer than 20 minutes remain before peak hours begin, leaving a
5-minute margin to stop cleanly. During peak hours `serve` logs one line per held route. Inside a run,
`--max-run-min` is the guard: exit 4 means the budget ran out at the boundary, and the task is
deferred until afterwards without using up an attempt. The window is defined in `src/queue/core.ts`.

### Retries and rate limits

- Each task has an attempt limit, 3 by default.
- Between attempts the queue backs off 30, 60 and 120 seconds plus up to 15 seconds of jitter.
- When the output contains a refusal with a waiting time, such as
  `Free tier limit reached ... in 4 hr 38 min`, both the task and the whole route wait until that
  time plus 60 seconds, without using an attempt.
- Each route runs one task at a time; different routes run in parallel.
- Authentication and configuration errors that will not change on retry fail at once.
- Finished tasks (`completed`, `failed`, `cancelled`) are never retried.

### What a finished attempt proves

An exit status of zero, a file at the expected path or a leftover transcript does not prove the work
was done well, so the queue does not record a completion from any of them. Instead an attempt ends in
one of these states:

| state | meaning |
|---|---|
| `review_pending` | the prompt ran locally and returned; the work still needs independent acceptance |
| `submitted` | a remote idle-time ticket exists; whether the remote work happened is unknown |
| `retained_partial` | the run was interrupted or ran out of budget; the partial result is kept |

These states keep the task, its result and its log, leave `finished_at` unset, free the route for
the next task, and stay visible in `list` and `status`. They are not redispatched or rerouted
automatically until someone resolves them, and they can still be cancelled. There is no automatic
step yet that turns one of them into an accepted completion; that step will need to tie the original
task and its criteria to the actual result and a genuine review, and resist forged or unrelated
approvals. Tasks recorded as `completed` before this change keep that state as a historical record,
not as independent acceptance. Editing the database by hand is outside what the dispatcher
guarantees.

Every dispatch gets a fresh `dispatch_id`, used in attempt file names and events, so a reused attempt
number can never overwrite an earlier attempt's files. Updates on exit, crash recovery and shutdown
check that they still own the running dispatch before writing. Older databases gain the column in a
transaction under a migration lock; tasks from before it have an empty id and remain unverified.

`queue status` also reports a fingerprint of the dispatcher's source file at start-up and a launch
id, but only when the process id and its Linux start time match the live heartbeat; otherwise it
reports them as unknown. The fingerprint covers the one module file, not every dependency or a
compiled build. It helps confirm that an upgrade really took effect without trusting a process id or
old metadata.

### Running the queue as a service

```sh
mkdir -p ~/.config/systemd/user
cp systemd/zcode-tui-queue.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now zcode-tui-queue
loginctl enable-linger $USER     # keep it running after you log out
journalctl --user -u zcode-tui-queue -f
```

The unit runs `bun run src/bin/queue.ts serve` from `~/gh/zcode-tui`; edit `WorkingDirectory` if
your checkout lives elsewhere. Dispatch lines go to the journal, and full transcripts and metrics stay
in the state directory.

### Watching the queue drain

Every 30 seconds `metrics.jsonl` gets a `tick` record with the number of pending tasks per route and
any route waiting times, plus `dispatch` and `done` events carrying each task's queue position when
it was dispatched. Together they show how the queue drains over time:

```sh
grep '"ev":"dispatch"' ~/.local/state/zcode-tui/queue/metrics.jsonl | tail
```

## ZCode idle-time tasks with `idle`

ZCode can run tasks at off-peak times at no cost to the plan quota, scheduled by the service. The
`idle` commands are a client for that feature.

```sh
zcode-tui idle list [--json]     # read-only view of the idle task table (the Automations panel)
zcode-tui idle quota [--json]    # availability and the free-tier reset time
zcode-tui idle create --prompt-file F [--workspace W] [--title T] [--model M] \
    [--permission-mode yolo|build|edit|plan|guarded] [--json]
zcode-tui idle poll [--json]     # refresh ticket states, adopting orphaned tickets
zcode-tui idle exec [--task T | --ticket N] [--model M] [--workspace W] [--out O] [--max-minutes N]
zcode-tui idle serve [--poll-s N]    # poll and execute ready tickets on this machine
```

`idle create` drives the engine's own `OffPeakCreate` tool in a session created with
`offPeakToolEnabled: true`, the same path the desktop uses. The tool takes
`{title, prompt, permissionMode?, model?}` and returns `{offPeakTaskId, queuePosition, sessionId}`.
The permission mode defaults to `yolo`, full access. With `--direct`, zcode-tui registers the ticket
itself, because the tool's schema changed between ZCode 3.11 and 3.16 and a driver session is
expensive. Server refusals are passed through as they are, with exit 3 and the waiting time in the
output, so the queue can schedule around them. `systemd/zcode-tui-idle.service` runs `idle serve`
every 120 seconds.

## AutoClaw commands

```sh
zcode-tui autoclaw setup [--app-dir D] [--config-dir D] [--vendor]
zcode-tui autoclaw proxy [--port N] [--host H]
zcode-tui autoclaw credential <status|refresh>
zcode-tui autoclaw doctor [--json]
zcode-tui autoclaw run --content-file F [--workspace W] [--model M] [--out O] [--thinking LEVEL]
```

`setup` reads the plan (identity, endpoints, credential and pi version) from the signed-in AutoClaw
app on this machine into `~/.config/zcode-tui/autoclaw-plan.json`; `--vendor` installs the public pi
package when the app does not include one. `proxy` serves the local signing gateway, `credential`
shows or rotates the plan credential, `doctor` reports the plan and agent state, and `run` sends one
prompt, through the local path when a plan file exists and the older path otherwise.

## Plan usage with `usage` and `plans`

```sh
zcode-tui usage [--range all|7d|30d] [--json]      # range defaults to 7d
zcode-tui usage --reset-opportunity
zcode-tui usage --reset-use 5h|week [--idem KEY] [--yes]
zcode-tui plans [--json] [--offline]
```

`usage` shows the coding plan's 5-hour and weekly windows with their reset times, the reset tokens
you own, AutoClaw credits, and whether idle-time tickets are available. `--reset-use` applies one of
your reset tokens, the same action as the desktop's own reset button. `plans` lists every Z.AI plan
and its entitlements so a script can decide where to send work. `--offline` skips the network and reads only the
locally cached plan states.

## See also

- [Installing, updating and signing in](installing.md)
- [How zcode-tui works](overview.md)
- [Documentation index](README.md)
