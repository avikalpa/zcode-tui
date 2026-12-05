// Queue tests — policy math (peak window IST, cooldown parser, backoff
// ladder) + dispatcher state machine with a fake spawner and fake clock.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCooldownMs, backoffMs, isPeak, minutesToPeak, minutesToPeakEnd, maxRunMinutes,
  classifyFailure, sha256, rerouteTask, ROUTES, resolveRemoteHost, type RouteName,
} from "./core";
import { QueueServer, openDb, buildCommand, queueRuntimeIdentity, type SpawnFn } from "../bin/queue";

// 2026-10-26 is a Monday; IST = UTC+5:30 → 11:30 IST == 06:00 UTC.
const mon = (hUtc: number, mUtc = 0) => new Date(Date.UTC(2026, 9, 26, hUtc, mUtc));
const sat = (hUtc: number, mUtc = 0) => new Date(Date.UTC(2026, 9, 24, hUtc, mUtc)); // Saturday
const fri = (hUtc: number, mUtc = 0) => new Date(Date.UTC(2026, 9, 23, hUtc, mUtc)); // Friday

describe("peak window (IST, Mon-Fri 11:30-15:30)", () => {
  test("boundaries", () => {
    expect(isPeak("zai-coding-plan", mon(5, 59))).toBe(false);  // 11:29 IST
    expect(isPeak("zai-coding-plan", mon(6, 0))).toBe(true);    // 11:30 IST
    expect(isPeak("zai-coding-plan", mon(9, 59))).toBe(true);   // 15:29 IST
    expect(isPeak("zai-coding-plan", mon(10, 0))).toBe(false);  // 15:30 IST
  });
  test("weekends and exempt routes", () => {
    expect(isPeak("zai-coding-plan", sat(7))).toBe(false);
    expect(isPeak("autoclaw", mon(7))).toBe(true);
    expect(isPeak("opencode-free", mon(7))).toBe(false);
    expect(isPeak("zai-offpeak", mon(7))).toBe(false);
    expect(isPeak("codex", mon(7))).toBe(false);
  });
  test("minutesToPeak / minutesToPeakEnd", () => {
    expect(minutesToPeak(mon(3, 30))).toBe(150);  // 09:00 IST → 11:30
    expect(minutesToPeak(mon(7))).toBe(0);        // 12:30 IST, inside peak
    expect(minutesToPeakEnd(mon(7, 30))).toBe(150); // 13:00 IST → 15:30
    // Friday 16:00 IST → Monday 11:30 IST = 67.5h
    expect(minutesToPeak(fri(10, 30))).toBe(67 * 60 + 30);
    // Saturday 09:00 IST → Monday 11:30 IST = 50.5h
    expect(minutesToPeak(sat(3, 30))).toBe(2 * 24 * 60 + 150);
  });
  test("maxRunMinutes mirrors the policy module", () => {
    expect(maxRunMinutes("zai-coding-plan", mon(3, 30))).toBe(145); // 150-5 margin
    expect(maxRunMinutes("zai-coding-plan", mon(5, 40))).toBe(0);   // 10min to peak < floor
    expect(maxRunMinutes("zai-coding-plan", mon(7))).toBe(0);       // in peak
    expect(maxRunMinutes("opencode-free", mon(7))).toBe(0);         // not gated: 0 means n/a
  });
});

describe("parseCooldownMs (refusal messages)", () => {
  test("ZCode free-tier refusal", () => {
    expect(parseCooldownMs("Free tier limit reached. You can create another task in 4 hr 38 min."))
      .toBe((4 * 60 + 38) * 60_000);
  });
  test("variants", () => {
    expect(parseCooldownMs("try again in 2 hours 5 minutes")).toBe(125 * 60_000);
    expect(parseCooldownMs("retry in 90 min")).toBe(90 * 60_000);
    expect(parseCooldownMs("back in 45s")).toBe(45_000);
    expect(parseCooldownMs("wait in 3 hr")).toBe(3 * 3_600_000);
    expect(parseCooldownMs("cooldown 4 hr 38 min applies")).toBe(278 * 60_000);
    expect(parseCooldownMs("nothing to parse here")).toBeNull();
  });
});

describe("backoff ladder 30/60/120s + jitter", () => {
  test("bounds", () => {
    for (let i = 0; i < 50; i++) {
      const b1 = backoffMs(1), b2 = backoffMs(2), b3 = backoffMs(3), b4 = backoffMs(4);
      if (b1 < 30_000 || b1 >= 45_000) throw new Error(`b1 ${b1}`);
      if (b2 < 60_000 || b2 >= 75_000) throw new Error(`b2 ${b2}`);
      if (b3 < 120_000 || b3 >= 135_000) throw new Error(`b3 ${b3}`);
      if (b4 < 120_000 || b4 >= 135_000) throw new Error(`b4 ${b4}`);
    }
  });
});

describe("classifyFailure", () => {
  const t0 = 1_700_000_000_000;
  test("refusal with cooldown", () => {
    const p = classifyFailure("Free tier limit reached. You can create another task in 1 hr 30 min.", 1, 3, t0);
    expect(p.kind).toBe("cooldown");
    expect(p.cooldownMs).toBe(90 * 60_000);
    expect(p.next_eligible_at).toBe(t0 + 90 * 60_000 + 60_000);
  });
  test("quota without parseable time retries", () => {
    expect(classifyFailure("quota exhausted for today", 1, 3, t0).kind).toBe("retry");
  });
  test("strong usage limit without time parks the route (heuristic)", () => {
    const p = classifyFailure("Error: Free usage limit reached. Connect a provider or subscribe to keep going.", 1, 3, t0);
    expect(p.kind).toBe("cooldown");
    expect(p.cooldownMs).toBe(3 * 3_600_000);
  });
  test("service-transient refusal parks the route 2h", () => {
    const p = classifyFailure("idle create: last tool error: {\"error\":{\"message\":\"Cannot verify whether this session already has a pending idle-time task; try again later.\"}}", 1, 3, t0);
    expect(p.kind).toBe("cooldown");
    expect(p.cooldownMs).toBe(2 * 3_600_000);
  });
  test("auth is terminal", () => {
    expect(classifyFailure("Error: invalid api key", 1, 3, t0).kind).toBe("auth");
  });
  test("cap", () => {
    expect(classifyFailure("boom", 3, 3, t0).kind).toBe("terminal-cap");
    expect(classifyFailure("boom", 1, 3, t0).kind).toBe("retry");
  });
});

// ---------------------------------------------------------------------------
// Dispatcher state machine (fake spawner + fake clock)
// ---------------------------------------------------------------------------

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ztq-test-"));
  process.env.ZCODE_TUI_REMOTE_HOST = "desk-host"; // remote routes need a configured ssh host
});

function makeServer(spawnFn: SpawnFn, now: () => number, routes: RouteName[] = ["opencode-free", "codex", "zai-coding-plan", "zai-offpeak"]) {
  const db = openDb(dir);
  const srv = new QueueServer(db, {
    pollMs: 1000, metricsMs: 60_000, stateDir: dir, dryRun: false,
    routes, spawnFn, now, log: () => {},
  });
  return { db, srv };
}

function insertTask(db: ReturnType<typeof openDb>, over: Record<string, unknown> = {}) {
  const now = 1_700_000_000_000;
  db.query(`INSERT INTO tasks (id,route,title,prompt,prompt_file,prompt_sha256,workspace,model,priority,status,
    attempts,max_attempts,next_eligible_at,created_at,updated_at,started_at,finished_at,last_error,last_exit,run_log,result_ref,expect_file)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      String(over.id ?? "ztq-test"), String(over.route ?? "opencode-free"), String(over.title ?? "t"), "do the thing",
      "/tmp/p.md", "x", "/tmp", String(over.model ?? ""), 100, "queued",
      Number(over.attempts ?? 0), Number(over.max_attempts ?? 3), Number(over.next_eligible_at ?? 0),
      now, now, null, null, "", null, "", "", String(over.expect_file ?? ""),
    );
}

const fakeSpawn = (rc: number, out: string): SpawnFn =>
  async () => ({ code: rc, signal: null, stdout: out, stderr: "", timedOut: false });

describe("QueueServer state machine", () => {
  test("zero exit awaits independent review and is never re-dispatched", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, "ok"), () => 1_700_000_000_000);
    insertTask(db);
    await srv.tick();
    const row = db.query(`SELECT status, result_ref, attempts FROM tasks`).get() as { status: string; result_ref: string; attempts: number };
    expect(row.status).toBe("review_pending");
    expect(row.attempts).toBe(1);
    await srv.tick(); // nothing pending — no error, no re-dispatch
    const n = db.query(`SELECT COUNT(*) n FROM tasks WHERE status='review_pending'`).get() as { n: number };
    expect(n.n).toBe(1);
  });

  test("three failures → terminal failed; terminal never retried", async () => {
    const { db, srv } = makeServer(fakeSpawn(1, "error: boom"), () => 1_700_000_000_000);
    insertTask(db);
    for (let i = 0; i < 3; i++) {
      await srv.tick();
      await new Promise((r) => setTimeout(r, 20)); // let the fire-and-forget dispatch land
      db.query(`UPDATE tasks SET next_eligible_at=0 WHERE status='retry_wait'`).run();
    }
    const row = db.query(`SELECT status, attempts FROM tasks`).get() as { status: string; attempts: number };
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(3);
    await srv.tick();
    expect((db.query(`SELECT COUNT(*) n FROM tasks WHERE status='failed'`).get() as { n: number }).n).toBe(1);
  });

  test("refusal cooldown parks the route and does not burn attempts", async () => {
    const { db, srv } = makeServer(fakeSpawn(3, "Free tier limit reached. You can create another task in 1 hr 30 min."), () => 1_700_000_000_000);
    insertTask(db, { route: "zai-offpeak" });
    await srv.tick();
    const row = db.query(`SELECT status, attempts FROM tasks`).get() as { status: string; attempts: number };
    expect(row.status).toBe("cooldown_wait");
    expect(row.attempts).toBe(0); // net zero — the refusal is not the task's fault
    const rs = db.query(`SELECT cooldown_until FROM route_state WHERE route='zai-offpeak'`).get() as { cooldown_until: number };
    expect(rs.cooldown_until).toBeGreaterThan(1_700_000_000_000 + 90 * 60_000);
    await srv.tick(); // still parked
    expect((db.query(`SELECT COUNT(*) n FROM tasks WHERE status='cooldown_wait'`).get() as { n: number }).n).toBe(1);
  });

  test("one in-flight dispatch per route; routes parallelize", async () => {
    let busy = 0, maxBusy = 0;
    const slow: SpawnFn = async () => {
      busy++; maxBusy = Math.max(maxBusy, busy);
      await new Promise((r) => setTimeout(r, 200));
      busy--;
      return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };
    };
    const { db, srv } = makeServer(slow, () => 1_700_000_000_000);
    insertTask(db, { id: "a", route: "opencode-free" });
    insertTask(db, { id: "b", route: "opencode-free" });
    insertTask(db, { id: "c", route: "codex" });
    await srv.tick(); // a and c dispatch concurrently; b waits (same route as a)
    await new Promise((r) => setTimeout(r, 250));
    const st = db.query(`SELECT id,status FROM tasks ORDER BY id`).all() as { id: string; status: string }[];
    const m = Object.fromEntries(st.map((r) => [r.id, r.status]));
    expect(m["a"]).toBe("review_pending");
    expect(m["c"]).toBe("review_pending");
    expect(m["b"]).toBe("queued"); // one in-flight per route held it back
    await srv.tick(); // b's turn
    await new Promise((r) => setTimeout(r, 250));
    expect((db.query(`SELECT status FROM tasks WHERE id='b'`).get() as { status: string }).status).toBe("review_pending");
    expect(maxBusy).toBe(2); // a+c overlapped; b never overlapped a
  });

  test("peak window defers zai-coding-plan but not opencode-free", async () => {
    // Monday 13:00 IST — inside the peak window
    const { db, srv } = makeServer(fakeSpawn(0, "ok"), () => Date.UTC(2026, 9, 26, 7, 30), ["zai-coding-plan", "opencode-free"]);
    insertTask(db, { id: "z", route: "zai-coding-plan" });
    insertTask(db, { id: "o", route: "opencode-free" });
    await srv.tick();
    const m = Object.fromEntries((db.query(`SELECT id,status FROM tasks`).all() as { id: string; status: string }[]).map((r) => [r.id, r.status]));
    expect(m["z"]).toBe("queued");
    expect(m["o"]).toBe("review_pending");
  });

  test("zai-offpeak marker means submitted, not work accepted", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, 'ZT-IDLE-CREATE {"ok":true,"offPeakTaskId":"offpeak-abc","queuePosition":2}'), () => 1_700_000_000_000);
    insertTask(db, { route: "zai-offpeak" });
    await srv.tick();
    const row = db.query(`SELECT status, result_ref FROM tasks`).get() as { status: string; result_ref: string };
    expect(row.status).toBe("submitted");
    expect(row.result_ref).toBe("offpeak-abc");
  });

  test("zai-offpeak rc0 without marker retries (honest success check)", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, "nothing relevant"), () => 1_700_000_000_000);
    insertTask(db, { route: "zai-offpeak" });
    await srv.tick();
    expect((db.query(`SELECT status FROM tasks`).get() as { status: string }).status).toBe("retry_wait");
  });

  test("stale running rows are reclaimed on boot", () => {
    const { db, srv } = makeServer(fakeSpawn(0, "ok"), () => 1_700_000_000_000 + 60 * 60_000);
    insertTask(db, { attempts: 1, status: "running" });
    db.query(`UPDATE tasks SET updated_at=? WHERE id='ztq-test'`).run(1_700_000_000_000);
    srv.reclaimStale();
    expect((db.query(`SELECT status FROM tasks`).get() as { status: string }).status).toBe("queued");
    // at cap → failed
    db.query(`UPDATE tasks SET status='running', attempts=3, updated_at=?`).run(1_700_000_000_000);
    srv.reclaimStale();
    expect((db.query(`SELECT status FROM tasks`).get() as { status: string }).status).toBe("failed");
  });

  test("autoclaw is config-ready but never dispatched", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, "ok"), () => 1_700_000_000_000, ["autoclaw"]);
    insertTask(db, { route: "autoclaw" });
    await srv.tick();
    expect((db.query(`SELECT status FROM tasks`).get() as { status: string }).status).toBe("queued");
  });

  test("rc0 without the expected deliverable is NOT completed (honesty gate)", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, "all done"), () => 1_700_000_000_000);
    insertTask(db, { expect_file: "/tmp/ztq-does-not-exist-9177.md" });
    await srv.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect((db.query(`SELECT status FROM tasks`).get() as { status: string }).status).toBe("retry_wait");
  });
});

describe("buildCommand", () => {
  test("zai-coding-plan carries the peak budget", () => {
    const cmd = buildCommand(
      { route: "zai-coding-plan" } as never,
      { repo: "/repo", stateDir: "/st", promptFile: "/st/p.md", runLog: "/st/r.json", budgetMin: 145 },
    );
    expect(cmd.cmd.join(" ")).toContain("--max-run-min 145");
    expect(cmd.cmd.join(" ")).toContain("run.ts");
  });
  test("zai-offpeak rides ssh to the configured remote host with prompt on stdin", () => {
    const prev = process.env.ZCODE_TUI_REMOTE_HOST;
    process.env.ZCODE_TUI_REMOTE_HOST = "desk-host";
    try {
    const built = buildCommand(
      { route: "zai-offpeak", title: "hello", workspace: "/tmp", model: "", prompt: "do the thing" } as never,
      { repo: "/repo", stateDir: "/st", promptFile: "/st/p.md", runLog: "/st/r.json", budgetMin: 0 },
    );
    expect(built.cmd[0]).toBe("ssh");
    expect(built.cmd).toContain("desk-host"); // host after the keepalive options
    expect(built.cmd.join(" ")).toContain("ServerAliveInterval=15");
    expect(built.cmd.join(" ")).toContain("idle.ts create");
    expect(built.stdin).toBe("do the thing");
    } finally {
      if (prev === undefined) delete process.env.ZCODE_TUI_REMOTE_HOST; else process.env.ZCODE_TUI_REMOTE_HOST = prev;
    }
  });
  test("remote routes fail with a clear message when no remote host is configured", () => {
    expect(() => resolveRemoteHost({})).toThrow(/ZCODE_TUI_REMOTE_HOST is not set/);
    expect(resolveRemoteHost({ ZCODE_TUI_REMOTE_HOST: " desk-host " })).toBe("desk-host");
  });
  test("opencode-free default model", () => {
    const built = buildCommand(
      { route: "opencode-free", model: "", workspace: "/tmp" } as never,
      { repo: "/repo", stateDir: "/st", promptFile: "/p", runLog: "/r", budgetMin: 0 },
    );
    expect(built.cmd.join(" ")).toContain("opencode/glm-5.3-flash-free");
  });
  test("route table honesty", () => {
    expect(ROUTES.autoclaw.available).toBe(false);
    expect(ROUTES["zai-coding-plan"].peakGated).toBe(true);
    expect(ROUTES["zai-offpeak"].peakGated).toBe(false);
  });
});

afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } });

// ---------------------------------------------------------------------------
// BUG-001: stall handling + GLM-5.3 routing law (2026-10-24)
// ---------------------------------------------------------------------------

import { buildModelRef, fallbackOnQuotaRefusal, DEFAULT_PROVIDER } from "../bin/run";
import { glm53FullVerdict, type PlanRow } from "../bin/plans";

describe("BUG-001 stalled dispatch is requeued, never billed as failed", () => {
  test("timed-out spawn (SIGKILL backstop) requeues below the attempt cap", async () => {
    const { db, srv } = makeServer(async () => ({ code: null, signal: "SIGKILL", stdout: "", stderr: "", timedOut: true }), () => 1_700_000_000_000);
    insertTask(db, { id: "ztq-stall1", route: "zai-coding-plan", attempts: 0, max_attempts: 3 });
    await srv.tick();
    const row = db.query(`SELECT status, last_error FROM tasks`).get() as { status: string; last_error: string };
    expect(row.status).toBe("retry_wait");
    expect(row.last_error).toContain("stalled");
  });

  test("stall at the attempt cap is an honest terminal failure", async () => {
    const { db, srv } = makeServer(async () => ({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: true }), () => 1_700_000_000_000);
    insertTask(db, { id: "ztq-stall2", route: "zai-coding-plan", attempts: 2, max_attempts: 3 });
    await srv.tick();
    const row = db.query(`SELECT status, last_error FROM tasks`).get() as { status: string; last_error: string };
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("stalled");
  });

  test("clean SIGTERM without timeout (shutdown kill) also requeues", async () => {
    const { db, srv } = makeServer(async () => ({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false }), () => 1_700_000_000_000);
    insertTask(db, { id: "ztq-stall3", route: "zai-coding-plan", attempts: 0, max_attempts: 3 });
    await srv.tick();
    const row = db.query(`SELECT status FROM tasks`).get() as { status: string };
    expect(row.status).toBe("retry_wait");
  });
});

describe("GLM-5.3 routing law (2026-10-24)", () => {
  test("model ref builder injects max reasoning and the resolved provider", () => {
    expect(buildModelRef("", "zai")).toEqual({ modelId: "", providerId: "zai", options: { reasoningLevel: "max" } });
    const ref = buildModelRef('{"modelId":"GLM-5.3","providerId":"zai-api"}', "x");
    expect(ref.options?.reasoningLevel).toBe("max");
    expect(DEFAULT_PROVIDER).toBe("zai-api");
  });

  test("unverified full-model quota refusal never authorizes another funding route", () => {
    const ref = buildModelRef('{"modelId":"GLM-5.3","providerId":"zai-api"}', "x");
    expect(fallbackOnQuotaRefusal(ref, "quota_exceeded for glm-5.3")).toBeNull();
    expect(fallbackOnQuotaRefusal(ref, "network dropped")).toBeNull();
    const flash = buildModelRef('{"modelId":"GLM-5.3-Flash","providerId":"zai-api"}', "x");
    expect(fallbackOnQuotaRefusal(flash, "quota exceeded")).toBeNull(); // flash has no fallback
  });

  test("regular coding-plan dreams default to Flash max (full is start-plan-only)", () => {
    const { buildCommand } = require("../bin/queue") as typeof import("../bin/queue");
    const cmd = buildCommand({
      id: "ztq-m", route: "zai-coding-plan", title: "t", prompt: "p", prompt_file: "/tmp/p", prompt_sha256: "x",
      workspace: "/tmp", model: "", priority: 100, status: "queued", attempts: 0, max_attempts: 3,
      next_eligible_at: 0, created_at: 0, updated_at: 0, started_at: null, finished_at: null,
      last_error: "", last_exit: null, run_log: "", result_ref: "", expect_file: "",
    } as never, { repo: "/repo", stateDir: "/s", promptFile: "/tmp/p", runLog: "/tmp/o", budgetMin: 0 });
    const i = cmd.cmd.indexOf("--model");
    const ref = JSON.parse(cmd.cmd[i + 1]) as { modelId: string; options: { reasoningLevel: string } };
    expect(ref.modelId).toBe("GLM-5.3-Flash");
    expect(ref.options.reasoningLevel).toBe("max");
  });

  test("glm53FullVerdict: active start-plan grant allows, expired/coding-plan does not", () => {
    const now = 1800_000_000;
    const active: PlanRow[] = [{
      plan_id: "zcode-v3-start-plan-1024", name: "ZCode 1024 Dev Day", status: "active",
      starts_at: now - 1000, ends_at: now + 100_000, priority: 101,
      entitlements: [{ show_name: "GLM-5.3", capabilities: ["model:glm-5.3"], grant_units: 2e8, period: "one_time", effective_at: now - 1000, priority: 100 }],
    }];
    expect(glm53FullVerdict(active, now).allowed).toBe(true);
    expect(glm53FullVerdict([{ ...active[0], ends_at: now - 10 }], now).allowed).toBe(false);
    const codingOnly: PlanRow[] = [{ ...active[0], plan_id: "zcode-v3-individual", name: "Coding Plan" }];
    expect(glm53FullVerdict(codingOnly, now).allowed).toBe(false);
  });
});

describe("cut-midtool exit protocol (BUG: exit-4 conflation)", () => {
  test("exit 5 defers 45min without consuming an attempt, distinct from budget", async () => {
    const { db, srv } = makeServer(async () => ({ code: 5, signal: null, stdout: "zt-run: cut while tool call in flight", stderr: "", timedOut: false }), () => 1_700_000_000_000);
    insertTask(db, { id: "ztq-cut5", route: "zai-coding-plan", attempts: 0, max_attempts: 3 });
    await srv.tick();
    const row = db.query(`SELECT status, attempts, last_error, next_eligible_at FROM tasks`).get() as any;
    expect(row.status).toBe("retry_wait");
    expect(row.attempts).toBe(0); // dispatch=1 then -1: the cut never consumed the attempt
    expect(String(row.last_error)).toContain("cut-midtool");
    expect(row.next_eligible_at).toBeGreaterThanOrEqual(1_700_000_000_000 + 44 * 60_000);
  });
});

// ---------------------------------------------------------------------------
// Off-peak grant phases (sol Q4, measured 2026-10-28): the status wire
// carries ready_deadline ≈ create+5.5min and active_deadline ≈ +3h, and
// admission past the ready window answers 3104 while status still says
// active. These tests pin the phase decisions and the wire passthrough.
// ---------------------------------------------------------------------------

import { admissionPhase, urgentReadyFirst, ticketStatus, type PolledTicket } from "./offpeak-gateway";

describe("off-peak admission phases (sol Q4)", () => {
  // T-038's measured values (created 2026-10-27T18:35:31Z).
  const t0 = 1_793_126_131_824;
  const rd = t0 + 356_258;            // ready_deadline = create + 5m56s
  const ad = rd + 10_599_678;         // active_deadline ≈ +2h57m more

  test("ready inside the window admits; the deadline itself is the hard cutoff (no positive grace)", () => {
    expect(admissionPhase({ state: "ready", readyDeadline: rd }, t0 + 60_000)).toBe("admit");
    expect(admissionPhase({ state: "ready", readyDeadline: rd }, rd - 1000)).toBe("admit");
    expect(admissionPhase({ state: "ready", readyDeadline: rd }, rd)).toBe("admit");
    // T-038 is the only measured post-deadline datum: admission there was
    // 3104. Nothing measured says admission succeeds after the deadline.
    expect(admissionPhase({ state: "ready", readyDeadline: rd }, rd + 1000)).toBe("window-missed");
  });

  test("expired is terminal; settled is its own honest phase (the ticket RAN); queued is poll-only", () => {
    expect(admissionPhase({ state: "expired", readyDeadline: rd }, rd + 1000)).toBe("expired");
    expect(admissionPhase({ state: "completed" }, t0)).toBe("settled");
    expect(admissionPhase({ state: "settled" }, t0)).toBe("settled");
    expect(admissionPhase({ state: "queued" }, t0)).toBe("poll-only");
  });

  test("status/active_deadline never override an expired window (T-038: active for ~3h, admission 3104'd)", () => {
    // T-038's exact shape: activation with a future active_deadline past the
    // ready window is the lie admission disproved — never admit.
    expect(admissionPhase({ state: "active", readyDeadline: rd, activeDeadline: ad }, rd + 300_000)).toBe("window-missed");
    expect(admissionPhase({ state: "active", readyDeadline: rd, activeDeadline: ad }, ad + 1)).toBe("window-missed");
    expect(admissionPhase({ state: "active", readyDeadline: rd }, rd + 1000)).toBe("window-missed");
    // in-window active still admits
    expect(admissionPhase({ state: "active", readyDeadline: rd, activeDeadline: ad }, rd - 1000)).toBe("admit");
  });

  test("deadline-less responses fall back to state-only semantics, except a known-expired activation", () => {
    expect(admissionPhase({ state: "ready" }, t0)).toBe("admit");
    expect(admissionPhase({ state: "active" }, t0)).toBe("admit");
    // partially-deadline'd: an active_deadline already past is known death
    // even with the ready_deadline missing
    expect(admissionPhase({ state: "active", activeDeadline: t0 - 1 }, t0)).toBe("window-missed");
    expect(admissionPhase({ state: "active", activeDeadline: t0 + 60_000 }, t0)).toBe("admit");
  });

  test("urgentReadyFirst: closest deadline first, deadline-less last, stable", () => {
    const a = { ticketId: "a", state: "ready", readyDeadline: 300 } as PolledTicket;
    const b = { ticketId: "b", state: "ready", readyDeadline: 100 } as PolledTicket;
    const c = { ticketId: "c", state: "ready" } as PolledTicket;
    const d = { ticketId: "d", state: "ready", readyDeadline: 200 } as PolledTicket;
    expect([a, b, c, d].sort(urgentReadyFirst).map((t) => t.ticketId)).toEqual(["b", "d", "a", "c"]);
  });

  test("status wire passthrough: enveloped payload with deadlines parses", async () => {
    const body = {
      code: 0, msg: "success",
      data: { next_poll_after: 90, tickets: [{ ticket_id: "1", task_id: "t", state: "ready", position: 9, queued_at: t0, ready_deadline: rd, active_deadline: ad }] },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    try {
      const res = await ticketStatus(["1"]);
      expect(res.error).toBeUndefined();
      expect(res.nextPollAfter).toBe(90);
      expect(res.tickets[0].state).toBe("ready");
      expect(res.tickets[0].ready_deadline).toBe(rd);
      expect(res.tickets[0].active_deadline).toBe(ad);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});


describe("independent completion remains separate from transport", () => {
  test("an old artifact plus rc0 cannot establish current work acceptance", async () => {
    const artifact = join(dir, "RESULT.json");
    writeFileSync(artifact, JSON.stringify({ status: "COMPLETE", verdict: "PASS" }));
    let calls = 0;
    const { db, srv } = makeServer(async () => { calls++; return { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false }; }, () => 1_700_000_000_000);
    insertTask(db, { expect_file: artifact });
    await srv.tick();
    let row = db.query("SELECT * FROM tasks").get() as any;
    expect(row.status).toBe("review_pending");
    expect(row.finished_at).toBeNull();
    expect(row.last_error).toContain("independent current-subject acceptance");
    await srv.tick();
    expect(calls).toBe(1);
    insertTask(db, { id: "next-worker" });
    await srv.tick();
    expect(calls).toBe(2); // retained review debt does not occupy a worker slot
    expect(rerouteTask(db, "ztq-test", "codex").ok).toBe(false);
    expect((db.query("SELECT status FROM tasks WHERE id='ztq-test'").get() as any).status).toBe("review_pending");
  });

  test("remote submission does not require the future remote output to exist", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, 'ZT-IDLE-CREATE {"ok":true,"offPeakTaskId":"invented-ticket"}'), () => 1_700_000_000_000);
    insertTask(db, { route: "zai-offpeak", expect_file: join(dir, "future-output.json") });
    await srv.tick();
    const row = db.query("SELECT * FROM tasks").get() as any;
    expect(row.status).toBe("submitted");
    expect(row.result_ref).toBe("invented-ticket");
    expect(row.finished_at).toBeNull();
    expect(rerouteTask(db, row.id, "codex").ok).toBe(false);
    await srv.tick();
    expect((db.query("SELECT attempts FROM tasks").get() as any).attempts).toBe(1);
  });

  for (const recovery of ["boot", "sweep"] as const) {
    for (const outcome of ["settled", "budget", "cut-midtool"] as const) {
      test(`${recovery} retains orphan ${outcome} without claiming completion`, () => {
        const now = 1_700_000_000_000;
        const { db, srv } = makeServer(fakeSpawn(0, "unused"), () => now);
        insertTask(db);
        db.query("UPDATE tasks SET status='running', updated_at=?, run_log='retained-log', result_ref='retained-result'").run(now - 3_600_000);
        mkdirSync(join(dir, "runs"), { recursive: true });
        writeFileSync(join(dir, "runs/ztq-test-attempt.json.log"), JSON.stringify({ outcome }, null, 2));
        if (recovery === "boot") srv.reclaimStale(); else srv.sweep();
        const row = db.query("SELECT * FROM tasks").get() as any;
        expect(row.status).toBe(outcome === "settled" ? "review_pending" : "retained_partial");
        expect(row.finished_at).toBeNull();
        expect(row.run_log).toBe("retained-log");
        expect(row.result_ref).toBe("retained-result");
        expect(row.last_error).toContain("independent acceptance absent");
        expect(rerouteTask(db, row.id, "codex").ok).toBe(false);
      });
    }
  }

  test("a concurrent owner cancellation is not overwritten by process exit", async () => {
    let database: ReturnType<typeof openDb>;
    const { db, srv } = makeServer(async () => {
      database.query("UPDATE tasks SET status='cancelled'").run();
      return { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false };
    }, () => 1_700_000_000_000);
    database = db;
    insertTask(db);
    await srv.tick();
    expect((db.query("SELECT status FROM tasks").get() as any).status).toBe("cancelled");
  });
});


describe("queue owner and physical dispatch fences", () => {
  const failures = [
    { label: "retry", code: 1, signal: null, timedOut: false, text: "temporary transport problem" },
    { label: "cut", code: 5, signal: null, timedOut: false, text: "cut mid tool" },
    { label: "budget", code: 4, signal: null, timedOut: false, text: "budget" },
    { label: "signal", code: null, signal: "SIGTERM", timedOut: false, text: "shutdown" },
    { label: "cooldown", code: 1, signal: null, timedOut: false, text: "rate limit try again in 3 hr" },
    { label: "zero", code: 0, signal: null, timedOut: false, text: "ok" },
  ];
  for (const failure of failures) {
    for (const replaced of [false, true]) {
      test(`${failure.label} preserves ${replaced ? "another physical attempt" : "owner cancellation"}`, async () => {
        const now = 1_700_000_000_000;
        let database: ReturnType<typeof openDb>;
        const { db, srv } = makeServer(async () => {
          database.query("UPDATE tasks SET status=?, dispatch_id=?, finished_at=?, last_error='owner state', result_ref='preserved-result'")
            .run(replaced ? "running" : "cancelled", "replacement-attempt", replaced ? null : now);
          return { code: failure.code, signal: failure.signal, timedOut: failure.timedOut, stdout: failure.text, stderr: "" };
        }, () => now);
        database = db;
        insertTask(db, { route: "zai-coding-plan" });
        await srv.tick();
        const row = db.query("SELECT * FROM tasks").get() as any;
        expect(row.status).toBe(replaced ? "running" : "cancelled");
        expect(row.dispatch_id).toBe("replacement-attempt");
        expect(row.finished_at).toBe(replaced ? null : now);
        expect(row.last_error).toBe("owner state");
        expect(row.result_ref).toBe("preserved-result");
        expect((db.query("SELECT COUNT(*) n FROM route_state").get() as any).n).toBe(0);
      });
    }
  }

  for (const recovery of ["boot", "sweep"] as const) {
    test(`${recovery} fallback cannot resurrect a cancellation`, () => {
      const now = 1_700_000_000_000;
      const { db, srv } = makeServer(fakeSpawn(0, "unused"), () => now);
      insertTask(db);
      db.query("UPDATE tasks SET status='running', updated_at=?").run(now - 3_600_000);
      (srv as any).adoptOrphanOutcome = () => {
        db.query("UPDATE tasks SET status='cancelled', finished_at=?, last_error='owner stop'").run(now);
        return null;
      };
      if (recovery === "boot") srv.reclaimStale(); else srv.sweep();
      const row = db.query("SELECT * FROM tasks").get() as any;
      expect(row.status).toBe("cancelled");
      expect(row.finished_at).toBe(now);
      expect(row.last_error).toBe("owner stop");
    });
  }

  test("reused ordinal gets a fresh identity and separate retained artifacts", async () => {
    const paths: string[] = [];
    const { db, srv } = makeServer(async (_cmd, opts) => {
      paths.push(opts.logFile);
      return { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false };
    }, () => 1_700_000_000_000);
    insertTask(db);
    await srv.tick();
    const first = db.query("SELECT dispatch_id FROM tasks").get() as any;
    await new Promise((resolve) => setTimeout(resolve, 0));
    db.query("UPDATE tasks SET status='queued', attempts=0").run();
    await srv.tick();
    const second = db.query("SELECT dispatch_id FROM tasks").get() as any;
    expect(first.dispatch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.dispatch_id).not.toBe(first.dispatch_id);
    expect(paths.length).toBe(2);
    expect(paths[0]).not.toBe(paths[1]);
  });
});


describe("queue startup source identity", () => {
  test("a fresh serve records its actual module digest and unique launch", async () => {
    const { db, srv } = makeServer(fakeSpawn(0, "unused"), () => 1_700_000_000_000);
    srv.stop(); // exercise real startup without dispatching any provider work
    await srv.serve();
    const one = JSON.parse((db.query("SELECT v FROM meta WHERE k='serve_identity'").get() as any).v);
    expect(one.pid).toBe(process.pid);
    expect(one.launch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(one.source_sha256).toBe(sha256(readFileSync(new URL("../bin/queue.ts", import.meta.url), "utf8")));
    await srv.serve();
    const two = JSON.parse((db.query("SELECT v FROM meta WHERE k='serve_identity'").get() as any).v);
    expect(two.launch_id).not.toBe(one.launch_id);
    expect(two.source_sha256).toBe(one.source_sha256);
  });
});


test("queue source identity refuses stale owners, PID reuse and malformed receipts", () => {
  const row = { schema_version: 1, pid: 17, start_token: "100", launch_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", source_sha256: "b".repeat(64) };
  expect(queueRuntimeIdentity(JSON.stringify(row), 17, true, () => "100")?.source_sha256).toBe(row.source_sha256);
  expect(queueRuntimeIdentity(JSON.stringify(row), 18, true, () => "100")).toBeNull();
  expect(queueRuntimeIdentity(JSON.stringify(row), 17, true, () => "101")).toBeNull();
  expect(queueRuntimeIdentity(JSON.stringify(row), 17, false, () => "100")).toBeNull();
  expect(queueRuntimeIdentity(JSON.stringify(row), 17, true, () => null)).toBeNull();
  for (const value of [null, [], { ...row, schema_version: 99 }, { ...row, source_sha256: [row.source_sha256] }, { ...row, launch_id: "untrusted body" }])
    expect(queueRuntimeIdentity(JSON.stringify(value), 17, true, () => "100")).toBeNull();
});
