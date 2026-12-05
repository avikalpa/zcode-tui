# The ZCode protocol

This page documents the private protocol the ZCode desktop app uses to talk to its bundled engine,
as far as it has been measured. It is for contributors changing zcode-tui's protocol client, and for
anyone curious how an unofficial client can drive ZCode without reimplementing it. It starts with how
the engine is launched and framed, then covers the request API, the event stream, permissions and
tool calls, and ends with the questions that are still open.

The protocol is not published by the vendor, so everything here was measured and may change with any
ZCode release. Measure before trusting: even `zcode --help` lists flags (`--settings`, `--max-turns`)
that its own parser refuses.

## Where these facts come from

The first capture was made on 7 September 2026 against ZCode desktop 3.11.2 installed at `/opt/ZCode`
(build 89817f5b). Sources:

- a live `strace` of a running `zcode-cli` engine process, 50 seconds of a streaming turn;
- static reading of `/opt/ZCode/resources/glm/zcode.cjs` (12.6 MB, the `apps/zcode-cli` bundle) and
  the desktop's `app.asar` (`out/main/*`);
- live requests from this repository's probes (`bun run probe`, `probe:script`, `probe:live`).

The raw capture, `docs/evidence/strace-cli-50s.txt`, contains private conversation data and is kept
out of git.

## How the desktop runs its engine

```
ZCode (Electron main, /opt/ZCode/zcode)
  +- utilityProcess.fork(glm/zcode.cjs, serviceName="zcode-host-local-1")
  |    +- "zcode-cli"              one engine per session
  |    |    +- "zcode-node-repl-mcp"   tool child processes
  |    +- bash processes (live terminals)
  +- renderers and utilities (network, audio, node.mojom.NodeService)
  +- crashpad
```

- Every one of these is the same Electron executable run with `ELECTRON_RUN_AS_NODE=1`, with
  `resources/glm/zcode.cjs` as the entry point. The process names are cosmetic: the original argument
  buffer is overwritten with zero padding, so `/proc/PID/cmdline` does not show the real command.
- The desktop forks the host with Electron's `utilityProcess.fork`, passing `serviceName`,
  `execArgv: ["--no-warnings"]`, `env.ZCODE_PROCESS_LABEL="local-1"` and `hostProcessLocalEnv`.
- All channels are Unix socket pairs, not pipes: desktop fd 43 to host fd 14; host fds 44, 47 and 50
  to the engine's fds 0, 1 and 2 (standard input and output carry the protocol); host fd 18 to
  renderer fd 30.
- The host and engine also hold file descriptors to journald. Those are logging, not the protocol;
  an earlier guess that the protocol ran over the journal socket pair was measured wrong.

## Launching the engine yourself

zcode-tui starts the engine the way the desktop does:

```sh
ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode /opt/ZCode/resources/glm/zcode.cjs app-server
```

The engine chooses how to present itself from its arguments:

```js
process.argv.includes("app-server") || process.argv.includes("agent-server")
  ? "electron" /* protocol server */ : "cli"
```

- `app-server` or `agent-server` starts a headless protocol server on standard input and output.
  That is zcode-tui's backend (the bundle names it `isProtocolServerInvocation`, and the error text
  `--surface can only be used with --prompt, --target, app-server, or agent-server` confirms it).
- `--surface` takes a string. With no command, the plain CLI runs `tui`
  (`commandName = positionals[0] ?? "tui"`): ZCode already ships a simple built-in terminal interface,
  which resolves models, effort and the git branch first. It does not use OpenTUI. It is the quality
  baseline zcode-tui aims to beat.

The first live proof: `bun run src/bin/probe.ts --method session/list --params '{}'` against a fresh
engine returned the real session list from `~/.zcode/cli/db/db.sqlite`, including the desktop's live
sessions, with the fields `sessionId, title, titleSource, sessionKind, status, mode, traceId,
createdAt, updatedAt, workspace{workspaceKey, workspacePath}`. Same store, same identity.

## Message framing

Messages are newline-delimited JSON: one JSON document per line. The envelope is close to JSON-RPC:

- a request from the client: `{"method":"session/list","params":{...},"id":1}`;
- a response: `{"id":1,"result":{...}}` or `{"id":1,"error":{"code":...,"message":...,"data":...}}`;
- requests from the server use string ids such as `"server-<n>"`; permission and input asks arrive
  this way and are answered with `{"id":"server-...","result":...}`;
- pushes from the server carry no id, for example `v4/conversation/frame` and `v4/telemetry/event`.

`requestId` appears only inside some parameter schemas (189 references in the bundle), not at the
top level; an earlier guess that
every request carried it was wrong. Parameter schemas are strict zod schemas: an unknown key is
rejected with error -32602 and a message naming the field, which is the quickest way to discover a
schema. The server's own request machinery uses -32020 (no client attached), -32021 (cancelled) and
-32022 (timed out).

## The request API

The engine has two method families behind the same dispatch switch. For a standalone client, the
`session/*`, `workspace/*` and `interaction/*` methods are the API; the `v4/*` family goes through a
"v4 gateway", the synchronisation layer the desktop host uses.

### The full method list

`session/create, session/resume, session/list, session/subagents,
session/requestRuntimePreferences, session/read, session/messages, session/events,
session/subscribe, session/send, session/stop, session/cancelBackgroundTask, session/fork,
session/compact, session/goal, session/close, session/setModel, session/setThoughtLevel,
session/updateRuntimeModelConfig, session/setMode, session/usage, workspace/readState,
workspace/hooks/trustGrant, workspace/updateProviderRegistry,
workspace/updateInteractionPreferences, workspace/updateModelIoPreferences,
workspace/upsertModelProvider, workspace/removeModelProvider, workspace/setDefaultModel,
workspace/setDefaultThoughtLevel, workspace/setDefaultMode, workspace/generateText,
workspace/cancelGenerateText, mcp/list, plugins/* (list, referenceCatalog, setEnabled, overview,
marketplace/{add,remove,update}, install, cancelOperation, uninstall, update, restoreBuiltin,
configure, resetConfig, validate, describe, resolveSuggestedReference), skills/referenceCatalog,
automation/{create, update, checkTaskBinding, list, delete}, usage/stats,
interaction/{requestPermission, requestUserInput, requestProviderRuntimeHeaders,
requestOfficialMcpAuthHeaders, browserList, browserExecute}, computer-use/operation-event`

### Session methods and their parameters

These schemas were read from the bundle and confirmed live with `probe:script` and `probe:live`.

- `session/list` `{workspace?, includeArchived? = false, limit?}` returns
  `{sessions: [{sessionId, title, titleSource, sessionKind, status, mode, traceId, createdAt,
  updatedAt, workspace{...}}]}`.
- `session/create` `{workspace: {workspacePath, workspaceKey}` (required)`, mode?: "plan" | "build" |
  "edit" | "yolo" | "auto", model?: {providerId, modelId, variant?}, persistence?: "immediate" |
  "deferred", thoughtLevel?, titleGenerationEnabled?, mcpServers?, toolAllowlist?, toolDenylist?,
  parentSessionId?, importedHistory?, sessionId?` (only with imported history)`, runtimeModel?}`
  returns `{session: {sessionId, model, title, ...}, messages: [], projection: {status, mode,
  contextUsed, contextWindow, turnCount, ...}, runtime: {eventSeq, ...}, settings: {mode, model:
  {available: [...]}}, protocol: {name, version}}`.
- `session/resume` `{sessionId, workspace?, runtimeModel?, thoughtLevel?, mcpServers?,
  toolAllowlist?, toolDenylist?}` returns the same shape with history (`messages: [{info: {role,
  model, tokens, time, semantics, ...}, parts: [{partId, ...}]}]`) and makes the stored session active
  in this engine.
- `session/read` `{sessionId, deliveryKind?, messageLimit?, afterSeq?}`.
- `session/messages` `{sessionId, afterMessageId?, limit?}` returns `{messages}`.
- `session/events` `{sessionId, afterSeq?, limit?}` returns `{events}`.
- `session/subscribe` `{sessionId, deliveryKind: "desktop-continuous" | "web-remote-replayable"`
  (required)`, afterSeq?, includeSnapshot? = false}` returns `{eventSeq, events, sessionId, snapshot?}`.
- `session/send` `{sessionId, content` (required, a plain string)`, inputId?, queryId?, attachments?,
  expectedRevision?, expectedProviderRevision?, runtimeModel?, ...}` returns `{accepted: true,
  sessionId, stateRevision}`, or error -32010 if a prompt is already running.
- `session/stop` `{sessionId}` returns `{}`.
- `session/fork` `{sessionId, target?, expectedRevision?}`, where `target` is `{kind: "turn",
  turnIndex}`, `{kind: "message", messageId}`, `{kind: "checkpoint", checkpointId}` or
  `{kind: "latestCheckpoint"}` (the default). It returns `{forkedSessionId, parentSessionId?, ...}`
  and refuses a session with no checkpoint yet ("No workspace checkpoint is available yet").
- `session/compact` `{sessionId, inputId?, instructions?, expectedRevision?}` returns `{response,
  snapshot, compact: {state, ...}}` and accepts empty sessions.
- Workspace-scoped methods (`workspace/readState`, `mcp/list`, `plugins/list` and others) all take
  `{workspace: {workspacePath, workspaceKey}}`.
- `workspace/readState` returns the model catalogue, which feeds zcode-tui's model picker. At capture
  time it listed GLM-5.1 (200k context, 64k output) and GLM-4.7 (204.8k context, 131k output) on the
  Z.AI Coding Plan, with reasoning levels enabled or disabled.

### Which engine owns a session

Sessions belong to the engine instance that created or resumed them. `session/list` reads the shared
store, but `read`, `messages`, `events` and `subscribe` on a session owned by another instance, such
as the desktop's engine, fail with -32004 "Session is not active". zcode-tui therefore drives only
sessions it has created or resumed in its own engine.

## Questions the server asks the client

Some flows stop until the client answers a request from the server:

- `session/requestRuntimePreferences`, with scopes `runtime-materialization` and `user-execution`,
  fires on create, resume and send. Reply `{nativeSearchEnhancementsEnabled: boolean}`; defaults
  cover the rest (`memoryEnabled = false`, `askUserQuestionAutoResolutionEnabled = true`,
  `modelContextBudgetStrategy = "preflight-v1"`).
- `interaction/requestOfficialMcpAuthHeaders` arrives for official plugin MCP servers that are not
  signed in, such as image search. Failing it is harmless.
- `interaction/requestPermission` and `interaction/requestUserInput` are the ask flows, described
  under permissions below.

## The event stream

A session must be subscribed, or the client sees no events: a send is accepted and runs on the server
silently. This bit zcode-tui's first send path, which showed "streaming" forever while the answer
appeared only in the store.

After `session/subscribe {sessionId, deliveryKind: "desktop-continuous"}` the client receives:

- `session/event` with typed payloads for streaming deltas, `type: "text_delta"` and
  `type: "reasoning_delta"`, and untyped lifecycle payloads told apart by their keys:
  - `{previousTitle, source, title}`: the title was generated or changed;
  - `{turnNumber, input, messageId, foregroundExecutionId, queryId}`: a turn started, echoing the
    input;
  - `{content, contextWindow, querySource, stopReason, usage, cacheHit, contextUsageBreakdown,
    toolCallCount}`: the authoritative final content of the turn, which replaces the streamed text;
  - `{response, tokenCount, usage, toolCallCount, historyRoundCount, duration, resultType,
    cacheStats}`: a turn summary, which fills in an empty tail;
  - the typed `model_request_completed`, with provider timings and counts such as
    `timeToFirstContentMs`, `timeToFirstTextMs`, `finishReason`, `usage`, `maxAttempts` and
    `streamStallCount`, useful for a status line.
- `state.updated` `{patch: {status}, reason, revision, scope, sessionId}`, the running and idle state.
  Patches also carry `permission{mode}`, `thoughtLevel{available, current, defaultLevel}` and the
  model's `available`, `current` and `lastUsed` values; `setModel` is saved as the workspace's
  last-used model.
- a `v4/telemetry/event` mirror (`turn.started`, `model.request.status`, `usage.delta`,
  `turn.terminal`), plus `process/mcpTelemetry`, `process/resourceSample` and
  `computer-use/operation-event`.

In a small test the send acknowledgement `{accepted, stateRevision}` arrived at once, the first
content about 10.9 seconds after sending by the wall clock (model latency included), and the turn
itself was reported done in about 8.5 seconds. A trivial turn on GLM-5.1 reported about 38.5k input tokens, the cost of the system
prompt, memories and tool definitions.

## Tool calls

A tool call, measured live with Bash running end to end, goes through these events in order:
`tool_input_start {toolCallId, toolName}`, `tool_input_delta` (the JSON input streaming),
`tool_input_end`, `tool_call {input: {command, description}}`, the final-content event with
`stopReason: "tool-calls"`, `scheduled {..., parallelGroupIndex, canRunParallel}`,
`started {startedAt}`, `result {result: {success, content, perf: {totalMs}}}`,
`batch {successCount, errorCount}`, `tool_result {anchorId, resultPartId, committedToolCallIds,
committedAt}`, and then the next model round, counted by `iteration` in a
`{messageCount, model, modelRef, toolCount, iteration}` event.

## Permissions

In build mode a read-only command such as `echo` was approved automatically, with no permission
request. Writing and other higher-risk tools do ask, with `interaction/requestPermission`:

```
{input: {...the tool input...}, reason, requestId: "perm_<uuid>", riskLevel: "medium" | "high",
 sessionId, options: [{optionId: "allow_once", kind: "allow_once", name: "Allow once",
 response: {decision: "allow", ...}}, ...]}
```

Reply with `{decision: "allow"}`. That was proven live: the echoed decision was followed by
`result.success: true`, a batch of one success and no errors, and a completed turn. Replying with the
whole option object is rejected and recorded as a denial. The server echoes every resolution as a
`{requestId, toolCallId, decision, reason}` event.

## The v4 feed

The `v4/*` family is a feed in the style of logical replication: sequences per topic, subscriptions,
resynchronisation and backfill with `rowsRange`. Its exact method names, from the bundle:

```
connectionFlow: "v4/connection/flow"            controllerSubscribe: "v4/controller/subscribe"
controllerResync: "v4/controller/resync"        controllerUnsubscribe: "v4/controller/unsubscribe"
conversationSubscribe: "v4/conversation/subscribe"
conversationResync: "v4/conversation/resync"    conversationUnsubscribe: "v4/conversation/unsubscribe"
conversationRowsRange: "v4/conversation/rowsRange"
conversationPlans: "v4/conversation/plans"      conversationFileChanges: "v4/conversation/fileChanges"
conversationFileRewindPreview: "v4/conversation/fileRewindPreview"
usageStats: "v4/usage/stats"                    conversationUsage: "v4/conversation/usage"
attachmentBegin: "v4/attachment/begin"          attachmentChunk: "v4/attachment/chunk"
attachmentCommit: "v4/attachment/commit"        attachmentAbort: "v4/attachment/abort"
attachmentRead: "v4/attachment/read"            attachmentPreviewSource: "v4/attachment/previewSource"
commandsQuery: "v4/commands/query"              command: "v4/command"
```

Notifications from the server: `v4/conversation/frame`, `v4/telemetry/event`, `v4/command_fact`,
`v4/fork_start_failure` and `v4/cua/permission-observation`. Two frames captured from the engine:

```json
{"method":"v4/telemetry/event","params":{"version":1,"eventId":"<uuid>","eventSeq":137434,"occurredAt":1788793073526,"sessionId":"sess_…","sourceCommandId":"…","turnId":"turn_…","kind":"stream.chunk","channel":"thought","chunkLength":9,"firstChunk":false,"assistantMessageId":"msg_…"}}
```

```json
{"method":"v4/conversation/frame","params":{"wireVersion":3,"kind":"complete","deliveryKind":"online","logicalFrameId":"sub-…-lf-41","logicalFrameOrdinal":41,"topic":"conversation/sess_…","subscriptionId":"sub-…","frame":{"topic":"…","subscriptionId":"…","sentAt":…,"fromSeq":4266,"toSeq":4279,"payload":{"kind":"deltas","deltas":[…]}}}}
```

`wireVersion` is 3. Fragments of the schemas seen: requests use `requestId`, `workspaceKey`,
`sessionId`, `clientMode` (an enum) and `sessionContext` (`"live"` or `"cached"`); ask payloads carry
`prompt`, `inputType` (`"text"`, `"choice"` or `"confirm"`), `choices[]`, `options[{optionId, label}]`
and `sensitive`. Error codes seen: `backend_unavailable`, `capability_unsupported`,
`duplicate_request_id`, `ref_not_found`, `navigation_blocked`, `timeout`, `renderer_unreachable`,
`cancelled`, `execution_error`, `quota_exceeded`, `coding_plan_required`.

Topics seen live:

- `conversation/sess_<uuid>`: one session's conversation.
- `sessions-index/<workspacePath>`: the session list for a workspace. The topic is the literal string
  `"sessions-index/"` followed by the path, so an absolute path produces a double slash, as in
  `sessions-index//home/user/.zcode/workspace/default`.

Delta operations seen:

- `row.upserted`, a conversation row: `rowId`, `turnId`, `entityId`, `productTurnId`, `visibility`,
  `createdAt`, `createdAtSeq`, `kind` (for example `"reasoning"`), `assistantResponseId`, `text` and
  more.
- `session.upserted`, a session-list row: `sessionId`, `workspaceId`, `title`,
  `titleSource: "generated"`, `phase: "running"`, `sessionEnded`, `hasBackgroundWork`,
  `lastActivityAt`, `lastAssistantPreview`, `lastTerminalQuery{queryId, historyRoundCount}` and more.

### Why the session list does not update live

`v4/conversation/subscribe {topic: "sessions-index/<workspace>", connectionId, clientMode:
"desktop-continuous"}` returns `{subscriptionId, mode: "snapshot", logEpoch}` and one snapshot frame.
Creating sessions afterwards, in the same instance or another, produced no follow-up frames in 8
seconds, even after `v4/connection/flow {state: "drained"}`. Reading the bundle shows why: the
gateway's `SessionsIndexPublisher` has the full delta machinery (ingesting conversations, removing
sessions, resume, resync, a delta log of 512 entries) and publishes on session events, but the desktop
host supplies the bindings it depends on (`getSessionWorkspaceId`, `getStoredSessionSummaries`,
`listWorkspaceSessionIds`, `refreshLegacySessionSummaries`). Without them nothing is published.
zcode-tui keeps the subscription for its snapshot and refreshes the list every 20 seconds.

## Outside zcode-tui's layer

- `out/main/chunk-WR3FEWGO.js` in the desktop implements RPC framing for web remote control
  (base64 fragments with crc32 checksums, bridge sessions, `remote.rpcFrame.*` errors). That is the
  browser remote-control bridge, a separate hop; zcode-tui ignores it.
- Inside the engine, bundled ripgrep, bfs and ugrep binaries under `resources/tools/` are dispatched
  with an `ARGV0=` prefix (`ARGV0=bfs`, `ARGV0=rg`, `ARGV0=ugrep`).

## Open questions

- The exact reply shape for `interaction/requestUserInput`.
- How `session/subscribe` and `v4/conversation/subscribe` differ for a single session's deltas.
- How to get live session-list updates without the desktop's host bindings.
- Whether `app-server` needs any of the desktop's environment in restricted environments; it ran
  cleanly from zcode-tui's own launch.

## See also

- [How zcode-tui works](overview.md)
- [How zcode-tui is tested](verification.md)
- [ARCHITECTURE.md](../ARCHITECTURE.md)
- [Documentation index](README.md)
