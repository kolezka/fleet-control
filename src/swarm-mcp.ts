// MCP tools for swarm runs. Parses input, maps the authenticated caller to a swarm caller and replies; rules live below.
// Operator tools need the operator role (or loopback without auth). Agent tools also need a live incarnation token.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SwarmCaller, SwarmUseCases } from "./application/swarm.ts";
import type { LedgerUseCases } from "./application/ledger.ts";
import { DEFAULT_RUN_LIMITS, RUN_MOVE_NAMES, SwarmError } from "./domain/swarm.ts";
import { RoleError, requirePermission, type Caller } from "./domain/roles.ts";
import { MeshError } from "./domain/mesh.ts";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failure = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof SwarmError || e instanceof RoleError || e instanceof MeshError ? `${e.kind}: ${e.message}` : `internal error: ${(e as Error).message}` }],
});
const attempt = async (f: () => unknown) => { try { return json(await f()); } catch (e) { return failure(e); } };

const id = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const epoch = z.number().int().min(1);
const seconds = z.number().int().min(1).max(900).optional();
const credential = {
  agent: id.describe("Your agent name"),
  incarnation: z.string().uuid().describe("Incarnation id from swarm_incarnation_start"),
  token: z.string().min(20).max(200).describe("Incarnation token; a newer incarnation of the same agent invalidates it"),
};

export function registerSwarmTools(server: McpServer, swarm: SwarmUseCases, principal?: Caller) {
  // Without auth (loopback) the operator name is self-declared, as for the other tools.
  const operator = (name?: string): SwarmCaller => {
    requirePermission(principal, "answer");
    return { kind: "operator", name: principal?.name ?? name ?? "operator" };
  };
  const agent = (role: "coordinator" | "worker" | "reviewer", c: { agent: string; incarnation: string; token: string }): SwarmCaller => {
    requirePermission(principal, "write");
    return { kind: "agent", role, credential: { agent: c.agent, incarnation: c.incarnation, token: c.token }, via: principal?.name };
  };
  // A coordinator-or-operator tool: with a full credential it acts as the coordinator, with none as the operator.
  // A partial credential is refused, so a coordinator call that lost its token never runs with operator powers.
  const coordOrOperator = (a: { agent?: string; incarnation?: string; token?: string; operatorName?: string }): SwarmCaller => {
    const given = [a.agent, a.incarnation, a.token].filter((v) => v !== undefined).length;
    if (given === 3) return agent("coordinator", { agent: a.agent!, incarnation: a.incarnation!, token: a.token! });
    if (given > 0) throw new SwarmError("invalid", "pass agent, incarnation and token together, or none to act as the operator");
    return operator(a.operatorName);
  };
  const optionalCredential = { agent: id.optional(), incarnation: z.string().uuid().optional(), token: z.string().min(20).max(200).optional(), operatorName: z.string().min(1).max(100).optional() };

  server.registerTool("swarm_incarnation_start", {
    description: "Operator: start a new incarnation for an agent name and return its id and token once. Any older incarnation of that name stops working immediately.",
    inputSchema: { agent: id, operatorName: z.string().min(1).max(100).optional() },
  }, async (a) => attempt(() => swarm.startIncarnation(operator(a.operatorName), a.agent)));

  server.registerTool("swarm_task_submit", {
    description: "Operator: create a swarm run for one task on a GitHub repository at a base commit. Limits default to the owner's ceilings (5 agents, 48 h, 1000 USD, 3 fix rounds) and cannot exceed them. Creating a run spends nothing; agents are started separately.",
    inputSchema: {
      runId: id, taskId: id, title: z.string().min(1).max(200), acceptance: z.array(z.string().min(1).max(500)).min(1).max(20),
      repository: z.string().url().max(300), baseCommit: sha, labels: z.array(z.string().max(50)).max(10).default([]),
      limits: z.object({ maxAgents: z.number().int(), maxWallHours: z.number(), maxSpendUsd: z.number(), maxFixRounds: z.number().int() }).partial().optional(),
      coordinator: id.describe("Agent name that alone may claim this run as coordinator"),
      reviewer: id.optional().describe("Agent name that alone may review this run; can be set later with swarm_reviewer_set"),
      operatorName: z.string().min(1).max(100).optional(),
    },
  }, async (a) => attempt(() => swarm.createRun(operator(a.operatorName), {
    runId: a.runId, coordinator: a.coordinator, reviewer: a.reviewer ?? null,
    task: { id: a.taskId, title: a.title, acceptance: a.acceptance, repository: a.repository, baseCommit: a.baseCommit, labels: a.labels, limits: { ...DEFAULT_RUN_LIMITS, ...a.limits } },
  })));

  server.registerTool("swarm_coordinator_claim", {
    description: "Coordinator: claim a new run (only once per run, and only the coordinator the operator named). Returns the run with coordinatorEpoch; pass that epoch on every coordinator write. Renew before the lease runs out or the run freezes until the operator transfers it.",
    inputSchema: { runId: id, ...credential, seconds },
  }, async (a) => attempt(() => swarm.claimCoordinator(agent("coordinator", a), a.runId, a.seconds)));

  server.registerTool("swarm_coordinator_renew", {
    description: "Coordinator: renew your coordinator lease with your epoch.",
    inputSchema: { runId: id, ...credential, epoch, seconds },
  }, async (a) => attempt(() => swarm.renewCoordinator(agent("coordinator", a), a.runId, a.epoch, a.seconds)));

  server.registerTool("swarm_coordinator_transfer", {
    description: "Operator: give a frozen or live run to another coordinator incarnation. Raises the coordinator epoch, so the old coordinator's writes are refused. The run resumes the state it froze in.",
    inputSchema: { runId: id, toAgent: id, toIncarnation: z.string().uuid(), operatorName: z.string().min(1).max(100).optional() },
  }, async (a) => attempt(() => swarm.transferCoordinator(operator(a.operatorName), a.runId, { agent: a.toAgent, incarnation: a.toIncarnation })));

  server.registerTool("swarm_reviewer_set", {
    description: "Operator: name the reviewer of a run. It must not be the coordinator or anyone who held a lease in the run.",
    inputSchema: { runId: id, reviewer: id, operatorName: z.string().min(1).max(100).optional() },
  }, async (a) => attempt(() => swarm.setReviewer(operator(a.operatorName), a.runId, a.reviewer)));

  server.registerTool("swarm_decomposition_propose", {
    description: "Coordinator: propose work units. Owned paths must not overlap; dependencies must not form a cycle. The run then waits for the operator to approve or reject the decomposition.",
    inputSchema: {
      runId: id, ...credential, epoch,
      units: z.array(z.object({ id, title: z.string().min(1).max(200), ownedPaths: z.array(z.string().min(1).max(300)).min(1).max(50), dependsOn: z.array(id).max(20).default([]), verify: z.string().min(1).max(1000), needs: z.array(z.string().min(1).max(64)).max(8).optional().describe("Harness or model names a host must offer to take the unit (matching only)") })).min(1).max(20),
    },
  }, async (a) => attempt(() => swarm.proposeDecomposition(agent("coordinator", a), a.runId, a.epoch, a.units)));

  server.registerTool("swarm_fix_propose", {
    description: "Coordinator: after a failed review or a rejected result (run integrating, every unit integrated or dropped), propose fix units. Unit ids must be new in the run. The run waits for the operator's plan gate again; fix plans count against the run's fix-round limit.",
    inputSchema: {
      runId: id, ...credential, epoch,
      units: z.array(z.object({ id, title: z.string().min(1).max(200), ownedPaths: z.array(z.string().min(1).max(300)).min(1).max(50), dependsOn: z.array(id).max(20).default([]), verify: z.string().min(1).max(1000), needs: z.array(z.string().min(1).max(64)).max(8).optional().describe("Harness or model names a host must offer to take the unit (matching only)") })).min(1).max(20),
    },
  }, async (a) => attempt(() => swarm.proposeFix(agent("coordinator", a), a.runId, a.epoch, a.units)));

  server.registerTool("swarm_gate_answer", {
    description: "Operator: answer a run gate with the human's real decision: approve_decomposition, reject_decomposition, approve, reject or stop. Only relay an answer the user gave; never answer on their behalf.",
    inputSchema: { runId: id, move: z.enum(["approve_decomposition", "reject_decomposition", "approve", "reject", "stop"]), note: z.string().max(4000).default(""), operatorName: z.string().min(1).max(100).optional() },
  }, async (a) => attempt(() => swarm.move(operator(a.operatorName), a.runId, a.move, null, a.note)));

  server.registerTool("swarm_run_move", {
    description: `Coordinator or reviewer: move the run. Coordinator: start_integration, request_review (with epoch). Reviewer (only the one the operator named): review_passed, review_failed. Moves: ${RUN_MOVE_NAMES.join(", ")}. Gates belong to the operator; use swarm_gate_answer.`,
    inputSchema: { runId: id, role: z.enum(["coordinator", "reviewer"]), ...credential, epoch: epoch.optional(), move: z.enum(["start_integration", "request_review", "review_passed", "review_failed"]), note: z.string().max(4000).default("") },
  }, async (a) => attempt(() => swarm.move(agent(a.role, a), a.runId, a.move, a.epoch ?? null, a.note)));

  server.registerTool("swarm_unit_assign", {
    description: "Coordinator (within budget) or operator (any time, including past the budget): lease a ready unit to an agent incarnation. A worker on another mesh host is named agent@host with the incarnation that host's log announced (see mesh_offers and that host's swarm_incarnation_start). A unit in outcome_unknown is only reassigned here, never automatically. Raises the unit epoch.",
    inputSchema: { runId: id, unitId: id, ...optionalCredential, epoch: epoch.optional(), toAgent: z.string().regex(/^[A-Za-z0-9._-]{1,64}(@[A-Za-z0-9._-]{1,64})?$/), toIncarnation: z.string().uuid(), seconds },
  }, async (a) => attempt(() => swarm.assign(coordOrOperator(a), a.runId, a.unitId, a.epoch ?? null, { agent: a.toAgent, incarnation: a.toIncarnation, seconds: a.seconds })));

  server.registerTool("swarm_unit_start", {
    description: "Worker: report you started the leased unit. Pass the unit epoch from the assignment.",
    inputSchema: { runId: id, unitId: id, ...credential, epoch },
  }, async (a) => attempt(() => swarm.start(agent("worker", a), a.runId, a.unitId, a.epoch)));

  server.registerTool("swarm_unit_heartbeat", {
    description: "Worker: renew your unit lease. If it runs out, the unit becomes outcome_unknown and your later writes are refused.",
    inputSchema: { runId: id, unitId: id, ...credential, epoch, seconds },
  }, async (a) => attempt(() => swarm.heartbeat(agent("worker", a), a.runId, a.unitId, a.epoch, a.seconds)));

  server.registerTool("swarm_unit_submit", {
    description: "Worker: submit the pushed branch and its full commit id with test evidence. This is a claim, not acceptance; the coordinator verifies that exact commit.",
    inputSchema: { runId: id, unitId: id, ...credential, epoch, branch: z.string().min(1).max(200), commit: sha, evidence: z.string().min(1).max(4000) },
  }, async (a) => attempt(() => swarm.submit(agent("worker", a), a.runId, a.unitId, a.epoch, a.branch, a.commit, a.evidence)));

  server.registerTool("swarm_unit_verify", {
    description: "Coordinator or operator: record the result of rerunning the unit's verification on the submitted commit. A failure offers a fix round until the limit.",
    inputSchema: { runId: id, unitId: id, ...optionalCredential, epoch: epoch.optional(), commit: sha, passed: z.boolean(), evidence: z.string().min(1).max(4000) },
  }, async (a) => attempt(() => swarm.verify(coordOrOperator(a), a.runId, a.unitId, a.epoch ?? null, a.commit, a.passed, a.evidence)));

  server.registerTool("swarm_unit_integrate", {
    description: "Coordinator or operator: record that a verified unit was merged into the integration branch, with the merge commit.",
    inputSchema: { runId: id, unitId: id, ...optionalCredential, epoch: epoch.optional(), mergeCommit: sha },
  }, async (a) => attempt(() => swarm.integrate(coordOrOperator(a), a.runId, a.unitId, a.epoch ?? null, a.mergeCommit)));

  server.registerTool("swarm_unit_late_result", {
    description: "Operator only: record a branch and commit for an outcome_unknown unit whose work finished after its lease ended (expired, host lost, run moved). The unit goes to submitted and is verified like any submission, instead of being rerun.",
    inputSchema: { runId: id, unitId: id, branch: z.string().min(1).max(200), commit: z.string().regex(/^[0-9a-f]{40}$/), evidence: z.string().max(4000).default("") },
  }, async (a) => attempt(() => swarm.lateResult(operator(), a.runId, a.unitId, a.branch, a.commit, a.evidence)));

  server.registerTool("swarm_unit_drop", {
    description: "Coordinator or operator: drop a unit that is not leased. Use for outcome_unknown units you decide not to redo.",
    inputSchema: { runId: id, unitId: id, ...optionalCredential, epoch: epoch.optional(), reason: z.string().min(1).max(4000) },
  }, async (a) => attempt(() => swarm.drop(coordOrOperator(a), a.runId, a.unitId, a.epoch ?? null, a.reason)));

  server.registerTool("swarm_spend_record", {
    description: "Coordinator or operator: record spend in USD. Past the run's limit the run is flagged over budget and only the operator may assign.",
    inputSchema: { runId: id, ...optionalCredential, epoch: epoch.optional(), usd: z.number().positive().max(100000), note: z.string().max(500).default("") },
  }, async (a) => attempt(() => swarm.recordSpend(coordOrOperator(a), a.runId, a.epoch ?? null, a.usd, a.note)));

  server.registerTool("swarm_run_inspect", {
    description: "Read one run with its units and which units are ready to assign. Reading settles nothing; expired leases show as they were last written.",
    inputSchema: { runId: id },
    annotations: { readOnlyHint: true },
  }, async (a) => attempt(() => swarm.inspect(a.runId)));

  server.registerTool("swarm_run_list", {
    description: "List swarm runs in id order.",
    inputSchema: { limit: z.number().int().min(1).max(1000).default(100) },
    annotations: { readOnlyHint: true },
  }, async (a) => attempt(() => ({ runs: swarm.list(a.limit) })));

  server.registerTool("swarm_events", {
    description: "Swarm events after a cursor (seq), oldest first, optionally for one run. nextAfterSeq is set when the page is full.",
    inputSchema: { afterSeq: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(1000).default(100), runId: id.optional() },
    annotations: { readOnlyHint: true },
  }, async (a) => attempt(() => {
    const events = swarm.events(a.afterSeq, a.limit, a.runId);
    return { events, ...(events.length === a.limit ? { nextAfterSeq: events.at(-1)!.seq } : {}) };
  }));
}

// Mesh work (spec 5.3): offers read from the signed logs, advisory bids, and workers on this host acting on
// units of runs held by another host. The worker's incarnation token is checked here; this host signs the
// request into its own log and the holding host applies it under the usual fencing when it copies the entry.
export function registerMeshWorkTools(server: McpServer, ledger: LedgerUseCases, swarm: SwarmUseCases, principal?: Caller) {
  const worker = (c: { agent: string; incarnation: string; token: string }) => {
    requirePermission(principal, "write");
    return swarm.requireAgent({ kind: "agent", role: "worker", credential: c, via: principal?.name });
  };
  server.registerTool("mesh_offers", {
    description: "Ready units of open runs across the mesh, from the signed logs held here: which host holds each run, which live hosts fit each unit's needs, and unexpired bids. Advisory; the coordinator (within budget) or the operator assigns.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => attempt(() => ledger.offers()));

  server.registerTool("mesh_bid", {
    description: "Worker on this host: an advisory bid for an offered unit of any run in the mesh (estimate, model, why). Logged in this host's signed log. Never assigns.",
    inputSchema: { ...credential, runId: id, unitId: id, model: z.string().min(1).max(64), estimateMinutes: z.number().int().min(1).max(10080), note: z.string().max(1000).default(""), minutes: z.number().int().min(1).max(1440).default(60).describe("How long the bid stands") },
  }, async (a) => attempt(() => ledger.logBid(worker(a), a.incarnation, { runId: a.runId, unitId: a.unitId, model: a.model, estimateMinutes: a.estimateMinutes, note: a.note, expiresAt: new Date(Date.now() + a.minutes * 60_000).toISOString() })));

  server.registerTool("mesh_assigned", {
    description: "Worker on this host: units of runs held by other hosts that are leased to you (agent@this-host), with epoch and lease end, as last copied from the holding host's log.",
    inputSchema: { ...credential },
    annotations: { readOnlyHint: true },
  }, async (a) => attempt(() => ({ units: ledger.assignedHere(worker(a)) })));

  server.registerTool("mesh_work", {
    description: "Worker on this host: start, heartbeat or submit a unit of a run another host holds. Logged in this host's signed log; the holding host applies it when it copies the entry (seconds to a gossip round later). Check the result with mesh_assigned or the holding host's swarm_run_inspect; a refusal is an event there.",
    inputSchema: { ...credential, runId: id, unitId: id, epoch, action: z.enum(["start", "heartbeat", "submit"]), seconds, branch: z.string().min(1).max(200).optional(), commit: sha.optional(), evidence: z.string().max(4000).optional() },
  }, async (a) => attempt(() => ledger.relayWork(worker(a), a.incarnation, { runId: a.runId, unitId: a.unitId, epoch: a.epoch, action: a.action, ...(a.seconds ? { seconds: a.seconds } : {}), ...(a.branch ? { branch: a.branch } : {}), ...(a.commit ? { commit: a.commit } : {}), ...(a.evidence ? { evidence: a.evidence } : {}) })));
}
