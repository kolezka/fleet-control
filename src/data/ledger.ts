// Stores hash-chained log entries per host: this host's own chain and verified copies of peers' chains.
// The chain check runs inside the write transaction, so two pulls racing cannot both append at one seq.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJson, type Signed } from "../domain/mesh.ts";
import type { Head, LogEntry } from "../domain/ledger.ts";

export const entryHash = (body: LogEntry) => createHash("sha256").update(canonicalJson(body)).digest("hex");

// Latest entry per host and key for the types the mesh-wide offer view reads, so it never scans whole chains.
const LATEST: Record<string, (d: Record<string, any>) => string | null> = {
  "swarm.run": (d) => (typeof d?.run?.id === "string" ? d.run.id : null),
  "swarm.unit": (d) => (typeof d?.unit?.runId === "string" && typeof d.unit.id === "string" ? `${d.unit.runId}/${d.unit.id}` : null),
  "swarm.bid": (d) => (typeof d?.runId === "string" && typeof d.unitId === "string" && typeof d.agent === "string" ? `${d.runId}/${d.unitId}/${d.agent}` : null),
};
export type LatestRow = { host: string; type: string; key: string; seq: number; data: unknown; at: string };

export class LedgerStore {
  // Public so wiring can check the swarm store shares it: a copied move is applied in the entry's transaction.
  constructor(readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS ledger_entries (host TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (host, seq))`);
    db.run(`CREATE INDEX IF NOT EXISTS ledger_entries_type ON ledger_entries (json_extract(doc, '$.body.type'))`);
    db.run(`CREATE TABLE IF NOT EXISTS ledger_cursors (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS ledger_latest (host TEXT NOT NULL, type TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (host, type, key))`);
    // A database from before this table: index what is already held, once.
    if (this.cursor("latest-indexed") !== 1) {
      this.db.transaction(() => {
        for (const r of this.db.query<{ doc: string }, []>("SELECT doc FROM ledger_entries WHERE json_extract(doc, '$.body.type') IN ('swarm.run', 'swarm.unit', 'swarm.bid') ORDER BY host, seq").all()) this.index(JSON.parse(r.doc));
        this.setCursor("latest-indexed", 1);
      }).immediate();
    }
  }

  private index(doc: Signed<LogEntry>): void {
    const keyOf = LATEST[doc.body.type];
    const key = keyOf?.(doc.body.data as Record<string, unknown>);
    if (!key) return;
    this.db.query("INSERT INTO ledger_latest (host, type, key, seq, doc) VALUES (?, ?, ?, ?, ?) ON CONFLICT (host, type, key) DO UPDATE SET seq = excluded.seq, doc = excluded.doc WHERE excluded.seq > ledger_latest.seq").run(doc.body.host, doc.body.type, key, doc.body.seq, JSON.stringify(doc));
  }

  // The newest entry per host and key of one type (swarm.run, swarm.unit or swarm.bid).
  latest(type: string): LatestRow[] {
    return this.db.query<{ doc: string; key: string }, [string]>("SELECT doc, key FROM ledger_latest WHERE type = ? ORDER BY host, key").all(type).map((r) => {
      const d = JSON.parse(r.doc) as Signed<LogEntry>;
      return { host: d.body.host, type, key: r.key, seq: d.body.seq, data: d.body.data, at: d.body.at };
    });
  }

  // The incarnation a host's log last announced for one of its agents (the event that starts one), or null.
  announcedIncarnation(host: string, agent: string): string | null {
    const r = this.db.query<{ inc: string }, [string, string]>(
      "SELECT json_extract(json_extract(doc, '$.body.data.detail'), '$.incarnation') AS inc FROM ledger_entries WHERE host = ? AND json_extract(doc, '$.body.type') = 'swarm.event' AND json_extract(doc, '$.body.data.kind') = 'incarnation_started' AND json_valid(json_extract(doc, '$.body.data.detail')) AND json_extract(json_extract(doc, '$.body.data.detail'), '$.agent') = ? ORDER BY seq DESC LIMIT 1",
    ).get(host, agent);
    return typeof r?.inc === "string" ? r.inc : null;
  }

  head(host: string): Head | null {
    const r = this.db.query<{ seq: number; hash: string }, [string]>("SELECT seq, hash FROM ledger_entries WHERE host = ? ORDER BY seq DESC LIMIT 1").get(host);
    return r ? { host, seq: r.seq, hash: r.hash } : null;
  }

  heads(): Head[] {
    return this.db.query<{ host: string }, []>("SELECT DISTINCT host FROM ledger_entries ORDER BY host").all().map((h) => this.head(h.host)!);
  }

  held(host: string, seq: number): { hash: string } | null {
    return this.db.query<{ hash: string }, [string, number]>("SELECT hash FROM ledger_entries WHERE host = ? AND seq = ?").get(host, seq);
  }

  // Runs `decide(head, held)` and, when it says "append", stores the entry, all in one transaction.
  // `onAppend` runs in the same transaction, so what an entry causes here (a run marked moved) cannot be lost
  // between storing it and acting on it: a throw rolls the entry back and the next pull brings it again.
  put(doc: Signed<LogEntry>, hash: string, decide: (head: Head | null, held: { hash: string } | null) => "append" | "have", onAppend?: () => void): "append" | "have" {
    return this.db.transaction(() => {
      const verdict = decide(this.head(doc.body.host), this.held(doc.body.host, doc.body.seq));
      if (verdict === "append") {
        this.db.query("INSERT INTO ledger_entries (host, seq, hash, doc) VALUES (?, ?, ?, ?)").run(doc.body.host, doc.body.seq, hash, JSON.stringify(doc));
        this.index(doc);
        onAppend?.();
      }
      return verdict;
    }).immediate();
  }

  // Every held entry of one type, from all hosts, oldest first per host.
  entriesOfType(type: string): Signed<LogEntry>[] {
    return this.db.query<{ doc: string }, [string]>("SELECT doc FROM ledger_entries WHERE json_extract(doc, '$.body.type') = ? ORDER BY host, seq").all(type).map((r) => JSON.parse(r.doc));
  }

  // Own entries of one type after a seq.
  ownOfTypeAfter(host: string, type: string, afterSeq: number): Signed<LogEntry>[] {
    return this.db.query<{ doc: string }, [string, string, number]>("SELECT doc FROM ledger_entries WHERE host = ? AND json_extract(doc, '$.body.type') = ? AND seq > ? ORDER BY seq").all(host, type, afterSeq).map((r) => JSON.parse(r.doc));
  }

  // Builds the next own entry from the current head and stores it, in one transaction.
  // `after` runs in the same transaction (a cursor move), so a crash cannot store one without the other.
  // Called inside another transaction on the same database, it joins it as a savepoint.
  appendOwn(host: string, make: (head: Head | null) => { doc: Signed<LogEntry>; hash: string }, after?: () => void): Signed<LogEntry> {
    const run = this.db.transaction(() => {
      const { doc, hash } = make(this.head(host));
      this.db.query("INSERT INTO ledger_entries (host, seq, hash, doc) VALUES (?, ?, ?, ?)").run(host, doc.body.seq, hash, JSON.stringify(doc));
      this.index(doc);
      after?.();
      return doc;
    });
    return this.db.inTransaction ? run() : run.immediate();
  }

  // Entries after afterSeq, at most `limit` and about `maxBytes` (always at least one), and whether more follow.
  entriesAfter(host: string, afterSeq: number, limit: number, maxBytes = Number.MAX_SAFE_INTEGER): { entries: Signed<LogEntry>[]; more: boolean } {
    const rows = this.db.query<{ doc: string }, [string, number, number]>("SELECT doc FROM ledger_entries WHERE host = ? AND seq > ? ORDER BY seq LIMIT ?").all(host, afterSeq, limit + 1);
    const entries: Signed<LogEntry>[] = [];
    let bytes = 0;
    for (const r of rows.slice(0, limit)) {
      bytes += Buffer.byteLength(r.doc, "utf8");
      if (entries.length && bytes > maxBytes) return { entries, more: true };
      entries.push(JSON.parse(r.doc));
    }
    return { entries, more: rows.length > limit };
  }

  cursor(name: string): number {
    return this.db.query<{ value: number }, [string]>("SELECT value FROM ledger_cursors WHERE name = ?").get(name)?.value ?? 0;
  }

  // Cursor names with a prefix, for work kept for a later round (a copied move that could not be applied).
  cursorsWithPrefix(prefix: string): string[] {
    return this.db.query<{ name: string }, [string]>("SELECT name FROM ledger_cursors WHERE substr(name, 1, length(?1)) = ?1 ORDER BY name").all(prefix).map((r) => r.name);
  }

  deleteCursor(name: string): void {
    this.db.query("DELETE FROM ledger_cursors WHERE name = ?").run(name);
  }

  entry(host: string, seq: number): Signed<LogEntry> | null {
    const r = this.db.query<{ doc: string }, [string, number]>("SELECT doc FROM ledger_entries WHERE host = ? AND seq = ?").get(host, seq);
    return r ? JSON.parse(r.doc) : null;
  }

  setCursor(name: string, value: number): void {
    this.db.query("INSERT INTO ledger_cursors (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(name, value);
  }
}
