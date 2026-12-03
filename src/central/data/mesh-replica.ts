// Central's copy of the mesh (spec 5.5): the operator-signed membership and every member's signed log, as
// verified copies. Central writes no chain of its own and decides nothing; losing it loses convenience.
import type { SQL } from "bun";
import type { Signed } from "../../domain/mesh.ts";
import type { Head, LogEntry } from "../../domain/ledger.ts";

export class MeshReplicaStore {
  constructor(private db: SQL) {}

  async initialize(): Promise<void> {
    await this.db`CREATE TABLE IF NOT EXISTS central_mesh_entries (
      host TEXT NOT NULL, seq BIGINT NOT NULL, hash TEXT NOT NULL, type TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (host, seq)
    )`;
    await this.db`CREATE INDEX IF NOT EXISTS central_mesh_entries_type ON central_mesh_entries (type, host, seq)`;
    await this.db`CREATE TABLE IF NOT EXISTS central_mesh_membership (one INTEGER PRIMARY KEY CHECK (one = 1), version BIGINT NOT NULL, doc TEXT NOT NULL)`;
  }

  async membership(): Promise<Signed<unknown> | null> {
    const [row] = await this.db`SELECT doc FROM central_mesh_membership WHERE one = 1`;
    return row ? JSON.parse(row.doc) : null;
  }

  // Stores a newer membership only; the caller checked the signature and that the version rises.
  async saveMembership(doc: Signed<unknown>, version: number): Promise<boolean> {
    const rows = await this.db`INSERT INTO central_mesh_membership (one, version, doc) VALUES (1, ${version}, ${JSON.stringify(doc)})
      ON CONFLICT (one) DO UPDATE SET version = excluded.version, doc = excluded.doc WHERE central_mesh_membership.version < excluded.version RETURNING version`;
    return rows.length === 1;
  }

  async head(host: string): Promise<Head | null> {
    const [row] = await this.db`SELECT seq, hash FROM central_mesh_entries WHERE host = ${host} ORDER BY seq DESC LIMIT 1`;
    return row ? { host, seq: Number(row.seq), hash: row.hash } : null;
  }

  async heads(): Promise<Head[]> {
    const rows = await this.db`SELECT DISTINCT ON (host) host, seq, hash FROM central_mesh_entries ORDER BY host, seq DESC`;
    return rows.map((r: { host: string; seq: string | number; hash: string }) => ({ host: r.host, seq: Number(r.seq), hash: r.hash }));
  }

  // Runs `decide(head, held)` under a per-host lock and stores the entry when it says "append", so two syncs
  // racing cannot both append at one seq.
  async put(doc: Signed<LogEntry>, hash: string, decide: (head: Head | null, held: { hash: string } | null) => "append" | "have"): Promise<"append" | "have"> {
    const host = doc.body.host;
    return this.db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`central-mesh:${host}`}))`;
      const [h] = await tx`SELECT seq, hash FROM central_mesh_entries WHERE host = ${host} ORDER BY seq DESC LIMIT 1`;
      const [held] = await tx`SELECT hash FROM central_mesh_entries WHERE host = ${host} AND seq = ${doc.body.seq}`;
      const verdict = decide(h ? { host, seq: Number(h.seq), hash: h.hash } : null, held ? { hash: held.hash } : null);
      if (verdict === "append") await tx`INSERT INTO central_mesh_entries (host, seq, hash, type, doc) VALUES (${host}, ${doc.body.seq}, ${hash}, ${doc.body.type}, ${JSON.stringify(doc)})`;
      return verdict;
    });
  }

  async entriesAfter(host: string, afterSeq: number, limit: number): Promise<Signed<LogEntry>[]> {
    const rows = await this.db`SELECT doc FROM central_mesh_entries WHERE host = ${host} AND seq > ${afterSeq} ORDER BY seq LIMIT ${limit}`;
    return rows.map((r: { doc: string }) => JSON.parse(r.doc));
  }

  // Every entry of one type, oldest first per host.
  async ofType(type: string): Promise<Signed<LogEntry>[]> {
    const rows = await this.db`SELECT doc FROM central_mesh_entries WHERE type = ${type} ORDER BY host, seq`;
    return rows.map((r: { doc: string }) => JSON.parse(r.doc));
  }
}
