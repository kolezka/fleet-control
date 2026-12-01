// Swarm run use cases: the role and incarnation of the caller decide which domain rule runs.
// Agents prove their incarnation with a token; a newer incarnation of the same agent fences the older one.
import type { SwarmStore, SwarmTx } from "../data/swarm.ts";
import {
  type Actor,
  type ActorRole,
  type AssignInput,
  type RunMove,
  type SwarmRun,
  type Task,
  type UnitPlanItem,
  type WorkUnit,
  SwarmError,
  assignUnit,
  claimCoordinator,
  dropUnit,
  expireLeases,
  freezeIfCoordinatorLost,
  markIntegrated,
  moveRun,
  newRun,
  readyUnits,
  recordSpend,
  renewCoordinator,
  renewLease,
  startUnit,
  submitUnit,
  transferCoordinator,
  validateUnitPlan,
  verifyUnit,
} from "../domain/swarm.ts";

export type AgentCredential = { agent: string; incarnation: string; token: string };
export type SwarmCaller = { kind: "operator"; name: string } | { kind: "agent"; role: Exclude<ActorRole, "operator">; credential: AgentCredential };
export type RunView = { run: SwarmRun; units: WorkUnit[]; ready: string[] };

const AGENT_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function swarmUseCases(store: SwarmStore, now: () => Date = () => new Date()) {
  const actorOf = (caller: SwarmCaller): Actor => {
    if (caller.kind === "operator") return { role: "operator", name: caller.name, incarnation: "operator" };
    const c = caller.credential;
    if (!store.activeIncarnation(c.agent, c.incarnation, c.token)) throw new SwarmError("forbidden", `incarnation ${c.incarnation} of ${c.agent} is not active`);
    return { role: caller.role, name: c.agent, incarnation: c.incarnation };
  };
  const operatorOnly = (caller: SwarmCaller) => {
    if (caller.kind !== "operator") throw new SwarmError("forbidden", "only the operator may do this");
    return actorOf(caller);
  };
  // Every write first applies the time-based rules, so no decision is made on a lease that has already run out.
  const settle = (tx: SwarmTx, runId: string, at: Date): { run: SwarmRun; units: WorkUnit[] } => {
    let run = tx.run(runId);
    const frozen = freezeIfCoordinatorLost(run, at);
    if (frozen !== run) {
      tx.event(runId, null, "frozen", "system", `coordinator ${run.coordinator?.holder} lease expired in state ${run.state}; run waits for operator transfer`);
      tx.saveRun(frozen);
      run = frozen;
    }
    const before = tx.units(runId);
    const after = expireLeases(before, at);
    after.forEach((u, i) => {
      if (u !== before[i]) {
        tx.event(runId, u.id, "outcome_unknown", "system", `lease of ${before[i]!.lease?.holder} epoch ${before[i]!.lease?.epoch} expired; waits for coordinator or operator`);
        tx.saveUnit(u);
      }
    });
    return { run, units: after };
  };
  const view = (runId: string): RunView => {
    const run = store.run(runId);
    if (!run) throw new SwarmError("invalid", `run ${runId} not found`);
    const units = store.units(runId);
    return { run, units, ready: readyUnits(units).map((u) => u.id) };
  };
  const unitIn = (units: WorkUnit[], id: string) => {
    const u = units.find((x) => x.id === id);
    if (!u) throw new SwarmError("invalid", `unit ${id} not found`);
    return u;
  };

  return {
    // Operator only: an agent identity is started by the human or by the host service on the human's behalf.
    startIncarnation(caller: SwarmCaller, agent: string) {
      operatorOnly(caller);
      if (!AGENT_NAME.test(agent)) throw new SwarmError("invalid", "agent name must be 1-64 characters [A-Za-z0-9._-]");
      return store.startIncarnation(agent);
    },

    createRun(caller: SwarmCaller, input: { runId: string; task: Task }): RunView {
      const actor = operatorOnly(caller);
      store.write((tx) => {
        const run = newRun(input.runId, input.task, now());
        tx.insertRun(run);
        tx.event(run.id, null, "created", actor.name, JSON.stringify({ repository: run.task.repository, baseCommit: run.task.baseCommit, limits: run.task.limits }));
      });
      return view(input.runId);
    },

    claimCoordinator(caller: SwarmCaller, runId: string, seconds?: number): RunView {
      const actor = actorOf(caller);
      store.write((tx) => {
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = claimCoordinator(run, actor, at, seconds);
        tx.saveRun(next);
        tx.event(runId, null, "coordinator_claimed", actor.name, `epoch ${next.coordinatorEpoch}`);
      });
      return view(runId);
    },

    renewCoordinator(caller: SwarmCaller, runId: string, epoch: number, seconds?: number): RunView {
      const actor = actorOf(caller);
      store.write((tx) => {
        const at = now();
        const { run } = settle(tx, runId, at);
        tx.saveRun(renewCoordinator(run, actor, epoch, at, seconds));
      });
      return view(runId);
    },

    transferCoordinator(caller: SwarmCaller, runId: string, to: { agent: string; incarnation: string }): RunView {
      const actor = operatorOnly(caller);
      store.write((tx) => {
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = transferCoordinator(run, actor, to, at);
        tx.saveRun(next);
        tx.event(runId, null, "coordinator_transferred", actor.name, `to ${to.agent} epoch ${next.coordinatorEpoch}, state ${next.state}`);
      });
      return view(runId);
    },

    proposeDecomposition(caller: SwarmCaller, runId: string, epoch: number, plan: UnitPlanItem[]): RunView {
      const actor = actorOf(caller);
      store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        // A rejected decomposition leaves only dropped units behind; a live one blocks a second proposal.
        if (units.some((u) => u.state !== "dropped")) throw new SwarmError("state", `run ${runId} already has units`);
        const next = moveRun(run, actor, epoch, "propose_decomposition", at);
        const taken = new Set(units.map((u) => u.id));
        const clash = plan.find((u) => taken.has(u.id));
        if (clash) throw new SwarmError("invalid", `unit id ${clash.id} was used by an earlier decomposition`);
        for (const u of validateUnitPlan(runId, plan)) tx.insertUnit(u);
        tx.saveRun(next);
        tx.event(runId, null, "decomposition_proposed", actor.name, plan.map((u) => `${u.id}: ${u.ownedPaths.join(",")}`).join("; "));
      });
      return view(runId);
    },

    move(caller: SwarmCaller, runId: string, move: RunMove, epoch: number | null, note = ""): RunView {
      const actor = actorOf(caller);
      if (move === "propose_decomposition") throw new SwarmError("invalid", "use proposeDecomposition");
      store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const next = moveRun(run, actor, epoch, move, at, units);
        // Rejecting the decomposition drops the proposed units so the coordinator can propose again.
        if (move === "reject_decomposition") for (const u of units) if (u.state !== "dropped") tx.saveUnit({ ...u, state: "dropped" });
        tx.saveRun(next);
        tx.event(runId, null, move, actor.name, note.slice(0, 4000));
      });
      return view(runId);
    },

    assign(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, input: AssignInput): RunView {
      const actor = actorOf(caller);
      store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const before = unitIn(units, unitId);
        const r = assignUnit(run, units, unitId, actor, epoch, input, at);
        tx.saveRun(r.run);
        tx.saveUnit(r.unit);
        tx.event(runId, unitId, "assigned", actor.name, `to ${input.agent} epoch ${r.unit.epoch}${before.state === "outcome_unknown" ? " (after outcome_unknown)" : ""}`);
      });
      return view(runId);
    },

    start(caller: SwarmCaller, runId: string, unitId: string, epoch: number): WorkUnit {
      const actor = actorOf(caller);
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = startUnit(run, unitIn(units, unitId), actor, epoch, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "running", actor.name, `epoch ${epoch}`);
        return u;
      });
    },

    heartbeat(caller: SwarmCaller, runId: string, unitId: string, epoch: number, seconds?: number): WorkUnit {
      const actor = actorOf(caller);
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = renewLease(run, unitIn(units, unitId), actor, epoch, at, seconds);
        tx.saveUnit(u);
        return u;
      });
    },

    submit(caller: SwarmCaller, runId: string, unitId: string, epoch: number, branch: string, commit: string, evidence: string): WorkUnit {
      const actor = actorOf(caller);
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = submitUnit(run, unitIn(units, unitId), actor, epoch, branch, commit, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "submitted", actor.name, JSON.stringify({ branch, commit, epoch, evidence: evidence.slice(0, 4000) }));
        return u;
      });
    },

    verify(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, commit: string, passed: boolean, evidence: string): WorkUnit {
      const actor = actorOf(caller);
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = verifyUnit(run, unitIn(units, unitId), actor, epoch, commit, passed, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, passed ? "verified" : "verification_failed", actor.name, JSON.stringify({ commit, evidence: evidence.slice(0, 4000) }));
        return u;
      });
    },

    integrate(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, mergeCommit: string): WorkUnit {
      const actor = actorOf(caller);
      if (!/^[0-9a-f]{40}$/.test(mergeCommit)) throw new SwarmError("invalid", "merge commit must be a full 40-character hex id");
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = markIntegrated(run, unitIn(units, unitId), actor, epoch, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "integrated", actor.name, mergeCommit);
        return u;
      });
    },

    drop(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, reason: string): WorkUnit {
      const actor = actorOf(caller);
      return store.write((tx) => {
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = dropUnit(run, unitIn(units, unitId), actor, epoch, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "dropped", actor.name, reason.slice(0, 4000));
        return u;
      });
    },

    recordSpend(caller: SwarmCaller, runId: string, epoch: number | null, usd: number, note: string): RunView {
      const actor = actorOf(caller);
      store.write((tx) => {
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = recordSpend(run, actor, epoch, usd, at);
        tx.saveRun(next);
        tx.event(runId, null, "spend", actor.name, `${usd} USD, total ${next.spentUsd}. ${note.slice(0, 500)}`);
        if (next.overBudget && !run.overBudget) tx.event(runId, null, "over_budget", "system", `spent ${next.spentUsd} of ${run.task.limits.maxSpendUsd} USD; further assignment needs the operator`);
      });
      return view(runId);
    },

    // The periodic sweep: freezes runs whose coordinator vanished and marks expired units outcome_unknown. It never reassigns.
    sweep(runId: string): RunView {
      store.write((tx) => { settle(tx, runId, now()); });
      return view(runId);
    },

    inspect: (runId: string) => view(runId),
    list: (limit = 100) => store.runs(limit),
    events: (afterSeq: number, limit: number, runId?: string) => store.eventsAfter(afterSeq, limit, runId),
  };
}

export type SwarmUseCases = ReturnType<typeof swarmUseCases>;
