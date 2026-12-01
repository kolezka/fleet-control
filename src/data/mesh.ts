// Mesh documents exactly as received and signed: the current membership and each member's latest descriptor.
// The original bytes' meaning is kept (no rewriting), so any host can pass them on and every receiver checks them again.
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

  // Writes `doc` if `replaces(current)` still holds inside the transaction, then keeps only the descriptors
  // `keep` allows under the new membership. The caller decides; the transaction makes the decision stick.
  saveMembership(doc: Signed<Membership>, replaces: (current: Signed<Membership> | null) => boolean, keep: (held: Signed<Capability>[]) => Signed<Capability>[]): boolean {
    return this.db.transaction(() => {
      if (!replaces(this.membership())) return false;
      this.db.query("INSERT INTO mesh_membership (id, version, doc) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, doc = excluded.doc")
        .run(doc.body.version, JSON.stringify(doc));
      const held = this.capabilities();
      const kept = new Set(keep(held).map((d) => d.body.host));
      for (const d of held) if (!kept.has(d.body.host)) this.db.query("DELETE FROM mesh_capabilities WHERE host = ?").run(d.body.host);
      return true;
    }).immediate();
  }

  capabilities(): Signed<Capability>[] {
    return this.db.query<{ doc: string }, []>("SELECT doc FROM mesh_capabilities ORDER BY host").all().map((r) => JSON.parse(r.doc));
  }

  // Writes `doc` if `replaces(held)` still holds inside the transaction.
  saveCapability(doc: Signed<Capability>, replaces: (held: Signed<Capability> | undefined) => boolean): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ doc: string }, [string]>("SELECT doc FROM mesh_capabilities WHERE host = ?").get(doc.body.host);
      if (!replaces(row ? JSON.parse(row.doc) : undefined)) return false;
      this.db.query("INSERT INTO mesh_capabilities (host, seq, doc) VALUES (?, ?, ?) ON CONFLICT (host) DO UPDATE SET seq = excluded.seq, doc = excluded.doc")
        .run(doc.body.host, doc.body.seq, JSON.stringify(doc));
      return true;
    }).immediate();
  }

  // This host's descriptor sequence. It only rises, also across restarts, so peers never see a reused seq.
  // After a lost database it continues above any own descriptor that came back from peers.
  nextSelfSeq(host: string): number {
    return this.db.transaction(() => {
      const held = this.db.query<{ seq: number }, [string]>("SELECT seq FROM mesh_capabilities WHERE host = ?").get(host)?.seq ?? 0;
      this.db.query("INSERT INTO mesh_self (id, seq) VALUES (1, ?1) ON CONFLICT (id) DO UPDATE SET seq = max(seq + 1, ?1)").run(held + 1);
      return this.db.query<{ seq: number }, []>("SELECT seq FROM mesh_self WHERE id = 1").get()!.seq;
    }).immediate();
  }
}
