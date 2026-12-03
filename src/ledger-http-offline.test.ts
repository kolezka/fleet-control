// Two host services on loopback with membership, signed logs and swarm runs. A swarm run on one host is
// mirrored into its signed log, copied by the other over HTTP, and an operator-signed gate decision delivered
// with only an agent token moves the run and lands in the log.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Auth, parseTokens, tokenLine } from "./auth.ts";
import { Commands } from "./data/commands.ts";
import { Deliverer } from "./application/delivery.ts";
import { Store } from "./data/store.ts";
import { MeshStore } from "./data/mesh.ts";
import { entryHash, LedgerStore } from "./data/ledger.ts";
import { SwarmStore } from "./data/swarm.ts";
import { newKeyPem, signerFromPem, type Signer } from "./data/host-key.ts";
import { snapshotFetcher } from "./data/mesh-fetch.ts";
import { meshUseCases, type MeshUseCases } from "./application/mesh.ts";
import { ledgerUseCases, type LedgerUseCases } from "./application/ledger.ts";
import { swarmUseCases, type SwarmUseCases } from "./application/swarm.ts";
import type { Membership } from "./domain/mesh.ts";
import { serve } from "./server.ts";

const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const TOKENS = { operator: "operator-token-0123456789", agent: "agent-token-0123456789ab", viewer: "viewer-token-0123456789a" };
const operatorKey = signerFromPem(newKeyPem());
const intruder = signerFromPem(newKeyPem());

// Hosts the test reports live to the ledger, and a clock offset for the ledger only (lease checks).
const liveHosts = new Set<string>();
let skew = 0;
// Hosts whose next copied move throws, to check it is kept and retried instead of stalling replication.
const failMove = new Set<string>();
type Host = { name: string; signer: Signer; mesh: MeshUseCases; ledger: LedgerUseCases; swarm: SwarmUseCases; server: ReturnType<typeof serve> };
const hosts: Host[] = [];

function start(name: string): Host {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const commands = new Commands(store.db);
  const signer = signerFromPem(newKeyPem());
  const fetchJson = snapshotFetcher(TOKENS.viewer);
  const mesh = meshUseCases({ store: new MeshStore(db), operatorKey: operatorKey.publicKey, self: { name, signer }, describe: () => ({ harnesses: [], models: [], maxAgents: 1, runningAgents: 0 }), fetchSnapshot: fetchJson });
  const swarm = swarmUseCases(new SwarmStore(db));
  const ledger = ledgerUseCases({ store: new LedgerStore(db), membership: () => mesh.membership(), operatorKey: operatorKey.publicKey, self: { name, signer }, fetchEntries: fetchJson, onMovedAway: (runId, to, by, move) => { if (failMove.has(name)) throw new Error("test: move not applied"); swarm.markMoved(runId, to, by, move); }, onCopiedEvent: (host, seq, ev) => swarm.noteCopiedEvent(host, seq, ev), hostLive: (host) => liveHosts.has(host), now: () => new Date(Date.now() + skew) });
  ledger.acceptOwnChain();
  const auth = new Auth(parseTokens(Object.entries(TOKENS).map(([role, t]) => tokenLine(`${role}-1`, t, role as "operator")).join("\n")));
  const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 0, stdout: "", stderr: "" })), mesh, ledger, swarm } }, 0, { auth });
  const h = { name, signer, mesh, ledger, swarm, server };
  hosts.push(h);
  return h;
}

let a: Host, b: Host;
beforeAll(() => {
  a = start("ws4"); b = start("ws15");
  const body: Membership = { kind: "membership", version: 1, issuedAt: new Date().toISOString(), hosts: [a, b].map((h) => ({ name: h.name, key: h.signer.publicKey, url: h.server.url.href })) };
  const m = operatorKey.sign(body);
  a.mesh.receive([m]); b.mesh.receive([m]);
});
afterAll(() => { for (const h of hosts) h.server.stop(true); });

const op = { kind: "operator" as const, name: "test" };
const TASK = { id: "t1", title: "t", acceptance: ["a"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 10, maxFixRounds: 1 } };
const gate = (h: Host, token: string, doc: unknown, runId = "r1") =>
  fetch(`${h.server.url}api/swarm/runs/${runId}/signed-gate`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(doc) });

test("swarm events go into the host's signed log and the other host copies them over HTTP", async () => {
  a.swarm.startIncarnation(op, "coord");
  a.swarm.createRun(op, { runId: "r1", task: TASK, coordinator: "coord" });
  const mirrored = a.ledger.mirrorSwarm((after, limit) => a.swarm.events(after, limit));
  expect(mirrored).toBeGreaterThanOrEqual(2);
  const [pull] = await b.ledger.pullOnce();
  expect(pull).toMatchObject({ peer: "ws4", ok: true, appended: mirrored, refused: [] });
  expect(b.ledger.head("ws4")).toEqual(a.ledger.head("ws4"));
  const heads = await fetch(`${b.server.url}api/ledger/heads`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } });
  expect(((await heads.json()) as { heads: unknown[] }).heads).toEqual([a.ledger.head("ws4")]);
  const page = await fetch(`${b.server.url}api/ledger/entries?host=ws4&after=0&limit=1`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } });
  expect(await page.json()).toMatchObject({ more: true });
  expect((await fetch(`${b.server.url}api/ledger/entries?host=ws4&after=-1`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } })).status).toBe(400);
});

test("a gate decision counts by the operator key's signature, not by the token that delivers it", async () => {
  const run = a.swarm.inspect("r1").run;
  const t = Date.now();
  const decision = { kind: "gate", host: "ws4", runId: "r1", move: "stop", expectedState: run.state, expectedRevision: run.revision, issuedAt: new Date(t - 1000).toISOString(), expiresAt: new Date(t + 600_000).toISOString(), note: "drill" };
  // Signed for another host: the same run id there must not move.
  expect((await gate(a, TOKENS.agent, operatorKey.sign({ ...decision, host: "ws15" }))).status).toBe(403);
  // A host that cannot log the decision refuses it before moving the run.
  const real = a.ledger.writable;
  a.ledger.writable = () => "test: log not writable";
  expect((await gate(a, TOKENS.agent, operatorKey.sign(decision))).status).toBe(503);
  a.ledger.writable = real;
  // Logging fails inside the move: the move is rolled back with it.
  const realLog = a.ledger.logGate;
  a.ledger.logGate = () => { throw new Error("test: log write failed"); };
  expect((await gate(a, TOKENS.agent, operatorKey.sign(decision))).status).toBe(500);
  a.ledger.logGate = realLog;
  expect(a.swarm.inspect("r1").run.revision).toBe(run.revision);
  expect((await gate(a, TOKENS.viewer, operatorKey.sign(decision))).status).toBe(403);
  const forged = await gate(a, TOKENS.agent, intruder.sign(decision));
  expect(forged.status).toBe(403);
  expect((await gate(a, TOKENS.agent, { ...operatorKey.sign(decision), body: { ...decision, move: "approve" } })).status).toBe(400);
  expect((await gate(a, TOKENS.agent, operatorKey.sign(decision), "r2")).status).toBe(400);
  const before = a.ledger.head("ws4")!.seq;
  const ok = await gate(a, TOKENS.agent, operatorKey.sign(decision));
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { run: { state: string } }).run.state).toBe("stopped");
  // Replaying the same signed decision is stale: the run moved past the revision it names.
  expect((await gate(a, TOKENS.agent, operatorKey.sign(decision))).status).toBe(409);
  const logged = a.ledger.entries("ws4", before, 10).entries.find((e) => e.body.type === "swarm.gate")!;
  expect((logged.body.data as { decision: { signer: string } }).decision.signer).toBe(operatorKey.publicKey);
  expect((await b.ledger.pullOnce())[0]).toMatchObject({ ok: true, refused: [] });
  expect(b.ledger.head("ws4")).toEqual(a.ledger.head("ws4"));
});

// Phase 6: the host holding a run is lost. Its log, copied by a peer, carries the run's state; an operator-signed
// decision moves the run to the peer, frozen, and workers' leases there end unknown, never rerun. When the old
// host comes back, it learns of the move from the peer's log and refuses every further write to its copy.
test("a run whose host is lost is taken over by another host only by operator decision, and the old copy stops", async () => {
  const snap = (h: Host) => (runId: string) => h.swarm.snapshot(runId);
  const mirror = (h: Host) => h.ledger.mirrorSwarm((after, limit) => h.swarm.events(after, limit), 50, snap(h));
  const coord = a.swarm.startIncarnation(op, "coord2");
  const w1 = a.swarm.startIncarnation(op, "w1");
  a.swarm.createRun(op, { runId: "r6", task: TASK, coordinator: "coord2" });
  const c = { kind: "agent" as const, role: "coordinator" as const, credential: { agent: "coord2", ...coord } };
  const w = { kind: "agent" as const, role: "worker" as const, credential: { agent: "w1", ...w1 } };
  const e = a.swarm.claimCoordinator(c, "r6", 60).run.coordinatorEpoch;
  a.swarm.proposeDecomposition(c, "r6", e, [{ id: "u1", title: "one", ownedPaths: ["a"], dependsOn: [], verify: "true" }, { id: "u2", title: "two", ownedPaths: ["b"], dependsOn: [], verify: "true" }]);
  a.swarm.answerGate(op, "r6", "approve_decomposition", { state: "awaiting_decomposition_gate", revision: a.swarm.inspect("r6").run.revision });
  mirror(a);
  // The unit snapshot of the assignment, logged before the run snapshot that completes it: a move point between
  // the two takes the previous complete state, never a run with half-updated units.
  a.swarm.assign(c, "r6", "u1", e, { agent: "w1", incarnation: w1.incarnation, seconds: 600 });
  mirror(a);
  await b.ledger.pullOnce();
  const head = b.ledger.head("ws4")!;
  const t = Date.now();
  const decision = { kind: "rehome", runId: "r6", from: "ws4", to: "ws15", fromSeq: head.seq, fromHash: head.hash, issuedAt: new Date(t - 1000).toISOString(), expiresAt: new Date(t + 900_000).toISOString(), note: "ws4 lost" };
  const unitEntry = b.ledger.entries("ws4", 0, 500).entries.find((x) => x.body.type === "swarm.unit" && (x.body.data as { unit: { state: string } }).unit.state === "leased")!;
  skew = 120_000;
  const mid = b.ledger.checkRehome(operatorKey.sign({ ...decision, fromSeq: unitEntry.body.seq, fromHash: entryHash(unitEntry.body) }));
  expect(mid.units.map((u) => [u.id, u.state])).toEqual([["u1", "offered"], ["u2", "offered"]]);
  // A run snapshot whose manifest does not match the unit snapshots before it is not a complete state.
  a.ledger.append("swarm.run", { run: { ...a.swarm.snapshot("r6")!.run, revision: 999 }, manifest: { count: 2, digest: "0".repeat(64) } });
  await b.ledger.pullOnce();
  const torn = b.ledger.head("ws4")!;
  expect(b.ledger.checkRehome(operatorKey.sign({ ...decision, fromSeq: torn.seq, fromHash: torn.hash })).run.revision).not.toBe(999);
  skew = 0;
  // After the cut, ws4 still took a write from its worker; ws15 has it but it was not part of the move.
  a.swarm.start(w, "r6", "u1", 1);
  mirror(a);
  // The coordinator renews after the cut. The decision names the older entry, but the newest held lease counts.
  a.swarm.renewCoordinator(c, "r6", e, 600);
  mirror(a);
  await b.ledger.pullOnce();
  const post = (h: Host, token: string, doc: unknown, runId = "r6") => fetch(`${h.server.url}api/swarm/runs/${runId}/rehome`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(doc) });
  expect((await post(b, TOKENS.viewer, operatorKey.sign(decision))).status).toBe(403);
  expect((await post(b, TOKENS.agent, intruder.sign(decision))).status).toBe(403);
  expect((await post(a, TOKENS.agent, operatorKey.sign(decision))).status).toBe(403);
  const refusal = async (r: Promise<Response>) => { const x = await r; return [x.status, ((await x.json()) as { error: { message: string } }).error.message]; };
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign({ ...decision, fromHash: "f".repeat(64) })))).toEqual([409, expect.stringContaining("another hash than the decision names")]);
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign({ ...decision, fromSeq: head.seq + 50 })))).toEqual([409, expect.stringContaining("wait for replication")]);
  expect((await post(b, TOKENS.agent, operatorKey.sign({ ...decision, runId: "nope" }), "nope")).status).toBe(400);
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign({ ...decision, issuedAt: new Date(t - 7200_000).toISOString(), expiresAt: new Date(t - 1000).toISOString() })))).toEqual([409, expect.stringContaining("rehome decision expired")]);
  expect((await post(b, TOKENS.agent, operatorKey.sign({ ...decision, expiresAt: new Date(t + 25 * 3600_000).toISOString() }))).status).toBe(400);
  // A host that still answers is not lost: nothing is moved off it.
  liveHosts.add("ws4");
  const live = await post(b, TOKENS.agent, operatorKey.sign(decision));
  expect([live.status, ((await live.json()) as { error: { message: string } }).error.message]).toEqual([403, "ws4 is live; a run is moved only off a host that is lost"]);
  liveHosts.delete("ws4");
  // The coordinator lease in the snapshot still runs: wait for it to end.
  const leased = await post(b, TOKENS.agent, operatorKey.sign(decision));
  expect([leased.status, ((await leased.json()) as { error: { message: string } }).error.message]).toEqual([409, expect.stringContaining("coordinator lease of run r6 runs until")]);
  // Past the lease at the move point but within the renewed one: still refused.
  skew = 120_000;
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign(decision)))).toEqual([409, expect.stringContaining("coordinator lease of run r6 runs until")]);
  // Within 30 s of the renewed lease's end: still refused (clock skew between hosts).
  skew = 610_000;
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign(decision)))).toEqual([409, expect.stringContaining("for clock skew")]);
  skew = 700_000;
  // A lease whose end cannot be read is not taken as ended.
  const held = a.swarm.snapshot("r6")!.run;
  a.ledger.append("swarm.run", { run: { ...held, coordinator: { ...held.coordinator!, expiresAt: "not a date" } }, manifest: { count: 0, digest: "0".repeat(64) } });
  await b.ledger.pullOnce();
  expect(await refusal(post(b, TOKENS.agent, operatorKey.sign(decision)))).toEqual([400, expect.stringContaining("has no readable end")]);
  a.ledger.append("swarm.run", { run: held, manifest: { count: 0, digest: "0".repeat(64) } });
  await b.ledger.pullOnce();
  expect((await post(b, TOKENS.agent, operatorKey.sign(decision), "other")).status).toBe(400);
  expect(b.swarm.list(100).some((r) => r.id === "r6")).toBe(false);
  const res = await post(b, TOKENS.agent, operatorKey.sign(decision));
  expect(res.status).toBe(200);
  const taken = (await res.json()) as { run: { state: string; frozenFrom: string; coordinator: unknown; movedFrom: string }; units: { id: string; state: string; lease: unknown; epoch: number }[] };
  expect(taken.run).toMatchObject({ state: "frozen", frozenFrom: "running", coordinator: null, movedFrom: "ws4" });
  expect(taken.units.find((u) => u.id === "u1")).toMatchObject({ state: "outcome_unknown", lease: null, epoch: 1 });
  expect(taken.units.find((u) => u.id === "u2")).toMatchObject({ state: "offered" });
  const diverged = b.swarm.recentEvents("r6", 50).find((x) => x.kind === "diverged");
  expect(diverged?.detail).toContain("running u1");
  expect(() => b.swarm.adopt({ kind: "agent", role: "coordinator", credential: { agent: "coord2", ...coord } }, a.swarm.snapshot("r6")!, "ws4", { issuedAt: "x", sig: "x" }, "x")).toThrow("only the operator");
  // The same decision again, or an older one, is refused once a move of the run is logged here.
  expect((await post(b, TOKENS.agent, operatorKey.sign(decision))).status).toBe(409);
  expect((await post(b, TOKENS.agent, operatorKey.sign({ ...decision, issuedAt: new Date(t - 5000).toISOString() }))).status).toBe(409);
  // A newer decision from ws4 is refused too: ws15's log says the run was last moved to ws15.
  const wrongFrom = await refusal(post(b, TOKENS.agent, operatorKey.sign({ ...decision, issuedAt: new Date(t + 500).toISOString() })));
  expect(wrongFrom).toEqual([400, "run r6 was last moved to ws15, not ws4"]);
  // Nothing moves on ws15 until the operator transfers the coordinator lease there; the unit is not rerun.
  // The work its worker finished is recorded as a late result and goes on to verification.
  const coordB = b.swarm.startIncarnation(op, "coord2");
  b.swarm.transferCoordinator(op, "r6", { agent: "coord2", incarnation: coordB.incarnation });
  expect(b.swarm.inspect("r6").run.state).toBe("running");
  expect(() => b.swarm.submit(w, "r6", "u1", 1, "w1/u1", "c".repeat(40), "")).toThrow("is not active");
  const cB = { kind: "agent" as const, role: "coordinator" as const, credential: { agent: "coord2", ...coordB } };
  expect(() => b.swarm.lateResult(cB, "r6", "u1", "w1/u1", "c".repeat(40), "")).toThrow("only the operator records a late result");
  expect(b.swarm.lateResult(op, "r6", "u1", "w1/u1", "c".repeat(40), "pushed while ws4 was down")).toMatchObject({ state: "submitted", commit: "c".repeat(40), epoch: 1 });
  // A partition heals: ws4 had taken more writes to its copy, which reach ws15 only now. ws15 reports them.
  a.swarm.recordSpend(op, "r6", null, 0.5, "spent on ws4 during the partition");
  mirror(a);
  await b.ledger.pullOnce();
  const late = b.swarm.recentEvents("r6", 50).filter((x) => x.kind === "diverged");
  // One report at the move (the start of u1) and one per write that arrived later: the spend and its event.
  expect(late.map((x) => x.detail.split("\n")[1])).toEqual([expect.stringContaining("running u1"), expect.stringContaining("spend: 0.5 USD")]);
  const divergedBefore = late.length;
  // ws4 comes back and copies ws15's log: it learns of the move and refuses writes to r6, also from its old workers.
  // The first time, applying the move fails: the entry is still stored, replication goes on, the move is retried.
  mirror(b);
  failMove.add("ws4");
  const firstPull = (await a.ledger.pullOnce())[0]!;
  expect(firstPull).toMatchObject({ ok: true, refused: [] });
  expect(a.ledger.head("ws15")).toEqual(b.ledger.head("ws15"));
  expect(a.swarm.inspect("r6").run.movedTo).toBeUndefined();
  expect(a.ledger.retryPendingMoves().pending).toEqual([expect.stringContaining("test: move not applied")]);
  failMove.delete("ws4");
  expect(a.ledger.retryPendingMoves().pending).toEqual([]);
  expect(a.ledger.retryPendingMoves().pending).toEqual([]);
  expect(a.swarm.inspect("r6").run).toMatchObject({ movedTo: "ws15", coordinator: null });
  expect(a.swarm.inspect("r6").units.find((u) => u.id === "u1")).toMatchObject({ state: "outcome_unknown", lease: null });
  expect(() => a.swarm.submit(w, "r6", "u1", 1, "w1/u1", "c".repeat(40), "")).toThrow("was moved to ws15");
  expect(() => a.swarm.claimCoordinator(c, "r6")).toThrow("was moved to ws15");
  expect(a.swarm.sweepOpen().failed).toEqual([]);
  await a.ledger.pullOnce();
  expect(a.swarm.recentEvents("r6", 50).filter((x) => x.kind === "moved")).toHaveLength(1);
  // The events ws4 wrote when it gave the run up, and answers refused on its old copy, are not divergence on ws15.
  expect(a.swarm.recentEvents("r6", 50).filter((x) => x.kind === "lease_ended_by_move").map((x) => x.unitId)).toEqual(["u1"]);
  a.swarm.noteRefusedAnswer("r6", "operator-1", "stop", "test refusal on the old copy");
  expect(a.swarm.recentEvents("r6", 50).filter((x) => x.kind === "answer_refused")).toEqual([]);
  mirror(a);
  await b.ledger.pullOnce();
  expect(b.swarm.recentEvents("r6", 50).filter((x) => x.kind === "diverged")).toHaveLength(divergedBefore);
  // Later ws15 is lost and the operator moves the run back to ws4, from ws15's log.
  skew = 400_000;
  const headB = a.ledger.head("ws15")!;
  const back = { ...decision, from: "ws15", to: "ws4", fromSeq: headB.seq, fromHash: headB.hash, issuedAt: new Date(t + 1000).toISOString(), expiresAt: new Date(t + 1800_000).toISOString(), note: "ws15 lost" };
  // Moving from ws4 again is refused: the run was last moved to ws15.
  expect((await post(a, TOKENS.agent, operatorKey.sign({ ...back, from: "ws4", fromSeq: a.ledger.head("ws4")!.seq, fromHash: a.ledger.head("ws4")!.hash }))).status).toBe(400);
  const res2 = await post(a, TOKENS.agent, operatorKey.sign(back));
  expect(res2.status).toBe(200);
  expect(((await res2.json()) as { run: unknown }).run).toMatchObject({ state: "frozen", movedFrom: "ws15" });
  expect(a.swarm.inspect("r6").run.movedTo).toBeUndefined();
  expect(a.swarm.inspect("r6").units.find((u) => u.id === "u1")!.state).toBe("submitted");
  // ws15 learns it; replaying the older ws4-to-ws15 entry on ws4 does not freeze the run there again.
  mirror(a);
  await b.ledger.pullOnce();
  expect(b.swarm.inspect("r6").run.movedTo).toBe("ws4");
  expect(a.swarm.markMoved("r6", "ws15", "replay", { issuedAt: decision.issuedAt, sig: "z" })).toBe(false);
  // A rehome entry logged by a host that is not the decision's target moves nothing.
  b.ledger.append("swarm.rehome", { decision: operatorKey.sign({ ...back, from: "ws4", to: "ws9", issuedAt: new Date(t + 2000).toISOString() }), outcome: "forged" });
  await a.ledger.pullOnce();
  expect(a.swarm.inspect("r6").run.movedTo).toBeUndefined();
  // Nor does it count when a later move is checked: the run was last moved to ws4 by ws4's own entry.
  const headB2 = a.ledger.head("ws15")!;
  expect(() => a.ledger.checkRehome(operatorKey.sign({ ...back, fromSeq: headB2.seq, fromHash: headB2.hash, issuedAt: new Date(t + 1500).toISOString() }))).toThrow("was last moved to ws4, not ws15");
  // A run this host holds and has not given up is never replaced by an adopted copy.
  const other = b.swarm.snapshot("r6")!;
  expect(() => a.swarm.adopt(op, { ...other, run: { ...other.run, movedTo: undefined } }, "ws15", { issuedAt: new Date(t + 3000).toISOString(), sig: "z" }, "x")).toThrow("already exists here");
  // ws15's copy was given up by the later move; an adoption there by an older decision is refused.
  const back2 = a.swarm.snapshot("r6")!;
  expect(() => b.swarm.adopt(op, back2, "ws4", { issuedAt: decision.issuedAt, sig: "z" }, "x")).toThrow("moved by a later decision");
  skew = 0;
});
