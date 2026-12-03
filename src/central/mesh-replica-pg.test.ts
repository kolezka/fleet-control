// Central as a replica peer (spec 5.5), against the test PostgreSQL and two loopback host services.
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { centralTestDatabaseUrl, withValidatedTestDatabaseUrl } from "./test-database-url.ts";
import { MeshReplicaStore } from "./data/mesh-replica.ts";
import { meshReplica } from "./application/mesh-replica.ts";
import { Auth, parseTokens, tokenLine } from "../auth.ts";
import { Commands } from "../data/commands.ts";
import { Deliverer } from "../application/delivery.ts";
import { Store } from "../data/store.ts";
import { MeshStore } from "../data/mesh.ts";
import { LedgerStore } from "../data/ledger.ts";
import { SwarmStore } from "../data/swarm.ts";
import { newKeyPem, signerFromPem } from "../data/host-key.ts";
import { snapshotFetcher } from "../data/mesh-fetch.ts";
import { meshUseCases, type MeshUseCases } from "../application/mesh.ts";
import { ledgerUseCases, type LedgerUseCases } from "../application/ledger.ts";
import { swarmUseCases, type SwarmCaller, type SwarmUseCases } from "../application/swarm.ts";
import { serve } from "../server.ts";

const url = centralTestDatabaseUrl(process.env);
const integration = url ? test : test.skip;

const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const TOKENS = { operator: "operator-token-0123456789", viewer: "viewer-token-0123456789a" };
const operatorKey = signerFromPem(newKeyPem());
type Host = { name: string; mesh: MeshUseCases; ledger: LedgerUseCases; swarm: SwarmUseCases; store: LedgerStore; server: ReturnType<typeof serve>; signer: ReturnType<typeof signerFromPem> };
const hosts: Host[] = [];
const op: SwarmCaller = { kind: "operator", name: "test" };
const TASK = { id: "t1", title: "replica task", acceptance: ["a"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 10, maxFixRounds: 1 } };

function start(name: string): Host {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const commands = new Commands(store.db);
  const signer = signerFromPem(newKeyPem());
  const fetchJson = snapshotFetcher(TOKENS.viewer);
  const ledgerStore = new LedgerStore(db);
  const mesh = meshUseCases({ store: new MeshStore(db), operatorKey: operatorKey.publicKey, self: { name, signer }, describe: () => ({ harnesses: ["claude"], models: ["sonnet"], maxAgents: 1, runningAgents: 0 }), fetchSnapshot: fetchJson });
  const swarm = swarmUseCases(new SwarmStore(db), undefined, { selfHost: name });
  const ledger = ledgerUseCases({ store: ledgerStore, membership: () => mesh.membership(), operatorKey: operatorKey.publicKey, self: { name, signer }, fetchEntries: fetchJson, hostLive: () => false });
  ledger.acceptOwnChain();
  const auth = new Auth(parseTokens(Object.entries(TOKENS).map(([role, t]) => tokenLine(`${role}-1`, t, role as "operator")).join("\n")));
  const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 0, stdout: "", stderr: "" })), mesh, ledger, swarm } }, 0, { auth });
  const h = { name, mesh, ledger, swarm, store: ledgerStore, server, signer };
  hosts.push(h);
  return h;
}
const mirror = (h: Host) => h.ledger.mirrorSwarm((after, limit) => h.swarm.events(after, limit), 50, (runId) => h.swarm.snapshot(runId));
afterAll(() => { for (const h of hosts) h.server.stop(true); });

integration("central copies verified chains from the hosts, lists runs awaiting the operator, and refuses forgeries", async () => {
  const db = withValidatedTestDatabaseUrl(process.env, url!, (u) => new SQL(u));
  try {
    await db`DROP TABLE IF EXISTS central_mesh_entries`;
    await db`DROP TABLE IF EXISTS central_mesh_membership`;
    const store = new MeshReplicaStore(db);
    await store.initialize();
    const a = start("ws4"), b = start("ws15");
    const m = operatorKey.sign({ kind: "membership", version: 1, issuedAt: new Date().toISOString(), hosts: [a, b].map((h) => ({ name: h.name, key: h.signer.publicKey, url: h.server.url.href })) });
    a.mesh.receive([m]); b.mesh.receive([m]);
    a.mesh.publishSelf(); b.mesh.publishSelf();
    const c = a.swarm.startIncarnation(op, "coord");
    a.swarm.createRun(op, { runId: "r1", task: TASK, coordinator: "coord" });
    const cc: SwarmCaller = { kind: "agent", role: "coordinator", credential: { agent: "coord", ...c } };
    const epoch = a.swarm.claimCoordinator(cc, "r1", 600).run.coordinatorEpoch;
    a.swarm.proposeDecomposition(cc, "r1", epoch, [{ id: "u1", title: "t", ownedPaths: ["a"], dependsOn: [], verify: "true" }]);
    b.swarm.startIncarnation(op, "w");
    mirror(a); mirror(b);

    // Central has no membership yet: it learns it from a seed, then copies both chains.
    const replica = meshReplica({ store, operatorKey: operatorKey.publicKey, seeds: [b.server.url.href], fetchJson: snapshotFetcher(TOKENS.viewer) });
    const first = await replica.syncOnce();
    expect(first.membership).toBe(1);
    expect(first.errors).toEqual([]);
    const heads = new Map((await replica.heads()).map((h) => [h.host, h.seq]));
    expect(heads.get("ws4")).toBe(a.ledger.head("ws4")!.seq);
    expect(heads.get("ws15")).toBe(b.ledger.head("ws15")!.seq);
    expect((await replica.inbox()).map((i) => [i.runId, i.host, i.state, i.title])).toEqual([["r1", "ws4", "awaiting_decomposition_gate", "replica task"]]);

    // The gate is answered on the run's host; the next sync clears the inbox. Nothing is re-copied.
    a.swarm.move(op, "r1", "approve_decomposition", null, "");
    mirror(a);
    const second = await replica.syncOnce();
    expect(second.hosts.find((h) => h.host === "ws15")!.appended).toBe(0);
    expect(second.hosts.find((h) => h.host === "ws4")!.appended).toBeGreaterThan(0);
    expect(await replica.inbox()).toEqual([]);
    // Pages read back as the signed documents the hosts wrote.
    const back = await replica.entries("ws4", 0, 500);
    expect(back.map((d) => d.body.seq)).toEqual(Array.from({ length: a.ledger.head("ws4")!.seq }, (_, i) => i + 1));
    expect(back[0]).toEqual(a.ledger.entries("ws4", 0, 1).entries[0] as never);

    // A host serving a forged next entry is refused; the copy does not move.
    const forger = signerFromPem(newKeyPem());
    const before = (await store.head("ws4"))!;
    const fake = forger.sign({ kind: "entry", host: "ws4", seq: before.seq + 1, prev: before.hash, at: new Date().toISOString(), type: "note", data: {} });
    const evil = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/mesh/snapshot") return Response.json({ docs: [m] });
      return Response.json({ entries: [fake], more: false });
    } });
    try {
      const forged = meshReplica({ store, operatorKey: operatorKey.publicKey, seeds: [], fetchJson: async (u) => (await fetch(u.replace(/^http:\/\/[^/]+\//, evil.url.href))).json() });
      const r = await forged.syncOnce(1);
      expect(r.hosts.find((h) => h.host === "ws4")!.refused).toBeString();
      expect((await store.head("ws4"))!.seq).toBe(before.seq);
      // A membership signed by another key is refused too, and the stored one stays.
      const otherOp = signerFromPem(newKeyPem());
      const fakeM = otherOp.sign({ kind: "membership", version: 9, issuedAt: new Date().toISOString(), hosts: [{ name: "ws4", key: forger.publicKey, url: a.server.url.href }] });
      const evil2 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ docs: [fakeM] }) });
      try {
        const r2 = await meshReplica({ store, operatorKey: operatorKey.publicKey, seeds: [], fetchJson: async (u) => (await fetch(u.replace(/^http:\/\/[^/]+\//, evil2.url.href))).json() }).syncOnce(1);
        expect(r2.errors.join("\n")).toContain("membership refused");
        expect(r2.membership).toBe(1);
      } finally { evil2.stop(true); }
    } finally { evil.stop(true); }

    // A second replica process on the same database, racing the first, does not double-append.
    b.swarm.startIncarnation(op, "w2"); mirror(b);
    const twin = meshReplica({ store: new MeshReplicaStore(db), operatorKey: operatorKey.publicKey, seeds: [], fetchJson: snapshotFetcher(TOKENS.viewer) });
    await Promise.all([replica.syncOnce(), twin.syncOnce()]);
    const rows = await db`SELECT host, seq, count(*) AS n FROM central_mesh_entries GROUP BY host, seq HAVING count(*) > 1`;
    expect(rows.length).toBe(0);
    expect((await store.head("ws15"))!.seq).toBe(b.ledger.head("ws15")!.seq);

    // Store guards hold on their own: an older membership never replaces a newer one, and two connections
    // offering the same next entry at once both finish, one appending and one finding it held.
    expect(await store.saveMembership(m as never, 0)).toBe(false);
    expect((await db`SELECT version FROM central_mesh_membership`)[0].version.toString()).toBe("1");
    b.swarm.startIncarnation(op, "w3"); mirror(b);
    const next = b.ledger.entries("ws15", (await store.head("ws15"))!.seq, 1).entries[0] as never as { body: { seq: number } };
    const other = withValidatedTestDatabaseUrl(process.env, url!, (u) => new SQL(u));
    try {
      const { checkLink } = await import("../domain/ledger.ts");
      const { entryHash } = await import("../data/ledger.ts");
      const doc = next as never as Parameters<MeshReplicaStore["put"]>[0];
      const h = entryHash(doc.body);
      const decide = (head: Parameters<Parameters<MeshReplicaStore["put"]>[2]>[0], held: { hash: string } | null) => checkLink(head, held, doc.body, h, doc.signer, doc.signer);
      const verdicts = await Promise.all([store.put(doc, h, decide), new MeshReplicaStore(other).put(doc, h, decide), store.put(doc, h, decide)]);
      expect(verdicts.sort()).toEqual(["append", "have", "have"]);
    } finally { await other.close(); }
  } finally { await db.close(); }
});
