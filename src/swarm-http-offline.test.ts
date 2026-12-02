// Swarm run routes over HTTP: reading for any signed-in token, gate answers for an operator on the same origin only.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Auth, parseTokens, tokenLine } from "./auth.ts";
import { Commands } from "./data/commands.ts";
import { Deliverer } from "./application/delivery.ts";
import type { Sender } from "./domain/delivery.ts";
import { Store } from "./data/store.ts";
import { SwarmStore } from "./data/swarm.ts";
import { swarmUseCases, type SwarmCaller } from "./application/swarm.ts";
import type { Task } from "./domain/swarm.ts";
import { serve } from "./server.ts";

const fakeSend: Sender = async () => ({ exitCode: 0, stdout: "", stderr: "" });
const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const task: Task = { id: "t1", title: "fixture", acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 2 } };
const op: SwarmCaller = { kind: "operator", name: "owner" };
const TOKENS = { operator: "operator-token-0123456789", agent: "agent-token-0123456789ab", viewer: "viewer-token-0123456789a" };

let server: ReturnType<typeof serve>;
let swarm: ReturnType<typeof swarmUseCases>;
let coordToken = "";
beforeAll(() => {
  const store = new Store(":memory:");
  const commands = new Commands(store.db);
  swarm = swarmUseCases(new SwarmStore(new Database(":memory:")));
  const auth = new Auth(parseTokens(Object.entries(TOKENS).map(([role, t]) => tokenLine(`${role}-1`, t, role as "operator")).join("\n")));
  server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, fakeSend), swarm } }, 0, { auth });
  const c = swarm.startIncarnation(op, "coord");
  coordToken = c.token;
  swarm.createRun(op, { runId: "r1", task, coordinator: "coord", reviewer: "rev" });
  const coord = { kind: "agent", role: "coordinator", credential: { agent: "coord", incarnation: c.incarnation, token: c.token } } as const;
  swarm.claimCoordinator(coord, "r1", 600);
  swarm.proposeDecomposition(coord, "r1", 1, [{ id: "u1", title: "a", ownedPaths: ["a"], dependsOn: [], verify: "t" }]);
});
afterAll(() => server.stop(true));

const get = (path: string, token: string) => fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${token}` } });
const gate = (token: string, body: unknown, origin: string | null = server.url.origin, runId = "r1") =>
  fetch(`${server.url}api/swarm/runs/${runId}/gate`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

test("any signed-in token reads runs and a run view with its events; none carries an incarnation token", async () => {
  const list = await get("api/swarm/runs", TOKENS.viewer);
  expect(list.status).toBe(200);
  expect(((await list.json()) as { runs: { id: string }[] }).runs.map((r) => r.id)).toEqual(["r1"]);
  const one = await get("api/swarm/runs/r1", TOKENS.viewer);
  expect(one.status).toBe(200);
  const text = await one.text();
  const view = JSON.parse(text) as { run: { state: string }; units: { id: string }[]; events: { kind: string }[] };
  expect(view.run.state).toBe("awaiting_decomposition_gate");
  expect(view.units.map((u) => u.id)).toEqual(["u1"]);
  expect(view.events.map((e) => e.kind)).toContain("decomposition_proposed");
  expect(text).not.toContain(coordToken);
  expect(text).not.toContain(new Bun.CryptoHasher("sha256").update(coordToken).digest("hex"));
  expect((await get("api/swarm/runs/nope", TOKENS.viewer)).status).toBe(404);
  // The view carries the newest 50 events, not the first 50.
  for (let i = 0; i < 60; i++) swarm.recordSpend({ kind: "operator", name: "t" }, "r1", null, 0, `spend-${i}`);
  const many = (await (await get("api/swarm/runs/r1", TOKENS.viewer)).json()) as { events: { detail: string }[] };
  expect(many.events.length).toBe(50);
  expect(many.events.at(-1)!.detail).toContain("spend-59");
  expect((await fetch(`${server.url}api/swarm/runs`)).status).toBe(401);
});

test("only an operator on the same origin answers a gate, and only for the state the page showed", async () => {
  const answer = { move: "approve_decomposition", expectedState: "awaiting_decomposition_gate", expectedRevision: swarm.inspect("r1").run.revision, note: "looks right" };
  expect((await gate(TOKENS.operator, { ...answer, expectedRevision: answer.expectedRevision - 1 })).status).toBe(409);
  expect((await gate(TOKENS.viewer, answer)).status).toBe(403);
  expect((await gate(TOKENS.agent, answer)).status).toBe(403);
  expect((await gate(TOKENS.operator, answer, null)).status).toBe(403);
  expect((await gate(TOKENS.operator, answer, "https://evil.example")).status).toBe(403);
  expect((await gate(TOKENS.operator, { ...answer, move: "review_passed" })).status).toBe(400);
  const missing = await gate(TOKENS.operator, { move: "approve_decomposition", expectedState: "awaiting_decomposition_gate" });
  expect(missing.status).toBe(400);
  expect(((await missing.json()) as { error: { message: string } }).error.message).toBe("move, expectedState and expectedRevision are required");
  expect((await gate(TOKENS.operator, { ...answer, expectedState: "decomposing" })).status).toBe(409);
  expect(swarm.inspect("r1").run.state).toBe("awaiting_decomposition_gate");

  const ok = await gate(TOKENS.operator, answer);
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { run: { state: string } }).run.state).toBe("running");
  const ev = swarm.events(0, 100, "r1").find((e) => e.kind === "approve_decomposition")!;
  expect(ev.actor).toBe("operator-1");
  // The same answer again is stale now.
  expect((await gate(TOKENS.operator, answer)).status).toBe(409);
  // Refused answers by the operator stay in the run's history; refusals before the operator check do not.
  const refused = swarm.events(0, 100, "r1").filter((e) => e.kind === "answer_refused").map((e) => [e.actor, e.detail.split(":")[0]]);
  expect(refused).toEqual([["operator-1", "approve_decomposition"], ["operator-1", "review_passed"], ["operator-1", "approve_decomposition"], ["operator-1", "approve_decomposition"]]);
  expect((await gate(TOKENS.operator, answer, server.url.origin, "nope")).status).toBe(404);
  expect(swarm.events(0, 100, "nope")).toEqual([]);
});
