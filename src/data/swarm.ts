// Swarm runs, work units, agent incarnations and their event log (SQLite). The only module that queries these tables.
// Rules live in src/domain/swarm.ts; this store loads, saves and appends events inside one transaction.
import type { Database } from "bun:sqlite";
import { randomBytes, createHash } from "node:crypto";
import { laterMove, NO_RUN, SwarmError, type SwarmRun, type WorkUnit } from "../domain/swarm.ts";

export type SwarmEvent = { seq: number; runId: string; unitId: string | null; kind: string; actor: string; detail: string; at: string };
export type SwarmTx = {
  run(id: string): SwarmRun;
  units(runId: string): WorkUnit[];
  unit(runId: string, id: string): WorkUnit;
  saveRun(run: SwarmRun): void;
  insertRun(run: SwarmRun): void;
  saveUnit(unit: WorkUnit): void;
  insertUnit(unit: WorkUnit): void;
  // Stores a run taken over from another host. A copy held here that was moved away is replaced (the run comes
  // back); its events stay. Any other existing run with the id is refused.
  adoptRows(run: SwarmRun, units: WorkUnit[]): void;
  event(runId: string, unitId: string | null, kind: string, actor: string, detail: string): void;
};

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export class SwarmStore {
  constructor(readonly db: Database, private now: () => Date = () => new Date()) {
    db.run(`CREATE TABLE IF NOT EXISTS swarm_runs (id TEXT PRIMARY KEY, doc TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS swarm_units (run_id TEXT NOT NULL REFERENCES swarm_runs(id), id TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (run_id, id))`);
    db.run(`CREATE TABLE IF NOT EXISTS swarm_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, unit_id TEXT, kind TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL)`);
    // One active incarnation per agent name. A new one fences the old.
    db.run(`CREATE TABLE IF NOT EXISTS swarm_incarnations (id TEXT PRIMARY KEY, agent TEXT NOT NULL, token_hash TEXT NOT NULL, active INTEGER NOT NULL, created_at TEXT NOT NULL)`);
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS swarm_one_active_incarnation ON swarm_incarnations (agent) WHERE active = 1`);
  }

  // Starts a new incarnation for an agent and fences every older one.
  // Swarm events are per run; incarnation starts are logged under the pseudo run id NO_RUN.
  startIncarnation(agent: string, by: string): { incarnation: string; token: string } {
    const id = crypto.randomUUID();
    const token = randomBytes(32).toString("base64url");
    this.db.transaction(() => {
      const fenced = this.db.query<{ id: string }, [string]>("SELECT id FROM swarm_incarnations WHERE agent = ? AND active = 1").all(agent).map((r) => r.id);
      this.db.query("UPDATE swarm_incarnations SET active = 0 WHERE agent = ? AND active = 1").run(agent);
      this.db.query("INSERT INTO swarm_incarnations (id, agent, token_hash, active, created_at) VALUES (?, ?, ?, 1, ?)").run(id, agent, digest(token), this.now().toISOString());
      this.db.query("INSERT INTO swarm_events (run_id, unit_id, kind, actor, detail, at) VALUES (?, NULL, 'incarnation_started', ?, ?, ?)").run(NO_RUN, by, JSON.stringify({ agent, incarnation: id, fenced }), this.now().toISOString());
    }).immediate();
    return { incarnation: id, token };
  }

  // True only for the agent's current incarnation with the matching token.
  activeIncarnation(agent: string, incarnation: string, token: string): boolean {
    const row = this.db.query<{ n: number }, [string, string, string]>("SELECT 1 AS n FROM swarm_incarnations WHERE id = ? AND agent = ? AND token_hash = ? AND active = 1").get(incarnation, agent, digest(token));
    return !!row;
  }

  activeIncarnationId(agent: string): string | null {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM swarm_incarnations WHERE agent = ? AND active = 1").get(agent)?.id ?? null;
  }

  // Ids of runs that are not approved or stopped, with no limit, so the sweep never skips one.
  openRunIds(): string[] {
    return this.db.query<{ id: string }, []>("SELECT id FROM swarm_runs WHERE json_extract(doc, '$.state') NOT IN ('approved', 'stopped') AND json_extract(doc, '$.movedTo') IS NULL ORDER BY id").all().map((r) => r.id);
  }

  // Runs `fn` in one write transaction (BEGIN IMMEDIATE), so a read-check-write cannot interleave with another writer.
  write<T>(fn: (tx: SwarmTx) => T): T {
    const tx: SwarmTx = {
      run: (id) => {
        const row = this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_runs WHERE id = ?").get(id);
        if (!row) throw new SwarmError("not_found", `run ${id} not found`);
        return JSON.parse(row.doc);
      },
      units: (runId) => this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_units WHERE run_id = ? ORDER BY rowid").all(runId).map((r) => JSON.parse(r.doc)),
      unit: (runId, id) => {
        const row = this.db.query<{ doc: string }, [string, string]>("SELECT doc FROM swarm_units WHERE run_id = ? AND id = ?").get(runId, id);
        if (!row) throw new SwarmError("not_found", `unit ${id} not found in run ${runId}`);
        return JSON.parse(row.doc);
      },
      // The stored revision, not the caller's copy, decides the next one, so two saves in one transaction both count.
      saveRun: (run) => {
        const held = this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_runs WHERE id = ?").get(run.id);
        if (!held) throw new Error(`swarm store: run ${run.id} vanished inside a write`);
        const revision = ((JSON.parse(held.doc) as SwarmRun).revision ?? 0) + 1;
        this.db.query("UPDATE swarm_runs SET doc = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ ...run, revision }), this.now().toISOString(), run.id);
      },
      insertRun: (run) => {
        const exists = this.db.query("SELECT 1 FROM swarm_runs WHERE id = ?").get(run.id);
        if (exists) throw new SwarmError("state", `run ${run.id} already exists`);
        this.db.query("INSERT INTO swarm_runs (id, doc, updated_at) VALUES (?, ?, ?)").run(run.id, JSON.stringify(run), this.now().toISOString());
      },
      saveUnit: (unit) => {
        const r = this.db.query("UPDATE swarm_units SET doc = ? WHERE run_id = ? AND id = ?").run(JSON.stringify(unit), unit.runId, unit.id);
        if (r.changes !== 1) throw new Error(`swarm store: unit ${unit.id} vanished inside a write`);
      },
      insertUnit: (unit) => {
        this.db.query("INSERT INTO swarm_units (run_id, id, doc) VALUES (?, ?, ?)").run(unit.runId, unit.id, JSON.stringify(unit));
      },
      adoptRows: (run, units) => {
        const held = this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_runs WHERE id = ?").get(run.id);
        if (held) {
          const old = JSON.parse(held.doc) as SwarmRun;
          if (!old.movedTo) throw new SwarmError("state", `run ${run.id} already exists here`);
          if (!run.move || !laterMove(run.move, old.move)) throw new SwarmError("state", `run ${run.id}: the copy here was moved by a later decision than this one`);
          const revision = Math.max(old.revision ?? 0, run.revision) + 1;
          this.db.query("UPDATE swarm_runs SET doc = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ ...run, revision }), this.now().toISOString(), run.id);
          this.db.query("DELETE FROM swarm_units WHERE run_id = ?").run(run.id);
        } else {
          this.db.query("INSERT INTO swarm_runs (id, doc, updated_at) VALUES (?, ?, ?)").run(run.id, JSON.stringify(run), this.now().toISOString());
        }
        for (const u of units) this.db.query("INSERT INTO swarm_units (run_id, id, doc) VALUES (?, ?, ?)").run(u.runId, u.id, JSON.stringify(u));
      },
      event: (runId, unitId, kind, actor, detail) => {
        this.db.query("INSERT INTO swarm_events (run_id, unit_id, kind, actor, detail, at) VALUES (?, ?, ?, ?, ?, ?)").run(runId, unitId, kind, actor, detail, this.now().toISOString());
      },
    };
    // Inside another transaction on this database (a log entry being stored) it joins it.
    const run = this.db.transaction(() => fn(tx));
    return this.db.inTransaction ? run() : run.immediate();
  }

  run(id: string): SwarmRun | null {
    const row = this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_runs WHERE id = ?").get(id);
    return row ? JSON.parse(row.doc) : null;
  }

  // Newest first, so a long history never hides a new run.
  runs(limit = 100): SwarmRun[] {
    return this.db.query<{ doc: string }, [number]>("SELECT doc FROM swarm_runs ORDER BY json_extract(doc, '$.startedAt') DESC, id LIMIT ?").all(limit).map((r) => JSON.parse(r.doc));
  }

  runCount(): number {
    return this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM swarm_runs").get()!.n;
  }

  // The latest `limit` events of a run, oldest first.
  recentEvents(runId: string, limit: number): SwarmEvent[] {
    return this.db.query<SwarmEvent, [string, number]>("SELECT seq, run_id AS runId, unit_id AS unitId, kind, actor, detail, at FROM swarm_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?").all(runId, limit).reverse();
  }

  units(runId: string): WorkUnit[] {
    return this.db.query<{ doc: string }, [string]>("SELECT doc FROM swarm_units WHERE run_id = ? ORDER BY rowid").all(runId).map((r) => JSON.parse(r.doc));
  }

  eventsAfter(afterSeq: number, limit: number, runId?: string): SwarmEvent[] {
    const sql = `SELECT seq, run_id AS runId, unit_id AS unitId, kind, actor, detail, at FROM swarm_events WHERE seq > ?${runId ? " AND run_id = ?" : ""} ORDER BY seq LIMIT ?`;
    return runId
      ? this.db.query<SwarmEvent, [number, string, number]>(sql).all(afterSeq, runId, limit)
      : this.db.query<SwarmEvent, [number, number]>(sql).all(afterSeq, limit);
  }
}
