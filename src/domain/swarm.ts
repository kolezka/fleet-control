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
  | "verified" // coordinator reran the unit's verification on the submitted commit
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
  // Commit the passing verification ran on. Integration takes exactly this commit.
  verifiedCommit: string | null;
  // Merge commit on the integration branch, recorded when the coordinator integrates the verified commit.
  mergeCommit: string | null;
  fixRounds: number;
  // What a host must offer to take this unit (harness or model names from its capability descriptor). Empty or
  // absent: any host. Only matches offers to hosts; assignment stays the coordinator's or operator's decision.
  needs?: string[];
};

export type RunState = "decomposing" | "awaiting_decomposition_gate" | "running" | "frozen" | "integrating" | "reviewing" | "awaiting_approval" | "approved" | "stopped";

export type SwarmRun = {
  id: string;
  task: Task;
  state: RunState;
  // State the run was in when its coordinator was lost; a transfer resumes exactly there, so no gate is skipped.
  frozenFrom: RunState | null;
  // The operator names the coordinator and the reviewer. Nobody else can claim either role in this run.
  coordinatorAgent: string;
  reviewer: string | null;
  coordinator: Lease | null;
  coordinatorEpoch: number;
  startedAt: string;
  spentUsd: number;
  // Set when recorded spend passes the limit. The coordinator then cannot assign; only the operator decides.
  overBudget: boolean;
  // Distinct agent names that ever held a lease in this run, coordinator included.
  agents: string[];
  // Goes up on every stored change, so a page answer can be bound to exactly the run it showed.
  revision: number;
  // Fix plans proposed after a failed review or rejected result. Absent in runs stored before fix plans existed.
  fixPlans?: number;
  // Set on the host that gave the run up: it was moved to this host by an operator decision, and this copy
  // takes no more writes. Absent while the run lives here.
  movedTo?: string;
  // Set on the host that took the run over: the host it was moved from, and which signed decision did it.
  movedFrom?: string;
  // The last entry of the old host's log the move was taken from; its events after this seq were not carried over.
  movedFromSeq?: number;
  move?: MoveMark;
};

// Identifies one operator-signed move. When two moves of one run were both applied (a partition), the later
// one wins on every host: issuedAt first, then the signature as a tie-break.
export type MoveMark = { issuedAt: string; sig: string };
export const laterMove = (a: MoveMark, b: MoveMark | undefined): boolean => !b || a.issuedAt > b.issuedAt || (a.issuedAt === b.issuedAt && a.sig > b.sig);

export type SwarmErrorKind = "invalid" | "not_found" | "stale_epoch" | "lease_expired" | "forbidden" | "budget" | "state";
export class SwarmError extends Error {
  constructor(readonly kind: SwarmErrorKind, message: string) {
    super(message);
  }
}

export const MAX_LEASE_SECONDS = 15 * 60;
export const DEFAULT_LEASE_SECONDS = 120;
const CLOSED: RunState[] = ["approved", "stopped"];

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

function leaseSeconds(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LEASE_SECONDS) throw new SwarmError("invalid", `lease seconds must be 1 to ${MAX_LEASE_SECONDS}`);
  return seconds;
}
const until = (now: Date, seconds: number) => iso(new Date(now.getTime() + leaseSeconds(seconds) * 1000));

function requireOpen(run: SwarmRun): void {
  if (CLOSED.includes(run.state)) throw new SwarmError("state", `run ${run.id} is ${run.state}`);
}
function requireSameRun(run: SwarmRun, unit: WorkUnit): void {
  if (unit.runId !== run.id) throw new SwarmError("invalid", `unit ${unit.id} belongs to run ${unit.runId}, not ${run.id}`);
}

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

// The operator acts without a lease. A coordinator acts only under its current, live lease and epoch.
// Role names are trusted here; binding roles to keys is the job of the layer that authenticates callers.
export function requireCoordinator(run: SwarmRun, actor: Actor, epoch: number | null, now: Date): void {
  if (actor.role === "operator") return;
  const c = run.coordinator;
  if (actor.role !== "coordinator" || !c || c.holder !== actor.name || c.incarnation !== actor.incarnation) throw new SwarmError("forbidden", `${actor.name} is not the coordinator of run ${run.id}`);
  if (epoch !== c.epoch) throw new SwarmError("stale_epoch", `run ${run.id}: epoch ${epoch} does not match coordinator epoch ${c.epoch}`);
  if (!leaseLive(c, now)) throw new SwarmError("lease_expired", `coordinator lease of run ${run.id} expired at ${c.expiresAt}`);
}

// Owner answer 2: the coordinator assigns within the approved budget; anything outside it is the operator's call.
export function budgetProblem(run: SwarmRun, agent: string, now: Date): string | null {
  const l = run.task.limits;
  if (!run.agents.includes(agent) && run.agents.length >= l.maxAgents) return `run ${run.id} already has ${run.agents.length} of ${l.maxAgents} agents`;
  if (run.overBudget || run.spentUsd >= l.maxSpendUsd) return `run ${run.id} spent ${run.spentUsd} of ${l.maxSpendUsd} USD`;
  if (now.getTime() - Date.parse(run.startedAt) >= l.maxWallHours * 3600_000) return `run ${run.id} passed its ${l.maxWallHours} hour wall time`;
  return null;
}

export type AssignInput = { agent: string; incarnation: string; seconds?: number };

// Grants a new lease on an offered or outcome_unknown unit. The epoch always rises past every earlier lease.
// `units` is the whole run, so dependencies can be checked.
export function assignUnit(run: SwarmRun, units: WorkUnit[], unitId: string, actor: Actor, coordEpoch: number | null, input: AssignInput, now: Date): { run: SwarmRun; unit: WorkUnit } {
  requireCoordinator(run, actor, coordEpoch, now);
  if (run.state !== "running") throw new SwarmError("state", `run ${run.id} is ${run.state}, not running`);
  const unit = units.find((u) => u.id === unitId);
  if (!unit) throw new SwarmError("not_found", `unit ${unitId} not found`);
  requireSameRun(run, unit);
  if (unit.state !== "offered" && unit.state !== "outcome_unknown") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  // Work would disqualify the named reviewer; the coordinator must not be able to do that silently.
  if (input.agent === run.reviewer) throw new SwarmError("forbidden", `${input.agent} is the reviewer of run ${run.id} and may not work on it`);
  const done = new Set(units.filter((u) => u.runId === run.id && (u.state === "verified" || u.state === "integrated")).map((u) => u.id));
  const waiting = unit.dependsOn.filter((d) => !done.has(d));
  if (waiting.length) throw new SwarmError("state", `unit ${unit.id} waits for ${waiting.join(", ")}`);
  // Reassigning an unknown outcome is a decision about possibly finished work: only the operator or a live coordinator, never the system.
  const problem = budgetProblem(run, input.agent, now);
  if (problem && actor.role !== "operator") throw new SwarmError("budget", `${problem}; the operator must assign`);
  const epoch = unit.epoch + 1;
  const lease: Lease = { holder: input.agent, incarnation: input.incarnation, epoch, expiresAt: until(now, input.seconds ?? DEFAULT_LEASE_SECONDS) };
  const agents = run.agents.includes(input.agent) ? run.agents : [...run.agents, input.agent];
  return { run: { ...run, agents }, unit: { ...unit, state: "leased", lease, epoch } };
}

// Worker writes. They continue while the run is frozen (section 5.5), but stop once it is approved or stopped.
export function startUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, epoch: number, now: Date): WorkUnit {
  requireOpen(run);
  requireSameRun(run, unit);
  fence(unit, actor, epoch, now);
  if (unit.state !== "leased") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not leased`);
  return { ...unit, state: "running" };
}

export function renewLease(run: SwarmRun, unit: WorkUnit, actor: Actor, epoch: number, now: Date, seconds = DEFAULT_LEASE_SECONDS): WorkUnit {
  requireOpen(run);
  requireSameRun(run, unit);
  const lease = fence(unit, actor, epoch, now);
  if (unit.state !== "leased" && unit.state !== "running") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  return { ...unit, lease: { ...lease, expiresAt: until(now, seconds) } };
}

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

export function submitUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, epoch: number, branch: string, commit: string, now: Date): WorkUnit {
  requireOpen(run);
  requireSameRun(run, unit);
  fence(unit, actor, epoch, now);
  if (unit.state !== "running") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not running`);
  return submitted(unit, branch, commit);
}

// The lease ends with the submission; the holder makes no further writes about this unit.
function submitted(unit: WorkUnit, branch: string, commit: string): WorkUnit {
  if (!BRANCH.test(branch) || branch.includes("..") || branch.startsWith("/") || branch.startsWith("-")) throw new SwarmError("invalid", "branch name is not valid");
  if (!COMMIT.test(commit)) throw new SwarmError("invalid", "commit must be a full 40-character hex id");
  return { ...unit, state: "submitted", branch, commit, verifiedCommit: null, lease: null };
}

// Lease expiry sweep. A unit whose holder stopped renewing becomes outcome_unknown, never offered:
// the work may be half done or finished, and only the coordinator or the operator may decide what happens next.
export function expireLeases(units: WorkUnit[], now: Date): WorkUnit[] {
  return units.map((u) => ((u.state === "leased" || u.state === "running") && u.lease && !leaseLive(u.lease, now) ? { ...u, state: "outcome_unknown" as const, lease: null } : u));
}

// The result names the commit it ran on, so a verdict cannot land on a later resubmission.
export function verifyUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, coordEpoch: number | null, commit: string, passed: boolean, now: Date): WorkUnit {
  requireOpen(run);
  requireCoordinator(run, actor, coordEpoch, now);
  requireSameRun(run, unit);
  if (unit.state !== "submitted") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not submitted`);
  if (commit !== unit.commit) throw new SwarmError("stale_epoch", `unit ${unit.id}: verification ran on ${commit}, the submission is ${unit.commit}`);
  if (passed) return { ...unit, state: "verified", verifiedCommit: commit };
  // Past the fix-round limit only the operator may send the unit back; the coordinator must drop it or ask.
  if (unit.fixRounds >= run.task.limits.maxFixRounds && actor.role !== "operator") throw new SwarmError("budget", `unit ${unit.id} used all ${run.task.limits.maxFixRounds} fix rounds; the operator must decide`);
  // A failed verification sends the unit back to be offered as a fix round; it is an explicit decision, not a retry.
  return { ...unit, state: "offered", fixRounds: unit.fixRounds + 1 };
}

export function dropUnit(run: SwarmRun, unit: WorkUnit, actor: Actor, coordEpoch: number | null, now: Date): WorkUnit {
  requireOpen(run);
  requireCoordinator(run, actor, coordEpoch, now);
  requireSameRun(run, unit);
  if (unit.state === "integrated" || unit.state === "dropped") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}`);
  if (unit.lease && leaseLive(unit.lease, now)) throw new SwarmError("state", `unit ${unit.id} is still leased to ${unit.lease.holder}`);
  return { ...unit, state: "dropped", lease: null };
}

export function markIntegrated(run: SwarmRun, unit: WorkUnit, actor: Actor, coordEpoch: number | null, mergeCommit: string, now: Date): WorkUnit {
  requireOpen(run);
  requireCoordinator(run, actor, coordEpoch, now);
  requireSameRun(run, unit);
  if (run.state !== "integrating") throw new SwarmError("state", `run ${run.id} is ${run.state}, not integrating`);
  if (unit.state !== "verified") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}, not verified`);
  if (!COMMIT.test(mergeCommit)) throw new SwarmError("invalid", "merge commit must be a full 40-character hex id");
  return { ...unit, state: "integrated", mergeCommit };
}

// Run-level transitions.

export function claimCoordinator(run: SwarmRun, actor: Actor, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  if (actor.role !== "coordinator") throw new SwarmError("forbidden", "only a coordinator agent may claim a run");
  if (actor.name !== run.coordinatorAgent) throw new SwarmError("forbidden", `run ${run.id} is for coordinator ${run.coordinatorAgent}, not ${actor.name}`);
  requireOpen(run);
  if (run.coordinator !== null || run.coordinatorEpoch !== 0) throw new SwarmError("state", `run ${run.id} already had a coordinator; only the operator may transfer it`);
  const problem = budgetProblem(run, actor.name, now);
  if (problem) throw new SwarmError("budget", problem);
  const epoch = 1;
  return {
    ...run,
    coordinator: { holder: actor.name, incarnation: actor.incarnation, epoch, expiresAt: until(now, seconds) },
    coordinatorEpoch: epoch,
    agents: run.agents.includes(actor.name) ? run.agents : [...run.agents, actor.name],
  };
}

export function renewCoordinator(run: SwarmRun, actor: Actor, epoch: number, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  requireOpen(run);
  const c = run.coordinator;
  if (!c) throw new SwarmError("state", `run ${run.id} has no coordinator`);
  if (epoch !== c.epoch) throw new SwarmError("stale_epoch", `run ${run.id}: epoch ${epoch} does not match coordinator epoch ${c.epoch}`);
  if (actor.name !== c.holder || actor.incarnation !== c.incarnation) throw new SwarmError("forbidden", `${actor.name} is not the coordinator`);
  if (!leaseLive(c, now)) throw new SwarmError("lease_expired", `coordinator lease expired at ${c.expiresAt}`);
  return { ...run, coordinator: { ...c, expiresAt: until(now, seconds) } };
}

// A run whose coordinator lease ran out is frozen until the operator transfers it (owner answer 5).
export function freezeIfCoordinatorLost(run: SwarmRun, now: Date): SwarmRun {
  if (run.coordinator && !leaseLive(run.coordinator, now) && !CLOSED.includes(run.state) && run.state !== "frozen") {
    return { ...run, state: "frozen", frozenFrom: run.state, coordinator: null };
  }
  return run;
}

export function transferCoordinator(run: SwarmRun, actor: Actor, to: { agent: string; incarnation: string }, now: Date, seconds = DEFAULT_LEASE_SECONDS): SwarmRun {
  if (remoteWorker(to.agent)) throw new SwarmError("invalid", "the coordinator runs on the run's host; agent@host names are for workers");
  if (actor.role !== "operator") throw new SwarmError("forbidden", "only the operator may transfer a coordinator lease");
  requireOpen(run);
  if (to.agent === run.reviewer) throw new SwarmError("forbidden", `${to.agent} is the reviewer of run ${run.id}; name another reviewer first`);
  const epoch = run.coordinatorEpoch + 1;
  const resumed = run.state === "frozen" ? run.frozenFrom ?? "running" : run.state;
  return {
    ...run,
    state: resumed,
    frozenFrom: null,
    coordinatorAgent: to.agent,
    coordinator: { holder: to.agent, incarnation: to.incarnation, epoch, expiresAt: until(now, seconds) },
    coordinatorEpoch: epoch,
    agents: run.agents.includes(to.agent) ? run.agents : [...run.agents, to.agent],
  };
}

const RUN_MOVES = {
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
} satisfies Record<string, { from: RunState[]; to: RunState; by: ActorRole[] }>;
export type RunMove = keyof typeof RUN_MOVES;
export const RUN_MOVE_NAMES = Object.keys(RUN_MOVES) as RunMove[];

// Gates (decomposition, approval) are operator moves. An agent never approves, and a frozen run moves only by operator transfer or stop.
// `units` is required for start_integration and request_review: both need the whole run's units.
export function moveRun(run: SwarmRun, actor: Actor, coordEpoch: number | null, move: RunMove, now: Date, units?: WorkUnit[]): SwarmRun {
  const rule: { from: readonly RunState[]; to: RunState; by: readonly ActorRole[] } | undefined = RUN_MOVES[move];
  if (!rule) throw new SwarmError("invalid", `unknown move ${String(move)}`);
  if (!rule.by.includes(actor.role)) throw new SwarmError("forbidden", `${actor.role} may not ${move}`);
  if (!rule.from.includes(run.state)) throw new SwarmError("state", `run ${run.id} is ${run.state}; ${move} needs ${rule.from.join(" or ")}`);
  if (actor.role === "coordinator") requireCoordinator(run, actor, coordEpoch, now);
  if (actor.role === "reviewer" && actor.name !== run.reviewer) throw new SwarmError("forbidden", `${actor.name} is not the reviewer of run ${run.id}`);
  if (actor.role === "reviewer" && run.agents.includes(actor.name)) throw new SwarmError("forbidden", `${actor.name} worked on run ${run.id} and may not review it`);
  if (move === "start_integration" || move === "request_review") {
    if (!units || units.length === 0) throw new SwarmError("invalid", `${move} needs the run's units`);
    const foreign = units.filter((u) => u.runId !== run.id);
    if (foreign.length) throw new SwarmError("invalid", `units from another run: ${foreign.map((u) => u.id).join(", ")}`);
    const ok = move === "start_integration" ? ["verified", "integrated", "dropped"] : ["integrated", "dropped"];
    const open = units.filter((u) => !ok.includes(u.state));
    if (open.length) throw new SwarmError("state", `units not ready for ${move}: ${open.map((u) => `${u.id}=${u.state}`).join(", ")}`);
    if (!units.some((u) => u.state !== "dropped")) throw new SwarmError("state", `run ${run.id} has no work left; stop it instead`);
  }
  // Rejecting a fix plan returns to integration, where the integrated work still is; only a first plan starts over.
  const to = move === "reject_decomposition" && units?.some((u) => u.runId === run.id && u.state === "integrated") ? "integrating" : rule.to;
  const next: SwarmRun = { ...run, state: to };
  // A closed run keeps no coordinator lease, so nothing can renew or act on it afterwards.
  return CLOSED.includes(rule.to) ? { ...next, coordinator: null, frozenFrom: null } : next;
}

// Spend is reported by the operator or the live coordinator. Passing the limit is recorded, not refused:
// the money is already spent, and the flag hands every further assignment to the operator.
export function recordSpend(run: SwarmRun, actor: Actor, coordEpoch: number | null, usd: number, now: Date): SwarmRun {
  requireCoordinator(run, actor, coordEpoch, now);
  if (!Number.isFinite(usd) || usd < 0) throw new SwarmError("invalid", "spend must be a non-negative number");
  const spentUsd = Math.round((run.spentUsd + usd) * 100) / 100;
  return { ...run, spentUsd, overBudget: run.overBudget || spentUsd > run.task.limits.maxSpendUsd };
}

const ID = /^[A-Za-z0-9._-]{1,80}$/;
// A worker on another mesh host is named agent@host. Its incarnation is the one that host's signed log
// announced last; only workers may be remote (coordinator and reviewer stay on the run's host).
const WORKER = /^[A-Za-z0-9._-]{1,64}(@[A-Za-z0-9._-]{1,64})?$/;
export function remoteWorker(name: string): { agent: string; host: string } | null {
  const m = /^([A-Za-z0-9._-]{1,64})@([A-Za-z0-9._-]{1,64})$/.exec(name);
  return m ? { agent: m[1]!, host: m[2]! } : null;
}
// Run id of events that belong to no run (incarnation starts). No run may take it.
export const NO_RUN = "-";
export type UnitPlanItem = Pick<WorkUnit, "id" | "title" | "ownedPaths" | "dependsOn" | "verify"> & { needs?: string[] };
const NEED = /^[A-Za-z0-9._:/-]{1,64}$/;
const needsOk = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= 8 && v.every((x) => typeof x === "string" && NEED.test(x)));
export function validateUnitPlan(runId: string, plan: UnitPlanItem[]): WorkUnit[] {
  if (plan.length === 0) throw new SwarmError("invalid", "a decomposition needs at least one unit");
  if (plan.length > UNIT_LIMITS.units) throw new SwarmError("invalid", `a plan takes at most ${UNIT_LIMITS.units} units`);
  for (const u of plan) {
    if (typeof u.title !== "string" || u.title.length > UNIT_LIMITS.title) throw new SwarmError("invalid", `unit title must be at most ${UNIT_LIMITS.title} characters`);
    if (!Array.isArray(u.ownedPaths) || u.ownedPaths.length > UNIT_LIMITS.ownedPaths || u.ownedPaths.some((p) => typeof p !== "string" || p.length > UNIT_LIMITS.pathChars)) throw new SwarmError("invalid", `a unit owns at most ${UNIT_LIMITS.ownedPaths} paths of ${UNIT_LIMITS.pathChars} characters`);
    if (typeof u.verify !== "string" || u.verify.length > UNIT_LIMITS.verifyChars) throw new SwarmError("invalid", `verification command must be at most ${UNIT_LIMITS.verifyChars} characters`);
    if (!Array.isArray(u.dependsOn) || u.dependsOn.length > UNIT_LIMITS.units) throw new SwarmError("invalid", "dependsOn must be a list of unit ids");
    if (!needsOk(u.needs)) throw new SwarmError("invalid", "needs must be at most 8 names of 1-64 characters [A-Za-z0-9._:/-]");
  }
  const ids = new Set<string>();
  for (const u of plan) {
    if (!ID.test(u.id)) throw new SwarmError("invalid", `unit id ${JSON.stringify(u.id)} is not valid`);
    if (ids.has(u.id)) throw new SwarmError("invalid", `duplicate unit id ${u.id}`);
    ids.add(u.id);
    if (!u.ownedPaths.length) throw new SwarmError("invalid", `unit ${u.id} owns no paths`);
    for (const p of u.ownedPaths) {
      if (!p || p.startsWith("/") || p.split("/").includes("..")) throw new SwarmError("invalid", `unit ${u.id} owns an invalid path ${JSON.stringify(p)}`);
    }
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
  return plan.map((u) => ({ id: u.id, title: u.title, ownedPaths: [...u.ownedPaths], dependsOn: [...u.dependsOn], verify: u.verify, ...(u.needs?.length ? { needs: [...u.needs] } : {}), runId, state: "offered", lease: null, epoch: 0, branch: null, commit: null, verifiedCommit: null, mergeCommit: null, fixRounds: 0 }));
}

// After a failed review or a rejected result the coordinator plans fix work. It goes through the operator's plan
// gate like the first plan, and counts against the run's fix-round limit. Fix units may touch integrated work,
// since nobody else is writing it; they may not overlap each other.
export function proposeFixUnits(run: SwarmRun, units: WorkUnit[], actor: Actor, coordEpoch: number, plan: UnitPlanItem[], now: Date): { run: SwarmRun; units: WorkUnit[] } {
  requireOpen(run);
  if (actor.role !== "coordinator") throw new SwarmError("forbidden", "only the coordinator plans fix work");
  requireCoordinator(run, actor, coordEpoch, now);
  if (run.state !== "integrating") throw new SwarmError("state", `run ${run.id} is ${run.state}; fix work is planned while integrating`);
  const own = units.filter((u) => u.runId === run.id);
  const unfinished = own.filter((u) => u.state !== "integrated" && u.state !== "dropped");
  if (unfinished.length) throw new SwarmError("state", `units still open: ${unfinished.map((u) => `${u.id}=${u.state}`).join(", ")}`);
  if (!own.some((u) => u.state === "integrated")) throw new SwarmError("state", `run ${run.id} has nothing integrated to fix`);
  const rounds = run.fixPlans ?? 0;
  if (rounds >= run.task.limits.maxFixRounds) throw new SwarmError("budget", `run ${run.id} used all ${run.task.limits.maxFixRounds} fix rounds; the operator must decide`);
  const taken = new Set(own.map((u) => u.id));
  const clash = plan.find((u) => taken.has(u.id));
  if (clash) throw new SwarmError("invalid", `unit id ${clash.id} is already used in run ${run.id}`);
  return { run: { ...run, state: "awaiting_decomposition_gate", fixPlans: rounds + 1 }, units: validateUnitPlan(run.id, plan) };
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

// The operator names the reviewer. It must be someone who has not worked on the run.
export function setReviewer(run: SwarmRun, actor: Actor, reviewer: string): SwarmRun {
  if (actor.role !== "operator") throw new SwarmError("forbidden", "only the operator may name the reviewer");
  requireOpen(run);
  if (!ID.test(reviewer)) throw new SwarmError("invalid", "reviewer name is not valid");
  if (reviewer === run.coordinatorAgent || run.agents.includes(reviewer)) throw new SwarmError("forbidden", `${reviewer} works on run ${run.id} and may not review it`);
  return { ...run, reviewer };
}

// Ends every live unit lease when a run closes. The work stays outcome_unknown: a stop decides nothing about it.
export function endLeasesOnClose(run: SwarmRun, units: WorkUnit[]): WorkUnit[] {
  if (!CLOSED.includes(run.state)) return units;
  return units.map((u) => (u.state === "leased" || u.state === "running" ? { ...u, state: "outcome_unknown" as const, lease: null } : u));
}

// Size limits keep a run and its units small enough to be logged as signed snapshots (16 KiB per entry),
// so another host can take the run over when its host is lost.
export const TASK_LIMITS = { title: 200, acceptanceItems: 20, acceptanceChars: 500, labels: 20, labelChars: 64 } as const;
export const UNIT_LIMITS = { title: 200, ownedPaths: 32, pathChars: 200, verifyChars: 1000, units: 64 } as const;
function validateTask(task: Task): void {
  if (typeof task.title !== "string" || !task.title.trim() || task.title.length > TASK_LIMITS.title) throw new SwarmError("invalid", `task title must be 1-${TASK_LIMITS.title} characters`);
  if (!Array.isArray(task.acceptance) || task.acceptance.length > TASK_LIMITS.acceptanceItems || task.acceptance.some((a) => typeof a !== "string" || a.length > TASK_LIMITS.acceptanceChars)) throw new SwarmError("invalid", `acceptance takes at most ${TASK_LIMITS.acceptanceItems} items of ${TASK_LIMITS.acceptanceChars} characters`);
  if (!Array.isArray(task.labels) || task.labels.length > TASK_LIMITS.labels || task.labels.some((l) => typeof l !== "string" || l.length > TASK_LIMITS.labelChars)) throw new SwarmError("invalid", `labels take at most ${TASK_LIMITS.labels} items of ${TASK_LIMITS.labelChars} characters`);
}

// Takes over a run from a snapshot logged by the host it lived on. The run arrives frozen with no coordinator,
// so it resumes only when the operator transfers the coordinator lease here. Unit leases held on the lost host
// end as outcome_unknown: their workers' work is not rerun, it waits for the coordinator or operator to look.
export function adoptRun(run: SwarmRun, units: WorkUnit[], from: string, move: MoveMark, fromSeq = 0): { run: SwarmRun; units: WorkUnit[]; ended: WorkUnit[] } {
  checkRunSnapshot(run, units);
  requireOpen(run);
  if (run.movedTo) throw new SwarmError("state", `run ${run.id} had already moved to ${run.movedTo} in that snapshot`);
  const foreign = units.filter((u) => u.runId !== run.id);
  if (foreign.length) throw new SwarmError("invalid", `units from another run: ${foreign.map((u) => u.id).join(", ")}`);
  const ended = units.filter((u) => u.state === "leased" || u.state === "running");
  const next: SwarmRun = { ...run, state: "frozen", frozenFrom: run.state === "frozen" ? run.frozenFrom : run.state, coordinator: null, movedFrom: from, movedFromSeq: fromSeq, move };
  delete next.movedTo;
  return { run: next, units: units.map((u) => (ended.includes(u) ? { ...u, state: "outcome_unknown" as const, lease: null } : u)), ended };
}

// A late result: work that was in flight when its lease ended (expiry, a lost host, a moved run) may still have
// finished. The coordinator or the operator records the pushed branch and commit, and the unit goes to submitted,
// so it is verified like any submission instead of being rerun. The old lease's epoch stays fenced.
// Events a host writes about a run it gave up, or refusals that changed nothing, are not divergent writes.
const NOT_DIVERGENT = new Set(["moved", "lease_ended_by_move", "answer_refused"]);
export function isDivergentKind(kind: unknown): boolean {
  return typeof kind === "string" && !NOT_DIVERGENT.has(kind);
}

export function recordLateResult(run: SwarmRun, unit: WorkUnit, actor: Actor, branch: string, commit: string): WorkUnit {
  requireOpen(run);
  requireSameRun(run, unit);
  // Operator only: the coordinator could otherwise put any commit into review without a worker (review of 6af517a).
  if (actor.role !== "operator") throw new SwarmError("forbidden", "only the operator records a late result");
  if (unit.state !== "outcome_unknown") throw new SwarmError("state", `unit ${unit.id} is ${unit.state}; only an outcome_unknown unit takes a late result`);
  return submitted(unit, branch, commit);
}

// Checks a run and its units read from another host's log before they are taken over. The log entry is signed by
// that host, which proves who wrote it, not that it is sane; a buggy or hostile host must not plant a state the
// rules here could never reach.
const RUN_STATES: RunState[] = ["decomposing", "awaiting_decomposition_gate", "running", "frozen", "integrating", "reviewing", "awaiting_approval", "approved", "stopped"];
const UNIT_STATES: UnitState[] = ["offered", "leased", "running", "submitted", "verified", "integrated", "outcome_unknown", "dropped"];
const name = (v: unknown) => typeof v === "string" && ID.test(v);
const worker = (v: unknown) => typeof v === "string" && WORKER.test(v);
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isoOk = (s: unknown) => typeof s === "string" && !Number.isNaN(Date.parse(s));
const hexOrNull = (s: unknown) => s === null || (typeof s === "string" && COMMIT.test(s));
function checkLease(l: unknown, what: string): void {
  if (l === null) return;
  const x = l as Lease;
  if (!x || typeof x !== "object" || !worker(x.holder) || typeof x.incarnation !== "string" || x.incarnation.length > 200 || !count(x.epoch) || x.epoch < 1 || !isoOk(x.expiresAt)) throw new SwarmError("invalid", `snapshot: ${what} lease is malformed`);
}
export function checkRunSnapshot(run: SwarmRun, units: WorkUnit[]): void {
  const bad = (m: string) => new SwarmError("invalid", `snapshot: ${m}`);
  if (!run || typeof run !== "object" || !name(run.id) || run.id === NO_RUN) throw bad("run id is not valid");
  if (!run.task || typeof run.task !== "object") throw bad("task is missing");
  validateTask(run.task);
  validateLimits(run.task.limits);
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(run.task.repository) || !COMMIT.test(run.task.baseCommit)) throw bad("task repository or base commit is not valid");
  if (!RUN_STATES.includes(run.state)) throw bad(`run state ${String(run.state)} is unknown`);
  if (run.frozenFrom !== null && (!RUN_STATES.includes(run.frozenFrom) || run.frozenFrom === "frozen")) throw bad("frozenFrom is not valid");
  if ((run.state === "frozen") !== (run.frozenFrom !== null)) throw bad("frozen state and frozenFrom disagree");
  if (!name(run.coordinatorAgent) || (run.reviewer !== null && !name(run.reviewer))) throw bad("coordinator or reviewer name is not valid");
  checkLease(run.coordinator, "coordinator");
  if (!count(run.coordinatorEpoch) || (run.coordinator && run.coordinator.epoch !== run.coordinatorEpoch)) throw bad("coordinator epoch is not valid");
  if (typeof run.spentUsd !== "number" || !Number.isFinite(run.spentUsd) || run.spentUsd < 0) throw bad("spent is not valid");
  if (typeof run.overBudget !== "boolean" || run.overBudget !== run.spentUsd > run.task.limits.maxSpendUsd) throw bad("overBudget does not match spent");
  if (!Array.isArray(run.agents) || run.agents.length > 1000 || run.agents.some((a) => !worker(a)) || new Set(run.agents).size !== run.agents.length) throw bad("agents list is not valid");
  if (!count(run.revision) || run.revision < 1 || (run.fixPlans !== undefined && !count(run.fixPlans)) || !isoOk(run.startedAt)) throw bad("revision, fix plans or start time is not valid");
  if (!Array.isArray(units) || units.length > UNIT_LIMITS.units * 4) throw bad("too many units");
  const ids = new Set<string>();
  for (const u of units) {
    if (!u || typeof u !== "object" || !name(u.id) || ids.has(u.id)) throw bad("unit ids must be valid and unique");
    ids.add(u.id);
    if (u.runId !== run.id) throw bad(`unit ${u.id} belongs to another run`);
    if (!UNIT_STATES.includes(u.state)) throw bad(`unit ${u.id} state is unknown`);
    checkLease(u.lease, `unit ${u.id}`);
    const holds = u.state === "leased" || u.state === "running";
    if (holds !== (u.lease !== null)) throw bad(`unit ${u.id} is ${u.state} ${u.lease ? "with" : "without"} a lease`);
    if (!count(u.epoch) || (u.lease && u.lease.epoch !== u.epoch) || !count(u.fixRounds)) throw bad(`unit ${u.id} epoch or fix rounds are not valid`);
    if (!hexOrNull(u.commit) || !hexOrNull(u.verifiedCommit) || !hexOrNull(u.mergeCommit) || (u.branch !== null && (typeof u.branch !== "string" || !BRANCH.test(u.branch)))) throw bad(`unit ${u.id} branch or commits are not valid`);
    // Fields each state carries once reached by the rules here.
    const done = u.state === "submitted" || u.state === "verified" || u.state === "integrated";
    if (done && (!u.commit || !u.branch)) throw bad(`unit ${u.id} is ${u.state} without a branch and commit`);
    if ((u.state === "verified" || u.state === "integrated") && u.verifiedCommit !== u.commit) throw bad(`unit ${u.id} is ${u.state} but its verified commit is not its commit`);
    if (u.state === "integrated" && !u.mergeCommit) throw bad(`unit ${u.id} is integrated without a merge commit`);
  }
  // Sizes, paths and dependencies as in a proposed plan. Overlap is not checked: fix units may own paths of
  // integrated units, so a whole run can legitimately overlap.
  for (const u of units) {
    if (typeof u.title !== "string" || u.title.length > UNIT_LIMITS.title || typeof u.verify !== "string" || u.verify.length > UNIT_LIMITS.verifyChars) throw bad(`unit ${u.id} title or verification is not valid`);
    if (!Array.isArray(u.ownedPaths) || !u.ownedPaths.length || u.ownedPaths.length > UNIT_LIMITS.ownedPaths || u.ownedPaths.some((x) => typeof x !== "string" || !x || x.length > UNIT_LIMITS.pathChars || x.startsWith("/") || x.split("/").includes(".."))) throw bad(`unit ${u.id} owned paths are not valid`);
    if (!Array.isArray(u.dependsOn) || u.dependsOn.some((d) => !ids.has(d) || d === u.id)) throw bad(`unit ${u.id} depends on a unit the run does not have`);
    if (!needsOk(u.needs)) throw bad(`unit ${u.id} needs are not valid`);
  }
}

export function newRun(id: string, task: Task, now: Date, coordinatorAgent: string, reviewer: string | null = null): SwarmRun {
  if (!ID.test(id) || id === NO_RUN) throw new SwarmError("invalid", "run id is not valid");
  validateTask(task);
  if (!ID.test(coordinatorAgent)) throw new SwarmError("invalid", "coordinator name is not valid");
  if (reviewer !== null && (!ID.test(reviewer) || reviewer === coordinatorAgent)) throw new SwarmError("invalid", "the reviewer must be a valid name other than the coordinator");
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(task.repository)) throw new SwarmError("invalid", "repository must be a https://github.com/<owner>/<repo> URL");
  if (!COMMIT.test(task.baseCommit)) throw new SwarmError("invalid", "base commit must be a full 40-character hex id");
  return { id, task: { ...task, limits: validateLimits(task.limits) }, state: "decomposing", frozenFrom: null, coordinatorAgent, reviewer, coordinator: null, coordinatorEpoch: 0, startedAt: iso(now), spentUsd: 0, overBudget: false, agents: [], revision: 1 };
}

// Whether a host's capability covers a unit's needs (spec 5.3 offers). Advisory: it lists where a unit could run.
export function fitsNeeds(needs: string[] | undefined, offer: { harnesses: string[]; models: string[] }): boolean {
  const have = new Set([...offer.harnesses, ...offer.models]);
  return (needs ?? []).every((n) => have.has(n));
}
