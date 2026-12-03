// Mesh membership and host capability descriptors (spec 5.1, 5.2). Pure rules: signatures are checked by the
// caller, which passes the verified signer key. A document is trusted for what its signer may say, nothing more.

export class MeshError extends Error {
  constructor(readonly kind: "invalid" | "signature" | "stale" | "forbidden" | "fork", message: string) {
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

// `history` lists keys a host used before its current one, each valid for its log entries up to untilSeq,
// so a re-keyed host's earlier log stays checkable by hosts that join later.
export type KeySpan = { key: string; untilSeq: number };
export type MemberHost = { name: string; key: string; url: string; history?: KeySpan[] };
// A host taken out of the mesh. Its log up to its last seq stays readable and checkable; it writes nothing new.
export type RetiredHost = { name: string; history: KeySpan[] };
// Signed by the operator key. A newer version replaces the older one everywhere; an older one is ignored.
export type Membership = { kind: "membership"; version: number; issuedAt: string; hosts: MemberHost[]; retired?: RetiredHost[] };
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

function parseHistory(v: unknown, what: string, currentKey: unknown): KeySpan[] {
  if (!Array.isArray(v) || v.length > 16) throw new MeshError("invalid", `${what}: history must list up to 16 keys`);
  let last = 0;
  return v.map((s: Record<string, unknown>) => {
    if (!s || typeof s !== "object") throw new MeshError("invalid", `${what}: history entry is not an object`);
    onlyKeys(s, ["key", "untilSeq"], `${what} history`);
    if (!isKey(s.key) || s.key === currentKey) throw new MeshError("invalid", `${what}: history key is not a valid earlier key`);
    if (!counter(s.untilSeq) || (s.untilSeq as number) <= last) throw new MeshError("invalid", `${what}: history untilSeq must rise`);
    last = s.untilSeq as number;
    return { key: s.key, untilSeq: s.untilSeq as number };
  });
}

// The key that may sign host's log entry number seq: an earlier key for the span it covered, else the current
// member key. A retired host has no current key, so nothing past its last span is accepted.
export function keyForEntry(membership: Membership | null, host: string, seq: number): string | undefined {
  if (!membership) return undefined;
  const member = membership.hosts.find((h) => h.name === host);
  const history = member?.history ?? membership.retired?.find((r) => r.name === host)?.history ?? [];
  const span = history.find((s) => seq <= s.untilSeq);
  if (span) return span.key;
  return member?.key;
}

export function parseMembership(v: unknown): Membership {
  const m = v as Record<string, unknown> | null;
  if (!m || m.kind !== "membership") throw new MeshError("invalid", "not a membership document");
  onlyKeys(m, ["kind", "version", "issuedAt", "hosts", "retired"], "membership");
  if (!counter(m.version)) throw new MeshError("invalid", `version must be an integer 1..${MAX_COUNTER}`);
  if (!isoTime(m.issuedAt)) throw new MeshError("invalid", "issuedAt must be an ISO time");
  if (!Array.isArray(m.hosts) || m.hosts.length === 0 || m.hosts.length > 64) throw new MeshError("invalid", "hosts must list 1 to 64 hosts");
  const names = new Set<string>(), keys = new Set<string>();
  const hosts = m.hosts.map((h: Record<string, unknown>) => {
    if (!h || typeof h !== "object" || typeof h.name !== "string" || !NAME.test(h.name)) throw new MeshError("invalid", "host name is not valid");
    onlyKeys(h, ["name", "key", "url", "history"], `host ${h.name}`);
    if (!isKey(h.key)) throw new MeshError("invalid", `host ${h.name}: key is not a raw Ed25519 public key`);
    let url: URL;
    try { url = new URL(String(h.url)); } catch { throw new MeshError("invalid", `host ${h.name}: url is not a URL`); }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new MeshError("invalid", `host ${h.name}: url must be http(s) without credentials`);
    // Refused, not rewritten: the signed bytes are relayed as they are, so they must already be the form hosts use.
    if (h.url !== url.origin + "/") throw new MeshError("invalid", `host ${h.name}: url must be written as ${url.origin}/`);
    if (names.has(h.name) || keys.has(h.key)) throw new MeshError("invalid", `host ${h.name}: name or key repeated`);
    names.add(h.name); keys.add(h.key);
    const history = h.history === undefined ? undefined : parseHistory(h.history, `host ${h.name}`, h.key);
    return { name: h.name, key: h.key, url: url.origin + "/", ...(history ? { history } : {}) };
  });
  let retired: RetiredHost[] | undefined;
  if (m.retired !== undefined) {
    if (!Array.isArray(m.retired) || m.retired.length > 64) throw new MeshError("invalid", "retired must list up to 64 hosts");
    retired = m.retired.map((r: Record<string, unknown>) => {
      if (!r || typeof r !== "object" || typeof r.name !== "string" || !NAME.test(r.name)) throw new MeshError("invalid", "retired host name is not valid");
      onlyKeys(r, ["name", "history"], `retired host ${r.name}`);
      if (names.has(r.name)) throw new MeshError("invalid", `host ${r.name} is both a member and retired`);
      names.add(r.name);
      const history = parseHistory(r.history, `retired host ${r.name}`, null);
      if (!history.length) throw new MeshError("invalid", `retired host ${r.name} needs at least one key`);
      return { name: r.name, history };
    });
  }
  // Every key, current or earlier, belongs to one host, so no host can sign another host's entries.
  const owner = new Map<string, string>();
  for (const h of [...hosts.map((x) => ({ name: x.name, keys: [x.key, ...(x.history ?? []).map((s) => s.key)] })), ...(retired ?? []).map((r) => ({ name: r.name, keys: r.history.map((s) => s.key) }))]) {
    for (const k of h.keys) {
      const o = owner.get(k);
      if (o !== undefined && o !== h.name) throw new MeshError("invalid", `key ${k.slice(0, 8)}… is listed for both ${o} and ${h.name}`);
      owner.set(k, h.name);
    }
  }
  return { kind: "membership", version: m.version, issuedAt: m.issuedAt as string, hosts, ...(retired ? { retired } : {}) };
}

// Takes a membership whose signature the caller verified as made by `signer`.
// Only the operator key may issue membership, and only a higher version replaces the current one.
export function acceptMembership(current: Membership | null, signed: Signed<unknown>, operatorKey: string): Membership {
  if (signed.signer !== operatorKey) throw new MeshError("forbidden", "membership is not signed by the operator key");
  const next = parseMembership(signed.body);
  if (current && next.version <= current.version) throw new MeshError("stale", `membership version ${next.version} is not newer than ${current.version}`);
  return next;
}

// Every host's whole log must stay checkable: a host may leave only to `retired`, and every key it signed with
// (current or earlier) must still be listed for it, so entries copied before the change can still be verified.
// The operator tool enforces this before signing; hosts do not, so the operator can still revoke a key outright
// (for example one that signed forged entries), knowingly making that host's older entries uncheckable.
export function checkSuccession(current: Membership, next: Membership): void {
  const keysOf = (m: Membership, name: string): string[] | null => {
    const h = m.hosts.find((x) => x.name === name);
    if (h) return [h.key, ...(h.history ?? []).map((s) => s.key)];
    const r = m.retired?.find((x) => x.name === name);
    return r ? r.history.map((s) => s.key) : null;
  };
  for (const name of [...current.hosts.map((h) => h.name), ...(current.retired ?? []).map((r) => r.name)]) {
    const before = keysOf(current, name)!;
    const after = keysOf(next, name);
    if (!after) throw new MeshError("invalid", `membership v${next.version} drops ${name}; list it under retired with its keys`);
    const lost = before.filter((k) => !after.includes(k));
    if (lost.length) throw new MeshError("invalid", `membership v${next.version} drops key ${lost[0]!.slice(0, 8)}… of ${name}; keep it in history`);
  }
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
