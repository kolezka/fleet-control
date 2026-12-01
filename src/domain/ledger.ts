// Per-host signed, hash-chained logs (spec 5.5). Each host is the only writer of its own chain; others hold
// copies. An entry names the hash of the one before it, so a copy can be checked link by link and a rewritten
// or forked history is refused. Hashing and signatures are done by the caller; these are the rules.
import { MeshError, type Signed } from "./mesh.ts";

export const GENESIS = "0".repeat(64);
const HASH = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
export const MAX_ENTRY_SEQ = 2 ** 40;
export const MAX_DATA_BYTES = 16 * 1024;

export type LogEntry = { kind: "entry"; host: string; seq: number; prev: string; at: string; type: string; data: unknown };
export type Head = { host: string; seq: number; hash: string };

export function parseEntry(v: unknown): LogEntry {
  const e = v as Record<string, unknown> | null;
  if (!e || typeof e !== "object" || e.kind !== "entry") throw new MeshError("invalid", "not a log entry");
  const extra = Object.keys(e).filter((k) => !["kind", "host", "seq", "prev", "at", "type", "data"].includes(k));
  if (extra.length) throw new MeshError("invalid", `log entry has unknown fields: ${extra.join(", ")}`);
  if (typeof e.host !== "string" || !NAME.test(e.host)) throw new MeshError("invalid", "entry host is not valid");
  if (typeof e.seq !== "number" || !Number.isSafeInteger(e.seq) || e.seq < 1 || e.seq > MAX_ENTRY_SEQ) throw new MeshError("invalid", "entry seq must be a positive integer");
  if (typeof e.prev !== "string" || !HASH.test(e.prev)) throw new MeshError("invalid", "entry prev must be a sha256 hex");
  if (typeof e.at !== "string" || Number.isNaN(Date.parse(e.at)) || new Date(e.at).toISOString() !== e.at) throw new MeshError("invalid", "entry at must be an ISO time");
  if (typeof e.type !== "string" || !TYPE.test(e.type)) throw new MeshError("invalid", "entry type is not valid");
  if (e.data === undefined) throw new MeshError("invalid", "entry data is missing");
  if (JSON.stringify(e.data).length > MAX_DATA_BYTES) throw new MeshError("invalid", `entry data is over ${MAX_DATA_BYTES} bytes`);
  return { kind: "entry", host: e.host, seq: e.seq, prev: e.prev, at: e.at, type: e.type, data: e.data };
}

// Decides whether `entry` (signature verified as made by `signer`) extends the chain whose last link is `head`.
// `signerKey` is the member key the membership lists for entry.host. Returns "append", or "have" for a copy
// already held (same seq, same hash). Anything else is a gap, a fork or a forgery and is refused.
export function checkLink(head: Head | null, held: { hash: string } | null, entry: LogEntry, entryHash: string, signer: string, signerKey: string | undefined): "append" | "have" {
  if (!signerKey) throw new MeshError("forbidden", `${entry.host} is not a member`);
  if (signer !== signerKey) throw new MeshError("forbidden", `entry for ${entry.host} is not signed by its member key`);
  if (held) {
    if (held.hash === entryHash) return "have";
    throw new MeshError("signature", `fork: ${entry.host}#${entry.seq} differs from the copy held`);
  }
  const expectSeq = (head?.seq ?? 0) + 1;
  if (entry.seq !== expectSeq) throw new MeshError("stale", `gap: ${entry.host}#${entry.seq} arrived before #${expectSeq}`);
  const expectPrev = head?.hash ?? GENESIS;
  if (entry.prev !== expectPrev) throw new MeshError("signature", `chain broken at ${entry.host}#${entry.seq}: prev does not match #${expectSeq - 1}`);
  return "append";
}

// An operator decision on a swarm gate, signed by the operator key so any host can check it without asking
// the host that holds the run. Bound to the run's state and revision like a page answer.
export type GateDecision = { kind: "gate"; runId: string; move: string; expectedState: string; expectedRevision: number; issuedAt: string; note: string };

export function acceptGate(signed: Signed<unknown>, operatorKey: string): GateDecision {
  if (signed.signer !== operatorKey) throw new MeshError("forbidden", "gate decision is not signed by the operator key");
  const g = signed.body as Record<string, unknown> | null;
  if (!g || typeof g !== "object" || g.kind !== "gate") throw new MeshError("invalid", "not a gate decision");
  const extra = Object.keys(g).filter((k) => !["kind", "runId", "move", "expectedState", "expectedRevision", "issuedAt", "note"].includes(k));
  if (extra.length) throw new MeshError("invalid", `gate decision has unknown fields: ${extra.join(", ")}`);
  if (typeof g.runId !== "string" || !g.runId || g.runId.length > 200) throw new MeshError("invalid", "gate runId is not valid");
  if (typeof g.move !== "string" || typeof g.expectedState !== "string") throw new MeshError("invalid", "gate move and expectedState are required");
  if (typeof g.expectedRevision !== "number" || !Number.isSafeInteger(g.expectedRevision) || g.expectedRevision < 1) throw new MeshError("invalid", "gate expectedRevision must be a positive integer");
  if (typeof g.issuedAt !== "string" || Number.isNaN(Date.parse(g.issuedAt))) throw new MeshError("invalid", "gate issuedAt must be an ISO time");
  if (typeof g.note !== "string" || g.note.length > 2000) throw new MeshError("invalid", "gate note must be a string up to 2000 characters");
  return { kind: "gate", runId: g.runId, move: g.move, expectedState: g.expectedState, expectedRevision: g.expectedRevision, issuedAt: g.issuedAt, note: g.note };
}
