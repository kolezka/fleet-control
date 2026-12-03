// Swarm tools through the real MCP handler: role checks, incarnation tokens and the full run path.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { handleMcp } from "./mcp.ts";
import { SwarmStore } from "./data/swarm.ts";
import { swarmUseCases } from "./application/swarm.ts";
import type { Caller } from "./domain/roles.ts";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

function service() {
  const swarm = swarmUseCases(new SwarmStore(new Database(":memory:")));
  const call = async (principal: Caller | undefined, name: string, args: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost" };
    const res = await handleMcp(new Request("http://localhost/mcp", { method: "POST", headers, body }), { commands: {} as never, deliverer: {} as never, swarm }, ["localhost"], principal);
    expect(res.status).toBe(200);
    const r = (await res.json()).result;
    const text: string = r.content[0].text;
    return r.isError ? { error: text } : { ok: JSON.parse(text) };
  };
  return { swarm, call };
}

const op: Caller = { name: "owner", role: "operator" };
const agentToken: Caller = { name: "agent-host", role: "agent" };
const viewer: Caller = { name: "v", role: "viewer" };
const submit = { runId: "r1", taskId: "t1", title: "x", acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: SHA, coordinator: "coord", reviewer: "rev" };

test("operator tools refuse agent and viewer tokens", async () => {
  const { call } = service();
  expect((await call(agentToken, "swarm_task_submit", submit)).error).toStartWith("forbidden");
  expect((await call(agentToken, "swarm_incarnation_start", { agent: "w1" })).error).toStartWith("forbidden");
  expect((await call(viewer, "swarm_incarnation_start", { agent: "w1" })).error).toStartWith("forbidden");
  const created = await call(op, "swarm_task_submit", submit);
  expect(created.ok.run.task.limits).toEqual({ maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 3 });
  expect((await call(op, "swarm_task_submit", { ...submit, runId: "r2", limits: { maxSpendUsd: 1001 } })).error).toStartWith("budget");
});

test("a viewer token cannot act as an agent even with a valid incarnation", async () => {
  const { call } = service();
  await call(op, "swarm_task_submit", submit);
  const c = (await call(op, "swarm_incarnation_start", { agent: "coord" })).ok;
  const cred = { agent: "coord", incarnation: c.incarnation, token: c.token };
  expect((await call(viewer, "swarm_coordinator_claim", { runId: "r1", ...cred })).error).toStartWith("forbidden");
  expect((await call(agentToken, "swarm_coordinator_claim", { runId: "r1", ...cred, token: "x".repeat(43) })).error).toStartWith("forbidden");
  expect((await call(agentToken, "swarm_coordinator_claim", { runId: "r1", ...cred })).ok.run.coordinatorEpoch).toBe(1);
});

test("the whole run path over MCP ends with the operator's approval", async () => {
  const { call } = service();
  await call(op, "swarm_task_submit", submit);
  const cred = async (name: string) => {
    const c = (await call(op, "swarm_incarnation_start", { agent: name })).ok;
    return { agent: name, incarnation: c.incarnation, token: c.token };
  };
  const coord = await cred("coord");
  const w1 = await cred("w1");
  const rev = await cred("rev");
  await call(agentToken, "swarm_coordinator_claim", { runId: "r1", ...coord, seconds: 600 });
  const proposed = await call(agentToken, "swarm_decomposition_propose", { runId: "r1", ...coord, epoch: 1, units: [{ id: "u1", title: "a", ownedPaths: ["src/a"], verify: "bun test" }] });
  expect(proposed.ok.run.state).toBe("awaiting_decomposition_gate");
  // The coordinator cannot answer its own gate.
  expect((await call(agentToken, "swarm_gate_answer", { runId: "r1", move: "approve_decomposition" })).error).toStartWith("forbidden");
  await call(op, "swarm_gate_answer", { runId: "r1", move: "approve_decomposition" });
  const assigned = await call(agentToken, "swarm_unit_assign", { runId: "r1", unitId: "u1", ...coord, epoch: 1, toAgent: "w1", toIncarnation: w1.incarnation });
  expect(assigned.ok.units[0].epoch).toBe(1);
  await call(agentToken, "swarm_unit_start", { runId: "r1", unitId: "u1", ...w1, epoch: 1 });
  await call(agentToken, "swarm_unit_submit", { runId: "r1", unitId: "u1", ...w1, epoch: 1, branch: "w1/u1", commit: SHA2, evidence: "3 pass" });
  // A worker cannot verify its own unit.
  expect((await call(agentToken, "swarm_unit_verify", { runId: "r1", unitId: "u1", ...w1, epoch: 1, commit: SHA2, passed: true, evidence: "self" })).error).toStartWith("forbidden");
  await call(agentToken, "swarm_unit_verify", { runId: "r1", unitId: "u1", ...coord, epoch: 1, commit: SHA2, passed: true, evidence: "reran" });
  await call(agentToken, "swarm_run_move", { runId: "r1", role: "coordinator", ...coord, epoch: 1, move: "start_integration" });
  await call(agentToken, "swarm_unit_integrate", { runId: "r1", unitId: "u1", ...coord, epoch: 1, mergeCommit: SHA });
  await call(agentToken, "swarm_run_move", { runId: "r1", role: "coordinator", ...coord, epoch: 1, move: "request_review" });
  await call(agentToken, "swarm_run_move", { runId: "r1", role: "reviewer", ...rev, move: "review_passed", note: "ok" });
  expect((await call(agentToken, "swarm_run_inspect", { runId: "r1" })).ok.run.state).toBe("awaiting_approval");
  const done = await call(op, "swarm_gate_answer", { runId: "r1", move: "approve" });
  expect(done.ok.run.state).toBe("approved");
  const kinds = (await call(viewer, "swarm_events", { runId: "r1" })).ok.events.map((e: { kind: string }) => e.kind);
  expect(kinds).toEqual(["created", "coordinator_claimed", "decomposition_proposed", "approve_decomposition", "assigned", "running", "submitted", "verified", "start_integration", "integrated", "request_review", "review_passed", "approve"]);
});

test("coordinator-or-operator tools refuse partial credentials and agent tokens without credentials", async () => {
  const { call } = service();
  await call(op, "swarm_task_submit", submit);
  const c = (await call(op, "swarm_incarnation_start", { agent: "coord" })).ok;
  const w = (await call(op, "swarm_incarnation_start", { agent: "w1" })).ok;
  const base = { runId: "r1", unitId: "u1", toAgent: "w1", toIncarnation: w.incarnation };
  // Operator token with a credential missing its token must not run as the operator.
  expect((await call(op, "swarm_spend_record", { runId: "r1", usd: 1, agent: "coord", incarnation: c.incarnation })).error).toStartWith("invalid");
  expect((await call(op, "swarm_run_inspect", { runId: "r1" })).ok.run.spentUsd).toBe(0);
  // Agent token with no credential falls through to the operator path and is refused there.
  for (const [name, args] of [
    ["swarm_unit_assign", base],
    ["swarm_unit_verify", { runId: "r1", unitId: "u1", commit: SHA, passed: true, evidence: "x" }],
    ["swarm_unit_integrate", { runId: "r1", unitId: "u1", mergeCommit: SHA }],
    ["swarm_unit_drop", { runId: "r1", unitId: "u1", reason: "x" }],
    ["swarm_spend_record", { runId: "r1", usd: 1 }],
    ["swarm_reviewer_set", { runId: "r1", reviewer: "rev2" }],
  ] as const) expect((await call(agentToken, name, args)).error, name).toStartWith("forbidden");
});

test("agent writes record the authenticated principal that carried them", async () => {
  const { call } = service();
  await call(op, "swarm_task_submit", submit);
  const c = (await call(op, "swarm_incarnation_start", { agent: "coord" })).ok;
  await call(agentToken, "swarm_coordinator_claim", { runId: "r1", agent: "coord", incarnation: c.incarnation, token: c.token });
  const ev = (await call(viewer, "swarm_events", { runId: "r1" })).ok.events;
  expect(ev.find((e: { kind: string }) => e.kind === "coordinator_claimed").actor).toBe("coord via agent-host");
});
