// Swarm runs: one task split into work units that agents on several hosts claim under leases.
// See docs/superpowers/specs/2026-11-30-agent-mesh-design.md sections 5.3 to 5.5 and the owner answers in 7.1.
// Pure rules only. A claim (lease) is a reservation, never acceptance; an expired lease never requeues work.

export type ActorRole = "operator" | "coordinator" | "worker" | "reviewer";
export type Actor = { role: ActorRole; name: string; incarnation: string };

export type RunLimits = { maxAgents: number; maxWallHours: number; maxSpendUsd: number; maxFixRounds: number };
// Owner answer 6 (2026-12-01). Ceilings, not spending authorization.
export const DEFAULT_RUN_LIMITS: RunLimits = { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 3 };

export type Task = {
  id: string;
  title: string;
  acceptance: string[];
  repository: string; // GitHub repository URL (owner answer 4)
  baseCommit: string;
  labels: string[];
  limits: RunLimits;
};

export type Lease = { holder: string; incarnation: string; epoch: number; expiresAt: string };

export type UnitState =
  | "offered" // published, nobody holds it
  | "leased" // a worker holds a lease; reserved, not started
  | "running"
  | "submitted" // worker pushed a branch; a claim of completion, not acceptance
  | "verified" // coordinator reran the unit's verification
  | "integrated"
  | "outcome_unknown" // lease expired or holder lost; waits for coordinator or operator
  | "dropped";

export type WorkUnit = {
  id: string;
  runId: string;
  title: string;
  ownedPaths: string[];
  dependsOn: string[];
  verify: string; // verification command
  state: UnitState;
  lease: Lease | null;
  // Highest epoch ever issued for this unit. A new lease always gets a higher one, so old holders stay fenced.
  epoch: number;
  branch: string | null;
  commit: string | null;
  fixRounds: number;
};

export type RunState = "decomposing" | "awaiting_decomposition_gate" | "running" | "frozen" | "integrating" | "reviewing" | "awaiting_approval" | "approved" | "stopped";

export type SwarmRun = {
  id: string;
  task: Task;
  state: RunState;
  coordinator: Lease | null;
  coordinatorEpoch: number;
  startedAt: string;
  spentUsd: number;
  // Distinct agent names that ever held a lease in this run, coordinator included.
  agents: string[];
};

export type SwarmErrorKind = "invalid" | "stale_epoch" | "lease_expired" | "forbidden" | "budget" | "state";
export class SwarmError extends Error {
  constructor(readonly kind: SwarmErrorKind, message: string) {
    super(message);
  }
}

export const MAX_LEASE_SECONDS = 15 * 60;
export const DEFAULT_LEASE_SECONDS = 120;

export function validateLimits(value: Partial<RunLimits> | undefined, ceiling: RunLimits = DEFAULT_RUN_LIMITS): RunLimits {
  const out = { ...ceiling, ...(value ?? {}) };
  for (const key of ["maxAgents", "maxWallHours", "maxSpendUsd", "maxFixRounds"] as const) {
    const n = out[key];
    if (!Number.isFinite(n) || n < (key === "maxFixRounds" ? 0 : 1)) throw new SwarmError("invalid", `${key} must be a positive number`);
    if (n > ceiling[key]) throw new SwarmError("budget", `${key} ${n} exceeds the ceiling ${ceiling[key]}`);
  }
  if (!Number.isInteger(out.maxAgents) || !Number.isInteger(out.maxFixRounds)) throw new SwarmError("invalid", "maxAgents and maxFixRounds must be whole numbers");
  return out;
}

const iso = (d: Date) => d.toISOString();
export const leaseLive = (lease: Lease | null, now: Date): boolean => lease !== null && now.getTime() < Date.parse(lease.expiresAt);

// Every write about a unit carries the epoch of the lease it acts under. Lower or higher epochs are refused,
// and so is a write from a holder whose lease has run out.
export function fence(unit: WorkUnit, actor: Actor, epoch: number, now: Date): Lease {
  const lease = unit.lease;
  if (!lease) throw new SwarmError("state", `unit ${unit.id} has no lease`);
  if (epoch !== lease.epoch) throw new SwarmError("stale_epoch", `unit ${unit.id}: epoch ${epoch} does not match current epoch ${lease.epoch}`);
  if (actor.name !== lease.holder || actor.incarnation !== lease.incarnation) throw new SwarmError("forbidden", `unit ${unit.id} is leased to ${lease.holder}`);
  if (!leaseLive(lease, now)) throw new SwarmError("lease_expired", `unit ${unit.id}: lease expired at ${lease.expiresAt}`);
  return lease;
}

function requireCoordinator(run: SwarmRun, actor: Actor, now: Date): void {
  if (actor.role === "operator") return;
  const c = run.coordinator;
  if (actor.role !== "coordinator" || !c || c.holder !== actor.name || c.incarnation !== actor.incarnation) throw new SwarmError("forbidden", `${actor.name} is not the coordinator of run ${run.id}`);
  if (!leaseLive(c, now)) throw new SwarmError("lease_expired", `coordinator lease of run ${run.id} expired at ${c.expiresAt}`);
}

// Owner answer 2: the coordinator assigns within the approved budget; anything outside it is the operator's call.
export function budgetProblem(run: SwarmRun, agent: string, now: Date): string | null {
  const l = run.task.limits;
  if (!run.agents.includes(agent) && run.agents.length >= l.maxAgents) return `run ${run.id} already has ${run.agents.length} of ${l.maxAgents} agents`;
  if (run.spentUsd >= l.maxSpendUsd) return `run ${run.id} spent ${run.spentUsd} of ${l.maxSpendUsd} USD`;
  if (now.getTime() - Date.parse(run.startedAt) >= l.maxWallHours * 3600_000) return `run ${run.id} passed its ${l.maxWallHours} hour wall time`;
  return null;
}

export type AssignInput = { agent: string; incarnation: string; seconds?: number };

// Grants a new lease on an offered or outcome_unknown unit. The epoch always rises past every earlier lease.
export function assignUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, input: AssignInput, now: Date): { run: SwarmRun; unit: WorkUnit } {
  requireCoordinator(run, actor, now);
  if (run.state !== "running") throw new SwarmError("state", `run ${run.id} is ${run.state}, not running`);
  if (unit.state !== "offered" && unit.state !== "outcome_unknown") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  // Reassigning an unknown outcome is a decision about possibly finished work: only the operator or a live coordinator, never the system.
  const problem = budgetProblem(run, input.agent, now);
  if (problem && actor.role !== "operator") throw new SwarmError("budget", `${problem}; the operator must assign`);
  const seconds = input.seconds ?? DEFAULT_LEASE_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LEASE_SECONDS) throw new SwarmError("invalid", `lease seconds must be 1 to ${MAX_LEASE_SECONDS}`);
  const epoch = unit.epoch + 1;
  const lease: Lease = { holder: input.agent, incarnation: input.incarnation, epoch, expiresAt: iso(new Date(now.getTime() + seconds * 1000)) };
  const agents = run.agents.includes(input.agent) ? run.agents : [...run.agents, input.agent];
  return { run: { ...run, agents }, unit: { ...unit, state: "leased", lease, epoch } };
}

export function startUnit(unit: WorkUnit, actor: Actor, epoch: number, now: Date): WorkUnit {
  fence(unit, actor, epoch, now);
  if (unit.state !== "leased") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not leased`);
  return { ...unit, state: "running" };
}

export function renewLease(unit: WorkUnit, actor: Actor, epoch: number, now: Date, seconds = DEFAULT_LEASE_SECONDS): WorkUnit {
  const lease = fence(unit, actor, epoch, now);
  if (unit.state !== "leased" && unit.state !== "running") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LEASE_SECONDS) throw new SwarmError("invalid", `lease seconds must be 1 to ${MAX_LEASE_SECONDS}`);
  return { ...unit, lease: { ...lease, expiresAt: iso(new Date(now.getTime() + seconds * 1000)) } };
}

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

export function submitUnit(unit: WorkUnit, actor: Actor, epoch: number, branch: string, commit: string, now: Date): WorkUnit {
  fence(unit, actor, epoch, now);
  if (unit.state !== "running") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not running`);
  if (!BRANCH.test(branch) || branch.includes("..")) throw new SwarmError("invalid", "branch name is not valid");
  if (!COMMIT.test(commit)) throw new SwarmError("invalid", "commit must be a full 40-character hex id");
  // The lease ends with the submission; the holder makes no further writes about this unit.
  return { ...unit, state: "submitted", branch, commit, lease: null };
}

// Lease expiry sweep. A unit whose holder stopped renewing becomes outcome_unknown, never offered:
// the work may be half done or finished, and only the coordinator or the operator may decide what happens next.
export function expireLeases(units: WorkUnit[], now: Date): WorkUnit[] {
  return units.map((u) => ((u.state === "leased" || u.state === "running") && u.lease && !leaseLive(u.lease, now) ? { ...u, state: "outcome_unknown" as const, lease: null } : u));
}

export function verifyUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, passed: boolean, now: Date): WorkUnit {
  requireCoordinator(run, actor, now);
  if (unit.state !== "submitted") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not submitted`);
  if (passed) return { ...unit, state: "verified" };
  if (unit.fixRounds >= run.task.limits.maxFixRounds) throw new SwarmError("budget", `unit ${unit.id} used all ${run.task.limits.maxFixRounds} fix rounds; the operator must decide`);
  // A failed verification sends the unit back to be offered as a fix round; it is an explicit decision, not a retry.
  return { ...unit, state: "offered", fixRounds: unit.fixRounds + 1 };
}

export function dropUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, now: Date): WorkUnit {
  requireCoordinator(run, actor, now);
  if (unit.state === "integrated" || unit.state === "dropped") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  if (unit.lease && leaseLive(unit.lease, now)) throw new SwarmError("state", `unit ${unit.id} is still leased to ${unit.lease.holder}`);
  return { ...unit, state: "dropped", lease: null };
}

export function markIntegrated(run: SwarmRun, unit: WorkUnit, actor: Actor, now: Date): WorkUnit {
  requireCoordinator(run, actor, now);
  if (unit.state !== "verified") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not verified`);
  return { ...unit, state: "integrated" };
}

// Run-level transitions.

export function claimCoordinator(run: SwarmRun, actor: Actor, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  if (actor.role !== "coordinator") throw new SwarmError("forbidden", "only a coordinator agent may claim a run");
  if (run.coordinator !== null || run.coordinatorEpoch !== 0) throw new SwarmError("state", `run ${run.id} already had a coordinator; only the operator may transfer it`);
  const problem = budgetProblem(run, actor.name, now);
  if (problem) throw new SwarmError("budget", problem);
  const epoch = 1;
  return {
    ...run,
    coordinator: { holder: actor.name, incarnation: actor.incarnation, epoch, expiresAt: iso(new Date(now.getTime() + seconds * 1000)) },
    coordinatorEpoch: epoch,
    agents: run.agents.includes(actor.name) ? run.agents : [...run.agents, actor.name],
  };
}

export function renewCoordinator(run: SwarmRun, actor: Actor, epoch: number, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  const c = run.coordinator;
  if (!c) throw new SwarmError("state", `run ${run.id} has no coordinator`);
  if (epoch !== c.epoch) throw new SwarmError("stale_epoch", `run ${run.id}: epoch ${epoch} does not match coordinator epoch ${c.epoch}`);
  if (actor.name !== c.holder || actor.incarnation !== c.incarnation) throw new SwarmError("forbidden", `${actor.name} is not the coordinator`);
  if (!leaseLive(c, now)) throw new SwarmError("lease_expired", `coordinator lease expired at ${c.expiresAt}`);
  return { ...run, coordinator: { ...c, expiresAt: iso(new Date(now.getTime() + seconds * 1000)) } };
}

// A run whose coordinator lease ran out is frozen until the operator transfers it (owner answer 5).
export function freezeIfCoordinatorLost(run: SwarmRun, now: Date): SwarmRun {
  if (run.coordinator && !leaseLive(run.coordinator, now) && run.state !== "approved" && run.state !== "stopped" && run.state !== "frozen") {
    return { ...run, state: "frozen", coordinator: null };
  }
  return run;
}

export function transferCoordinator(run: SwarmRun, actor: Actor, to: { agent: string; incarnation: string }, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  if (actor.role !== "operator") throw new SwarmError("forbidden", "only the operator may transfer a coordinator lease");
  if (run.state === "approved" || run.state === "stopped") throw new SwarmError("state", `run ${run.id} is ${run.state}`);
  const epoch = run.coordinatorEpoch + 1;
  return {
    ...run,
    state: run.state === "frozen" ? "running" : run.state,
    coordinator: { holder: to.agent, incarnation: to.incarnation, epoch, expiresAt: iso(new Date(now.getTime() + seconds * 1000)) },
    coordinatorEpoch: epoch,
    agents: run.agents.includes(to.agent) ? run.agents : [...run.agents, to.agent],
  };
}

const RUN_MOVES: Record<string, { from: RunState[]; to: RunState; by: ActorRole[] }> = {
  propose_decomposition: { from: ["decomposing"], to: "awaiting_decomposition_gate", by: ["coordinator"] },
  approve_decomposition: { from: ["awaiting_decomposition_gate"], to: "running", by: ["operator"] },
  reject_decomposition: { from: ["awaiting_decomposition_gate"], to: "decomposing", by: ["operator"] },
  start_integration: { from: ["running"], to: "integrating", by: ["coordinator"] },
  request_review: { from: ["integrating"], to: "reviewing", by: ["coordinator"] },
  review_passed: { from: ["reviewing"], to: "awaiting_approval", by: ["reviewer"] },
  review_failed: { from: ["reviewing"], to: "integrating", by: ["reviewer"] },
  approve: { from: ["awaiting_approval"], to: "approved", by: ["operator"] },
  reject: { from: ["awaiting_approval"], to: "integrating", by: ["operator"] },
  stop: { from: ["decomposing", "awaiting_decomposition_gate", "running", "frozen", "integrating", "reviewing", "awaiting_approval"], to: "stopped", by: ["operator"] },
};
export type RunMove = keyof typeof RUN_MOVES;

// Gates (decomposition, approval) are operator moves. An agent never approves, and a frozen run moves only by operator transfer or stop.
export function moveRun(run: SwarmRun, actor: Actor, move: RunMove, now: Date, units: WorkUnit[] = []): SwarmRun {
  const rule = RUN_MOVES[move];
  if (!rule) throw new SwarmError("invalid", `unknown move ${String(move)}`);
  if (!rule.by.includes(actor.role)) throw new SwarmError("forbidden", `${actor.role} may not ${move}`);
  if (!rule.from.includes(run.state)) throw new SwarmError("state", `run ${run.id} is ${run.state}; ${move} needs ${rule.from.join(" or ")}`);
  if (actor.role === "coordinator") requireCoordinator(run, actor, now);
  if (actor.role === "reviewer" && run.agents.includes(actor.name)) throw new SwarmError("forbidden", `${actor.name} worked on run ${run.id} and may not review it`);
  if (move === "start_integration") {
    const open = units.filter((u) => u.runId === run.id && u.state !== "verified" && u.state !== "integrated" && u.state !== "dropped");
    if (open.length) throw new SwarmError("state", `units not verified: ${open.map((u) => `${u.id}=${u.state}`).join(", ")}`);
  }
  return { ...run, state: rule.to };
}

export function recordSpend(run: SwarmRun, usd: number): SwarmRun {
  if (!Number.isFinite(usd) || usd < 0) throw new SwarmError("invalid", "spend must be a non-negative number");
  return { ...run, spentUsd: run.spentUsd + usd };
}

const ID = /^[A-Za-z0-9._-]{1,80}$/;
export function validateUnitPlan(runId: string, plan: Array<Pick<WorkUnit, "id" | "title" | "ownedPaths" | "dependsOn" | "verify">>): WorkUnit[] {
  if (plan.length === 0) throw new SwarmError("invalid", "a decomposition needs at least one unit");
  const ids = new Set<string>();
  for (const u of plan) {
    if (!ID.test(u.id)) throw new SwarmError("invalid", `unit id ${JSON.stringify(u.id)} is not valid`);
    if (ids.has(u.id)) throw new SwarmError("invalid", `duplicate unit id ${u.id}`);
    ids.add(u.id);
    if (!u.ownedPaths.length) throw new SwarmError("invalid", `unit ${u.id} owns no paths`);
    if (!u.verify.trim()) throw new SwarmError("invalid", `unit ${u.id} has no verification command`);
  }
  // Owned paths may not overlap: one writer per file keeps integration a merge, not a negotiation.
  const owners = new Map<string, string>();
  for (const u of plan) {
    for (const p of u.ownedPaths) {
      const norm = p.replace(/\/+$/, "");
      for (const [q, owner] of owners) {
        if (owner !== u.id && (q === norm || q.startsWith(`${norm}/`) || norm.startsWith(`${q}/`))) throw new SwarmError("invalid", `units ${owner} and ${u.id} both own ${q === norm ? q : `${q} and ${norm}`}`);
      }
      owners.set(norm, u.id);
    }
  }
  for (const u of plan) for (const d of u.dependsOn) if (!ids.has(d)) throw new SwarmError("invalid", `unit ${u.id} depends on unknown unit ${d}`);
  // Reject dependency cycles.
  const seen = new Map<string, number>();
  const byId = new Map(plan.map((u) => [u.id, u]));
  const visit = (id: string): void => {
    if (seen.get(id) === 2) return;
    if (seen.get(id) === 1) throw new SwarmError("invalid", `dependency cycle through unit ${id}`);
    seen.set(id, 1);
    for (const d of byId.get(id)!.dependsOn) visit(d);
    seen.set(id, 2);
  };
  for (const u of plan) visit(u.id);
  return plan.map((u) => ({ ...u, runId, state: "offered", lease: null, epoch: 0, branch: null, commit: null, fixRounds: 0 }));
}

// Units whose dependencies are all integrated or verified may be offered to workers.
export function readyUnits(units: WorkUnit[]): WorkUnit[] {
  const done = new Set(units.filter((u) => u.state === "verified" || u.state === "integrated").map((u) => u.id));
  return units.filter((u) => u.state === "offered" && u.dependsOn.every((d) => done.has(d)));
}

// A submitted branch may touch only the unit's owned paths.
export function pathsOutsideOwnership(unit: Pick<WorkUnit, "ownedPaths">, changed: string[]): string[] {
  const owned = unit.ownedPaths.map((p) => p.replace(/\/+$/, ""));
  return changed.filter((f) => !owned.some((o) => f === o || f.startsWith(`${o}/`)));
}

export function newRun(id: string, task: Task, now: Date): SwarmRun {
  if (!ID.test(id)) throw new SwarmError("invalid", "run id is not valid");
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(task.repository)) throw new SwarmError("invalid", "repository must be a https://github.com/<owner>/<repo> URL");
  if (!COMMIT.test(task.baseCommit)) throw new SwarmError("invalid", "base commit must be a full 40-character hex id");
  return { id, task: { ...task, limits: validateLimits(task.limits) }, state: "decomposing", coordinator: null, coordinatorEpoch: 0, startedAt: iso(now), spentUsd: 0, agents: [] };
}
