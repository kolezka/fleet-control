import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LedgerStore } from "../data/ledger.ts";
import { newKeyPem, signerFromPem, type Signer } from "../data/host-key.ts";
import type { Membership } from "../domain/mesh.ts";
import { ledgerUseCases, PAGE, type LedgerUseCases } from "./ledger.ts";

const operator = signerFromPem(newKeyPem());
const ws4 = signerFromPem(newKeyPem());
const ws15 = signerFromPem(newKeyPem());
const ws20 = signerFromPem(newKeyPem());
const intruder = signerFromPem(newKeyPem());
const url = (n: string) => `http://${n}.test/`;
const members = (hosts: [string, Signer][]): Membership => ({ kind: "membership", version: 1, issuedAt: "2026-12-01T09:00:00.000Z", hosts: hosts.map(([name, s]) => ({ name, key: s.publicKey, url: url(name) })) });

function mesh(hosts: [string, Signer][]) {
  const m = members(hosts);
  const nodes: Record<string, LedgerUseCases> = {};
  const down = new Set<string>();
  for (const [name, signer] of hosts) {
    nodes[name] = ledgerUseCases({
      store: new LedgerStore(new Database(":memory:")), membership: () => m, operatorKey: operator.publicKey, self: { name, signer },
      fetchEntries: async (u) => {
        const x = new URL(u);
        const peer = hosts.find(([n]) => u.startsWith(url(n)))![0];
        if (down.has(peer)) throw new Error(`ECONNREFUSED ${peer}`);
        return { entries: nodes[peer]!.entries(x.searchParams.get("host")!, Number(x.searchParams.get("after")), Number(x.searchParams.get("limit"))) };
      },
    });
  }
  return { nodes, down };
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
  expect(first(b.receive([fork]))).toBe("signature");
  // A valid signature on an entry whose prev skips the chain.
  const e3bad = ws4.sign({ ...e2.body, seq: 3, prev: "f".repeat(64) });
  expect(first(b.receive([e3bad]))).toBe("signature");
  // A peer offering entries in ws15's own name that ws15 never wrote.
  expect(first(b.receive([ws15.sign({ ...e1.body, host: "ws15" })]))).toBe("forbidden");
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
  const stray = ledgerUseCases({ store: new LedgerStore(new Database(":memory:")), membership: () => members([["ws4", ws4]]), operatorKey: operator.publicKey, self: { name: "ws4", signer: intruder }, fetchEntries: async () => ({ entries: [] }) });
  expect(() => stray.append("note", {})).toThrow("not a member under this key");
  expect(nodes.ws4!.append("note", {}).body.seq).toBe(1);
});

test("swarm events are mirrored once, in order, across calls", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const events = Array.from({ length: PAGE + 3 }, (_, i) => ({ seq: i + 1, runId: "r1", unitId: null, kind: "k", actor: "a", detail: "", at: "2026-12-01T10:00:00.000Z" }));
  const read = (after: number, limit: number) => events.filter((e) => e.seq > after).slice(0, limit);
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(PAGE + 3);
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(0);
  events.push({ ...events[0]!, seq: PAGE + 4 });
  expect(nodes.ws4!.mirrorSwarm(read)).toBe(1);
  const all = nodes.ws4!.entries("ws4", 0, PAGE).concat(nodes.ws4!.entries("ws4", PAGE, PAGE));
  expect(all.map((e) => (e.body.data as { seq: number }).seq)).toEqual(events.map((e) => e.seq));
});

test("gate decisions count only with the operator's signature", () => {
  const { nodes } = mesh([["ws4", ws4]]);
  const body = { kind: "gate", runId: "r1", move: "approve", expectedState: "awaiting_approval", expectedRevision: 7, issuedAt: "2026-12-01T10:00:00.000Z", note: "ok" };
  expect(nodes.ws4!.checkGate(operator.sign(body)).decision).toEqual(body as never);
  expect(() => nodes.ws4!.checkGate(ws4.sign(body))).toThrow("not signed by the operator key");
  expect(() => nodes.ws4!.checkGate({ ...operator.sign(body), body: { ...body, expectedRevision: 8 } })).toThrow("signature does not match");
  expect(() => nodes.ws4!.checkGate(operator.sign({ ...body, extra: 1 }))).toThrow("unknown fields");
});
