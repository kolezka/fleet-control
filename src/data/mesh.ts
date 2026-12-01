// Mesh documents as received: the current signed membership and each member's latest signed descriptor.
// Stored signed, so any host can pass them on and every receiver checks them again.
import type { Database } from "bun:sqlite";
import type { Capability, Membership, Signed } from "../domain/mesh.ts";

export class MeshStore {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS mesh_membership (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, doc TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS mesh_capabilities (host TEXT PRIMARY KEY, seq INTEGER NOT NULL, doc TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS mesh_self (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL)`);
  }

  membership(): Signed<Membership> | null {
    const row = this.db.query<{ doc: string }, []>("SELECT doc FROM mesh_membership WHERE id = 1").get();
    return row ? JSON.parse(row.doc) : null;
  }

  // Replaces membership only with a higher version, checked again here so two writers cannot go backwards,
  // and drops descriptors of hosts that left in the same transaction.
  saveMembership(doc: Signed<Membership>): boolean {
    return this.db.transaction(() => {
      const r = this.db.query("INSERT INTO mesh_membership (id, version, doc) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, doc = excluded.doc WHERE excluded.version > mesh_membership.version")
        .run(doc.body.version, JSON.stringify(doc));
      if (r.changes !== 1) return false;
      const names = doc.body.hosts.map((h) => h.name);
      this.db.query(`DELETE FROM mesh_capabilities WHERE host NOT IN (${names.map(() => "?").join(",")})`).run(...names);
      return true;
    }).immediate();
  }

  capabilities(): Signed<Capability>[] {
    return this.db.query<{ doc: string }, []>("SELECT doc FROM mesh_capabilities ORDER BY host").all().map((r) => JSON.parse(r.doc));
  }

  // Keeps the higher seq per host.
  saveCapability(doc: Signed<Capability>): boolean {
    const r = this.db.query("INSERT INTO mesh_capabilities (host, seq, doc) VALUES (?, ?, ?) ON CONFLICT (host) DO UPDATE SET seq = excluded.seq, doc = excluded.doc WHERE excluded.seq > mesh_capabilities.seq")
      .run(doc.body.host, doc.body.seq, JSON.stringify(doc));
    return r.changes === 1;
  }

  // This host's descriptor sequence. It only rises, also across restarts, so peers never see a reused seq.
  nextSelfSeq(): number {
    return this.db.transaction(() => {
      this.db.run("INSERT INTO mesh_self (id, seq) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET seq = seq + 1");
      return this.db.query<{ seq: number }, []>("SELECT seq FROM mesh_self WHERE id = 1").get()!.seq;
    }).immediate();
  }
}
