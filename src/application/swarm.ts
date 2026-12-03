// Swarm run use cases: the role and incarnation of the caller decide which domain rule runs.
// Agents prove their incarnation with a token; a newer incarnation of the same agent fences the older one.
import type { SwarmStore, SwarmTx } from "../data/swarm.ts";
import {
  type Actor,
  type ActorRole,
  type AssignInput,
  type MoveMark,
  type RunMove,
  type SwarmRun,
  type Task,
  type UnitPlanItem,
  type WorkUnit,
  SwarmError,
  assignUnit,
  claimCoordinator,
  dropUnit,
  endLeasesOnClose,
  expireLeases,
  freezeIfCoordinatorLost,
  markIntegrated,
  moveRun,
  newRun,
  readyUnits,
  recordSpend,
  renewCoordinator,
  renewLease,
  setReviewer,
  adoptRun,
  laterMove,
  recordLateResult,
  startUnit,
  submitUnit,
  transferCoordinator,
  validateUnitPlan,
  proposeFixUnits,
  verifyUnit,
  isDivergentKind,
  remoteWorker,
} from "../domain/swarm.ts";
import type { WorkRelay } from "../domain/ledger.ts";

export type AgentCredential = { agent: string; incarnation: string; token: string };
// `via` is the authenticated principal that carried an agent's call; it is logged next to the agent name.
export type SwarmCaller = { kind: "operator"; name: string } | { kind: "agent"; role: Exclude<ActorRole, "operator">; credential: AgentCredential; via?: string };
// Gate moves a person answers. Coordinator and reviewer moves never go through answerGate.
export const GATE_MOVES = ["approve_decomposition", "reject_decomposition", "approve", "reject", "stop"] as const;
export type GateMove = (typeof GATE_MOVES)[number];
export const isGateMove = (m: string): m is GateMove => (GATE_MOVES as readonly string[]).includes(m);

export type RunView = { run: SwarmRun; units: WorkUnit[]; ready: string[] };

const AGENT_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export type SwarmOptions = {
  // The incarnation another mesh host's signed log last announced for one of its agents. Without it, remote
  // workers (agent@host) cannot be assigned.
  remoteIncarnation?: (host: string, agent: string) => string | null;
  // This host's mesh name; a relay naming it is refused (local workers use the local tools).
  selfHost?: string;
};

export function swarmUseCases(store: SwarmStore, now: () => Date = () => new Date(), opts: SwarmOptions = {}) {
  const actorOf = (caller: SwarmCaller): Actor => {
    if (caller.kind === "operator") return { role: "operator", name: caller.name, incarnation: "operator" };
    const c = caller.credential;
    if (!store.activeIncarnation(c.agent, c.incarnation, c.token)) throw new SwarmError("forbidden", `incarnation ${c.incarnation} of ${c.agent} is not active`);
    return { role: caller.role, name: c.agent, incarnation: c.incarnation };
  };
  const who = (caller: SwarmCaller, actor: Actor) => (caller.kind === "agent" && caller.via && caller.via !== actor.name ? `${actor.name} via ${caller.via}` : actor.name);
  // The target of an assignment or transfer must be the agent's live incarnation.
  const requireLive = (to: { agent: string; incarnation: string }) => {
    const remote = remoteWorker(to.agent);
    if (remote) {
      if (!opts.remoteIncarnation) throw new SwarmError("invalid", `${to.agent} is on another host, and this host is not in a mesh`);
      if (remote.host === opts.selfHost) throw new SwarmError("invalid", `${remote.host} is this host; name the worker ${remote.agent}`);
      const announced = opts.remoteIncarnation(remote.host, remote.agent);
      if (announced !== to.incarnation) throw new SwarmError("invalid", `${to.incarnation} is not the incarnation of ${remote.agent} that ${remote.host}'s log announced last${announced ? "" : " (none copied here yet)"}`);
      return;
    }
    if (store.activeIncarnationId(to.agent) !== to.incarnation) throw new SwarmError("invalid", `${to.incarnation} is not the active incarnation of ${to.agent}`);
  };
  const operatorOnly = (caller: SwarmCaller) => {
    if (caller.kind !== "operator") throw new SwarmError("forbidden", "only the operator may do this");
    return actorOf(caller);
  };
  // Every write first applies the time-based rules, so no decision is made on a lease that has already run out.
  const settle = (tx: SwarmTx, runId: string, at: Date): { run: SwarmRun; units: WorkUnit[] } => {
    let run = tx.run(runId);
    // A run moved to another host by the operator is only a record here; every write goes to its new host.
    if (run.movedTo) throw new SwarmError("state", `run ${runId} was moved to ${run.movedTo}; act on that host`);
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
    if (!run) throw new SwarmError("not_found", `run ${runId} not found`);
    const units = store.units(runId);
    return { run, units, ready: readyUnits(units).map((u) => u.id) };
  };
  const unitIn = (units: WorkUnit[], id: string) => {
    const u = units.find((x) => x.id === id);
    if (!u) throw new SwarmError("not_found", `unit ${id} not found`);
    return u;
  };

  const api = {
    // Operator only: an agent identity is started by the human or by the host service on the human's behalf.
    startIncarnation(caller: SwarmCaller, agent: string) {
      const actor = operatorOnly(caller);
      if (!AGENT_NAME.test(agent)) throw new SwarmError("invalid", "agent name must be 1-64 characters [A-Za-z0-9._-]");
      return store.startIncarnation(agent, actor.name);
    },

    // The operator names the coordinator up front; only that agent may claim the run.
    createRun(caller: SwarmCaller, input: { runId: string; task: Task; coordinator: string; reviewer?: string | null }): RunView {
      const actor = operatorOnly(caller);
      store.write((tx) => {
        const run = newRun(input.runId, input.task, now(), input.coordinator, input.reviewer ?? null);
        tx.insertRun(run);
        tx.event(run.id, null, "created", actor.name, JSON.stringify({ repository: run.task.repository, baseCommit: run.task.baseCommit, limits: run.task.limits, coordinator: run.coordinatorAgent, reviewer: run.reviewer }));
      });
      return view(input.runId);
    },

    claimCoordinator(caller: SwarmCaller, runId: string, seconds?: number): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = claimCoordinator(run, actor, at, seconds);
        tx.saveRun(next);
        tx.event(runId, null, "coordinator_claimed", who(caller, actor), `epoch ${next.coordinatorEpoch}`);
      });
      return view(runId);
    },

    renewCoordinator(caller: SwarmCaller, runId: string, epoch: number, seconds?: number): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = renewCoordinator(run, actor, epoch, at, seconds);
        tx.saveRun(next);
        // Logged, so the run snapshot in the signed log carries the renewed lease and a takeover waits for it.
        tx.event(runId, null, "coordinator_renewed", who(caller, actor), `epoch ${epoch} until ${next.coordinator!.expiresAt}`);
      });
      return view(runId);
    },

    transferCoordinator(caller: SwarmCaller, runId: string, to: { agent: string; incarnation: string }): RunView {
      const actor = operatorOnly(caller);
      store.write((tx) => {
        requireLive(to);
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = transferCoordinator(run, actor, to, at);
        tx.saveRun(next);
        tx.event(runId, null, "coordinator_transferred", actor.name, `to ${to.agent} epoch ${next.coordinatorEpoch}, state ${next.state}`);
      });
      return view(runId);
    },

    setReviewer(caller: SwarmCaller, runId: string, reviewer: string): RunView {
      const actor = operatorOnly(caller);
      store.write((tx) => {
        const { run } = settle(tx, runId, now());
        tx.saveRun(setReviewer(run, actor, reviewer));
        tx.event(runId, null, "reviewer_named", actor.name, reviewer);
      });
      return view(runId);
    },

    proposeDecomposition(caller: SwarmCaller, runId: string, epoch: number, plan: UnitPlanItem[]): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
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
        tx.event(runId, null, "decomposition_proposed", who(caller, actor), plan.map((u) => `${u.id}: ${u.ownedPaths.join(",")}`).join("; "));
      });
      return view(runId);
    },

    // Fix work after a failed review or a rejected result: new units, through the operator's plan gate again.
    proposeFix(caller: SwarmCaller, runId: string, epoch: number, plan: UnitPlanItem[]): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const fix = proposeFixUnits(run, units, actor, epoch, plan, at);
        for (const u of fix.units) tx.insertUnit(u);
        tx.saveRun(fix.run);
        tx.event(runId, null, "fix_proposed", who(caller, actor), `round ${fix.run.fixPlans}: ${plan.map((u) => `${u.id}: ${u.ownedPaths.join(",")}`).join("; ")}`);
      });
      return view(runId);
    },

    // `record` runs inside the same transaction after the move, so a proof that must be logged with the move
    // (a signed gate decision) is stored with it or the move does not happen.
    move(caller: SwarmCaller, runId: string, move: RunMove, epoch: number | null, note = "", expected?: { state: string; revision: number }, record?: () => void): RunView {
      if (move === "propose_decomposition") throw new SwarmError("invalid", "use proposeDecomposition");
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        // A gate answer from a page is bound to the exact run the page showed. Any change since, even one that
        // came back to the same state (rejected, then a new plan or result), refuses it.
        if (expected && (run.state !== expected.state || run.revision !== expected.revision)) throw new SwarmError("state", `run is ${run.state} at revision ${run.revision}, not ${expected.state} at ${expected.revision}; reload before answering`);
        const next = moveRun(run, actor, epoch, move, at, units);
        // Rejecting a plan drops its proposed units so the coordinator can propose again. Integrated work from
        // earlier rounds stays: only units still offered belong to the plan being rejected.
        if (move === "reject_decomposition") {
          for (const u of units) {
            if (u.state !== "offered") continue;
            tx.saveUnit({ ...u, state: "dropped" });
            tx.event(runId, u.id, "dropped", who(caller, actor), "decomposition rejected");
          }
        }
        tx.saveRun(next);
        tx.event(runId, null, move, who(caller, actor), note.slice(0, 4000));
        // Closing a run ends live leases; the work they covered stays outcome_unknown.
        const closed = endLeasesOnClose(next, units);
        closed.forEach((u, i) => {
          if (u === units[i]) return;
          tx.saveUnit(u);
          tx.event(runId, u.id, "outcome_unknown", "system", `run ${next.state}; lease of ${units[i]!.lease?.holder} epoch ${units[i]!.lease?.epoch} ended`);
        });
        record?.();
      });
      return view(runId);
    },

    // The operator's gate answer from a page. Only the human gate moves, bound to the run revision shown.
    answerGate(caller: SwarmCaller, runId: string, move: string, expected: { state: string; revision: number }, note = "", record?: () => void): RunView {
      if (caller.kind !== "operator") throw new SwarmError("forbidden", "only the operator answers gates");
      if (!isGateMove(move)) throw new SwarmError("invalid", `move must be one of ${GATE_MOVES.join(", ")}`);
      if (!Number.isInteger(expected.revision) || expected.revision < 1) throw new SwarmError("invalid", "expected revision must be a positive integer");
      return api.move(caller, runId, move, null, note, expected, record);
    },

    assign(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, input: AssignInput): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        requireLive(input);
        const before = unitIn(units, unitId);
        const r = assignUnit(run, units, unitId, actor, epoch, input, at);
        tx.saveRun(r.run);
        tx.saveUnit(r.unit);
        tx.event(runId, unitId, "assigned", who(caller, actor), `to ${input.agent} epoch ${r.unit.epoch}${before.state === "outcome_unknown" ? " (after outcome_unknown)" : ""}`);
      });
      return view(runId);
    },

    start(caller: SwarmCaller, runId: string, unitId: string, epoch: number): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = startUnit(run, unitIn(units, unitId), actor, epoch, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "running", who(caller, actor), `epoch ${epoch}`);
        return u;
      });
    },

    heartbeat(caller: SwarmCaller, runId: string, unitId: string, epoch: number, seconds?: number): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = renewLease(run, unitIn(units, unitId), actor, epoch, at, seconds);
        tx.saveUnit(u);
        return u;
      });
    },

    submit(caller: SwarmCaller, runId: string, unitId: string, epoch: number, branch: string, commit: string, evidence: string): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = submitUnit(run, unitIn(units, unitId), actor, epoch, branch, commit, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "submitted", who(caller, actor), JSON.stringify({ branch, commit, epoch, evidence: evidence.slice(0, 4000) }));
        return u;
      });
    },

    verify(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, commit: string, passed: boolean, evidence: string): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = verifyUnit(run, unitIn(units, unitId), actor, epoch, commit, passed, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, passed ? "verified" : "verification_failed", who(caller, actor), JSON.stringify({ commit, evidence: evidence.slice(0, 4000) }));
        return u;
      });
    },

    integrate(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, mergeCommit: string): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = markIntegrated(run, unitIn(units, unitId), actor, epoch, mergeCommit, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "integrated", who(caller, actor), mergeCommit);
        return u;
      });
    },

    // Records work that finished after its lease ended (expired, host lost, run moved): the unit goes to submitted.
    lateResult(caller: SwarmCaller, runId: string, unitId: string, branch: string, commit: string, evidence: string): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = recordLateResult(run, unitIn(units, unitId), actor, branch, commit);
        tx.saveUnit(u);
        tx.event(runId, unitId, "late_result", who(caller, actor), `${branch} ${commit} after epoch ${u.epoch} ended. ${evidence.slice(0, 2000)}`);
        return u;
      });
    },

    drop(caller: SwarmCaller, runId: string, unitId: string, epoch: number | null, reason: string): WorkUnit {
      return store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run, units } = settle(tx, runId, at);
        const u = dropUnit(run, unitIn(units, unitId), actor, epoch, at);
        tx.saveUnit(u);
        tx.event(runId, unitId, "dropped", who(caller, actor), reason.slice(0, 4000));
        return u;
      });
    },

    recordSpend(caller: SwarmCaller, runId: string, epoch: number | null, usd: number, note: string): RunView {
      store.write((tx) => {
        const actor = actorOf(caller);
        const at = now();
        const { run } = settle(tx, runId, at);
        const next = recordSpend(run, actor, epoch, usd, at);
        tx.saveRun(next);
        tx.event(runId, null, "spend", who(caller, actor), `${usd} USD, total ${next.spentUsd}. ${note.slice(0, 500)}`);
        if (next.overBudget && !run.overBudget) tx.event(runId, null, "over_budget", "system", `spent ${next.spentUsd} of ${run.task.limits.maxSpendUsd} USD; further assignment needs the operator`);
      });
      return view(runId);
    },

    // The periodic sweep: freezes runs whose coordinator vanished and marks expired units outcome_unknown. It never reassigns.
    sweep(runId: string): RunView {
      store.write((tx) => { settle(tx, runId, now()); });
      return view(runId);
    },

    // Sweeps every open run, however many exist. One run's failure does not stop the others; failures are returned.
    sweepOpen(): { swept: number; failed: { runId: string; error: string }[] } {
      const ids = store.openRunIds();
      const failed: { runId: string; error: string }[] = [];
      for (const id of ids) {
        try { store.write((tx) => { settle(tx, id, now()); }); } catch (e) { failed.push({ runId: id, error: e instanceof Error ? e.message : String(e) }); }
      }
      return { swept: ids.length - failed.length, failed };
    },

    // Takes over a run from the snapshot logged by its lost host, by operator decision only. `record` logs the
    // signed decision in the same transaction.
    adopt(caller: SwarmCaller, snapshot: { run: SwarmRun; units: WorkUnit[] }, from: string, move: MoveMark, note: string, record?: () => void, fromSeq = 0): RunView {
      const actor = operatorOnly(caller);
      const runId = snapshot.run.id;
      store.write((tx) => {
        const { run, units, ended } = adoptRun(snapshot.run, snapshot.units, from, move, fromSeq);
        tx.adoptRows(run, units);
        tx.event(runId, null, "adopted", actor.name, `from ${from} in state ${run.frozenFrom}; waits for operator transfer. ${note.slice(0, 500)}`);
        for (const u of ended) tx.event(runId, u.id, "outcome_unknown", "system", `lease of ${u.lease?.holder} epoch ${u.lease?.epoch} was held on ${from}; waits for coordinator or operator`);
        record?.();
      });
      return view(runId);
    },

    // The operator moved this run to another host. This copy keeps its history and takes no more writes.
    // Applies a move of a run this host holds to another host, when the move is later than the one this copy
    // came from (or this copy was never moved). Unit leases here end as outcome_unknown, so nothing on this host
    // looks held. Returns false when nothing changed.
    markMoved(runId: string, to: string, by: string, move: MoveMark): boolean {
      return store.write((tx) => {
        let run: SwarmRun;
        try { run = tx.run(runId); } catch (e) { if (e instanceof SwarmError && e.kind === "not_found") return false; throw e; }
        if (!laterMove(move, run.move)) return false;
        tx.saveRun({ ...run, movedTo: to, move, coordinator: null });
        for (const u of tx.units(runId)) {
          if (u.state !== "leased" && u.state !== "running") continue;
          tx.saveUnit({ ...u, state: "outcome_unknown", lease: null });
          tx.event(runId, u.id, "lease_ended_by_move", "system", `run moved to ${to}; lease of ${u.lease?.holder} epoch ${u.epoch} ends here`);
        }
        tx.event(runId, null, "moved", by, `run moved to ${to} by operator decision; this host takes no more writes for it`);
        return true;
      });
    },

    // Records, on a run taken over here, swarm events its old host logged after the cut. Those writes happened on
    // a copy that is no longer live; the coordinator or operator decides what to do about them.
    // A swarm event copied from another host's log. On a run this host took over from that host, an event the
    // old host wrote after the move point is a write to the copy that was no longer live (a partition healed):
    // it is recorded here as diverged, once per log entry.
    noteCopiedEvent(host: string, seq: number, ev: { runId?: string; unitId?: string | null; kind?: string; detail?: string }): void {
      if (typeof ev.runId !== "string" || !isDivergentKind(ev.kind)) return;
      const run = store.run(ev.runId);
      // Entries up to the move point were held before the adoption, so only later ones arrive here; the seq check
      // is a guard, not reachable through replication (no mutation control).
      if (!run || run.movedFrom !== host || run.movedTo || seq <= (run.movedFromSeq ?? 0)) return;
      api.noteDiverged(ev.runId, host, [{ seq, kind: `${ev.kind}${ev.unitId ? ` ${ev.unitId}` : ""}`, detail: String(ev.detail ?? "").slice(0, 300) }]);
    },

    // Checks an agent's incarnation token on this host, for requests this host signs and logs for it (relayed
    // work, bids). Returns the agent name.
    requireAgent(caller: SwarmCaller): string {
      if (caller.kind !== "agent") throw new SwarmError("forbidden", "only an agent with its incarnation token relays work or bids");
      return actorOf(caller).name;
    },

    // Work a worker on another host relayed through that host's signed log (copied here; same transaction as
    // the copied entry). Applied as worker "agent@host" under the usual fencing, only if that host's log
    // announced this incarnation last. Every outcome is an event; nothing here throws for a refusal.
    applyRemoteWork(host: string, seq: number, w: WorkRelay): "applied" | "refused" | "not_here" {
      // Addressed to another host (run ids are not unique across hosts), or a copy that moved: not ours. Work
      // the worker sent to the host this run moved from (its host had not copied the move yet) is ours: the
      // move ended those leases, so fencing refuses it with an event instead of losing it.
      const run = store.run(w.runId);
      if (!run || run.movedTo) return "not_here";
      if (w.holder !== opts.selfHost && !(run.movedFrom && w.holder === run.movedFrom)) return "not_here";
      const name = `${w.agent}@${host}`;
      try {
        return store.write((tx) => {
          const announced = opts.remoteIncarnation?.(host, w.agent) ?? null;
          if (announced !== w.incarnation) throw new SwarmError("forbidden", `incarnation ${w.incarnation} of ${name} is not the one ${host}'s log announced last`);
          const actor: Actor = { role: "worker", name, incarnation: w.incarnation };
          const at = now();
          const { run, units } = settle(tx, w.runId, at);
          const unit = unitIn(units, w.unitId);
          const by = `${name} via ${host}#${seq}`;
          if (w.action === "start") {
            tx.saveUnit(startUnit(run, unit, actor, w.epoch, at));
            tx.event(w.runId, w.unitId, "running", by, `epoch ${w.epoch}`);
          } else if (w.action === "heartbeat") {
            tx.saveUnit(renewLease(run, unit, actor, w.epoch, at, w.seconds));
          } else {
            tx.saveUnit(submitUnit(run, unit, actor, w.epoch, w.branch!, w.commit!, at));
            tx.event(w.runId, w.unitId, "submitted", by, JSON.stringify({ branch: w.branch, commit: w.commit, epoch: w.epoch, evidence: (w.evidence ?? "").slice(0, 4000) }));
          }
          return "applied" as const;
        });
      } catch (e) {
        if (!(e instanceof SwarmError)) throw e;
        store.write((tx) => { tx.run(w.runId); tx.event(w.runId, w.unitId, "remote_refused", `${name} via ${host}#${seq}`, JSON.stringify({ action: w.action, epoch: w.epoch, error: e.message.slice(0, 1000), ...(w.action === "submit" ? { branch: w.branch, commit: w.commit } : {}) })); });
        return "refused";
      }
    },

    // A gate answer the run refused (stale state or revision, wrong move) is kept in the run's history.
    // Unknown runs are skipped here so the caller sees the original error, not a second not_found from this note.
    noteRefusedAnswer(runId: string, by: string, move: string, reason: string): void {
      const run = store.run(runId);
      if (!run || run.movedTo) return;
      store.write((tx) => {
        tx.run(runId);
        tx.event(runId, null, "answer_refused", by, `${move.slice(0, 40)}: ${reason}`.slice(0, 1000));
      });
    },

    noteDiverged(runId: string, from: string, events: { seq: number; kind: string; detail: string }[]): void {
      store.write((tx) => {
        tx.run(runId);
        const list = events.slice(0, 50).map((e) => `#${e.seq} ${e.kind}: ${e.detail}`).join("\n");
        tx.event(runId, null, "diverged", "system", `${events.length} events on ${from} after the move point were not carried over:\n${list}`.slice(0, 4000));
      });
    },

    // Current run and units for the signed log; null for events outside a run or for a run not held here.
    snapshot(runId: string): { run: SwarmRun; units: WorkUnit[] } | null {
      const run = store.run(runId);
      return run ? { run, units: store.units(runId) } : null;
    },

    inspect: (runId: string) => view(runId),
    list: (limit = 100) => store.runs(limit),
    count: () => store.runCount(),
    recentEvents: (runId: string, limit: number) => store.recentEvents(runId, limit),
    events: (afterSeq: number, limit: number, runId?: string) => store.eventsAfter(afterSeq, limit, runId),
  };
  return api;
}

export type SwarmUseCases = ReturnType<typeof swarmUseCases>;
