// Loopback fixture for checking the swarm panel in a browser: the real host service with an in-memory store,
// no fleet CLI, and two seeded swarm runs (one waiting for the plan gate, one waiting for approval).
// Usage: bun scripts/swarm-ui-fixture.ts [port]. Binds 127.0.0.1 only, no auth. Not a deployment entry point.
import { Database } from "bun:sqlite";
import { Commands } from "../src/data/commands.ts";
import { Deliverer } from "../src/application/delivery.ts";
import { Store } from "../src/data/store.ts";
import { Requests } from "../src/data/requests.ts";
import { SwarmStore } from "../src/data/swarm.ts";
import { swarmUseCases, type SwarmCaller } from "../src/application/swarm.ts";
import type { Task } from "../src/domain/swarm.ts";
import { serve } from "../src/server.ts";

const port = Number(process.argv[2] ?? 4891);
const store = new Store(":memory:");
const commands = new Commands(store.db);
const swarm = swarmUseCases(new SwarmStore(new Database(":memory:")));
const op: SwarmCaller = { kind: "operator", name: "fixture" };
const task = (title: string): Task => ({ id: title, title, acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: "a".repeat(40), labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 25, maxFixRounds: 1 } });
const agent = (role: "coordinator" | "worker" | "reviewer", name: string) => {
  const c = swarm.startIncarnation(op, name);
  return { kind: "agent", role, credential: { agent: name, incarnation: c.incarnation, token: c.token } } as const;
};

const plan = [
  { id: "u-stats", title: "Implement mean and median", ownedPaths: ["calc/stats.py"], dependsOn: [], verify: "python3 -m unittest tests.test_stats" },
  { id: "u-text", title: "Implement slugify", ownedPaths: ["calc/text.py"], dependsOn: [], verify: "python3 -m unittest tests.test_text" },
];
// Run 1: plan proposed, waiting for the operator.
const c1 = agent("coordinator", "coord-a");
swarm.createRun(op, { runId: "plan-gate", task: task("Plan waits for approval"), coordinator: "coord-a", reviewer: "rev-a" });
swarm.claimCoordinator(c1, "plan-gate", 900);
swarm.proposeDecomposition(c1, "plan-gate", 1, plan);

// Run 2: all the way to awaiting approval.
const c2 = agent("coordinator", "coord-b");
const w = agent("worker", "w1");
const rev = agent("reviewer", "rev-b");
swarm.createRun(op, { runId: "result-gate", task: task("Result waits for approval"), coordinator: "coord-b", reviewer: "rev-b" });
swarm.claimCoordinator(c2, "result-gate", 900);
swarm.proposeDecomposition(c2, "result-gate", 1, plan.slice(0, 1));
swarm.move(op, "result-gate", "approve_decomposition", null);
swarm.assign(c2, "result-gate", "u-stats", 1, { agent: "w1", incarnation: w.credential.incarnation, seconds: 900 });
swarm.start(w, "result-gate", "u-stats", 1);
swarm.submit(w, "result-gate", "u-stats", 1, "w1/u-stats", "b".repeat(40), "5 tests OK");
swarm.verify(c2, "result-gate", "u-stats", 1, "b".repeat(40), true, "5 tests OK");
swarm.move(c2, "result-gate", "start_integration", 1);
swarm.integrate(c2, "result-gate", "u-stats", 1, "c".repeat(40));
swarm.move(c2, "result-gate", "request_review", 1, "merged u-stats");
swarm.move(rev, "result-gate", "review_passed", null, "tests pass, no test changed");
swarm.recordSpend(op, "result-gate", null, 1.13, "agents");

const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 0, stdout: "", stderr: "" })), requests: new Requests(store.db), swarm } }, port, { hostname: "127.0.0.1" });
console.log(`swarm UI fixture on ${server.url}`);
