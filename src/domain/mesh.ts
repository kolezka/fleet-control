// Mesh membership and host capability descriptors (spec 5.1, 5.2). Pure rules: signatures are checked by the
// caller, which passes the verified signer key. A document is trusted for what its signer may say, nothing more.

export class MeshError extends Error {
  constructor(readonly kind: "invalid" | "signature" | "stale" | "forbidden", message: string) {
    super(message);
  }
}

// Raw Ed25519 public keys travel as base64url of their 32 bytes. The last character carries 4 data bits, so its
// low 2 bits must be zero; otherwise two strings name one key and a membership entry would not match the host's own.
const KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
// 64-byte signatures: 86 characters, the last carrying 2 data bits.
export const isSig = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(s);
// Counters (membership version, descriptor seq) stay well inside safe integers, so nobody can pin the maximum.
const MAX_COUNTER = 2 ** 40;
const counter = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_COUNTER;
const onlyKeys = (o: Record<string, unknown>, keys: string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new MeshError("invalid", `${what} has unknown fields: ${extra.join(", ")}`);
};
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const isKey = (k: unknown): k is string => typeof k === "string" && KEY.test(k);

export type MemberHost = { name: string; key: string; url: string };
// Signed by the operator key. A newer version replaces the older one everywhere; an older one is ignored.
export type Membership = { kind: "membership"; version: number; issuedAt: string; hosts: MemberHost[] };
// Signed by the host's own key. Says what the host offers now; it lapses at expiresAt and is then unknown.
export type Capability = {
  kind: "capability"; host: string; seq: number; issuedAt: string; expiresAt: string;
  harnesses: string[]; models: string[]; maxAgents: number; runningAgents: number;
};
export type Signed<T> = { body: T; signer: string; sig: string };

export const DESCRIPTOR_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 300;
// A descriptor issued further ahead than this is refused, so a fast clock cannot pin a stale offer.
const MAX_CLOCK_SKEW_SECONDS = 30;

// Stable bytes for signing: object keys sorted at every level, no whitespace. Arrays keep their order.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new MeshError("invalid", "numbers must be finite");
    if (value === undefined) throw new MeshError("invalid", "undefined has no JSON form");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

const strings = (v: unknown) => Array.isArray(v) && v.length <= 64 && v.every((s) => typeof s === "string" && s.length > 0 && s.length <= 100);
const isoTime = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1000;

export function parseMembership(v: unknown): Membership {
  const m = v as Record<string, unknown> | null;
  if (!m || m.kind !== "membership") throw new MeshError("invalid", "not a membership document");
  onlyKeys(m, ["kind", "version", "issuedAt", "hosts"], "membership");
  if (!counter(m.version)) throw new MeshError("invalid", `version must be an integer 1..${MAX_COUNTER}`);
  if (!isoTime(m.issuedAt)) throw new MeshError("invalid", "issuedAt must be an ISO time");
  if (!Array.isArray(m.hosts) || m.hosts.length === 0 || m.hosts.length > 64) throw new MeshError("invalid", "hosts must list 1 to 64 hosts");
  const names = new Set<string>(), keys = new Set<string>();
  const hosts = m.hosts.map((h: Record<string, unknown>) => {
    if (!h || typeof h !== "object" || typeof h.name !== "string" || !NAME.test(h.name)) throw new MeshError("invalid", "host name is not valid");
    onlyKeys(h, ["name", "key", "url"], `host ${h.name}`);
    if (!isKey(h.key)) throw new MeshError("invalid", `host ${h.name}: key is not a raw Ed25519 public key`);
    let url: URL;
    try { url = new URL(String(h.url)); } catch { throw new MeshError("invalid", `host ${h.name}: url is not a URL`); }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new MeshError("invalid", `host ${h.name}: url must be http(s) without credentials`);
    // Refused, not rewritten: the signed bytes are relayed as they are, so they must already be the form hosts use.
    if (h.url !== url.origin + "/") throw new MeshError("invalid", `host ${h.name}: url must be written as ${url.origin}/`);
    if (names.has(h.name) || keys.has(h.key)) throw new MeshError("invalid", `host ${h.name}: name or key repeated`);
    names.add(h.name); keys.add(h.key);
    return { name: h.name, key: h.key, url: url.origin + "/" };
  });
  return { kind: "membership", version: m.version, issuedAt: m.issuedAt as string, hosts };
}

// Takes a membership whose signature the caller verified as made by `signer`.
// Only the operator key may issue membership, and only a higher version replaces the current one.
export function acceptMembership(current: Membership | null, signed: Signed<unknown>, operatorKey: string): Membership {
  if (signed.signer !== operatorKey) throw new MeshError("forbidden", "membership is not signed by the operator key");
  const next = parseMembership(signed.body);
  if (current && next.version <= current.version) throw new MeshError("stale", `membership version ${next.version} is not newer than ${current.version}`);
  return next;
}

export function parseCapability(v: unknown): Capability {
  const c = v as Record<string, unknown> | null;
  if (!c || c.kind !== "capability") throw new MeshError("invalid", "not a capability descriptor");
  onlyKeys(c, ["kind", "host", "seq", "issuedAt", "expiresAt", "harnesses", "models", "maxAgents", "runningAgents"], "descriptor");
  if (typeof c.host !== "string" || !NAME.test(c.host)) throw new MeshError("invalid", "host name is not valid");
  if (!counter(c.seq)) throw new MeshError("invalid", `seq must be an integer 1..${MAX_COUNTER}`);
  if (!isoTime(c.issuedAt) || !isoTime(c.expiresAt)) throw new MeshError("invalid", "issuedAt and expiresAt must be ISO times");
  if (!strings(c.harnesses) || !strings(c.models)) throw new MeshError("invalid", "harnesses and models must be short string lists");
  if (!count(c.maxAgents) || !count(c.runningAgents)) throw new MeshError("invalid", "agent counts must be 0..1000");
  return { kind: "capability", host: c.host, seq: c.seq, issuedAt: c.issuedAt as string, expiresAt: c.expiresAt as string, harnesses: c.harnesses as string[], models: c.models as string[], maxAgents: c.maxAgents as number, runningAgents: c.runningAgents as number };
}

// Takes a descriptor whose signature the caller verified as made by `signer`. The signer must be the member
// key of the host it describes; a host cannot speak for another. Older or equal seq loses to what is held.
export function acceptCapability(membership: Membership | null, held: Signed<Capability> | undefined, signed: Signed<unknown>, now: Date): Capability {
  if (!membership) throw new MeshError("forbidden", "no membership yet; descriptors cannot be checked");
  const c = parseCapability(signed.body);
  const member = membership.hosts.find((h) => h.name === c.host);
  if (!member) throw new MeshError("forbidden", `${c.host} is not a member`);
  if (member.key !== signed.signer) throw new MeshError("forbidden", `descriptor for ${c.host} is not signed by its member key`);
  const issued = Date.parse(c.issuedAt), expires = Date.parse(c.expiresAt);
  if (expires <= issued || expires - issued > MAX_TTL_SECONDS * 1000) throw new MeshError("invalid", `descriptor lifetime must be 1..${MAX_TTL_SECONDS} s`);
  if (issued - now.getTime() > MAX_CLOCK_SKEW_SECONDS * 1000) throw new MeshError("invalid", "descriptor issued in the future");
  if (expires <= now.getTime()) throw new MeshError("stale", `descriptor for ${c.host} expired`);
  // A host that comes back with a fresh database or a new key restarts its seq; that must not lock it out.
  if (held && held.signer === signed.signer && Date.parse(held.body.expiresAt) > now.getTime() && c.seq <= held.body.seq) {
    throw new MeshError("stale", `descriptor seq ${c.seq} is not newer than ${held.body.seq}`);
  }
  return c;
}

// What the mesh knows about a member right now. A lapsed or missing descriptor, or one signed by a key the
// membership no longer lists for that host, is unknown, never "free".
export type HostStatus = { name: string; url: string; status: "live" | "unknown"; capability: Capability | null; reason: string };
export function hostStatuses(membership: Membership | null, held: Map<string, Signed<Capability>>, now: Date): HostStatus[] {
  return (membership?.hosts ?? []).map((h) => {
    const d = held.get(h.name);
    if (!d || d.signer !== h.key) return { name: h.name, url: h.url, status: "unknown", capability: null, reason: "no descriptor received" };
    const c = d.body;
    if (Date.parse(c.expiresAt) <= now.getTime()) return { name: h.name, url: h.url, status: "unknown", capability: c, reason: `descriptor expired at ${c.expiresAt}` };
    return { name: h.name, url: h.url, status: "live", capability: c, reason: "" };
  });
}

// Keeps only descriptors of current members signed by their current key, so a removed or re-keyed host's
// offers stop counting at once.
export function keptDescriptors(membership: Membership, held: Signed<Capability>[]): Signed<Capability>[] {
  const keys = new Map(membership.hosts.map((h) => [h.name, h.key]));
  return held.filter((d) => keys.get(d.body.host) === d.signer);
}
