import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LedgerStore } from "../data/ledger.ts";
import { newKeyPem, signerFromPem, type Signer } from "../data/host-key.ts";
import type { Membership } from "../domain/mesh.ts";
import { ledgerUseCases, PAGE, RECOVERY_PAGES, type LedgerUseCases } from "./ledger.ts";

const operator = signerFromPem(newKeyPem());
const ws4 = signerFromPem(newKeyPem());
const ws15 = signerFromPem(newKeyPem());
const ws20 = signerFromPem(newKeyPem());
const intruder = signerFromPem(newKeyPem());
const url = (n: string) => `http://${n}.test/`;
const members = (hosts: [string, Signer][]): Membership => ({ kind: "membership", version: 1, issuedAt: "2026-12-01T09:00:00.000Z", hosts: hosts.map(([name, s]) => ({ name, key: s.publicKey, url: url(name) })) });
const NOW = new Date("2026-12-01T10:00:00.000Z");

// Hosts in one process. `m.current` is the membership every host sees; tests may replace it.
function mesh(hosts: [string, Signer][], opts: { ready?: boolean } = {}) {
  const m = { current: members(hosts) };
  const nodes: Record<string, LedgerUseCases> = {};
  const stores: Record<string, LedgerStore> = {};
  const down = new Set<string>();
  const make = (name: string, signer: Signer, store = new LedgerStore(new Database(":memory:")), ready = opts.ready !== false) => {
    stores[name] = store;
    nodes[name] = ledgerUseCases({
      store, membership: () => m.current, operatorKey: operator.publicKey, self: { name, signer }, now: () => NOW, hostLive: () => false,
      fetchEntries: async (u) => {
        const x = new URL(u);
        const peer = Object.keys(nodes).find((n) => u.startsWith(url(n)))!;
        if (down.has(peer)) throw new Error(`ECONNREFUSED ${peer}`);
        return nodes[peer]!.entries(x.searchParams.get("host")!, Number(x.searchParams.get("after")), Number(x.searchParams.get("limit")));
      },
    });
    if (ready) nodes[name]!.acceptOwnChain();
    return nodes[name]!;
  };
  for (const [name, signer] of hosts) make(name, signer);
  return { nodes, stores, down, m, make };
}

test("a host's own entries form a signed chain that peers copy and check link by link", async () => {
  const { nodes } = mesh([["ws4", ws4], ["ws15", ws15]]);
  nodes.ws4!.append("note", { n: 1 });
  nodes.ws4!.append("note", { n: 2 });
  const [out] = await nodes.ws15!.pullOnce();
  expect(out).toMatchObject({ peer: "ws4", ok: true, appended: 2, refused: [] });
  expect(nodes.ws15!.head("ws4")).toEqual(nodes.ws4!.head("ws4"));
  // A second pull starts after the copy and finds nothing new.
  expect((await nodes.ws15!.pullOnce())[0]).toMatchObject({ appended: 0, held: 0 });
});

test("entries reach a third host through a peer when their writer is down", async () => {
  const { nodes, down } = mesh([["ws4", ws4], ["ws15", ws15], ["ws20", ws20]]);
  nodes.ws4!.append("note", { n: 1 });
  await nodes.ws15!.pullOnce();
  down.add("ws4");
  const outs = await nodes.ws20!.pullOnce();
  expect(outs.find((o) => o.peer === "ws4")).toMatchObject({ ok: false });
  expect(outs.find((o) => o.peer === "ws15")).toMatchObject({ ok: true, appended: 1 });
  expect(nodes.ws20!.head("ws4")).toEqual(nodes.ws4!.head("ws4"));
});

test("long chains are pulled a page at a time", async () => {
  const { nodes } = mesh([["ws4", ws4], ["ws15", ws15]]);
  for (let i = 0; i < PAGE + 5; i++) nodes.ws4!.append("note", { i });
  expect((await nodes.ws15!.pullOnce())[0]).toMatchObject({ ok: true, appended: PAGE + 5 });
});

test("a page is cut by size, so large entries never exceed what a peer fetch accepts", async () => {
  const { nodes } = mesh([["ws4", ws4], ["ws15", ws15]]);
  for (let i = 0; i < 60; i++) nodes.ws4!.append("note", { pad: "x".repeat(15_000), i });
  const page = nodes.ws4!.entries("ws4", 0, PAGE);
  expect(page.more).toBe(true);
  expect(page.entries.length).toBeLessThan(60);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  expect((await nodes.ws15!.pullOnce())[0]).toMatchObject({ ok: true, appended: 60 });
});

test("tampered, forged, forked, gapped and self-claimed entries are refused", () => {
  const { nodes } = mesh([["ws4", ws4], ["ws15", ws15]]);
  const e1 = nodes.ws4!.append("note", { n: 1 });
  const e2 = nodes.ws4!.append("note", { n: 2 });
  const b = nodes.ws15!;
  const first = (r: ReturnType<LedgerUseCases["receive"]>) => r.refused[0]?.kind ?? "ok";
  // Edited data, signature kept.
  expect(first(b.receive([{ ...e1, body: { ...e1.body, data: { n: 9 } } }]))).toBe("signature");
  // Signed by someone else.
  expect(first(b.receive([intruder.sign(e1.body)]))).toBe("forbidden");
  // ws15 signs an entry claiming to be ws4's.
  expect(first(b.receive([ws15.sign(e1.body)]))).toBe("forbidden");
  // Entry 2 before entry 1.
  expect(first(b.receive([e2]))).toBe("stale");
  expect(b.receive([e1, e2])).toMatchObject({ appended: 2, refused: [] });
  // Same entry again is a no-op.
  expect(b.receive([e2])).toMatchObject({ held: 1, refused: [] });
  // ws4 rewrites history: a different, validly signed entry #2.
  const fork = ws4.sign({ ...e2.body, data: { n: "rewritten" } });
  expect(first(b.receive([fork]))).toBe("fork");
  // A valid signature on an entry whose prev skips the chain.
  const e3bad = ws4.sign({ ...e2.body, seq: 3, prev: "f".repeat(64) });
  expect(first(b.receive([e3bad]))).toBe("fork");
  // A peer offering entries in ws15's own name that ws15 never wrote.
  expect(first(b.receive([ws15.sign({ ...e1.body, host: "ws15" })]))).toBe("fork");
  expect(b.head("ws4")!.seq).toBe(2);
});

test("a refused entry stops the batch, so later entries from that peer are not judged against a broken chain", () => {
  const { nodes } = mesh([["ws4", ws4], ["ws15", ws15]]);
  const e1 = nodes.ws4!.append("note", { n: 1 });
  const e2 = nodes.ws4!.append("note", { n: 2 });
  const r = nodes.ws15!.receive([{ ...e1, sig: e2.sig }, e1, e2]);
  expect(r).toMatchObject({ appended: 0 });
  expect(r.refused).toHaveLength(1);
});

test("a host not in the membership under its key does not write", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const stray = ledgerUseCases({ store: new LedgerStore(new Database(":memory:")), membership: () => members([["ws4", ws4]]), operatorKey: operator.publicKey, self: { name: "ws4", signer: intruder }, hostLive: () => false, fetchEntries: async () => ({ entries: [], more: false }) });
  stray.acceptOwnChain();
  expect(() => stray.append("note", {})).toThrow("not a member under this key");
  // An entry over the data cap is refused before it is signed or stored.
  expect(() => nodes.ws4!.append("note", { pad: "é".repeat(9000) })).toThrow("entry data is over");
  expect(nodes.ws4!.append("note", {}).body.seq).toBe(1);
});

test("a host that lost its database takes its chain back from peers before writing, so it does not fork", async () => {
  const { nodes, down, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  for (let i = 0; i < 3; i++) nodes.ws4!.append("note", { i });
  await nodes.ws15!.pullOnce();
  // ws4 comes back with an empty database and the same key.
  const fresh = make("ws4", ws4, new LedgerStore(new Database(":memory:")), false);
  const blank = ledgerUseCases({ store: new LedgerStore(new Database(":memory:")), membership: () => members([["ws4", ws4], ["ws15", ws15]]), operatorKey: operator.publicKey, self: { name: "ws4", signer: ws4 }, hostLive: () => false, fetchEntries: async () => { throw new Error("unused"); } });
  expect(() => blank.append("note", {})).toThrow("has not recovered its own log");
  down.add("ws15");
  expect(await fresh.recoverOwnChain()).toMatchObject({ done: false });
  expect(fresh.writable()).toContain("has not recovered");
  down.delete("ws15");
  expect(await fresh.recoverOwnChain()).toEqual({ done: true, appended: 3, failed: [] });
  expect(fresh.append("note", { after: "recovery" }).body.seq).toBe(4);
  expect((await nodes.ws15!.pullOnce())[0]).toMatchObject({ ok: true, appended: 1, refused: [] });
  // After recovery, a peer offering a different own entry is a fork alarm, not a rebuild.
  const other = ws4.sign({ ...fresh.entries("ws4", 0, 1).entries[0]!.body, data: { other: true } });
  expect(fresh.receive([other]).refused[0]?.kind).toBe("fork");
});

test("recovery is not done while a peer still has pages, refuses an entry, or is down", async () => {
  const { nodes, make, down } = mesh([["ws4", ws4], ["ws15", ws15]]);
  for (let i = 0; i < PAGE * 2 + 3; i++) nodes.ws4!.append("note", { i });
  await nodes.ws15!.pullOnce();
  const fresh = make("ws4", ws4, new LedgerStore(new Database(":memory:")), false);
  const realFetch = nodes.ws15!.entries;
  expect(await fresh.recoverOwnChain()).toMatchObject({ done: true, appended: PAGE * 2 + 3 });
  // Refusal keeps it open.
  const other = make("ws4", ws4, new LedgerStore(new Database(":memory:")), false);
  nodes.ws15!.entries = (h, a, l) => { const p = realFetch(h, a, l); return { ...p, entries: p.entries.map((e, i) => (i === 1 ? { ...e, sig: p.entries[0]!.sig } : e)) }; };
  const r2 = await other.recoverOwnChain();
  expect(r2.done).toBe(false);
  expect(r2.failed[0]).toContain("refused");
  expect(other.writable()).toContain("has not recovered");
  nodes.ws15!.entries = realFetch;
  down.add("ws15");
  expect((await other.recoverOwnChain()).done).toBe(false);
  down.delete("ws15");
  expect((await other.recoverOwnChain()).done).toBe(true);
  expect(other.head("ws4")).toEqual(nodes.ws15!.head("ws4"));
});

test("recovery that runs out of pages for a round is not done until a later round finishes", async () => {
  const { nodes, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  const n = RECOVERY_PAGES + 5;
  for (let i = 0; i < n; i++) nodes.ws4!.append("note", { i });
  await nodes.ws15!.pullOnce();
  const fresh = make("ws4", ws4, new LedgerStore(new Database(":memory:")), false);
  // One entry per page, so one round's page budget cannot cover the chain.
  const real = nodes.ws15!.entries;
  nodes.ws15!.entries = (h, a, l) => { const p = real(h, a, l); return { entries: p.entries.slice(0, 1), more: p.entries.length > 1 || p.more }; };
  const first = await fresh.recoverOwnChain();
  expect(first).toMatchObject({ done: false, appended: RECOVERY_PAGES, failed: ["ws15: more entries to copy"] });
  expect(fresh.writable()).toContain("has not recovered");
  expect(await fresh.recoverOwnChain()).toMatchObject({ done: true, appended: 5 });
  expect(fresh.head("ws4")!.seq).toBe(n);
});

test("a host does not write a seq its key history hands to another key", async () => {
  const { nodes, stores, m, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  nodes.ws4!.append("note", { n: 1 });
  const ws4b = signerFromPem(newKeyPem());
  // The operator says the old key wrote up to #3, but it wrote only #1.
  m.current = { ...m.current, version: 2, hosts: [{ name: "ws4", key: ws4b.publicKey, url: url("ws4"), history: [{ key: ws4.publicKey, untilSeq: 3 }] }, { name: "ws15", key: ws15.publicKey, url: url("ws15") }] };
  const rekeyed = make("ws4", ws4b, stores.ws4);
  expect(rekeyed.writable()).toContain("does not give ws4#2 to this key");
  expect(() => rekeyed.append("note", {})).toThrow("does not give ws4#2");
});

test("a re-keyed host that lost its database recovers its old-key entries, then writes with the new key", async () => {
  const { nodes, m, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  nodes.ws4!.append("note", { n: 1 });
  nodes.ws4!.append("note", { n: 2 });
  await nodes.ws15!.pullOnce();
  const ws4b = signerFromPem(newKeyPem());
  m.current = { ...m.current, version: 2, hosts: [{ name: "ws4", key: ws4b.publicKey, url: url("ws4"), history: [{ key: ws4.publicKey, untilSeq: 2 }] }, { name: "ws15", key: ws15.publicKey, url: url("ws15") }] };
  const fresh = make("ws4", ws4b, new LedgerStore(new Database(":memory:")), false);
  expect(await fresh.recoverOwnChain()).toMatchObject({ done: true, appended: 2 });
  expect(fresh.append("note", { n: 3 }).signer).toBe(ws4b.publicKey);
  expect((await nodes.ws15!.pullOnce())[0]).toMatchObject({ ok: true, appended: 1, refused: [] });
  // The current key may not sign an old seq.
  const early = make("ws30", signerFromPem(newKeyPem()));
  expect(early.receive([ws4b.sign(nodes.ws15!.entries("ws4", 0, 1).entries[0]!.body)]).refused[0]?.kind).toBe("forbidden");
});

test("a brand new host whose peers hold nothing of it becomes ready", async () => {
  const { make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  const fresh = make("ws4", ws4, new LedgerStore(new Database(":memory:")), false);
  expect(await fresh.recoverOwnChain()).toEqual({ done: true, appended: 0, failed: [] });
  expect(fresh.append("note", {}).body.seq).toBe(1);
});

test("a re-keyed host's earlier entries stay checkable by a host that joins later", async () => {
  const { nodes, stores, m, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  nodes.ws4!.append("note", { n: 1 });
  nodes.ws4!.append("note", { n: 2 });
  await nodes.ws15!.pullOnce();
  // ws4 gets a new key and keeps its database; the operator lists the old key for entries up to #2.
  const ws4b = signerFromPem(newKeyPem());
  m.current = { ...m.current, version: 2, hosts: [{ name: "ws4", key: ws4b.publicKey, url: url("ws4"), history: [{ key: ws4.publicKey, untilSeq: 2 }] }, { name: "ws15", key: ws15.publicKey, url: url("ws15") }, { name: "ws20", key: ws20.publicKey, url: url("ws20") }] };
  const rekeyed = make("ws4", ws4b, stores.ws4);
  expect(rekeyed.append("note", { n: 3 }).signer).toBe(ws4b.publicKey);
  const late = make("ws20", ws20);
  const outs = await late.pullOnce();
  expect(outs.every((o) => o.ok && o.refused.length === 0)).toBe(true);
  expect(late.head("ws4")).toEqual(rekeyed.head("ws4"));
  // An old-key entry past its span is refused.
  const forged = ws4.sign({ ...rekeyed.entries("ws4", 2, 1).entries[0]!.body });
  const fresh = make("ws21", signerFromPem(newKeyPem()));
  fresh.receive(rekeyed.entries("ws4", 0, 2).entries);
  expect(fresh.receive([forged]).refused[0]?.kind).toBe("forbidden");
  // Without the history, a joiner cannot accept the old entries.
  m.current = { ...m.current, version: 3, hosts: m.current.hosts.map((h) => (h.name === "ws4" ? { name: "ws4", key: ws4b.publicKey, url: url("ws4") } : h)) };
  const later = make("ws22", signerFromPem(newKeyPem()));
  expect(later.receive(rekeyed.entries("ws4", 0, 1).entries).refused[0]?.kind).toBe("forbidden");
});

test("a retired host's log can still be copied and checked, and nothing new from it is accepted", async () => {
  const { nodes, m, make } = mesh([["ws4", ws4], ["ws15", ws15]]);
  nodes.ws4!.append("note", { n: 1 });
  await nodes.ws15!.pullOnce();
  m.current = { ...m.current, version: 2, hosts: [{ name: "ws15", key: ws15.publicKey, url: url("ws15") }, { name: "ws20", key: ws20.publicKey, url: url("ws20") }], retired: [{ name: "ws4", history: [{ key: ws4.publicKey, untilSeq: 1 }] }] };
  const late = make("ws20", ws20);
  expect((await late.pullOnce())[0]).toMatchObject({ peer: "ws15", ok: true, appended: 1, refused: [] });
  const next = ws4.sign({ ...nodes.ws15!.entries("ws4", 0, 1).entries[0]!.body, seq: 2, prev: late.head("ws4")!.hash });
  expect(late.receive([next]).refused[0]?.kind).toBe("forbidden");
});

test("swarm events are mirrored once, in order, across calls", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const events = Array.from({ length: PAGE + 3 }, (_, i) => ({ seq: i + 1, runId: "r1", unitId: null, kind: "k", actor: "a", detail: "", at: "2026-12-01T10:00:00.000Z" }));
  const read = (after: number, limit: number) => events.filter((e) => e.seq > after).slice(0, limit);
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(PAGE + 3);
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(0);
  events.push({ ...events[0]!, seq: PAGE + 4 });
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(1);
  const all = nodes.ws4!.entries("ws4", 0, PAGE).entries.concat(nodes.ws4!.entries("ws4", PAGE, PAGE).entries);
  expect(all.map((e) => (e.body.data as { seq: number }).seq)).toEqual(events.map((e) => e.seq));
});

test("a swarm event with a huge detail is logged as an excerpt with a hash, and the mirror goes on", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const huge = "\u0001".repeat(50_000);
  const events = [
    { seq: 1, runId: "r1", unitId: null, kind: "decomposition_proposed", actor: "c", detail: huge, at: "2026-12-01T10:00:00.000Z" },
    { seq: 2, runId: "r1", unitId: null, kind: "k", actor: "a", detail: "next", at: "2026-12-01T10:00:00.000Z" },
  ];
  expect(nodes.ws4!.mirrorSwarm((after) => events.filter((e) => e.seq > after))).toBe(2);
  const [first, second] = nodes.ws4!.entries("ws4", 0, 2).entries;
  const d = first!.body.data as { detail: string; detailChars: number; detailSha256: string };
  expect(d.detailChars).toBe(50_000);
  expect(d.detailSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(d.detail.length).toBeLessThan(50_000);
  expect((second!.body.data as { detail: string }).detail).toBe("next");
});

test("a mirrored event and its cursor are stored together", () => {
  const { nodes, stores } = mesh([["ws4", ws4]]);
  const events = [{ seq: 1, runId: "r1", unitId: null, kind: "k", actor: "a", detail: "", at: "2026-12-01T10:00:00.000Z" }];
  const store = stores.ws4!;
  const real = store.setCursor.bind(store);
  store.setCursor = (name, value) => { if (name === "swarm") throw new Error("crash after append"); real(name, value); };
  expect(() => nodes.ws4!.mirrorSwarm(() => events)).toThrow("crash after append");
  expect(nodes.ws4!.head("ws4")).toBeNull();
});

test("gate decisions count only with the operator's signature, for this host, before they expire", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const body = { kind: "gate", host: "ws4", runId: "r1", move: "approve", expectedState: "awaiting_approval", expectedRevision: 7, issuedAt: "2026-12-01T09:59:00.000Z", expiresAt: "2026-12-01T10:15:00.000Z", note: "ok" };
  expect(nodes.ws4!.checkGate(operator.sign(body)).decision).toEqual(body as never);
  expect(() => nodes.ws4!.checkGate(ws4.sign(body))).toThrow("not signed by the operator key");
  expect(() => nodes.ws4!.checkGate({ ...operator.sign(body), body: { ...body, expectedRevision: 8 } })).toThrow("signature does not match");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, extra: 1 }))).toThrow("unknown fields");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, host: "ws15" }))).toThrow("is for host ws15");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, expiresAt: "2026-12-01T09:59:30.000Z" }))).toThrow("expired at");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, expiresAt: "2026-12-03T10:00:00.000Z" }))).toThrow("must expire within");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, issuedAt: "2026-12-01T10:05:00.000Z" }))).toThrow("issued in the future");
});
