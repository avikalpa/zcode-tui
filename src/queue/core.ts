// Queue core — pure policy + state logic for the zcode-tui worker queue.
// Fleet law (2026-10-22): Z.AI first-party subscription routes
// (zai-coding-plan, autoclaw) are NOT consumed Mon-Fri 11:30-15:30 IST
// (docs.z.ai devpack/overview: peak 1x vs off-peak 0.5x). opencode free
// tiers and codex are different funding routes and stay peak-exempt.
// zai-offpeak is the ZCode idle-time privilege: ticket creation costs no
// plan quota and the SERVER schedules the run — exempt from our gate.
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";

export type RouteName =
  | "zai-coding-plan"
  | "zai-offpeak"
  | "opencode-free"
  | "codex"
  | "autoclaw";

export const ROUTE_NAMES: RouteName[] = [
  "zai-coding-plan",
  "zai-offpeak",
  "opencode-free",
  "codex",
  "autoclaw",
];

/** Routes whose consumption burns Z.AI subscription quota at peak rate. */
export const PEAK_GATED_ROUTES: RouteName[] = ["zai-coding-plan", "autoclaw"];

export type TaskStatus =
  | "queued" // eligible as soon as its route is
  | "running" // dispatched, in flight (one per route)
  | "retry_wait" // failed, backing off 30/60/120s + jitter
  | "cooldown_wait" // refused with a server cooldown ("...in X hr Y min")
  | "review_pending" // transport yielded; independent acceptance absent
  | "retained_partial" // interrupted work awaits lifecycle reconciliation
  | "submitted" // remote ticket accepted; remote work outcome unknown
  | "completed" // historical completion claim, never inferred from exit
  | "failed" // terminal (attempt cap or deterministic error)
  | "cancelled" // terminal — cancelled via `queue rm` before dispatch
export const TERMINAL_STATUSES: TaskStatus[] = ["completed", "failed", "cancelled"];
export const PENDING_STATUSES: TaskStatus[] = ["queued", "retry_wait", "cooldown_wait"];

export interface TaskRow {
  id: string;
  route: RouteName;
  title: string;
  prompt: string;
  prompt_file: string;
  prompt_sha256: string;
  workspace: string;
  model: string;
  priority: number;
  status: TaskStatus;
  attempts: number;
  max_attempts: number;
  next_eligible_at: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  last_error: string;
  last_exit: number | null;
  run_log: string;
  result_ref: string;
  expect_file: string;
  dispatch_id?: string; // physical attempt identity; ordinals may be reused
}

// ---------------------------------------------------------------------------
// Peak window (IST, fixed offset — India has no DST)
// ---------------------------------------------------------------------------

export const IST_OFFSET_MIN = 330;
const PEAK_START_MIN = 11 * 60 + 30; // 11:30 IST
const PEAK_END_MIN = 15 * 60 + 30; // 15:30 IST
export const MIN_USEFUL_RUN_MIN = 20; // below this, defer instead of starting
export const PEAK_SHUTDOWN_MARGIN_MIN = 5;

function istParts(now: Date): { weekday: number; minutes: number; istMs: number } {
  const istMs = now.getTime() + IST_OFFSET_MIN * 60_000;
  const d = new Date(istMs);
  return { weekday: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes(), istMs };
}

export function isPeak(route: RouteName, now: Date = new Date()): boolean {
  if (!PEAK_GATED_ROUTES.includes(route)) return false;
  const { weekday, minutes } = istParts(now);
  if (weekday === 0 || weekday === 6) return false;
  return minutes >= PEAK_START_MIN && minutes < PEAK_END_MIN;
}

/** Minutes until the next peak window starts (0 if inside one). */
export function minutesToPeak(now: Date = new Date()): number {
  if (isPeak("zai-coding-plan", now)) return 0;
  const { minutes } = istParts(now);
  let day = minutes >= PEAK_START_MIN ? 1 : 0; // today's start already passed?
  // Advance past weekends (IST calendar days).
  while ([0, 6].includes(new Date(now.getTime() + IST_OFFSET_MIN * 60_000 + day * 86_400_000).getUTCDay())) day++;
  return day * 24 * 60 + PEAK_START_MIN - minutes;
}

export type RmOutcome =
  | { ok: true; id: string; status: TaskStatus }
  | { ok: false; reason: "unknown" | "running" | "terminal"; id: string; status: TaskStatus | null };

/** `queue rm`: cancel a pending (queued/retry_wait/cooldown_wait) task. */
export function rmTask(db: Database, id: string, now = Date.now(), note = "cancelled via queue rm"): RmOutcome {
  const row = db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: TaskStatus } | null;
  if (!row) return { ok: false, reason: "unknown", id, status: null };
  if (row.status === "running") return { ok: false, reason: "running", id, status: row.status };
  if ((TERMINAL_STATUSES as string[]).includes(row.status)) return { ok: false, reason: "terminal", id, status: row.status };
  db.query("UPDATE tasks SET status='cancelled', last_error=?, updated_at=?, finished_at=? WHERE id=?")
    .run(note, now, now, id);
  return { ok: true, id, status: "cancelled" };
}

/** Orchestrator supervision verbs (2026-10-24: dreams that die at API
 *  drops / quota walls get fleet-level care, not silent failure).
 *
 *  reroute — move a non-running task to another plane with quota (the
 *            supervisor picks the plane from its quota calendars).
 *  hold    — park a non-running task until a reset window opens.
 *  revoke  — un-complete a false completion (zero-token error turn riding
 *            rc=0): the row goes back to queued with attempts reset and the
 *            revocation reason on record; the run log stays on disk. */
export type OrchOutcome = { ok: boolean; id: string; status: TaskStatus | null; reason?: string };

export function rerouteTask(db: Database, id: string, toRoute: string, now = Date.now()): OrchOutcome {
  const row = db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: TaskStatus } | null;
  if (!row) return { ok: false, reason: "unknown", id, status: null };
  if (row.status === "running") return { ok: false, reason: "running", id, status: row.status };
  if (["review_pending", "retained_partial", "submitted"].includes(row.status))
    return { ok: false, reason: "unresolved attempt requires reconciliation before redispatch", id, status: row.status };
  // A model ref is plane-specific (autoclaw's zaicoding_glm-5.3 is invalid on
  // zai and vice versa) — a reroute falls back to the TARGET route's default
  // model law instead of carrying the source plane's ref (measured 2026-10-24:
  // a hygiene reroute would have failed on an unsupported model).
  db.query("UPDATE tasks SET route=?, model='', status='queued', next_eligible_at=?, updated_at=?, started_at=NULL, finished_at=NULL, attempts=0 WHERE id=?")
    .run(toRoute, now, now, id);
  return { ok: true, id, status: "queued" };
}

export function holdTask(db: Database, id: string, untilMs: number, now = Date.now()): OrchOutcome {
  const row = db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: TaskStatus } | null;
  if (!row) return { ok: false, reason: "unknown", id, status: null };
  if (row.status === "running") return { ok: false, reason: "running", id, status: row.status };
  if ((TERMINAL_STATUSES as string[]).includes(row.status)) return { ok: false, reason: "terminal", id, status: row.status };
  db.query("UPDATE tasks SET next_eligible_at=MAX(next_eligible_at, ?), updated_at=? WHERE id=?")
    .run(untilMs, now, id);
  return { ok: true, id, status: row.status };
}

export function revokeTask(db: Database, id: string, reason: string, now = Date.now()): OrchOutcome {
  const row = db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: TaskStatus } | null;
  if (!row) return { ok: false, reason: "unknown", id, status: null };
  if (row.status !== "completed") return { ok: false, reason: `not completed (status=${row.status})`, id, status: row.status };
  db.query("UPDATE tasks SET status='queued', attempts=0, finished_at=NULL, started_at=NULL, next_eligible_at=?, updated_at=?, last_error=? WHERE id=?")
    .run(now, now, `revoked: ${reason}`, id);
  return { ok: true, id, status: "queued" };
}

/** Minutes until the current peak window ends (0 if not in peak). */
export function minutesToPeakEnd(now: Date = new Date()): number {
  if (!isPeak("zai-coding-plan", now)) return 0;
  const { minutes } = istParts(now);
  return PEAK_END_MIN - minutes;
}

/**
 * Wall-clock minutes a peak-gated run may still consume (mirrors
 * the fleet peak-window tool max_run_minutes): 0 = do not start now.
 */
export function maxRunMinutes(route: RouteName, now: Date = new Date()): number {
  if (isPeak(route, now)) return 0;
  const avail = minutesToPeak(now) - PEAK_SHUTDOWN_MARGIN_MIN;
  return avail >= MIN_USEFUL_RUN_MIN ? avail : 0;
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

/** Parse a refusal cooldown ("...in 4 hr 38 min" / "in 90 min" / "in 45s") → ms. */
export function parseCooldownMs(text: string): number | null {
  if (!text) return null;
  const hrMin = text.match(/in\s+(\d+)\s*(?:hr|hour)s?[\s,]+(\d+)\s*(?:min|minute)s?/i);
  if (hrMin) return ((Number(hrMin[1]) * 60 + Number(hrMin[2])) * 60) * 1000;
  const hr = text.match(/in\s+(\d+)\s*(?:hr|hour)s?/i);
  if (hr) return Number(hr[1]) * 3_600_000;
  const min = text.match(/in\s+(\d+)\s*(?:min|minute)s?/i);
  if (min) return Number(min[1]) * 60_000;
  const sec = text.match(/in\s+(\d+)\s*(?:sec|second|s)s?\b/i);
  if (sec) return Number(sec[1]) * 1000;
  // Bare "4 hr 38 min" without the "in" anchor (message body variant).
  const bare = text.match(/(\d+)\s*hr[s]?[\s,]+(\d+)\s*min/i);
  if (bare) return ((Number(bare[1]) * 60 + Number(bare[2])) * 60) * 1000;
  // Gateway ISO timer ("next take at 2026-10-23T12:00:00.000Z").
  const iso = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/);
  if (iso) {
    const delta = new Date(iso[1]).getTime() - Date.now();
    if (delta > 0) return delta;
  }
  return null;
}

const REFUSAL_CONTEXT = /limit|quota|tier|rate|again|cooldown|capacity|free tier|usage|throttl/i;
const STRONG_USAGE_LIMIT = /free usage limit|usage limit reached|rate limit|quota (exceeded|reached)/i;
/** Service-side transient refusals (OffPeakCreate ticket service: "Cannot
 *  verify … try again later" — measured 2026-10-23) park longer than the
 *  30/60/120s ladder; minutes-scale retries only burn dispatcher turns. */
export const SERVICE_TRANSIENT_PARK_MS = 2 * 3_600_000;
const SERVICE_TRANSIENT = /cannot verify|try again later|service is unreachable|temporarily unavailable/i;

// AutoClaw managed-plane contention (measured live 2026-10-23): the plan's own
// gate answers 403 + code 810001 "high demand ... try again shortly" and, under
// heavier load, a bare 406 with no body — same signed request, minutes apart.
// Server-side load states, not protocol errors: park briefly, retry.
const MANAGED_BUSY = /high demand|810001|406 status code/i;
const MANAGED_BUSY_PARK_MS = 10 * 60_000;
/** Heuristic park for route-level limits that refuse without a timestamp. */
export const UNTIMED_LIMIT_PARK_MS = 3 * 3_600_000;
const AUTHISH = /auth|credential|api[ _-]?key|permission|forbidden|unauthorized|invalid model|unsupported model/i;

export type FailureKind = "cooldown" | "auth" | "retry" | "terminal-cap";

export interface FailurePlan {
  kind: FailureKind;
  next_eligible_at?: number;
  cooldownMs?: number;
  note: string;
}

/**
 * Classify a failed dispatch from its captured output tail.
 * - cooldown: refusal message with a parseable wait → defer task AND route.
 * - auth: deterministic credential/config errors → terminal, no retry.
 * - retry: transient → 30/60/120s + jitter ladder.
 * - terminal-cap: retry ladder exhausted.
 */
export function classifyFailure(
  tail: string,
  attempts: number,
  maxAttempts: number,
  nowMs: number,
): FailurePlan {
  const cd = parseCooldownMs(tail);
  if (cd !== null && cd > 0 && REFUSAL_CONTEXT.test(tail)) {
    return { kind: "cooldown", cooldownMs: cd, next_eligible_at: nowMs + cd + 60_000, note: "refusal cooldown parsed" };
  }
  if (STRONG_USAGE_LIMIT.test(tail)) {
    // Route-level exhaustion refusing WITHOUT a timestamp (measured:
    // opencode "Free usage limit reached" carries no time). Park the route
    // on a heuristic window instead of burning every queued task to cap.
    return { kind: "cooldown", cooldownMs: UNTIMED_LIMIT_PARK_MS, next_eligible_at: nowMs + UNTIMED_LIMIT_PARK_MS, note: "untimed usage limit — heuristic 3h park" };
  }
  if (MANAGED_BUSY.test(tail)) {
    return { kind: "cooldown", cooldownMs: MANAGED_BUSY_PARK_MS, next_eligible_at: nowMs + MANAGED_BUSY_PARK_MS, note: "managed-plane busy (810001/406) — 10m park" };
  }
  if (SERVICE_TRANSIENT.test(tail)) {
    return { kind: "cooldown", cooldownMs: SERVICE_TRANSIENT_PARK_MS, next_eligible_at: nowMs + SERVICE_TRANSIENT_PARK_MS, note: "service-side transient — heuristic 2h park" };
  }
  if (AUTHISH.test(tail)) {
    return { kind: "auth", note: "deterministic auth/config error — no retry" };
  }
  if (attempts >= maxAttempts) {
    return { kind: "terminal-cap", note: `attempt cap ${maxAttempts} reached` };
  }
  return { kind: "retry", next_eligible_at: nowMs + backoffMs(attempts), note: "backoff" };
}

/** 30/60/120s (by attempt number, 1-indexed) + up to 15s jitter. */
export function backoffMs(attempt: number): number {
  const ladder = [30_000, 60_000, 120_000];
  const base = ladder[Math.min(Math.max(attempt, 1), ladder.length) - 1];
  return base + Math.floor(Math.random() * 15_000);
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// ---------------------------------------------------------------------------
// Route definitions (executors live in the serve command; this is policy)
// ---------------------------------------------------------------------------

/** Env var naming the ssh host whose desktop runtime executes idle tickets
 * (and runs the legacy autoclaw route). No default: the host is configuration,
 * never baked into the source. */
export const REMOTE_HOST_ENV = "ZCODE_TUI_REMOTE_HOST";

/** The configured remote ssh host; throws a clear message when unset. */
export function resolveRemoteHost(env: Record<string, string | undefined> = process.env): string {
  const host = env[REMOTE_HOST_ENV]?.trim();
  if (!host) {
    throw new Error(
      `${REMOTE_HOST_ENV} is not set — this route runs over ssh on the host whose ZCode desktop ` +
      `runtime executes queued tickets; export ${REMOTE_HOST_ENV}=<ssh host name> and retry`,
    );
  }
  return host;
}

export interface RouteDef {
  name: RouteName;
  desc: string;
  peakGated: boolean;
  available: boolean;
  unavailableReason?: string;
  defaultModel?: string;
  /** Idle-ticket creation must land where a polling runtime executes them: the
   * ssh host named by `ZCODE_TUI_REMOTE_HOST` (see `resolveRemoteHost`). */
  remote?: boolean;
  /** Hard dispatch timeout, minutes (route default; serve may override). */
  taskTimeoutMin: number;
  /** run.ts budget-stop exit (4) semantics apply. */
  budgetStopExit?: number;
}

export const ROUTES: Record<RouteName, RouteDef> = {
  "zai-coding-plan": {
    name: "zai-coding-plan",
    desc: "zcode-tui run sessions on the Z.AI Coding Plan (credit-metered)",
    peakGated: true,
    available: true,
    taskTimeoutMin: 60,
    budgetStopExit: 4,
  },
  "zai-offpeak": {
    name: "zai-offpeak",
    desc: "ZCode idle-time tasks via the OffPeakCreate tool (free off-peak privilege; server-scheduled)",
    peakGated: false, // zero plan-quota cost; the server owns the schedule
    available: true,
    remote: true, // the remote host's task index + desktop execute queued tickets
    // Measured fault (audit ztq-a1c071d4): a task dispatched with model=""
    // (e.g. after rerouteTask cleared it) made the child session fall back to
    // its own config default — silently breaking the route model law. The
    // dispatcher resolves the route default instead of hoping the child does.
    defaultModel: JSON.stringify({ modelId: "GLM-5.3-Flash", providerId: "zai-api", options: { reasoningLevel: "max" } }),
    taskTimeoutMin: 15,
  },
  "opencode-free": {
    name: "opencode-free",
    desc: "opencode CLI free tier (peak-exempt) — primary dream volume",
    peakGated: false,
    available: true,
    defaultModel: "opencode/glm-5.3-flash-free",
    taskTimeoutMin: 30,
  },
  codex: {
    name: "codex",
    desc: "codex exec spillover (peak-exempt)",
    peakGated: false,
    available: true,
    taskTimeoutMin: 45,
  },
  autoclaw: {
    name: "autoclaw",
    desc: "AutoClaw credits plane (managed: mined plan + local signing proxy + pi)",
    peakGated: true,
    available: false,
    unavailableReason:
      "no autoclaw-plan.json on this host (run `zcode-tui autoclaw setup` where the official AutoClaw app is authenticated; auth sync replicates it fleet-wide)",
    // Same config-default fault class as zai-offpeak: legacy ssh dispatch
    // passed no --model when task.model was empty. The local path resolves
    // from the plan catalog (resolveManagedModel); this default covers the
    // legacy path and explicit-dispatch checks. Concrete id — zai_auto 406s.
    defaultModel: "zai_glm-5.3-flash",
    taskTimeoutMin: 60,
  },
};

// ---------------------------------------------------------------------------
// SQLite schema (bun:sqlite, WAL — crash-safe; serve reclaims stale runs)
// ---------------------------------------------------------------------------

export const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  route TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  prompt_file TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  workspace TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_eligible_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_exit INTEGER,
  run_log TEXT NOT NULL DEFAULT '',
  result_ref TEXT NOT NULL DEFAULT '',
  expect_file TEXT NOT NULL DEFAULT '',
  dispatch_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tasks_route_status ON tasks(route, status, next_eligible_at);
CREATE TABLE IF NOT EXISTS route_state (
  route TEXT PRIMARY KEY,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  cooldown_reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
