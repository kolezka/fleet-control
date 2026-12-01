import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SwarmStore } from "../data/swarm.ts";
import { type Task, SwarmError } from "../domain/swarm.ts";
import { type SwarmCaller, swarmUseCases } from "./swarm.ts";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const task: Task = { id: "t1", title: "fixture", acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: SHA, labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 2 } };
const op: SwarmCaller = { kind: "operator", name: "owner" };

function setup() {
  let clock = new Date("2026-12-01T08:00:00Z");
  const db = new Database(":memory:");
  const store = new SwarmStore(db, () => clock);
  const uc = swarmUseCases(store, () => clock);
  const agent = (role: "coordinator" | "worker" | "reviewer", name: string) => {
    const c = uc.startIncarnation(op, name);
    return { kind: "agent", role, credential: { agent: name, incarnation: c.incarnation, token: c.token } } as const satisfies SwarmCaller;
  };
  const tick = (s: number) => { clock = new Date(clock.getTime() + s * 1000); };
  return { db, store, uc, agent, tick };
}

const kind = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SwarmError) return e.kind;
    throw e;
  }
  return "ok";
};

function runningRun() {
  const s = setup();
  const coord = s.agent("coordinator", "coord");
  s.uc.createRun(op, { runId: "r1", task, coordinator: "coord", reviewer: "rev" });
  s.uc.claimCoordinator(coord, "r1", 600);
  s.uc.proposeDecomposition(coord, "r1", 1, [
    { id: "u1", title: "a", ownedPaths: ["src/a"], dependsOn: [], verify: "bun test src/a" },
    { id: "u2", title: "b", ownedPaths: ["src/b"], dependsOn: [], verify: "bun test src/b" },
  ]);
  s.uc.move(op, "r1", "approve_decomposition", null);
  return { ...s, coord };
}

describe("swarm use cases over SQLite", () => {
  test("happy path: assign, run, submit, verify, integrate, review, approve", () => {
    const { uc, agent, coord } = runningRun();
    const w1 = agent("worker", "w1");
    const w2 = agent("worker", "w2");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation });
    uc.assign(coord, "r1", "u2", 1, { agent: "w2", incarnation: w2.credential.incarnation });
    for (const [w, id] of [[w1, "u1"], [w2, "u2"]] as const) {
      uc.start(w, "r1", id, 1);
      uc.submit(w, "r1", id, 1, `${w.credential.agent}/${id}`, SHA2, "bun test: 3 pass");
      uc.verify(coord, "r1", id, 1, SHA2, true, "reran: 3 pass");
    }
    uc.move(coord, "r1", "start_integration", 1);
    uc.integrate(coord, "r1", "u1", 1, SHA);
    uc.integrate(coord, "r1", "u2", 1, SHA);
    uc.move(coord, "r1", "request_review", 1);
    const rev = agent("reviewer", "rev");
    uc.move(rev, "r1", "review_passed", null, "no findings");
    const done = uc.move(op, "r1", "approve", null);
    expect(done.run.state).toBe("approved");
    expect(done.run.coordinator).toBeNull();
    expect(uc.events(0, 100, "r1").map((e) => e.kind)).toContain("approve");
  });

  test("a failed review leads to fix units through the plan gate, and the fix limit holds", () => {
    const { uc, agent, coord } = runningRun();
    const w1 = agent("worker", "w1");
    const w2 = agent("worker", "w2");
    const rev = agent("reviewer", "rev");
    const finish = (w: typeof w1, id: string) => {
      uc.assign(coord, "r1", id, 1, { agent: w.credential.agent, incarnation: w.credential.incarnation });
      uc.start(w, "r1", id, 1);
      uc.submit(w, "r1", id, 1, `${w.credential.agent}/${id}`, SHA2, "ok");
      uc.verify(coord, "r1", id, 1, SHA2, true, "ok");
    };
    finish(w1, "u1"); finish(w2, "u2");
    uc.move(coord, "r1", "start_integration", 1);
    uc.integrate(coord, "r1", "u1", 1, SHA);
    uc.integrate(coord, "r1", "u2", 1, SHA);
    uc.move(coord, "r1", "request_review", 1);
    // Fix work can only be planned while integrating, by the coordinator.
    const fix = (id: string) => [{ id, title: "fix", ownedPaths: ["src/a"], dependsOn: [], verify: "bun test src/a" }];
    expect(kind(() => uc.proposeFix(coord, "r1", 1, fix("f1")))).toBe("state");
    uc.move(rev, "r1", "review_failed", null, "src/a breaks on empty input");
    expect(kind(() => uc.proposeFix(w1, "r1", 1, fix("f1")))).toBe("forbidden");
    // The operator answers the plan gate; it does not write the plan it answers.
    expect(kind(() => uc.proposeFix(op, "r1", 1, fix("f1")))).toBe("forbidden");
    expect(kind(() => uc.proposeFix(coord, "r1", 1, fix("u1")))).toBe("invalid");
    const planned = uc.proposeFix(coord, "r1", 1, fix("f1"));
    expect(planned.run.state).toBe("awaiting_decomposition_gate");
    expect(planned.run.fixPlans).toBe(1);
    // The operator rejects the fix plan: back to integrating, earlier work still integrated.
    const rejected = uc.move(op, "r1", "reject_decomposition", null);
    expect(rejected.run.state).toBe("integrating");
    expect(rejected.units.map((u) => [u.id, u.state])).toEqual([["u1", "integrated"], ["u2", "integrated"], ["f1", "dropped"]]);
    uc.proposeFix(coord, "r1", 1, fix("f2"));
    uc.move(op, "r1", "approve_decomposition", null);
    finish(w1, "f2");
    uc.move(coord, "r1", "start_integration", 1);
    uc.integrate(coord, "r1", "f2", 1, SHA2);
    uc.move(coord, "r1", "request_review", 1);
    uc.move(rev, "r1", "review_failed", null, "still broken");
    // maxFixRounds is 2 in this task, and two fix plans were proposed.
    expect(kind(() => uc.proposeFix(coord, "r1", 1, fix("f3")))).toBe("budget");
    expect(uc.events(0, 200, "r1").filter((e) => e.kind === "fix_proposed").length).toBe(2);
  });

  test("a restarted agent gets a new incarnation and the old token stops working", () => {
    const { uc, agent, coord } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation });
    uc.start(w1, "r1", "u1", 1);
    const w1b = agent("worker", "w1");
    expect(kind(() => uc.heartbeat(w1, "r1", "u1", 1))).toBe("forbidden");
    // The new incarnation does not inherit the old lease either.
    expect(kind(() => uc.heartbeat(w1b, "r1", "u1", 1))).toBe("forbidden");
    expect(kind(() => uc.start({ ...w1b, credential: { ...w1b.credential, token: "forged" } }, "r1", "u1", 1))).toBe("forbidden");
  });

  test("the lease holder's own incarnation with a wrong token is refused", () => {
    const { uc, agent, coord } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation });
    expect(kind(() => uc.start({ ...w1, credential: { ...w1.credential, token: "forged" } }, "r1", "u1", 1))).toBe("forbidden");
    expect(uc.start(w1, "r1", "u1", 1).state).toBe("running");
  });

  test("only the operator starts incarnations and creates runs", () => {
    const { uc, coord } = runningRun();
    expect(kind(() => uc.startIncarnation(coord, "x"))).toBe("forbidden");
    expect(kind(() => uc.createRun(coord, { runId: "r2", task, coordinator: "coord" }))).toBe("forbidden");
    expect(kind(() => uc.startIncarnation(op, "bad name"))).toBe("invalid");
  });

  test("an expired lease is persisted as outcome_unknown and never reoffered by the sweep", () => {
    const { uc, agent, coord, tick } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation, seconds: 30 });
    tick(31);
    const v = uc.sweep("r1");
    expect(v.units.find((u) => u.id === "u1")!.state).toBe("outcome_unknown");
    expect(v.ready).toEqual(["u2"]);
    tick(3600);
    expect(uc.sweep("r1").units.find((u) => u.id === "u1")!.state).toBe("outcome_unknown");
    expect(uc.events(0, 100, "r1").filter((e) => e.kind === "outcome_unknown").length).toBe(1);
  });

  test("a lost coordinator freezes the run; the operator transfer resumes it", () => {
    const { uc, agent, tick } = runningRun();
    tick(601);
    expect(uc.sweep("r1").run.state).toBe("frozen");
    const c2 = agent("coordinator", "coord2");
    // Not the named coordinator: refused. The named coordinator's new incarnation cannot reclaim a frozen run either.
    expect(kind(() => uc.claimCoordinator(c2, "r1"))).toBe("forbidden");
    expect(kind(() => uc.claimCoordinator(agent("coordinator", "coord"), "r1"))).toBe("state");
    // A transfer target must be a live incarnation.
    expect(kind(() => uc.transferCoordinator(op, "r1", { agent: "coord2", incarnation: crypto.randomUUID() }))).toBe("invalid");
    const v = uc.transferCoordinator(op, "r1", { agent: "coord2", incarnation: c2.credential.incarnation });
    expect(v.run.state).toBe("running");
    expect(v.run.coordinatorEpoch).toBe(2);
    expect(v.run.coordinatorAgent).toBe("coord2");
    const w = agent("worker", "w");
    expect(kind(() => uc.assign(c2, "r1", "u1", 1, { agent: "w", incarnation: w.credential.incarnation }))).toBe("stale_epoch");
    expect(uc.assign(c2, "r1", "u1", 2, { agent: "w", incarnation: w.credential.incarnation }).units.find((u) => u.id === "u1")!.state).toBe("leased");
  });

  test("a failed write leaves no partial state", () => {
    const { uc, coord, store, agent } = runningRun();
    const w = agent("worker", "w");
    const before = JSON.stringify(store.units("r1"));
    const seqBefore = uc.events(0, 1000, "r1").length;
    expect(kind(() => uc.assign(coord, "r1", "u1", 7, { agent: "w", incarnation: w.credential.incarnation }))).toBe("stale_epoch");
    expect(JSON.stringify(store.units("r1"))).toBe(before);
    expect(uc.events(0, 1000, "r1").length).toBe(seqBefore);
  });

  test("a refused write also rolls back the expiry it settled first", () => {
    const { uc, coord, agent, store, tick } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation, seconds: 30 });
    tick(31);
    const before = JSON.stringify(store.units("r1"));
    const seqBefore = uc.events(0, 1000, "r1").length;
    // settle() marks u1 outcome_unknown inside the transaction, then the stale epoch is refused.
    expect(kind(() => uc.assign(coord, "r1", "u2", 9, { agent: "w1", incarnation: w1.credential.incarnation }))).toBe("stale_epoch");
    expect(JSON.stringify(store.units("r1"))).toBe(before);
    expect(uc.events(0, 1000, "r1").length).toBe(seqBefore);
    // The next successful write settles it for real.
    expect(uc.sweep("r1").units.find((u) => u.id === "u1")!.state).toBe("outcome_unknown");
  });

  test("rejecting a decomposition drops its units and allows a new proposal with new ids", () => {
    const s = setup();
    const coord = s.agent("coordinator", "coord");
    s.uc.createRun(op, { runId: "r1", task, coordinator: "coord", reviewer: "rev" });
    s.uc.claimCoordinator(coord, "r1", 600);
    const plan = [{ id: "u1", title: "a", ownedPaths: ["src/a"], dependsOn: [], verify: "t" }];
    s.uc.proposeDecomposition(coord, "r1", 1, plan);
    expect(kind(() => s.uc.proposeDecomposition(coord, "r1", 1, plan))).toBe("state");
    s.uc.move(op, "r1", "reject_decomposition", null, "split differently");
    expect(kind(() => s.uc.proposeDecomposition(coord, "r1", 1, plan))).toBe("invalid");
    const v = s.uc.proposeDecomposition(coord, "r1", 1, [{ ...plan[0]!, id: "u1b" }]);
    expect(v.units.map((u) => `${u.id}=${u.state}`)).toEqual(["u1=dropped", "u1b=offered"]);
  });

  test("spend over the limit is recorded and blocks coordinator assignment", () => {
    const { uc, coord, agent } = runningRun();
    const w1 = agent("worker", "w1");
    expect(kind(() => uc.recordSpend(w1, "r1", null, 5, ""))).toBe("forbidden");
    const v = uc.recordSpend(coord, "r1", 1, 1000.01, "smoke");
    expect(v.run.overBudget).toBe(true);
    expect(uc.events(0, 100, "r1").some((e) => e.kind === "over_budget")).toBe(true);
    expect(kind(() => uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation }))).toBe("budget");
  });

  test("assignment targets must be live incarnations", () => {
    const { uc, coord, agent } = runningRun();
    const old = agent("worker", "w1");
    agent("worker", "w1"); // fences the first incarnation
    expect(kind(() => uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: old.credential.incarnation }))).toBe("invalid");
    expect(kind(() => uc.assign(coord, "r1", "u1", 1, { agent: "nobody", incarnation: crypto.randomUUID() }))).toBe("invalid");
  });

  test("stopping a run ends live leases as outcome_unknown with events", () => {
    const { uc, coord, agent } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation });
    const v = uc.move(op, "r1", "stop", null, "owner stopped");
    expect(v.units.map((u) => `${u.id}=${u.state}`)).toEqual(["u1=outcome_unknown", "u2=offered"]);
    expect(uc.events(0, 100, "r1").filter((e) => e.kind === "outcome_unknown").map((e) => e.unitId)).toEqual(["u1"]);
  });

  test("the audit log records incarnation starts, per-unit drops on rejection, the carrying principal and merge commits", () => {
    const s = setup();
    const c = s.uc.startIncarnation(op, "coord");
    const coord = { kind: "agent", role: "coordinator", credential: { agent: "coord", incarnation: c.incarnation, token: c.token }, via: "host-token" } as const;
    expect(s.uc.events(0, 100, "-").map((e) => [e.kind, e.actor])).toEqual([["incarnation_started", "owner"]]);
    s.uc.createRun(op, { runId: "r1", task, coordinator: "coord", reviewer: "rev" });
    s.uc.claimCoordinator(coord, "r1", 600);
    s.uc.proposeDecomposition(coord, "r1", 1, [{ id: "u1", title: "a", ownedPaths: ["a"], dependsOn: [], verify: "t" }]);
    s.uc.move(op, "r1", "reject_decomposition", null);
    const ev = s.uc.events(0, 100, "r1");
    expect(ev.find((e) => e.kind === "coordinator_claimed")!.actor).toBe("coord via host-token");
    expect(ev.filter((e) => e.kind === "dropped").map((e) => e.unitId)).toEqual(["u1"]);
  });

  test("a gate answer bound to a state the run left is refused and changes nothing", () => {
    const s = setup();
    const coord = s.agent("coordinator", "coord");
    s.uc.createRun(op, { runId: "r1", task, coordinator: "coord" });
    s.uc.claimCoordinator(coord, "r1", 600);
    const shown = s.uc.inspect("r1").run.revision;
    expect(kind(() => s.uc.answerGate(op, "r1", "approve_decomposition", { state: "awaiting_decomposition_gate", revision: shown }))).toBe("state");
    s.uc.proposeDecomposition(coord, "r1", 1, [{ id: "u1", title: "a", ownedPaths: ["a"], dependsOn: [], verify: "t" }]);
    expect(kind(() => s.uc.answerGate(op, "r1", "stop", { state: "decomposing", revision: shown }))).toBe("state");
    expect(s.uc.inspect("r1").run.state).toBe("awaiting_decomposition_gate");
    const now = s.uc.inspect("r1").run.revision;
    expect(s.uc.answerGate(op, "r1", "approve_decomposition", { state: "awaiting_decomposition_gate", revision: now }).run.state).toBe("running");
  });

  test("an answer to a plan that was rejected and proposed again is refused, though the state matches", () => {
    const s = setup();
    const coord = s.agent("coordinator", "coord");
    s.uc.createRun(op, { runId: "r1", task, coordinator: "coord" });
    s.uc.claimCoordinator(coord, "r1", 600);
    s.uc.proposeDecomposition(coord, "r1", 1, [{ id: "u1", title: "a", ownedPaths: ["a"], dependsOn: [], verify: "t" }]);
    const pageA = s.uc.inspect("r1").run;
    const r0 = pageA.revision;
    s.uc.answerGate(op, "r1", "reject_decomposition", { state: "awaiting_decomposition_gate", revision: r0 });
    s.uc.proposeDecomposition(coord, "r1", 1, [{ id: "u2", title: "b", ownedPaths: ["b"], dependsOn: [], verify: "t" }]);
    const again = s.uc.inspect("r1").run;
    expect(again.state).toBe(pageA.state);
    expect(again.revision).toBeGreaterThan(r0);
    expect(kind(() => s.uc.answerGate(op, "r1", "approve_decomposition", { state: pageA.state, revision: r0 }))).toBe("state");
    expect(s.uc.inspect("r1").run.state).toBe("awaiting_decomposition_gate");
    // Only gate moves, only the operator, a whole revision.
    expect(kind(() => s.uc.answerGate(op, "r1", "start_integration", { state: again.state, revision: again.revision }))).toBe("invalid");
    expect(() => s.uc.answerGate(coord, "r1", "approve_decomposition", { state: again.state, revision: again.revision })).toThrow("only the operator answers gates");
    // A page that names the right revision but another state is refused too.
    expect(kind(() => s.uc.answerGate(op, "r1", "approve_decomposition", { state: "running", revision: again.revision }))).toBe("state");
    expect(kind(() => s.uc.move(op, "nope", "stop", null))).toBe("not_found");
    expect(kind(() => s.uc.answerGate(op, "r1", "approve_decomposition", { state: again.state, revision: 0 }))).toBe("invalid");
    expect(kind(() => s.uc.inspect("nope"))).toBe("not_found");
  });

  test("the run view returns the latest events and the list puts new runs first", () => {
    const s = setup();
    s.uc.createRun(op, { runId: "zz-old", task, coordinator: "coord" });
    s.tick(5);
    s.uc.createRun(op, { runId: "aa-new", task, coordinator: "coord" });
    for (let i = 0; i < 1100; i++) s.uc.recordSpend(op, "aa-new", null, 0, `n${i}`);
    const recent = s.uc.recentEvents("aa-new", 50);
    expect(recent.length).toBe(50);
    expect(recent.at(-1)!.detail).toContain("n1099");
    expect(recent[0]!.seq).toBeLessThan(recent.at(-1)!.seq);
    expect(s.uc.list(1).map((r) => r.id)).toEqual(["aa-new"]);
    expect(s.uc.count()).toBe(2);
  });

  test("the sweep reaches every open run, not only the first page", () => {
    const s = setup();
    const coord = s.agent("coordinator", "coord");
    for (let i = 0; i < 3; i++) s.uc.createRun(op, { runId: `r${i}`, task, coordinator: "coord" });
    s.uc.claimCoordinator(coord, "r2", 30);
    s.uc.move(op, "r0", "stop", null);
    s.tick(31);
    expect(s.store.openRunIds()).toEqual(["r1", "r2"]);
    expect(s.uc.sweepOpen()).toEqual({ swept: 2, failed: [] });
    expect(s.uc.inspect("r2").run.state).toBe("frozen");
  });

  test("an incarnation fenced between calls cannot write", () => {
    const { uc, coord, agent } = runningRun();
    const w1 = agent("worker", "w1");
    uc.assign(coord, "r1", "u1", 1, { agent: "w1", incarnation: w1.credential.incarnation });
    agent("worker", "w1");
    expect(kind(() => uc.start(w1, "r1", "u1", 1))).toBe("forbidden");
  });

  test("state survives reopening the database file", () => {
    const path = `/tmp/swarm-${crypto.randomUUID()}.sqlite`;
    const clock = () => new Date("2026-12-01T08:00:00Z");
    const a = swarmUseCases(new SwarmStore(new Database(path), clock), clock);
    a.createRun(op, { runId: "r1", task, coordinator: "coord", reviewer: "rev" });
    const b = swarmUseCases(new SwarmStore(new Database(path), clock), clock);
    expect(b.inspect("r1").run.state).toBe("decomposing");
    expect(b.list().map((r) => r.id)).toEqual(["r1"]);
  });
});
