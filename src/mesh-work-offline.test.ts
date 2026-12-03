// Mesh-wide offers, advisory bids and workers on another host (spec 5.3/5.4), over two loopback host services.
// The run lives on ws4; its worker lives on ws15. Every step travels only through the signed logs.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Auth, parseTokens, tokenLine } from "./auth.ts";
import { Commands } from "./data/commands.ts";
import { Deliverer } from "./application/delivery.ts";
import { Store } from "./data/store.ts";
import { parseWork } from "./domain/ledger.ts";
import { MeshStore } from "./data/mesh.ts";
import { LedgerStore } from "./data/ledger.ts";
import { SwarmStore } from "./data/swarm.ts";
import { newKeyPem, signerFromPem } from "./data/host-key.ts";
import { snapshotFetcher } from "./data/mesh-fetch.ts";
import { meshUseCases, type MeshUseCases } from "./application/mesh.ts";
import { ledgerUseCases, type LedgerUseCases } from "./application/ledger.ts";
import { swarmUseCases, type SwarmCaller, type SwarmUseCases } from "./application/swarm.ts";
import type { Membership } from "./domain/mesh.ts";
import { serve } from "./server.ts";

const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const TOKENS = { operator: "operator-token-0123456789", agent: "agent-token-0123456789ab", viewer: "viewer-token-0123456789a" };
const operatorKey = signerFromPem(newKeyPem());
type Host = { name: string; mesh: MeshUseCases; ledger: LedgerUseCases; swarm: SwarmUseCases; store: LedgerStore; server: ReturnType<typeof serve>; signer: ReturnType<typeof signerFromPem> };
const hosts: Host[] = [];
const hidden = new Set<string>(); // hosts the fixture treats as not seen live

function start(name: string, offer: { harnesses: string[]; models: string[] }): Host {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const commands = new Commands(store.db);
  const signer = signerFromPem(newKeyPem());
  const fetchJson = snapshotFetcher(TOKENS.viewer);
  const ledgerStore = new LedgerStore(db);
  const mesh = meshUseCases({ store: new MeshStore(db), operatorKey: operatorKey.publicKey, self: { name, signer }, describe: () => ({ ...offer, maxAgents: 2, runningAgents: 0 }), fetchSnapshot: fetchJson });
  const swarm = swarmUseCases(new SwarmStore(db), undefined, { selfHost: name, remoteIncarnation: (host, agent) => ledgerStore.announcedIncarnation(host, agent) });
  const ledger = ledgerUseCases({
    store: ledgerStore, membership: () => mesh.membership(), operatorKey: operatorKey.publicKey, self: { name, signer }, fetchEntries: fetchJson,
    hostLive: () => false,
    liveHosts: () => mesh.status().hosts.filter((h) => h.status === "live" && h.capability && !hidden.has(h.name)).map((h) => ({ name: h.name, harnesses: h.capability!.harnesses, models: h.capability!.models })),
    onCopiedWork: (host, seq, w) => { swarm.applyRemoteWork(host, seq, w); },
  });
  ledger.acceptOwnChain();
  const auth = new Auth(parseTokens(Object.entries(TOKENS).map(([role, t]) => tokenLine(`${role}-1`, t, role as "operator")).join("\n")));
  const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 0, stdout: "", stderr: "" })), mesh, ledger, swarm } }, 0, { auth });
  const h = { name, mesh, ledger, swarm, store: ledgerStore, server, signer };
  hosts.push(h);
  return h;
}

let a: Host, b: Host;
const op: SwarmCaller = { kind: "operator", name: "test" };
const TASK = { id: "t1", title: "t", acceptance: ["a"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 10, maxFixRounds: 1 } };
const C = "c".repeat(40);
// One round on a host: publish, gossip, mirror own swarm events, copy the other host's log.
const round = async (h: Host) => {
  h.mesh.publishSelf();
  await h.mesh.gossipOnce();
  h.ledger.mirrorSwarm((after, limit) => h.swarm.events(after, limit), 50, (runId) => h.swarm.snapshot(runId));
  return h.ledger.pullOnce();
};

let coord: { agent: string; incarnation: string; token: string };
let w1: { incarnation: string; token: string };

beforeAll(async () => {
  a = start("ws4", { harnesses: ["claude"], models: ["sonnet"] });
  b = start("ws15", { harnesses: ["claude", "dsh"], models: ["sonnet"] });
  const body: Membership = { kind: "membership", version: 1, issuedAt: new Date().toISOString(), hosts: [a, b].map((h) => ({ name: h.name, key: h.signer.publicKey, url: h.server.url.href })) };
  const m = operatorKey.sign(body);
  a.mesh.receive([m]); b.mesh.receive([m]);
  const c = a.swarm.startIncarnation(op, "coord");
  coord = { agent: "coord", ...c };
  a.swarm.createRun(op, { runId: "r1", task: TASK, coordinator: "coord" });
  const cc: SwarmCaller = { kind: "agent", role: "coordinator", credential: coord };
  const epoch = a.swarm.claimCoordinator(cc, "r1", 600).run.coordinatorEpoch;
  a.swarm.proposeDecomposition(cc, "r1", epoch, [
    { id: "u1", title: "needs dsh", ownedPaths: ["a"], dependsOn: [], verify: "true", needs: ["dsh"] },
    { id: "u2", title: "any host", ownedPaths: ["b"], dependsOn: [], verify: "true" },
    { id: "u3", title: "after u2", ownedPaths: ["c"], dependsOn: ["u2"], verify: "true" },
  ]);
  a.swarm.move(op, "r1", "approve_decomposition", null, "");
  w1 = b.swarm.startIncarnation(op, "w");
  for (let i = 0; i < 2; i++) { await round(a); await round(b); }
});
afterAll(() => { for (const h of hosts) h.server.stop(true); });

test("every host sees the same offers: ready units, the live hosts that fit their needs, nothing waiting", () => {
  for (const h of [a, b]) {
    const runs = h.ledger.offers().runs;
    expect(runs.map((r) => [r.runId, r.host, r.coordinator])).toEqual([["r1", "ws4", "coord"]]);
    expect(runs[0]!.units.map((u) => [u.id, u.needs, u.fits])).toEqual([["u1", ["dsh"], ["ws15"]], ["u2", [], ["ws4", "ws15"]]]);
  }
});

test("a bid is logged by the bidder's host, shows on the run's host, and assigns nothing", async () => {
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  expect(() => b.ledger.logBid("w", w1.incarnation, { runId: "r1", unitId: "u3", model: "sonnet", estimateMinutes: 30, note: "", expiresAt })).toThrow("not offered");
  expect(() => b.ledger.logBid("w", w1.incarnation, { runId: "r1", unitId: "u1", model: "sonnet", estimateMinutes: 30, note: "", expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString() })).toThrow("within 24 hours");
  b.ledger.logBid("w", w1.incarnation, { runId: "r1", unitId: "u1", model: "sonnet", estimateMinutes: 30, note: "has dsh", expiresAt });
  // A short bid by another agent lapses and drops out of the offers.
  const w9 = b.swarm.startIncarnation(op, "w9");
  b.ledger.logBid("w9", w9.incarnation, { runId: "r1", unitId: "u1", model: "haiku", estimateMinutes: 5, note: "", expiresAt: new Date(Date.now() + 150).toISOString() });
  await Bun.sleep(200);
  await a.ledger.pullOnce();
  const u1 = a.ledger.offers().runs[0]!.units.find((u) => u.id === "u1")!;
  expect(u1.bids.map((x) => [x.host, x.agent, x.estimateMinutes, x.note])).toEqual([["ws15", "w", 30, "has dsh"]]);
  expect(a.swarm.inspect("r1").units.find((u) => u.id === "u1")!.state).toBe("offered");
  // Only an agent with its incarnation token bids or relays.
  expect(() => b.swarm.requireAgent(op)).toThrow("only an agent");
  expect(() => b.swarm.requireAgent({ kind: "agent", role: "worker", credential: { agent: "w", incarnation: w1.incarnation, token: "x".repeat(40) } })).toThrow("not active");
});

test("assigning a worker on another host needs the incarnation its host's log announced", () => {
  expect(() => a.swarm.assign(op, "r1", "u1", null, { agent: "w@ws15", incarnation: crypto.randomUUID() })).toThrow("announced last");
  expect(() => a.swarm.assign(op, "r1", "u1", null, { agent: "nobody@ws15", incarnation: w1.incarnation })).toThrow("none copied here yet");
  expect(() => a.swarm.assign(op, "r1", "u1", null, { agent: "coord@ws4", incarnation: coord.incarnation })).toThrow("is this host");
  expect(() => a.swarm.transferCoordinator(op, "r1", { agent: "w@ws15", incarnation: w1.incarnation })).toThrow("agent@host names are for workers");
  const v = a.swarm.assign(op, "r1", "u1", null, { agent: "w@ws15", incarnation: w1.incarnation, seconds: 600 });
  expect(v.units.find((u) => u.id === "u1")!.lease).toMatchObject({ holder: "w@ws15", incarnation: w1.incarnation, epoch: 1 });
});

test("the remote worker sees its lease, starts and submits through its own host's log, fenced as usual", async () => {
  await round(a);
  await round(b);
  expect(b.ledger.assignedHere("w").map((x) => [x.runId, x.host, x.unit.id, x.unit.lease?.epoch])).toEqual([["r1", "ws4", "u1", 1]]);
  // Another agent of the same host has nothing leased.
  expect(b.ledger.assignedHere("w9")).toEqual([]);
  expect(() => b.ledger.relayWork("w", w1.incarnation, { runId: "nope", unitId: "u1", epoch: 1, action: "start" })).toThrow("no open run nope");
  expect(() => a.ledger.relayWork("coord", coord.incarnation, { runId: "r1", unitId: "u1", epoch: 1, action: "start" })).toThrow("held on this host");
  expect(() => b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u1", epoch: 1, action: "submit" })).toThrow("needs a branch");
  // Not leased to this agent in the copy held here: nothing is logged.
  const before = b.ledger.head("ws15")!.seq;
  expect(() => b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u2", epoch: 1, action: "start" })).toThrow("is not leased to w@ws15");
  expect(b.ledger.head("ws15")!.seq).toBe(before);
  b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u1", epoch: 1, action: "start" });
  // A wrong epoch is refused on the run's host and the refusal is an event there; the unit does not move.
  b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u1", epoch: 2, action: "heartbeat" });
  const r = b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u1", epoch: 1, action: "submit", branch: "w/u1", commit: C, evidence: "ok" });
  expect(r.holder).toBe("ws4");
  await a.ledger.pullOnce();
  const u1 = a.swarm.inspect("r1").units.find((u) => u.id === "u1")!;
  expect([u1.state, u1.branch, u1.commit, u1.epoch]).toEqual(["submitted", "w/u1", C, 1]);
  const events = a.swarm.events(0, 200, "r1").filter((e) => e.unitId === "u1").map((e) => [e.kind, e.actor.replace(/#\d+$/, "#n")]);
  expect(events.slice(-3)).toEqual([["running", "w@ws15 via ws15#n"], ["remote_refused", "w@ws15 via ws15#n"], ["submitted", "w@ws15 via ws15#n"]]);
});

test("a work entry must name its holding host", () => {
  expect(() => parseWork({ runId: "r1", unitId: "u1", agent: "w", incarnation: w1.incarnation, epoch: 1, action: "start" })).toThrow("names no holding host");
  expect(parseWork({ holder: "ws4", runId: "r1", unitId: "u1", agent: "w", incarnation: w1.incarnation, epoch: 1, action: "start" }).holder).toBe("ws4");
});

test("a work entry addressed to another holder is ignored, and a refused submit keeps its branch and commit", async () => {
  // A run with the same id on ws15, and an entry signed by ws15 naming ws15 as holder: ws4 must not apply it.
  const before = a.swarm.inspect("r1").units.find((u) => u.id === "u1")!;
  b.ledger.append("swarm.work", { holder: "ws15", runId: "r1", unitId: "u1", agent: "w", incarnation: w1.incarnation, epoch: 1, action: "heartbeat" });
  await a.ledger.pullOnce();
  const after = a.swarm.inspect("r1").units.find((u) => u.id === "u1")!;
  expect(after.lease).toEqual(before.lease);
  expect(a.swarm.events(0, 500, "r1").filter((e) => e.kind === "remote_refused").length).toBe(1);
  // A submit for a unit already submitted is refused; the refusal records what was sent.
  b.ledger.append("swarm.work", { holder: "ws4", runId: "r1", unitId: "u1", agent: "w", incarnation: w1.incarnation, epoch: 1, action: "submit", branch: "w/u1-late", commit: "d".repeat(40) });
  await a.ledger.pullOnce();
  const refused = a.swarm.events(0, 500, "r1").filter((e) => e.kind === "remote_refused").at(-1)!;
  expect(JSON.parse(refused.detail)).toMatchObject({ action: "submit", epoch: 1, branch: "w/u1-late", commit: "d".repeat(40) });
});

test("a newer incarnation on the worker's host fences relays from the old one once the run's host copies it", async () => {
  a.swarm.assign(op, "r1", "u2", null, { agent: "w@ws15", incarnation: w1.incarnation, seconds: 600 });
  await round(a); await round(b);
  const w2 = b.swarm.startIncarnation(op, "w");
  // The old incarnation's token is refused on its own host already.
  expect(() => b.swarm.requireAgent({ kind: "agent", role: "worker", credential: { agent: "w", ...w1 } })).toThrow("not active");
  // Before the new incarnation reaches this host's log, a relay with it is refused here, not sent to fail there.
  expect(() => b.ledger.relayWork("w", w2.incarnation, { runId: "r1", unitId: "u2", epoch: 1, action: "start" })).toThrow("not in this host's log yet");
  b.ledger.mirrorSwarm((after, limit) => b.swarm.events(after, limit), 50, (runId) => b.swarm.snapshot(runId));
  // The old incarnation can no longer relay from this host either.
  expect(() => b.ledger.relayWork("w", w1.incarnation, { runId: "r1", unitId: "u2", epoch: 1, action: "start" })).toThrow("not in this host's log yet");
  // An entry with it anyway (an old copy of the host) is refused where the run lives.
  b.ledger.append("swarm.work", { holder: "ws4", runId: "r1", unitId: "u2", agent: "w", incarnation: w1.incarnation, epoch: 1, action: "start" });
  await a.ledger.pullOnce();
  const u2 = a.swarm.inspect("r1").units.find((u) => u.id === "u2")!;
  expect(u2.state).toBe("leased");
  expect(a.swarm.events(0, 200, "r1").filter((e) => e.unitId === "u2").at(-1)).toMatchObject({ kind: "remote_refused", detail: expect.stringContaining("announced last") });
  expect(a.store.announcedIncarnation("ws15", "w")).toBe(w2.incarnation);
});

test("a run past a limit, or on a host not seen live, offers nothing", async () => {
  expect(a.ledger.offers().runs.map((r) => r.runId)).toEqual(["r1"]);
  // ws4 (the run's host) not seen live: its runs are not offered.
  hidden.add("ws4");
  expect(b.ledger.offers().runs).toEqual([]);
  hidden.delete("ws4");
  expect(b.ledger.offers().runs.map((r) => r.runId)).toEqual(["r1"]);
  a.swarm.recordSpend(op, "r1", null, 11, "over");
  await round(a); await round(b);
  expect(a.ledger.offers().runs).toEqual([]);
  expect(b.ledger.offers().runs).toEqual([]);
});

test("a submit after the lease expired still reaches the run's host, which refuses it and keeps branch and commit", async () => {
  a.swarm.createRun(op, { runId: "r2", task: TASK, coordinator: "coord" });
  const cc: SwarmCaller = { kind: "agent", role: "coordinator", credential: coord };
  const epoch = a.swarm.claimCoordinator(cc, "r2", 600).run.coordinatorEpoch;
  a.swarm.proposeDecomposition(cc, "r2", epoch, [{ id: "v1", title: "short lease", ownedPaths: ["v"], dependsOn: [], verify: "true" }]);
  a.swarm.move(op, "r2", "approve_decomposition", null, "");
  const inc = b.store.announcedIncarnation("ws15", "w")!;
  a.swarm.assign(op, "r2", "v1", null, { agent: "w@ws15", incarnation: inc, seconds: 1 });
  await Bun.sleep(1100);
  a.swarm.sweep("r2");
  await round(a); await round(b);
  expect(b.ledger.assignedHere("w").some((x) => x.runId === "r2")).toBe(false);
  // A heartbeat is refused here (no lease); a submit goes through so the result is not lost.
  expect(() => b.ledger.relayWork("w", inc, { runId: "r2", unitId: "v1", epoch: 1, action: "heartbeat" })).toThrow("is not leased");
  b.ledger.relayWork("w", inc, { runId: "r2", unitId: "v1", epoch: 1, action: "submit", branch: "w/v1", commit: C });
  await a.ledger.pullOnce();
  const v1 = a.swarm.inspect("r2").units[0]!;
  expect(v1.state).toBe("outcome_unknown");
  const ev = a.swarm.events(0, 500, "r2").filter((e) => e.kind === "remote_refused").at(-1)!;
  expect(JSON.parse(ev.detail)).toMatchObject({ action: "submit", branch: "w/v1", commit: C });
});

test("work addressed to the host a run moved from is handled by the adopting host, not dropped", () => {
  // A run created on ws15 and adopted by ws4 (the operator's move): ws4 answers work that names ws15.
  b.swarm.createRun(op, { runId: "r3", task: TASK, coordinator: "coord15" });
  a.swarm.adopt(op, b.swarm.snapshot("r3")!, "ws15", { issuedAt: new Date().toISOString(), sig: "s" }, "test move");
  const before = a.swarm.events(0, 1000, "r3").length;
  const w = { holder: "ws15", runId: "r3", unitId: "x1", agent: "w", incarnation: b.store.announcedIncarnation("ws15", "w")!, epoch: 1, action: "start" as const };
  expect(a.swarm.applyRemoteWork("ws15", 9999, w)).toBe("refused");
  expect(a.swarm.events(0, 1000, "r3").length).toBe(before + 1);
  // Work naming some other host is still not ours.
  expect(a.swarm.applyRemoteWork("ws15", 9999, { ...w, holder: "ws9" })).toBe("not_here");
});
