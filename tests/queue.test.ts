// queue rm — task cancellation semantics (fleet ledger hygiene).
import { describe, test, expect } from "bun:test";
import { matchAvailableModel } from "../src/bin/run";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdEnqueue } from "../src/bin/queue";
import { SCHEMA_SQL, rmTask, type TaskRow } from "../src/queue/core";
import { buildCommand } from "../src/bin/queue";

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA_SQL);
  return db;
}

let seq = 0;
function insertTask(db: Database, status: TaskRow["status"], id?: string): string {
  const now = Date.now();
  const tid = id ?? `ztq-test-${++seq}`;
  db.query(`INSERT INTO tasks (id,route,title,prompt,prompt_file,prompt_sha256,workspace,model,priority,status,
    attempts,max_attempts,next_eligible_at,created_at,updated_at,started_at,finished_at,last_error,last_exit,run_log,result_ref,expect_file)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(tid, "codex", "t", "p", "/f", "sha", "/w", "", 100, status, 0, 3,
      now, now, now, status === "running" ? now : null, (status === "completed" || status === "failed") ? now : null,
      "", null, "", "", "");
  return tid;
}

describe("queue rm", () => {
  test("cancels a queued task", () => {
    const db = freshDb();
    const id = insertTask(db, "queued");
    const r = rmTask(db, id);
    expect(r.ok).toBe(true);
    const row = db.query("SELECT status, last_error, finished_at FROM tasks WHERE id=?").get(id) as Record<string, unknown>;
    expect(row.status).toBe("cancelled");
    expect(row.last_error).toBe("cancelled via queue rm");
    expect(row.finished_at).toBeGreaterThan(0);
  });

  test("cancels retry_wait and cooldown_wait tasks", () => {
    const db = freshDb();
    for (const st of ["retry_wait", "cooldown_wait"] as const) {
      const id = insertTask(db, st);
      expect(rmTask(db, id).ok).toBe(true);
      expect((db.query("SELECT status FROM tasks WHERE id=?").get(id) as { status: string }).status).toBe("cancelled");
    }
  });

  test("refuses a running task", () => {
    const db = freshDb();
    const id = insertTask(db, "running");
    const r = rmTask(db, id);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("running");
    expect((db.query("SELECT status FROM tasks WHERE id=?").get(id) as { status: string }).status).toBe("running");
  });

  test("refuses completed, failed and already-cancelled tasks", () => {
    const db = freshDb();
    for (const st of ["completed", "failed", "cancelled"] as const) {
      const id = insertTask(db, st);
      const r = rmTask(db, id);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("terminal");
    }
  });

  test("unknown id reports unknown (CLI exits 2)", () => {
    const db = freshDb();
    const r = rmTask(db, "ztq-nope");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unknown");
  });
});

describe("queue enqueue --eligible-at (dispatch-hardening)", () => {
  test("future eligibility is stored and reported", () => {
    const db = freshDb();
    const pf = join(tmpdir(), `ztq-elig-${Date.now()}.md`);
    writeFileSync(pf, "eligible-at probe body\n");
    const at = Date.now() + 3_600_000;
    cmdEnqueue(db, { route: "codex", "prompt-file": pf, workspace: "/w", title: "elig test", "eligible-at": String(at) });
    const row = db.query("SELECT next_eligible_at, status FROM tasks WHERE title='elig test'").get() as Record<string, unknown>;
    expect(row.status).toBe("queued");
    expect(Number(row.next_eligible_at)).toBe(at);
    rmSync(pf);
  });
  test("ISO-8601 strings parse", () => {
    const db = freshDb();
    const pf = join(tmpdir(), `ztq-elig-iso-${Date.now()}.md`);
    writeFileSync(pf, "iso body\n");
    cmdEnqueue(db, { route: "codex", "prompt-file": pf, workspace: "/w", title: "elig iso", "eligible-at": "2030-01-01T00:00:00Z" });
    const row = db.query("SELECT next_eligible_at FROM tasks WHERE title='elig iso'").get() as Record<string, unknown>;
    expect(Number(row.next_eligible_at)).toBe(Date.parse("2030-01-01T00:00:00Z"));
    rmSync(pf);
  });
});

describe("queue CLI surface (dispatch-hardening)", () => {
  test("enqueue --eligible-at parses end-to-end through the real CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "ztq-cli-"));
    const pf = join(dir, "brief.md");
    writeFileSync(pf, "cli surface body\n");
    const at = Date.now() + 7_200_000;
    const p = // process.execPath: a headless host's non-interactive PATH lacks a bare "bun"
    Bun.spawnSync([process.execPath, "run", "src/bin/queue.ts", "enqueue",
      "--route", "codex", "--prompt-file", pf, "--workspace", dir,
      "--title", "cli-elig", "--eligible-at", String(at),
      "--state-dir", join(dir, "state")], { cwd: import.meta.dir + "/.." });
    expect(p.exitCode).toBe(0);
    const out = new TextDecoder().decode(p.stdout);
    expect(out).toContain("eligible_at=");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("buildCommand G4 — local spawn argv quoting", () => {
  test("managed autoclaw spawn passes raw workspace/model (no literal quotes)", () => {
    const db = freshDb();
    const id = insertTask(db, "queued");
    const row = db.query("SELECT * FROM tasks WHERE id=?").get(id) as unknown as TaskRow;
    row.route = "autoclaw";
    row.model = "m-1";
    const { cmd } = buildCommand(row, { repo: "/repo", stateDir: "/s", promptFile: "/p", runLog: "/l", budgetMin: 0 });
    const wi = cmd.indexOf("--workspace");
    if (wi >= 0) { // managed local branch (ssh fallback quotes for the remote shell instead)
      expect(cmd[wi + 1]).toBe(row.workspace);
      expect(cmd[wi + 1]).not.toContain('"');
      const mi = cmd.indexOf("--model");
      expect(cmd[mi + 1]).toBe("m-1");
    }
  });
});

describe("model-ref negotiation across runtime versions", () => {
  test("matchAvailableModel resolves from the registry's own listing", () => {
    const devErr = 'Unsupported model: zai-api/GLM-5.3-Flash. Available models: main, zai/GLM-5.3-Flash, lite, zai/glm-4.7, , zai/glm-5.3-flash, , zai/glm-5.3, , zai/GLM-5.3.';
    const r = matchAvailableModel(devErr, "GLM-5.3-Flash");
    expect(r?.providerId).toBe("zai");
    expect(r?.modelId).toBe("GLM-5.3-Flash");
    expect(r?.options?.reasoningLevel).toBe("max");
    const full = matchAvailableModel(devErr, "GLM-5.3");
    expect(full?.modelId).toBe("GLM-5.3");
    expect(matchAvailableModel("no listing here", "GLM-5.3")).toBeNull();
    expect(matchAvailableModel("Available models: main, lite", "GLM-5.3")).toBeNull();
  });
});

// supervisor verbs (2026-10-24): fleet-level care for quota deaths
import { rerouteTask, holdTask, revokeTask } from "../src/queue/core";

describe("queue supervision verbs", () => {
  test("reroute moves a failed task to a live plane with attempts reset", () => {
    const db = freshDb();
    const id = insertTask(db, "failed");
    const r = rerouteTask(db, id, "codex");
    expect(r.ok).toBe(true);
    const row = db.query("SELECT route, status, attempts, model, started_at, finished_at FROM tasks WHERE id=?").get(id) as Record<string, unknown>;
    expect(row.route).toBe("codex");
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(row.model).toBe(""); // plane-specific refs never cross routes
    expect(row.started_at).toBeNull();
  });

  test("reroute refuses a running task", () => {
    const db = freshDb();
    const id = insertTask(db, "running");
    expect(rerouteTask(db, id, "codex").ok).toBe(false);
  });

  test("hold parks a queued task past a reset window", () => {
    const db = freshDb();
    const id = insertTask(db, "queued");
    const until = Date.now() + 3_600_000;
    expect(holdTask(db, id, until).ok).toBe(true);
    const row = db.query("SELECT next_eligible_at FROM tasks WHERE id=?").get(id) as { next_eligible_at: number };
    expect(row.next_eligible_at).toBeGreaterThanOrEqual(until - 1000);
  });

  test("revoke un-completes a false completion and records the reason", () => {
    const db = freshDb();
    const id = insertTask(db, "completed");
    const r = revokeTask(db, id, "zero-token error turn");
    expect(r.ok).toBe(true);
    const row = db.query("SELECT status, attempts, last_error FROM tasks WHERE id=?").get(id) as Record<string, unknown>;
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(String(row.last_error)).toContain("revoked: zero-token error turn");
  });

  test("revoke refuses non-completed rows (rm owns cancellation)", () => {
    const db = freshDb();
    const id = insertTask(db, "queued");
    expect(revokeTask(db, id, "nope").ok).toBe(false);
  });
});
