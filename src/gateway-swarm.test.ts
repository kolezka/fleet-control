// The MacBook gateway relays the swarm read routes and the gate answer, with the host's checks intact.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Auth, parseTokens, tokenLine } from "./auth.ts";
import { Credentials, startGateway } from "./client-gateway.ts";
import { Store } from "./data/store.ts";
import { SwarmStore } from "./data/swarm.ts";
import { swarmUseCases } from "./application/swarm.ts";
import { Commands } from "./data/commands.ts";
import { Deliverer } from "./application/delivery.ts";
import { serve } from "./server.ts";

const store = new Store(":memory:");
const commands = new Commands(store.db);
const swarm = swarmUseCases(new SwarmStore(new Database(":memory:")));
const op = { kind: "operator", name: "test" } as const;
const c = swarm.startIncarnation(op, "coord");
const coord = { kind: "agent", role: "coordinator", credential: { agent: "coord", incarnation: c.incarnation, token: c.token } } as const;
swarm.createRun(op, { runId: "r1", task: { id: "t", title: "t", acceptance: [], repository: "https://github.com/o/r", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 10, maxFixRounds: 1 } }, coordinator: "coord" });
swarm.claimCoordinator(coord, "r1", 600);
swarm.proposeDecomposition(coord, "r1", 1, [{ id: "u1", title: "a", ownedPaths: ["a"], dependsOn: [], verify: "t" }]);

const host = serve({ fleet: { status: async () => ({ sessions: [], raw: "" }), screen: async () => "" }, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 0, stdout: "", stderr: "" })), swarm } } as never,
  0, { auth: new Auth(parseTokens(tokenLine("gw", "gateway-token", "operator"))) });
const gateway = startGateway({ hosts: [{ id: "mini", name: "mini", origin: host.url.origin }], credentials: new Credentials(new Map([["mini", "gateway-token"]])) }, { port: 0, timeoutMs: 2000 });
afterAll(() => { gateway.stop(true); host.stop(true); store.db.close(); });
const url = (path: string) => `${gateway.url}api/hosts/mini/${path}`;
const post = (path: string, body: unknown, origin: string | null = gateway.url.origin) => fetch(url(path), {
  method: "POST", headers: { ...(origin ? { origin } : {}), "content-type": "application/json" }, body: JSON.stringify(body),
});

test("runs, a run view and a gate answer go through the gateway", async () => {
  const list = await fetch(url("swarm/runs"));
  expect(list.status).toBe(200);
  expect(((await list.json()) as { runs: { id: string }[]; total: number })).toMatchObject({ total: 1, runs: [{ id: "r1" }] });
  const view = (await (await fetch(url("swarm/runs/r1"))).json()) as { run: { state: string; revision: number } };
  expect(view.run.state).toBe("awaiting_decomposition_gate");
  expect((await fetch(url("swarm/runs/nope"))).status).toBe(404);

  const answer = { move: "approve_decomposition", expectedState: view.run.state, expectedRevision: view.run.revision };
  expect((await post("swarm/runs/r1/gate", answer, null)).status).toBe(403);
  expect((await post("swarm/runs/r1/gate", answer, "https://evil.example")).status).toBe(403);
  expect((await post("swarm/runs/r1/gate", { ...answer, expectedRevision: answer.expectedRevision - 1 })).status).toBe(409);
  expect(swarm.inspect("r1").run.state).toBe("awaiting_decomposition_gate");
  const ok = await post("swarm/runs/r1/gate", answer);
  expect(ok.status).toBe(200);
  expect(swarm.inspect("r1").run.state).toBe("running");
});

test("nothing else under swarm is forwarded", async () => {
  expect((await fetch(url("swarm/runs/r1/gate"))).status).toBe(405);
  expect((await post("swarm/runs", {})).status).toBe(405);
  expect((await post("swarm/runs/r1/units", {})).status).toBe(404);
  expect((await fetch(url("swarm"))).status).toBe(404);
});
