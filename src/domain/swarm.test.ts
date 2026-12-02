import { describe, expect, test } from "bun:test";
import {
  type Actor,
  type SwarmRun,
  type Task,
  type WorkUnit,
  assignUnit,
  claimCoordinator,
  dropUnit,
  expireLeases,
  freezeIfCoordinatorLost,
  markIntegrated,
  moveRun,
  newRun,
  pathsOutsideOwnership,
  readyUnits,
  recordSpend,
  renewCoordinator,
  renewLease,
  startUnit,
  submitUnit,
  SwarmError,
  endLeasesOnClose,
  setReviewer,
  transferCoordinator,
  validateLimits,
  validateUnitPlan,
  verifyUnit,
  adoptRun,
  checkRunSnapshot,
  laterMove,
  recordLateResult,
} from "./swarm";

const T0 = new Date("2026-12-01T08:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
const task: Task = { id: "t1", title: "fixture", acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: SHA, labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 2 } };
const operator: Actor = { role: "operator", name: "owner", incarnation: "op" };
const coord: Actor = { role: "coordinator", name: "coord", incarnation: "c1" };
const w1: Actor = { role: "worker", name: "w1", incarnation: "w1-a" };
const w1b: Actor = { role: "worker", name: "w1", incarnation: "w1-b" };
const w2: Actor = { role: "worker", name: "w2", incarnation: "w2-a" };
const E = 1; // coordinator epoch after the first claim

const kind = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SwarmError) return e.kind;
    throw e;
  }
  return "ok";
};

function running(): { run: SwarmRun; units: WorkUnit[] } {
  let run = newRun("r1", task, T0, "coord", "rev");
  run = claimCoordinator(run, coord, T0, 600);
  run = moveRun(run, coord, E, "propose_decomposition", T0);
  run = moveRun(run, operator, null, "approve_decomposition", T0);
  const units = validateUnitPlan("r1", [
    { id: "u1", title: "a", ownedPaths: ["src/a"], dependsOn: [], verify: "bun test src/a" },
    { id: "u2", title: "b", ownedPaths: ["src/b.ts"], dependsOn: ["u1"], verify: "bun test src/b.ts" },
  ]);
  return { run, units };
}

// Assigns u1 to w1, starts it and submits commit SHA2.
function submitted(seconds = 60) {
  const { run, units } = running();
  const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds }, T0);
  const s = submitUnit(a.run, startUnit(a.run, a.unit, w1, a.unit.epoch, at(1)), w1, a.unit.epoch, "w1/u1", SHA2, at(2));
  return { run: a.run, unit: s, units: [s, units[1]!] };
}

describe("epoch fencing", () => {
  test("a write with an older epoch is refused after reassignment", () => {
    const { run, units } = running();
    let r = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 60 }, T0);
    const firstEpoch = r.unit.lease!.epoch;
    const u = expireLeases([startUnit(r.run, r.unit, w1, firstEpoch, at(1))], at(61))[0]!;
    expect(u.state).toBe("outcome_unknown");
    r = assignUnit(r.run, [u, units[1]!], "u1", coord, E, { agent: "w2", incarnation: "w2-a", seconds: 60 }, at(62));
    expect(r.unit.lease!.epoch).toBeGreaterThan(firstEpoch);
    expect(r.unit.lease!.holder).toBe("w2");
    // The first holder comes back and tries to write under its old epoch.
    expect(kind(() => submitUnit(r.run, r.unit, w1, firstEpoch, "w1/u1", SHA2, at(63)))).toBe("stale_epoch");
    expect(kind(() => renewLease(r.run, r.unit, w1, firstEpoch, at(63)))).toBe("stale_epoch");
  });

  test("a newer incarnation of the same agent name does not inherit the lease", () => {
    const { run, units } = running();
    const r = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a" }, T0);
    expect(kind(() => startUnit(r.run, r.unit, w1b, r.unit.lease!.epoch, at(1)))).toBe("forbidden");
    expect(kind(() => startUnit(r.run, r.unit, w2, r.unit.lease!.epoch, at(1)))).toBe("forbidden");
  });

  test("a holder whose lease ran out cannot write even with the current epoch", () => {
    const { run, units } = running();
    const r = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const u = startUnit(r.run, r.unit, w1, r.unit.lease!.epoch, at(1));
    expect(kind(() => submitUnit(r.run, u, w1, u.lease!.epoch, "w1/u1", SHA2, at(10)))).toBe("lease_expired");
    expect(kind(() => renewLease(r.run, u, w1, u.lease!.epoch, at(11)))).toBe("lease_expired");
  });

  test("renewal keeps the epoch, extends expiry and refuses out-of-range seconds", () => {
    const { run, units } = running();
    const r = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const u = renewLease(r.run, r.unit, w1, r.unit.lease!.epoch, at(5), 30);
    expect(u.lease!.epoch).toBe(r.unit.lease!.epoch);
    expect(u.lease!.expiresAt).toBe(at(35).toISOString());
    expect(kind(() => renewLease(r.run, r.unit, w1, r.unit.epoch, at(5), 901))).toBe("invalid");
    expect(kind(() => renewLease(r.run, r.unit, w1, r.unit.epoch, at(5), 0))).toBe("invalid");
    expect(kind(() => assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "x", seconds: 1e9 }, T0))).toBe("invalid");
  });

  test("submission ends the lease", () => {
    const { unit } = submitted();
    expect(unit.lease).toBeNull();
    expect(unit.commit).toBe(SHA2);
  });

  test("submission checks branch and commit", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a" }, T0);
    const r = startUnit(a.run, a.unit, w1, a.unit.epoch, at(1));
    for (const b of ["a..b", "-x", "/x", "has space", ""]) expect(kind(() => submitUnit(a.run, r, w1, a.unit.epoch, b, SHA2, at(2)))).toBe("invalid");
    expect(kind(() => submitUnit(a.run, r, w1, a.unit.epoch, "ok/branch", "abc", at(2)))).toBe("invalid");
  });
});

describe("lease expiry never requeues", () => {
  test("an expired leased or running unit becomes outcome_unknown, not offered", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const runningUnit = startUnit(a.run, a.unit, w1, a.unit.epoch, at(1));
    const out = expireLeases([a.unit, runningUnit], at(10));
    expect(out.map((u) => u.state)).toEqual(["outcome_unknown", "outcome_unknown"]);
    expect(out.every((u) => u.lease === null)).toBe(true);
    expect(readyUnits(out)).toEqual([]);
  });

  test("a live lease is left alone and submitted units are not touched", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const s = submitUnit(a.run, startUnit(a.run, a.unit, w1, a.unit.epoch, at(1)), w1, a.unit.epoch, "w1/u1", SHA2, at(2));
    expect(expireLeases([a.unit, s], at(9)).map((u) => u.state)).toEqual(["leased", "submitted"]);
    expect(expireLeases([s], at(9999))[0]!.state).toBe("submitted");
  });

  test("a worker cannot claim an outcome_unknown unit by itself", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const [u] = expireLeases([a.unit], at(10));
    expect(kind(() => assignUnit(a.run, [u!, units[1]!], "u1", w2, E, { agent: "w2", incarnation: "w2-a" }, at(11)))).toBe("forbidden");
  });

  test("dropping a unit that is still leased is refused", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    expect(kind(() => dropUnit(a.run, a.unit, coord, E, at(1)))).toBe("state");
    expect(dropUnit(a.run, expireLeases([a.unit], at(10))[0]!, coord, E, at(11)).state).toBe("dropped");
  });

  test("only offered or outcome_unknown units can be assigned", () => {
    const { run, units } = running();
    for (const state of ["leased", "running", "submitted", "verified", "integrated", "dropped"] as const) {
      expect(kind(() => assignUnit(run, [{ ...units[0]!, state }, units[1]!], "u1", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("state");
    }
  });

  test("a unit waits for its dependencies", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit(run, units, "u2", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("state");
    expect(assignUnit(run, [{ ...units[0]!, state: "verified" }, units[1]!], "u2", coord, E, { agent: "w1", incarnation: "x" }, T0).unit.state).toBe("leased");
  });
});

describe("coordinator lease and failover", () => {
  test("a lost coordinator freezes the run and only the operator can transfer it", () => {
    const { run, units } = running();
    const frozen = freezeIfCoordinatorLost(run, at(600));
    expect(frozen.state).toBe("frozen");
    expect(frozen.coordinator).toBeNull();
    expect(kind(() => assignUnit(frozen, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a" }, at(601)))).toBe("forbidden");
    expect(kind(() => assignUnit(frozen, units, "u1", operator, null, { agent: "w1", incarnation: "w1-a" }, at(601)))).toBe("state");
    expect(kind(() => claimCoordinator(frozen, { ...coord, incarnation: "c2" }, at(601)))).toBe("state");
    expect(kind(() => transferCoordinator(frozen, coord, { agent: "c2", incarnation: "c2" }, at(601)))).toBe("forbidden");
    const moved = transferCoordinator(frozen, operator, { agent: "coord2", incarnation: "c2" }, at(602));
    expect(moved.state).toBe("running");
    expect(moved.coordinatorEpoch).toBe(2);
    expect(kind(() => renewCoordinator(moved, coord, 1, at(603)))).toBe("stale_epoch");
    // The old coordinator cannot act after the transfer, even with a matching epoch number.
    expect(kind(() => moveRun(moved, coord, 2, "start_integration", at(603), units))).toBe("forbidden");
  });

  test("a transfer resumes the state the run froze in, so no gate is skipped", () => {
    let run = newRun("r1", task, T0, "coord", "rev");
    run = claimCoordinator(run, coord, T0, 60);
    run = moveRun(run, coord, E, "propose_decomposition", T0);
    const frozen = freezeIfCoordinatorLost(run, at(60));
    expect(frozen.frozenFrom).toBe("awaiting_decomposition_gate");
    const moved = transferCoordinator(frozen, operator, { agent: "c2", incarnation: "c2" }, at(61));
    expect(moved.state).toBe("awaiting_decomposition_gate");
    expect(moved.frozenFrom).toBeNull();
    const reviewing = freezeIfCoordinatorLost({ ...run, state: "reviewing" }, at(60));
    expect(transferCoordinator(reviewing, operator, { agent: "c2", incarnation: "c2" }, at(61)).state).toBe("reviewing");
  });

  test("a live coordinator lease does not freeze", () => {
    const { run } = running();
    expect(freezeIfCoordinatorLost(run, at(599)).state).toBe("running");
  });

  test("an expired coordinator cannot assign before the sweep runs", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a" }, at(600)))).toBe("lease_expired");
  });

  test("coordinator writes carry its epoch", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit(run, units, "u1", coord, 0, { agent: "w1", incarnation: "x" }, T0))).toBe("stale_epoch");
    expect(kind(() => assignUnit(run, units, "u1", coord, null, { agent: "w1", incarnation: "x" }, T0))).toBe("stale_epoch");
    expect(kind(() => moveRun(run, coord, 2, "start_integration", T0, units))).toBe("stale_epoch");
  });

  test("only a coordinator agent can claim, and renewal checks holder, expiry and seconds", () => {
    const fresh = newRun("r1", task, T0, "coord", "rev");
    expect(kind(() => claimCoordinator(fresh, w1, T0))).toBe("forbidden");
    expect(kind(() => claimCoordinator(fresh, coord, T0, 1e9))).toBe("invalid");
    const run = claimCoordinator(fresh, coord, T0, 60);
    expect(kind(() => renewCoordinator(run, { ...coord, incarnation: "c9" }, 1, at(1)))).toBe("forbidden");
    expect(kind(() => renewCoordinator(run, coord, 1, at(60)))).toBe("lease_expired");
    expect(kind(() => renewCoordinator(run, coord, 1, at(1), 1e9))).toBe("invalid");
    expect(renewCoordinator(run, coord, 1, at(1), 120).coordinator!.expiresAt).toBe(at(121).toISOString());
    expect(kind(() => transferCoordinator(run, operator, { agent: "c2", incarnation: "c2" }, at(1), 1e9))).toBe("invalid");
  });
});

describe("closed runs", () => {
  test("nothing is written once a run is stopped", () => {
    const s = submitted(600);
    const a = assignUnit(s.run, [{ ...s.unit, state: "verified" }, s.units[1]!], "u2", coord, E, { agent: "w2", incarnation: "w2-a", seconds: 600 }, at(3));
    const stopped = moveRun(a.run, operator, null, "stop", at(4));
    expect(stopped.coordinator).toBeNull();
    expect(kind(() => startUnit(stopped, a.unit, w2, a.unit.epoch, at(5)))).toBe("state");
    expect(kind(() => renewLease(stopped, a.unit, w2, a.unit.epoch, at(5)))).toBe("state");
    expect(kind(() => verifyUnit(stopped, s.unit, coord, E, SHA2, true, at(5)))).toBe("state");
    expect(kind(() => verifyUnit(stopped, s.unit, operator, null, SHA2, true, at(5)))).toBe("state");
    expect(kind(() => dropUnit(stopped, s.unit, operator, null, at(5)))).toBe("state");
    expect(kind(() => renewCoordinator(stopped, coord, E, at(5)))).toBe("state");
    expect(kind(() => transferCoordinator(stopped, operator, { agent: "c2", incarnation: "c2" }, at(5)))).toBe("state");
  });

  test("a frozen run still accepts worker writes", () => {
    const { run, units } = running();
    const a = assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a", seconds: 900 }, T0);
    const frozen = freezeIfCoordinatorLost(a.run, at(600));
    expect(frozen.state).toBe("frozen");
    const r = startUnit(frozen, a.unit, w1, a.unit.epoch, at(601));
    expect(submitUnit(frozen, r, w1, a.unit.epoch, "w1/u1", SHA2, at(602)).state).toBe("submitted");
  });
});

describe("runs do not mix", () => {
  test("a coordinator cannot touch units of another run", () => {
    const { run, units } = running();
    const other = units.map((u) => ({ ...u, runId: "r2" }));
    expect(kind(() => assignUnit(run, other, "u1", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("invalid");
    const s = { ...submitted().unit, runId: "r2" };
    expect(kind(() => verifyUnit(run, s, coord, E, SHA2, true, at(3)))).toBe("invalid");
    expect(kind(() => dropUnit(run, { ...units[0]!, runId: "r2" }, coord, E, T0))).toBe("invalid");
    expect(kind(() => moveRun(run, coord, E, "start_integration", T0, other.map((u) => ({ ...u, state: "verified" as const }))))).toBe("invalid");
  });
});

describe("gates and roles", () => {
  test("gates move only by the operator", () => {
    let run = newRun("r1", task, T0, "coord", "rev");
    run = claimCoordinator(run, coord, T0, 600);
    run = moveRun(run, coord, E, "propose_decomposition", T0);
    expect(kind(() => moveRun(run, coord, E, "approve_decomposition", T0))).toBe("forbidden");
    expect(kind(() => moveRun(run, w1, null, "approve_decomposition", T0))).toBe("forbidden");
    run = moveRun(run, operator, null, "approve_decomposition", T0);
    expect(run.state).toBe("running");
  });

  test("integration waits for every unit and refuses a missing or empty unit list", () => {
    const { run, units } = running();
    expect(kind(() => moveRun(run, coord, E, "start_integration", T0, units))).toBe("state");
    expect(kind(() => moveRun(run, coord, E, "start_integration", T0))).toBe("invalid");
    expect(kind(() => moveRun(run, coord, E, "start_integration", T0, []))).toBe("invalid");
    expect(kind(() => moveRun(run, coord, E, "start_integration", T0, units.map((u) => ({ ...u, state: "dropped" as const }))))).toBe("state");
    const done = units.map((u) => ({ ...u, state: "verified" as const }));
    expect(moveRun(run, coord, E, "start_integration", T0, done).state).toBe("integrating");
  });

  test("review waits for every unit to be integrated", () => {
    const { run, units } = running();
    const integrating = { ...run, state: "integrating" as const };
    expect(kind(() => moveRun(integrating, coord, E, "request_review", T0, units.map((u) => ({ ...u, state: "verified" as const }))))).toBe("state");
    expect(moveRun(integrating, coord, E, "request_review", T0, units.map((u) => ({ ...u, state: "integrated" as const }))).state).toBe("reviewing");
  });

  test("a reviewer who worked on the run cannot review it, and only the operator approves", () => {
    let { run } = running();
    run = { ...run, state: "reviewing", agents: [...run.agents, "w1"] };
    expect(kind(() => moveRun(run, { role: "reviewer", name: "w1", incarnation: "r" }, null, "review_passed", T0))).toBe("forbidden");
    // Someone who never worked on the run is still not the named reviewer.
    expect(kind(() => moveRun(run, { role: "reviewer", name: "outsider", incarnation: "o" }, null, "review_passed", T0))).toBe("forbidden");
    // The named reviewer is refused too once it has held a lease in the run.
    expect(kind(() => moveRun({ ...run, agents: [...run.agents, "rev"] }, { role: "reviewer", name: "rev", incarnation: "r" }, null, "review_passed", T0))).toBe("forbidden");
    expect(kind(() => moveRun({ ...run, reviewer: null }, { role: "reviewer", name: "rev", incarnation: "r" }, null, "review_passed", T0))).toBe("forbidden");
    run = moveRun(run, { role: "reviewer", name: "rev", incarnation: "r" }, null, "review_passed", T0);
    expect(run.state).toBe("awaiting_approval");
    expect(kind(() => moveRun(run, coord, E, "approve", T0))).toBe("forbidden");
    const approved = moveRun(run, operator, null, "approve", T0);
    expect(approved.state).toBe("approved");
    expect(approved.coordinator).toBeNull();
  });

  test("submission is a claim: only coordinator verification of that commit moves it on", () => {
    const { run, unit } = submitted();
    expect(unit.state).toBe("submitted");
    expect(kind(() => markIntegrated({ ...run, state: "integrating" }, unit, coord, E, SHA3, at(3)))).toBe("state");
    expect(kind(() => verifyUnit(run, unit, w1, E, SHA2, true, at(3)))).toBe("forbidden");
    expect(kind(() => verifyUnit(run, unit, coord, E, SHA3, true, at(3)))).toBe("stale_epoch");
    const v = verifyUnit(run, unit, coord, E, SHA2, true, at(3));
    expect(v.state).toBe("verified");
    expect(v.verifiedCommit).toBe(SHA2);
    expect(kind(() => markIntegrated(run, v, coord, E, SHA3, at(4)))).toBe("state");
    expect(markIntegrated({ ...run, state: "integrating" }, v, coord, E, SHA3, at(4)).state).toBe("integrated");
  });

  test("only a submitted unit can be verified", () => {
    const { run, units } = running();
    for (const state of ["offered", "leased", "running", "verified", "outcome_unknown"] as const) {
      expect(kind(() => verifyUnit(run, { ...units[0]!, state, commit: SHA2 }, coord, E, SHA2, true, T0))).toBe("state");
    }
  });

  test("failed verification offers a fix round until the limit, then needs the operator", () => {
    const { run, units } = running();
    const sub = (u: WorkUnit): WorkUnit => ({ ...u, state: "submitted", commit: SHA2 });
    let u = verifyUnit(run, sub(units[0]!), coord, E, SHA2, false, at(1));
    expect(u.state).toBe("offered");
    expect(u.fixRounds).toBe(1);
    u = verifyUnit(run, sub(u), coord, E, SHA2, false, at(2));
    expect(kind(() => verifyUnit(run, sub(u), coord, E, SHA2, false, at(3)))).toBe("budget");
    expect(verifyUnit(run, sub(u), operator, null, SHA2, false, at(3)).fixRounds).toBe(3);
  });
});

describe("budget", () => {
  test("the coordinator cannot add a sixth agent; the operator can", () => {
    const { run, units } = running();
    const full = { ...run, agents: ["coord", "a", "b", "c", "d"] };
    expect(kind(() => assignUnit(full, units, "u1", coord, E, { agent: "e", incarnation: "e" }, T0))).toBe("budget");
    expect(assignUnit(full, units, "u1", coord, E, { agent: "a", incarnation: "a2" }, T0).unit.state).toBe("leased");
    expect(assignUnit(full, units, "u1", operator, null, { agent: "e", incarnation: "e" }, T0).unit.state).toBe("leased");
  });

  test("spend and wall time stop coordinator assignment", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit({ ...run, spentUsd: 1000 }, units, "u1", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("budget");
    const old = { ...run, startedAt: new Date(T0.getTime() - 48 * 3600_000).toISOString(), coordinator: { ...run.coordinator!, expiresAt: at(10_000).toISOString() } };
    expect(kind(() => assignUnit(old, units, "u1", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("budget");
  });

  test("spend past the limit is recorded and flags the run; workers cannot record spend", () => {
    const { run, units } = running();
    expect(kind(() => recordSpend(run, w1, null, 10, T0))).toBe("forbidden");
    expect(kind(() => recordSpend(run, coord, E, -1, T0))).toBe("invalid");
    expect(kind(() => recordSpend(run, coord, E, Number.NaN, T0))).toBe("invalid");
    const a = recordSpend(run, coord, E, 999.5, T0);
    expect(a.overBudget).toBe(false);
    const b = recordSpend(a, coord, E, 1, T0);
    expect(b.spentUsd).toBe(1000.5);
    expect(b.overBudget).toBe(true);
    expect(kind(() => assignUnit(b, units, "u1", coord, E, { agent: "w1", incarnation: "x" }, T0))).toBe("budget");
    expect(assignUnit(b, units, "u1", operator, null, { agent: "w1", incarnation: "x" }, T0).unit.state).toBe("leased");
  });

  test("limits above the owner ceiling are refused", () => {
    expect(validateLimits(undefined)).toEqual({ maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 3 });
    expect(kind(() => validateLimits({ maxSpendUsd: 1001 }))).toBe("budget");
    expect(kind(() => validateLimits({ maxAgents: 6 }))).toBe("budget");
    expect(kind(() => validateLimits({ maxAgents: 0 }))).toBe("invalid");
  });
});

describe("decomposition plan", () => {
  const base = { title: "x", dependsOn: [] as string[], verify: "bun test" };
  test("overlapping owned paths are refused", () => {
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["src"] }, { ...base, id: "b", ownedPaths: ["src/x.ts"] }]))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["src/x.ts"] }, { ...base, id: "b", ownedPaths: ["src/"] }]))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["src/x"] }, { ...base, id: "b", ownedPaths: ["src/xy"] }]))).toBe("ok");
  });
  test("absolute and parent paths are refused", () => {
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["/etc"] }]))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["src/../x"] }]))).toBe("invalid");
  });
  test("cycles, unknown dependencies and duplicates are refused", () => {
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["a"], dependsOn: ["b"] }, { ...base, id: "b", ownedPaths: ["b"], dependsOn: ["a"] }]))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["a"], dependsOn: ["z"] }]))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r", [{ ...base, id: "a", ownedPaths: ["a"] }, { ...base, id: "a", ownedPaths: ["b"] }]))).toBe("invalid");
  });
  test("ready units wait for dependencies", () => {
    const { units } = running();
    expect(readyUnits(units).map((u) => u.id)).toEqual(["u1"]);
    expect(readyUnits([{ ...units[0]!, state: "verified" }, units[1]!]).map((u) => u.id)).toEqual(["u2"]);
  });
  test("changes outside owned paths are reported", () => {
    expect(pathsOutsideOwnership({ ownedPaths: ["src/a"] }, ["src/a/x.ts", "src/ab.ts", "README.md"])).toEqual(["src/ab.ts", "README.md"]);
  });
  test("only the named coordinator may claim a new run", () => {
    const fresh = newRun("r1", task, T0, "coord", "rev");
    expect(kind(() => claimCoordinator(fresh, { ...coord, name: "w1" }, T0))).toBe("forbidden");
    expect(kind(() => claimCoordinator(fresh, { ...w1, name: "coord" }, T0))).toBe("forbidden");
    expect(claimCoordinator(fresh, coord, T0).coordinatorEpoch).toBe(1);
    expect(kind(() => newRun("r1", task, T0, "coord", "coord"))).toBe("invalid");
  });
  test("only the operator names the reviewer, and never someone who worked on the run", () => {
    const { run } = running();
    const worked = { ...run, agents: [...run.agents, "w1"] };
    expect(kind(() => setReviewer(worked, coord, "r2"))).toBe("forbidden");
    expect(kind(() => setReviewer(worked, operator, "w1"))).toBe("forbidden");
    expect(kind(() => setReviewer(worked, operator, "coord"))).toBe("forbidden");
    expect(setReviewer(worked, operator, "r2").reviewer).toBe("r2");
  });
  test("closing a run ends live leases as outcome_unknown and leaves other units alone", () => {
    const { run, unit, units } = submitted();
    const leased = { ...units[1]!, state: "leased" as const, lease: { holder: "w2", incarnation: "w2-a", epoch: 1, expiresAt: at(60).toISOString() } };
    const running2 = { ...leased, id: "u3", state: "running" as const };
    const all = [unit, leased, running2];
    expect(endLeasesOnClose(run, all)).toBe(all);
    const out = endLeasesOnClose({ ...run, state: "stopped" }, all);
    expect(out.map((u) => u.state)).toEqual(["submitted", "outcome_unknown", "outcome_unknown"]);
    expect(out[1]!.lease).toBeNull();
    expect(out[0]).toBe(unit);
  });
  test("integration stores the merge commit", () => {
    const { run, unit } = submitted();
    const v = verifyUnit(run, unit, coord, E, SHA2, true, at(3));
    expect(kind(() => markIntegrated({ ...run, state: "integrating" }, v, coord, E, "abc", at(4)))).toBe("invalid");
    expect(markIntegrated({ ...run, state: "integrating" }, v, coord, E, SHA3, at(4)).mergeCommit).toBe(SHA3);
  });
  test("the coordinator cannot give work to the named reviewer", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit(run, units, "u1", coord, E, { agent: "rev", incarnation: "rev-a" }, T0))).toBe("forbidden");
    expect(assignUnit(run, units, "u1", coord, E, { agent: "w1", incarnation: "w1-a" }, T0).unit.lease?.holder).toBe("w1");
  });
  test("the operator cannot make the named reviewer the coordinator", () => {
    const { run } = running();
    expect(kind(() => transferCoordinator(run, operator, { agent: "rev", incarnation: "rev-a" }, T0))).toBe("forbidden");
    expect(transferCoordinator(run, operator, { agent: "c2", incarnation: "c2-a" }, T0).coordinatorAgent).toBe("c2");
  });
  test("no run may take the id reserved for events outside runs", () => {
    expect(kind(() => newRun("-", task, T0, "coord"))).toBe("invalid");
    expect(newRun("r-1", task, T0, "coord").id).toBe("r-1");
  });
  test("run creation checks repository URL and base commit", () => {
    expect(kind(() => newRun("r", { ...task, repository: "git@github.com:x/y" }, T0, "coord"))).toBe("invalid");
    expect(kind(() => newRun("r", { ...task, baseCommit: "abc" }, T0, "coord"))).toBe("invalid");
  });
});

const MARK = { issuedAt: T0.toISOString(), sig: "s" };
describe("taking over a run on another host", () => {
  const unit = (id: string, state: WorkUnit["state"], runId = "r1"): WorkUnit => ({ id, runId, title: id, ownedPaths: [id], dependsOn: [], verify: "true", state, epoch: state === "offered" ? 0 : 1, lease: state === "leased" || state === "running" ? { holder: "w1", incarnation: "i1", epoch: 1, expiresAt: T0.toISOString() } : null, fixRounds: 0, branch: null, commit: null, verifiedCommit: null, mergeCommit: null } as WorkUnit);
  test("the run arrives frozen without a coordinator, and leased or running units end unknown", () => {
    const run = { ...newRun("r1", task, T0, "coord"), state: "running" as const, coordinatorEpoch: 3, coordinator: { holder: "coord", incarnation: "i1", epoch: 3, expiresAt: T0.toISOString() } };
    const { run: r, units, ended } = adoptRun(run, [unit("a", "offered"), unit("b", "leased"), unit("c", "running"), { ...unit("d", "submitted"), branch: "w1/d", commit: "c".repeat(40) }], "ws4", MARK);
    expect(r).toMatchObject({ state: "frozen", frozenFrom: "running", coordinator: null, coordinatorEpoch: 3, movedFrom: "ws4" });
    expect(units.map((u) => [u.id, u.state, u.lease, u.epoch])).toEqual([["a", "offered", null, 0], ["b", "outcome_unknown", null, 1], ["c", "outcome_unknown", null, 1], ["d", "submitted", null, 1]]);
    expect(ended.map((u) => u.id)).toEqual(["b", "c"]);
    // A run already frozen keeps the state it froze from.
    expect(adoptRun({ ...run, state: "frozen", frozenFrom: "integrating" }, [], "ws4", MARK).run.frozenFrom).toBe("integrating");
  });
  test("closed, already moved, or mixed snapshots are refused", () => {
    const run = { ...newRun("r1", task, T0, "coord"), state: "running" as const };
    expect(kind(() => adoptRun({ ...run, state: "stopped" }, [], "ws4", MARK))).toBe("state");
    expect(kind(() => adoptRun({ ...run, movedTo: "ws9" }, [], "ws4", MARK))).toBe("state");
    expect(kind(() => adoptRun(run, [unit("a", "offered", "r2")], "ws4", MARK))).toBe("invalid");
  });
  test("a snapshot from another host is checked before it is taken over", () => {
    const run = { ...newRun("r1", task, T0, "coord"), state: "running" as const };
    const ok = [unit("a", "offered"), unit("b", "running")];
    expect(() => checkRunSnapshot(run, ok)).not.toThrow();
    const bad: [string, SwarmRun, WorkUnit[]][] = [
      ["spent under the flag", { ...run, spentUsd: 0, overBudget: true }, ok],
      ["negative spend", { ...run, spentUsd: -1 }, ok],
      ["unknown state", { ...run, state: "nope" as never }, ok],
      ["frozen from frozen", { ...run, frozenFrom: "frozen" }, ok],
      ["coordinator epoch mismatch", { ...run, coordinatorEpoch: 2, coordinator: { holder: "coord", incarnation: "i", epoch: 1, expiresAt: T0.toISOString() } }, ok],
      ["missing coordinator name", { ...run, coordinatorAgent: undefined as never }, ok],
      ["limits over the ceiling", { ...run, task: { ...run.task, limits: { ...run.task.limits, maxSpendUsd: 1e9 } } }, ok],
      ["duplicate unit", run, [unit("a", "offered"), unit("a", "offered")]],
      ["running without lease", run, [{ ...unit("b", "running"), lease: null }]],
      ["lease on offered", run, [{ ...unit("a", "offered"), lease: { holder: "w1", incarnation: "i", epoch: 1, expiresAt: T0.toISOString() } }]],
      ["lease epoch differs", run, [{ ...unit("b", "running"), epoch: 4 }]],
      ["unknown dependency", run, [{ ...unit("a", "offered"), dependsOn: ["zz"] }]],
      ["path escape", run, [{ ...unit("a", "offered"), ownedPaths: ["../x"] }]],
      ["bad commit", run, [{ ...unit("a", "submitted"), commit: "x" }]],
      ["frozen without frozenFrom", { ...run, state: "frozen" }, ok],
      ["frozenFrom while running", { ...run, frozenFrom: "running" }, ok],
      ["submitted without commit", run, [unit("a", "submitted")]],
      ["verified with another verified commit", run, [{ ...unit("a", "verified"), branch: "w/a", commit: "c".repeat(40), verifiedCommit: "d".repeat(40) }]],
      ["integrated without merge commit", run, [{ ...unit("a", "integrated"), branch: "w/a", commit: "c".repeat(40), verifiedCommit: "c".repeat(40) }]],
    ];
    for (const [why, r, us] of bad) expect([why, kind(() => checkRunSnapshot(r, us))]).toEqual([why, why === "limits over the ceiling" ? "budget" : "invalid"]);
    expect(kind(() => adoptRun({ ...run, spentUsd: -1 }, ok, "ws4", MARK))).toBe("invalid");
  });
  test("a late result moves an outcome_unknown unit to submitted; nothing else takes one", () => {
    const run = { ...newRun("r1", task, T0, "coord"), state: "running" as const };
    const opActor = { role: "operator" as const, name: "op", incarnation: "-" };
    const u = { ...unit("a", "outcome_unknown"), epoch: 2 };
    expect(recordLateResult(run, u, opActor, null, "w1/a", "c".repeat(40), T0)).toMatchObject({ state: "submitted", branch: "w1/a", commit: "c".repeat(40), epoch: 2, lease: null });
    expect(kind(() => recordLateResult({ ...run, coordinatorEpoch: 1, coordinator: { holder: "coord", incarnation: "c1", epoch: 1, expiresAt: at(600).toISOString() } }, u, { role: "coordinator", name: "coord", incarnation: "c1" }, 1, "w1/a", "c".repeat(40), T0))).toBe("forbidden");
    expect(kind(() => recordLateResult(run, unit("b", "running"), opActor, null, "w1/a", "c".repeat(40), T0))).toBe("state");
    expect(kind(() => recordLateResult(run, u, { role: "worker", name: "w1", incarnation: "i1" }, null, "w1/a", "c".repeat(40), T0))).toBe("forbidden");
    expect(kind(() => recordLateResult(run, u, opActor, null, "-x", "c".repeat(40), T0))).toBe("invalid");
  });
  test("a later move wins over an earlier one", () => {
    expect(laterMove({ issuedAt: "2026-12-01T10:00:01.000Z", sig: "a" }, { issuedAt: "2026-12-01T10:00:00.000Z", sig: "z" })).toBe(true);
    expect(laterMove({ issuedAt: "2026-12-01T10:00:00.000Z", sig: "a" }, { issuedAt: "2026-12-01T10:00:00.000Z", sig: "a" })).toBe(false);
    expect(laterMove({ issuedAt: "2026-12-01T10:00:00.000Z", sig: "a" }, undefined)).toBe(true);
  });
  test("task and plan sizes are bounded so a run fits a signed log entry", () => {
    expect(kind(() => newRun("r1", { ...task, acceptance: Array(21).fill("x") }, T0, "coord"))).toBe("invalid");
    expect(kind(() => newRun("r1", { ...task, title: "x".repeat(201) }, T0, "coord"))).toBe("invalid");
    expect(kind(() => newRun("r1", { ...task, labels: ["x".repeat(65)] }, T0, "coord"))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r1", Array.from({ length: 65 }, (_, i) => ({ id: `u${i}`, title: "t", ownedPaths: [`p${i}`], dependsOn: [], verify: "true" }))))).toBe("invalid");
    expect(kind(() => validateUnitPlan("r1", [{ id: "u1", title: "t", ownedPaths: ["p"], dependsOn: [], verify: "x".repeat(1001) }]))).toBe("invalid");
  });
});
