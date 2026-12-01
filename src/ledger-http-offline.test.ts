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
import { LedgerStore } from "./data/ledger.ts";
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

type Host = { name: string; signer: Signer; mesh: MeshUseCases; ledger: LedgerUseCases; swarm: SwarmUseCases; server: ReturnType<typeof serve> };
const hosts: Host[] = [];

function start(name: string): Host {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const commands = new Commands(store.db);
  const signer = signerFromPem(newKeyPem());
  const fetchJson = snapshotFetcher(TOKENS.viewer);
  const mesh = meshUseCases({ store: new MeshStore(db), operatorKey: operatorKey.publicKey, self: { name, signer }, describe: () => ({ harnesses: [], models: [], maxAgents: 1, runningAgents: 0 }), fetchSnapshot: fetchJson });
  const ledger = ledgerUseCases({ store: new LedgerStore(db), membership: () => mesh.membership(), operatorKey: operatorKey.publicKey, self: { name, signer }, fetchEntries: fetchJson });
  const swarm = swarmUseCases(new SwarmStore(db));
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
const gate = (h: Host, token: string, doc: unknown, runId = "r1") =>
  fetch(`${h.server.url}api/swarm/runs/${runId}/signed-gate`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(doc) });

test("swarm events go into the host's signed log and the other host copies them over HTTP", async () => {
  a.swarm.startIncarnation(op, "coord");
  a.swarm.createRun(op, { runId: "r1", task: { title: "t", repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), goal: "g" }, coordinator: "coord" } as never);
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
