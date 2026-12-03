import { expect, test } from "bun:test";
import { acceptCapability, acceptMembership, canonicalJson, checkSuccession, hostStatuses, isKey, isSig, keptDescriptors, MeshError, parseMembership, type Capability, type Membership, type Signed } from "./mesh.ts";

// Keys must end in a character whose low 2 bits are zero; "A" does.
const key = (c: string) => c.repeat(42) + "A";
const OP = key("o"), A = key("a"), B = key("b");
const now = new Date("2026-12-01T10:00:00.000Z");
const iso = (s: number) => new Date(now.getTime() + s * 1000).toISOString();
const members = (version = 1, hosts: unknown[] = [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }, { name: "ws15", key: B, url: "http://192.168.50.15:8080/" }]) =>
  ({ kind: "membership", version, issuedAt: iso(0), hosts });
const cap = (over: Partial<Capability> = {}): Capability => ({ kind: "capability", host: "ws4", seq: 1, issuedAt: iso(0), expiresAt: iso(60), harnesses: ["claude"], models: ["sonnet"], maxAgents: 3, runningAgents: 0, ...over });
const signed = <T>(body: T, signer = A): Signed<T> => ({ body, signer, sig: "" });
const kind = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return e instanceof MeshError ? e.kind : String(e); } };

test("canonical JSON sorts keys at every level and refuses values without a JSON form", () => {
  expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"x":0,"y":1}]},"b":1}');
  expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  expect(kind(() => canonicalJson({ a: NaN }))).toBe("invalid");
  expect(kind(() => canonicalJson([undefined]))).toBe("invalid");
});

test("keys and signatures have exactly one spelling", () => {
  expect(isKey(A)).toBe(true);
  expect(isKey("a".repeat(43))).toBe(false); // "a" sets the 2 padding bits
  expect(isKey("a".repeat(42))).toBe(false);
  expect(isSig("a".repeat(85) + "Q")).toBe(true);
  expect(isSig("a".repeat(86))).toBe(false);
});

test("membership parsing refuses rather than rewrites, and refuses repeats, bad keys, credentials and unknown fields", () => {
  const m = parseMembership(members());
  expect(m.hosts.map((h) => h.url)).toEqual(["https://192.168.50.4:8443/", "http://192.168.50.15:8080/"]);
  // A url not already written as origin + "/" would be relayed with a signature over different bytes.
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x:80/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x/path/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x/" }, { name: "a", key: B, url: "http://y/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x/" }, { name: "b", key: A, url: "http://y/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: "short", url: "http://x/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://u:p@x/" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "file:///etc" }])))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [{ name: "a", key: A, url: "http://x/", note: "hi" }])))).toBe("invalid");
  expect(kind(() => parseMembership({ ...members(), extra: 1 }))).toBe("invalid");
  expect(kind(() => parseMembership(members(0)))).toBe("invalid");
  expect(kind(() => parseMembership(members(2 ** 40 + 1)))).toBe("invalid");
  expect(kind(() => parseMembership(members(1e300)))).toBe("invalid");
  expect(kind(() => parseMembership(members(1, [])))).toBe("invalid");
  expect(kind(() => parseMembership({ ...members(), issuedAt: "yesterday" }))).toBe("invalid");
});

test("only the operator key issues membership, and only a newer version replaces it", () => {
  expect(kind(() => acceptMembership(null, signed(members(), A), OP))).toBe("forbidden");
  const m1 = acceptMembership(null, signed(members(1), OP), OP);
  expect(kind(() => acceptMembership(m1, signed(members(1), OP), OP))).toBe("stale");
  expect(acceptMembership(m1, signed(members(2), OP), OP).version).toBe(2);
});

test("a host speaks only for itself, within a bounded lifetime, with increasing seq from the same live key", () => {
  const m = parseMembership(members());
  const ok = (c: Capability, signer = A, held?: Signed<Capability>) => kind(() => acceptCapability(m, held, signed(c, signer), now));
  expect(ok(cap())).toBe("ok");
  expect(kind(() => acceptCapability(null, undefined, signed(cap()), now))).toBe("forbidden");
  expect(ok(cap(), B)).toBe("forbidden");
  expect(ok(cap({ host: "ws9" }))).toBe("forbidden");
  expect(ok(cap({ expiresAt: iso(0) }))).toBe("invalid");
  expect(ok(cap({ expiresAt: iso(301) }))).toBe("invalid");
  expect(ok(cap({ expiresAt: iso(300) }))).toBe("ok");
  expect(ok(cap({ issuedAt: iso(31), expiresAt: iso(60) }))).toBe("invalid");
  expect(ok(cap({ issuedAt: iso(30), expiresAt: iso(60) }))).toBe("ok");
  expect(ok(cap({ issuedAt: iso(-120), expiresAt: iso(-60) }))).toBe("stale");
  expect(ok(cap({ seq: 2 }), A, signed(cap({ seq: 2 })))).toBe("stale");
  expect(ok(cap({ seq: 3 }), A, signed(cap({ seq: 2 })))).toBe("ok");
  // A host back with a fresh database restarts at seq 1: allowed once its old descriptor lapsed...
  expect(ok(cap({ seq: 1 }), A, signed(cap({ seq: 900, issuedAt: iso(-120), expiresAt: iso(-60) })))).toBe("ok");
  // ...or at once if the held one was signed by a key the membership no longer lists.
  expect(ok(cap({ seq: 1 }), A, signed(cap({ seq: 900 }), B))).toBe("ok");
  expect(ok(cap({ seq: 2 ** 40 + 1 }))).toBe("invalid");
  expect(ok({ ...cap(), extra: 1 } as Capability)).toBe("invalid");
  expect(ok(cap({ maxAgents: 1001 }))).toBe("invalid");
  expect(ok(cap({ models: [""] }))).toBe("invalid");
});

test("a missing, lapsed or re-keyed descriptor is unknown, and only current members' current keys are kept", () => {
  const m: Membership = parseMembership(members());
  const held = new Map([["ws4", signed(cap())], ["gone", signed(cap({ host: "gone" }))]]);
  expect(hostStatuses(m, held, now).map((h) => [h.name, h.status])).toEqual([["ws4", "live"], ["ws15", "unknown"]]);
  const later = new Date(now.getTime() + 60_000);
  expect(hostStatuses(m, held, later)[0]).toMatchObject({ status: "unknown", reason: `descriptor expired at ${iso(60)}` });
  expect(hostStatuses(m, new Map([["ws4", signed(cap(), B)]]), now)[0]!.status).toBe("unknown");
  expect(keptDescriptors(m, [...held.values(), signed(cap({ host: "ws15" }), A)]).map((d) => d.body.host)).toEqual(["ws4"]);
  expect(hostStatuses(null, held, now)).toEqual([]);
});

test("key history and retired hosts are checked: rising spans, up to 16, one owner per key, no double listing", () => {
  const C = key("c"), D = key("d");
  const ws4 = (history: unknown) => ({ name: "ws4", key: A, url: "https://192.168.50.4:8443/", history });
  const ws15 = { name: "ws15", key: B, url: "http://192.168.50.15:8080/" };
  const parse = (hosts: unknown[], retired?: unknown) => kind(() => parseMembership({ ...members(1, hosts), ...(retired === undefined ? {} : { retired }) }));
  expect(parse([ws4([{ key: C, untilSeq: 3 }, { key: D, untilSeq: 9 }]), ws15])).toBe("ok");
  expect(parse([ws4([{ key: C, untilSeq: 3 }, { key: D, untilSeq: 3 }]), ws15])).toBe("invalid");
  expect(parse([ws4([{ key: A, untilSeq: 3 }]), ws15])).toBe("invalid");
  expect(parse([ws4(Array.from({ length: 17 }, (_, i) => ({ key: key(String.fromCharCode(99 + i)), untilSeq: i + 1 }))), ws15])).toBe("invalid");
  // An earlier key of ws4 that is ws15's current key, or that a retired host also lists.
  expect(parse([ws4([{ key: B, untilSeq: 3 }]), ws15])).toBe("invalid");
  expect(parse([ws4([{ key: C, untilSeq: 3 }]), ws15], [{ name: "ws20", history: [{ key: C, untilSeq: 1 }] }])).toBe("invalid");
  expect(parse([ws15], [{ name: "ws15", history: [{ key: C, untilSeq: 1 }] }])).toBe("invalid");
  expect(parse([ws15], [{ name: "ws20", history: [] }])).toBe("invalid");
  expect(parse([ws15], [{ name: "ws20", history: [{ key: C, untilSeq: 1 }] }])).toBe("ok");
});

test("the succession rule keeps every host's keys: a host leaves only to retired, a changed key stays as history", () => {
  const m1 = acceptMembership(null, signed(members(1), OP), OP);
  const C = key("c");
  // ws15 dropped outright: refused.
  expect(() => checkSuccession(m1, parseMembership(members(2, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }])))).toThrow("drops ws15");
  // ws15 re-keyed without history: refused.
  expect(() => checkSuccession(m1, parseMembership(members(2, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }, { name: "ws15", key: C, url: "http://192.168.50.15:8080/" }])))).toThrow("keep it in history");
  // With history, and later retired with both keys: accepted.
  const m2 = parseMembership(members(2, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }, { name: "ws15", key: C, url: "http://192.168.50.15:8080/", history: [{ key: B, untilSeq: 9 }] }]));
  checkSuccession(m1, m2);
  const retired = { ...members(3, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }]), retired: [{ name: "ws15", history: [{ key: B, untilSeq: 9 }, { key: C, untilSeq: 20 }] }] };
  checkSuccession(m2, parseMembership(retired));
  // Retired but missing the earlier key: refused.
  const short = { ...members(3, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }]), retired: [{ name: "ws15", history: [{ key: C, untilSeq: 20 }] }] };
  expect(() => checkSuccession(m2, parseMembership(short))).toThrow("keep it in history");
  // Hosts still take a revoking membership from the operator.
  expect(acceptMembership(m1, signed(members(2, [{ name: "ws4", key: A, url: "https://192.168.50.4:8443/" }]), OP), OP).hosts.length).toBe(1);
});
