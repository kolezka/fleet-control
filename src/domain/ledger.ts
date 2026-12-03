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
  if (Buffer.byteLength(JSON.stringify(e.data), "utf8") > MAX_DATA_BYTES) throw new MeshError("invalid", `entry data is over ${MAX_DATA_BYTES} bytes`);
  return { kind: "entry", host: e.host, seq: e.seq, prev: e.prev, at: e.at, type: e.type, data: e.data };
}

// Decides whether `entry` (signature verified as made by `signer`) extends the chain whose last link is `head`.
// `signerKey` is the key the membership allows for entry.host at entry.seq (see keyForEntry). Returns "append", or "have" for a copy
// already held (same seq, same hash). Anything else is a gap, a fork or a forgery and is refused.
export function checkLink(head: Head | null, held: { hash: string } | null, entry: LogEntry, entryHash: string, signer: string, signerKey: string | undefined): "append" | "have" {
  if (!signerKey) throw new MeshError("forbidden", `${entry.host} is not a member`);
  if (signer !== signerKey) throw new MeshError("forbidden", `entry for ${entry.host} is not signed by its member key`);
  if (held) {
    if (held.hash === entryHash) return "have";
    throw new MeshError("fork", `fork: ${entry.host}#${entry.seq} differs from the copy held`);
  }
  const expectSeq = (head?.seq ?? 0) + 1;
  if (entry.seq !== expectSeq) throw new MeshError("stale", `gap: ${entry.host}#${entry.seq} arrived before #${expectSeq}`);
  const expectPrev = head?.hash ?? GENESIS;
  if (entry.prev !== expectPrev) throw new MeshError("fork", `chain broken at ${entry.host}#${entry.seq}: prev does not match #${expectSeq - 1}`);
  return "append";
}

// An operator decision on a swarm gate, signed by the operator key so any host can check it without asking
// the host that holds the run. Bound to that host, the run's state and revision like a page answer, and it
// lapses at expiresAt, so a decision nobody delivered cannot be held back and used much later.
export type GateDecision = { kind: "gate"; host: string; runId: string; move: string; expectedState: string; expectedRevision: number; issuedAt: string; expiresAt: string; note: string };
export const MAX_GATE_LIFETIME_SECONDS = 24 * 3600;
const isoTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

// An operator decision to move a run from a host that is gone to this host. It names the entry in the old
// host's chain the operator accepts as that host's last word on the run (seq and hash), so later writes the
// old host may have made are visibly not carried over.
export type RehomeDecision = { kind: "rehome"; runId: string; from: string; to: string; fromSeq: number; fromHash: string; issuedAt: string; expiresAt: string; note: string };

export function parseRehome(signed: Signed<unknown>, operatorKey: string): RehomeDecision {
  if (signed.signer !== operatorKey) throw new MeshError("forbidden", "rehome decision is not signed by the operator key");
  const g = signed.body as Record<string, unknown> | null;
  if (!g || typeof g !== "object" || g.kind !== "rehome") throw new MeshError("invalid", "not a rehome decision");
  const extra = Object.keys(g).filter((k) => !["kind", "runId", "from", "to", "fromSeq", "fromHash", "issuedAt", "expiresAt", "note"].includes(k));
  if (extra.length) throw new MeshError("invalid", `rehome decision has unknown fields: ${extra.join(", ")}`);
  if (typeof g.runId !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(g.runId)) throw new MeshError("invalid", "rehome runId is not valid");
  if (typeof g.from !== "string" || !NAME.test(g.from) || typeof g.to !== "string" || !NAME.test(g.to)) throw new MeshError("invalid", "rehome from and to must be host names");
  if (g.from === g.to) throw new MeshError("invalid", "rehome from and to are the same host");
  if (typeof g.fromSeq !== "number" || !Number.isSafeInteger(g.fromSeq) || g.fromSeq < 1 || g.fromSeq > MAX_ENTRY_SEQ) throw new MeshError("invalid", "rehome fromSeq must be a positive integer");
  if (typeof g.fromHash !== "string" || !HASH.test(g.fromHash)) throw new MeshError("invalid", "rehome fromHash must be a sha256 hex");
  if (!isoTime(g.issuedAt) || !isoTime(g.expiresAt)) throw new MeshError("invalid", "rehome issuedAt and expiresAt must be ISO times");
  if (typeof g.note !== "string" || g.note.length > 2000) throw new MeshError("invalid", "rehome note must be a string up to 2000 characters");
  const life = (Date.parse(g.expiresAt) - Date.parse(g.issuedAt)) / 1000;
  if (life <= 0 || life > MAX_GATE_LIFETIME_SECONDS) throw new MeshError("invalid", `rehome decision must expire within ${MAX_GATE_LIFETIME_SECONDS} seconds of issue`);
  return { kind: "rehome", runId: g.runId, from: g.from, to: g.to, fromSeq: g.fromSeq, fromHash: g.fromHash, issuedAt: g.issuedAt, expiresAt: g.expiresAt, note: g.note };
}

// Checks a rehome decision presented to the host it moves the run to: for this host, not expired, not future.
export function acceptRehome(signed: Signed<unknown>, operatorKey: string, host: string, now: Date): RehomeDecision {
  const d = parseRehome(signed, operatorKey);
  if (d.to !== host) throw new MeshError("forbidden", `rehome decision moves the run to ${d.to}, not ${host}`);
  if (Date.parse(d.issuedAt) > now.getTime() + 30_000) throw new MeshError("stale", "rehome decision is issued in the future");
  if (Date.parse(d.expiresAt) <= now.getTime()) throw new MeshError("stale", `rehome decision expired at ${d.expiresAt}`);
  return d;
}

// A worker on one host acting on a unit of a run held by another host. Its own host checks the worker's
// incarnation token and logs the request in its signed chain; the host holding the run applies it when it
// copies the entry, as worker "agent@<signing host>" under the usual lease fencing. A refusal is logged there.
export type WorkAction = "start" | "heartbeat" | "submit";
export type WorkRelay = { holder: string; runId: string; unitId: string; agent: string; incarnation: string; epoch: number; action: WorkAction; seconds?: number; branch?: string; commit?: string; evidence?: string };
const ID80 = /^[A-Za-z0-9._-]{1,80}$/;
const AGENT = /^[A-Za-z0-9._-]{1,64}$/;
export function parseWork(v: unknown): WorkRelay {
  const w = v as Record<string, unknown> | null;
  if (!w || typeof w !== "object") throw new MeshError("invalid", "not a work request");
  const extra = Object.keys(w).filter((k) => !["holder", "runId", "unitId", "agent", "incarnation", "epoch", "action", "seconds", "branch", "commit", "evidence"].includes(k));
  if (extra.length) throw new MeshError("invalid", `work request has unknown fields: ${extra.join(", ")}`);
  if (typeof w.holder !== "string" || !AGENT.test(w.holder)) throw new MeshError("invalid", "work request names no holding host");
  if (typeof w.runId !== "string" || !ID80.test(w.runId) || typeof w.unitId !== "string" || !ID80.test(w.unitId)) throw new MeshError("invalid", "work request run or unit id is not valid");
  if (typeof w.agent !== "string" || !AGENT.test(w.agent) || typeof w.incarnation !== "string" || w.incarnation.length < 1 || w.incarnation.length > 64) throw new MeshError("invalid", "work request agent or incarnation is not valid");
  if (typeof w.epoch !== "number" || !Number.isSafeInteger(w.epoch) || w.epoch < 1) throw new MeshError("invalid", "work request epoch must be a positive integer");
  if (w.action !== "start" && w.action !== "heartbeat" && w.action !== "submit") throw new MeshError("invalid", "work request action must be start, heartbeat or submit");
  if (w.seconds !== undefined && (typeof w.seconds !== "number" || !Number.isSafeInteger(w.seconds) || w.seconds < 1 || w.seconds > 900)) throw new MeshError("invalid", "work request seconds must be 1..900");
  if (w.action === "submit" && (typeof w.branch !== "string" || !w.branch || w.branch.length > 200 || typeof w.commit !== "string" || !/^[0-9a-f]{40}$/.test(w.commit))) throw new MeshError("invalid", "a submit needs a branch and a 40-hex commit");
  if (w.evidence !== undefined && (typeof w.evidence !== "string" || w.evidence.length > 4000)) throw new MeshError("invalid", "work request evidence is at most 4000 characters");
  return w as WorkRelay;
}

// An advisory bid (spec 5.3): an agent says it could take a unit, on which host, with what, and how long.
// Logged in the bidder's own host chain; it never assigns anything.
export type Bid = { runId: string; unitId: string; agent: string; incarnation: string; model: string; estimateMinutes: number; note: string; expiresAt: string };
export function parseBid(v: unknown): Bid {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== "object") throw new MeshError("invalid", "not a bid");
  const extra = Object.keys(b).filter((k) => !["runId", "unitId", "agent", "incarnation", "model", "estimateMinutes", "note", "expiresAt"].includes(k));
  if (extra.length) throw new MeshError("invalid", `bid has unknown fields: ${extra.join(", ")}`);
  if (typeof b.runId !== "string" || !ID80.test(b.runId) || typeof b.unitId !== "string" || !ID80.test(b.unitId)) throw new MeshError("invalid", "bid run or unit id is not valid");
  if (typeof b.agent !== "string" || !AGENT.test(b.agent) || typeof b.incarnation !== "string" || b.incarnation.length < 1 || b.incarnation.length > 64) throw new MeshError("invalid", "bid agent or incarnation is not valid");
  if (typeof b.model !== "string" || b.model.length > 64 || typeof b.note !== "string" || b.note.length > 1000) throw new MeshError("invalid", "bid model or note is too long");
  if (typeof b.estimateMinutes !== "number" || !Number.isSafeInteger(b.estimateMinutes) || b.estimateMinutes < 1 || b.estimateMinutes > 10080) throw new MeshError("invalid", "bid estimate must be 1..10080 minutes");
  if (!isoTime(b.expiresAt)) throw new MeshError("invalid", "bid expiresAt must be an ISO time");
  return b as Bid;
}

export function acceptGate(signed: Signed<unknown>, operatorKey: string, host: string, now: Date): GateDecision {
  if (signed.signer !== operatorKey) throw new MeshError("forbidden", "gate decision is not signed by the operator key");
  const g = signed.body as Record<string, unknown> | null;
  if (!g || typeof g !== "object" || g.kind !== "gate") throw new MeshError("invalid", "not a gate decision");
  const extra = Object.keys(g).filter((k) => !["kind", "host", "runId", "move", "expectedState", "expectedRevision", "issuedAt", "expiresAt", "note"].includes(k));
  if (extra.length) throw new MeshError("invalid", `gate decision has unknown fields: ${extra.join(", ")}`);
  if (typeof g.runId !== "string" || !g.runId || g.runId.length > 200) throw new MeshError("invalid", "gate runId is not valid");
  if (typeof g.move !== "string" || typeof g.expectedState !== "string") throw new MeshError("invalid", "gate move and expectedState are required");
  if (typeof g.expectedRevision !== "number" || !Number.isSafeInteger(g.expectedRevision) || g.expectedRevision < 1) throw new MeshError("invalid", "gate expectedRevision must be a positive integer");
  if (!isoTime(g.issuedAt) || !isoTime(g.expiresAt)) throw new MeshError("invalid", "gate issuedAt and expiresAt must be ISO times");
  if (typeof g.note !== "string" || g.note.length > 2000) throw new MeshError("invalid", "gate note must be a string up to 2000 characters");
  if (g.host !== host) throw new MeshError("forbidden", `gate decision is for host ${String(g.host)}, not ${host}`);
  const life = (Date.parse(g.expiresAt) - Date.parse(g.issuedAt)) / 1000;
  if (life <= 0 || life > MAX_GATE_LIFETIME_SECONDS) throw new MeshError("invalid", `gate decision must expire within ${MAX_GATE_LIFETIME_SECONDS} seconds of issue`);
  if (Date.parse(g.issuedAt) > now.getTime() + 30_000) throw new MeshError("stale", "gate decision is issued in the future");
  if (Date.parse(g.expiresAt) <= now.getTime()) throw new MeshError("stale", `gate decision expired at ${g.expiresAt}`);
  return { kind: "gate", host, runId: g.runId, move: g.move, expectedState: g.expectedState, expectedRevision: g.expectedRevision, issuedAt: g.issuedAt, expiresAt: g.expiresAt, note: g.note };
}
