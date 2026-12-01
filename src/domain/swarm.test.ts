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
  renewCoordinator,
  renewLease,
  startUnit,
  submitUnit,
  SwarmError,
  transferCoordinator,
  validateLimits,
  validateUnitPlan,
  verifyUnit,
} from "./swarm";

const T0 = new Date("2026-12-01T08:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const task: Task = { id: "t1", title: "fixture", acceptance: ["tests pass"], repository: "https://github.com/kolezka/spiderfoottoe", baseCommit: SHA, labels: [], limits: { maxAgents: 5, maxWallHours: 48, maxSpendUsd: 1000, maxFixRounds: 2 } };
const operator: Actor = { role: "operator", name: "owner", incarnation: "op" };
const coord: Actor = { role: "coordinator", name: "coord", incarnation: "c1" };
const w1: Actor = { role: "worker", name: "w1", incarnation: "w1-a" };
const w1b: Actor = { role: "worker", name: "w1", incarnation: "w1-b" };
const w2: Actor = { role: "worker", name: "w2", incarnation: "w2-a" };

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
  let run = newRun("r1", task, T0);
  run = claimCoordinator(run, coord, T0, 600);
  run = moveRun(run, coord, "propose_decomposition", T0);
  run = moveRun(run, operator, "approve_decomposition", T0);
  const units = validateUnitPlan("r1", [
    { id: "u1", title: "a", ownedPaths: ["src/a"], dependsOn: [], verify: "bun test src/a" },
    { id: "u2", title: "b", ownedPaths: ["src/b.ts"], dependsOn: ["u1"], verify: "bun test src/b.ts" },
  ]);
  return { run, units };
}

describe("epoch fencing", () => {
  test("a write with an older epoch is refused after reassignment", () => {
    const { run } = running();
    let { units } = running();
    let r = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 60 }, T0);
    const firstEpoch = r.unit.lease!.epoch;
    const u = expireLeases([startUnit(r.unit, w1, firstEpoch, at(1))], at(61))[0]!;
    expect(u.state).toBe("outcome_unknown");
    r = assignUnit(r.run, u, coord, { agent: "w2", incarnation: "w2-a", seconds: 60 }, at(62));
    expect(r.unit.lease!.epoch).toBeGreaterThan(firstEpoch);
    // The first holder comes back and tries to submit under its old epoch.
    expect(kind(() => submitUnit(r.unit, w1, firstEpoch, "w1/u1", SHA2, at(63)))).toBe("stale_epoch");
    expect(kind(() => renewLease(r.unit, w1, firstEpoch, at(63)))).toBe("stale_epoch");
    units = [r.unit];
    expect(units[0]!.lease!.holder).toBe("w2");
  });

  test("a newer incarnation of the same agent name does not inherit the lease", () => {
    const { run, units } = running();
    const r = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a" }, T0);
    expect(kind(() => startUnit(r.unit, w1b, r.unit.lease!.epoch, at(1)))).toBe("forbidden");
    expect(kind(() => startUnit(r.unit, w2, r.unit.lease!.epoch, at(1)))).toBe("forbidden");
  });

  test("a holder whose lease ran out cannot write even with the current epoch", () => {
    const { run, units } = running();
    const r = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const u = startUnit(r.unit, w1, r.unit.lease!.epoch, at(1));
    expect(kind(() => submitUnit(u, w1, u.lease!.epoch, "w1/u1", SHA2, at(10)))).toBe("lease_expired");
    expect(kind(() => renewLease(u, w1, u.lease!.epoch, at(11)))).toBe("lease_expired");
  });

  test("renewal keeps the epoch and extends expiry", () => {
    const { run, units } = running();
    const r = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const u = renewLease(r.unit, w1, r.unit.lease!.epoch, at(5), 30);
    expect(u.lease!.epoch).toBe(r.unit.lease!.epoch);
    expect(u.lease!.expiresAt).toBe(at(35).toISOString());
  });
});

describe("lease expiry never requeues", () => {
  test("an expired leased or running unit becomes outcome_unknown, not offered", () => {
    const { run, units } = running();
    const a = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const leased = a.unit;
    const runningUnit = startUnit(leased, w1, leased.lease!.epoch, at(1));
    const out = expireLeases([leased, runningUnit], at(10));
    expect(out.map((u) => u.state)).toEqual(["outcome_unknown", "outcome_unknown"]);
    expect(out.every((u) => u.lease === null)).toBe(true);
    expect(readyUnits(out)).toEqual([]);
  });

  test("a live lease is left alone and submitted units are not touched", () => {
    const { run, units } = running();
    const a = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const s = submitUnit(startUnit(a.unit, w1, a.unit.lease!.epoch, at(1)), w1, a.unit.lease!.epoch, "w1/u1", SHA2, at(2));
    const out = expireLeases([a.unit, s], at(9));
    expect(out.map((u) => u.state)).toEqual(["leased", "submitted"]);
    expect(expireLeases([s], at(9999))[0]!.state).toBe("submitted");
  });

  test("a worker cannot claim an outcome_unknown unit by itself", () => {
    const { run, units } = running();
    const a = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    const [u] = expireLeases([a.unit], at(10));
    expect(kind(() => assignUnit(a.run, u!, w2, { agent: "w2", incarnation: "w2-a" }, at(11)))).toBe("forbidden");
  });

  test("dropping a unit that is still leased is refused", () => {
    const { run, units } = running();
    const a = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a", seconds: 10 }, T0);
    expect(kind(() => dropUnit(a.run, a.unit, coord, at(1)))).toBe("state");
    expect(dropUnit(a.run, expireLeases([a.unit], at(10))[0]!, coord, at(11)).state).toBe("dropped");
  });
});

describe("coordinator lease and failover", () => {
  test("a lost coordinator freezes the run and only the operator can transfer it", () => {
    const { run, units } = running();
    const frozen = freezeIfCoordinatorLost(run, at(600));
    expect(frozen.state).toBe("frozen");
    expect(frozen.coordinator).toBeNull();
    // Old coordinator cannot act, and cannot reclaim a run that already had a coordinator.
    expect(kind(() => assignUnit(frozen, units[0]!, coord, { agent: "w1", incarnation: "w1-a" }, at(601)))).toBe("forbidden");
    expect(kind(() => claimCoordinator(frozen, { ...coord, incarnation: "c2" }, at(601)))).toBe("state");
    expect(kind(() => transferCoordinator(frozen, coord, { agent: "c2", incarnation: "c2" }, at(601)))).toBe("forbidden");
    const moved = transferCoordinator(frozen, operator, { agent: "coord2", incarnation: "c2" }, at(602));
    expect(moved.state).toBe("running");
    expect(moved.coordinatorEpoch).toBe(2);
    expect(kind(() => renewCoordinator(moved, coord, 1, at(603)))).toBe("stale_epoch");
  });

  test("a live coordinator lease does not freeze", () => {
    const { run } = running();
    expect(freezeIfCoordinatorLost(run, at(599)).state).toBe("running");
  });

  test("an expired coordinator cannot assign before the sweep runs", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a" }, at(600)))).toBe("lease_expired");
  });
});

describe("gates and roles", () => {
  test("gates move only by the operator", () => {
    let run = newRun("r1", task, T0);
    run = claimCoordinator(run, coord, T0, 600);
    run = moveRun(run, coord, "propose_decomposition", T0);
    expect(kind(() => moveRun(run, coord, "approve_decomposition", T0))).toBe("forbidden");
    expect(kind(() => moveRun(run, { role: "worker", name: "w1", incarnation: "x" }, "approve_decomposition", T0))).toBe("forbidden");
    run = moveRun(run, operator, "approve_decomposition", T0);
    expect(run.state).toBe("running");
  });

  test("integration waits for every unit to be verified or dropped", () => {
    const { run, units } = running();
    expect(kind(() => moveRun(run, coord, "start_integration", T0, units))).toBe("state");
    const done = units.map((u) => ({ ...u, state: "verified" as const }));
    expect(moveRun(run, coord, "start_integration", T0, done).state).toBe("integrating");
  });

  test("a reviewer who worked on the run cannot review it, and only the operator approves", () => {
    let { run } = running();
    run = { ...run, state: "reviewing", agents: [...run.agents, "w1"] };
    expect(kind(() => moveRun(run, { role: "reviewer", name: "w1", incarnation: "r" }, "review_passed", T0))).toBe("forbidden");
    run = moveRun(run, { role: "reviewer", name: "rev", incarnation: "r" }, "review_passed", T0);
    expect(run.state).toBe("awaiting_approval");
    expect(kind(() => moveRun(run, coord, "approve", T0))).toBe("forbidden");
    expect(moveRun(run, operator, "approve", T0).state).toBe("approved");
  });

  test("submission is a claim: only coordinator verification moves it on", () => {
    const { run, units } = running();
    const a = assignUnit(run, units[0]!, coord, { agent: "w1", incarnation: "w1-a" }, T0);
    const s = submitUnit(startUnit(a.unit, w1, a.unit.lease!.epoch, at(1)), w1, a.unit.lease!.epoch, "w1/u1", SHA2, at(2));
    expect(s.state).toBe("submitted");
    expect(kind(() => markIntegrated(a.run, s, coord, at(3)))).toBe("state");
    expect(kind(() => verifyUnit(a.run, s, w1, true, at(3)))).toBe("forbidden");
    expect(verifyUnit(a.run, s, coord, true, at(3)).state).toBe("verified");
  });

  test("failed verification offers a fix round until the limit, then needs the operator", () => {
    const { run, units } = running();
    let u: WorkUnit = { ...units[0]!, state: "submitted" };
    u = verifyUnit(run, u, coord, false, at(1));
    expect(u.state).toBe("offered");
    expect(u.fixRounds).toBe(1);
    u = verifyUnit(run, { ...u, state: "submitted" }, coord, false, at(2));
    expect(kind(() => verifyUnit(run, { ...u, state: "submitted" }, coord, false, at(3)))).toBe("budget");
  });
});

describe("budget", () => {
  test("the coordinator cannot add a sixth agent; the operator can", () => {
    const { run, units } = running();
    const full = { ...run, agents: ["coord", "a", "b", "c", "d"] };
    expect(kind(() => assignUnit(full, units[0]!, coord, { agent: "e", incarnation: "e" }, T0))).toBe("budget");
    expect(assignUnit(full, units[0]!, coord, { agent: "a", incarnation: "a2" }, T0).unit.state).toBe("leased");
    expect(assignUnit(full, units[0]!, operator, { agent: "e", incarnation: "e" }, T0).unit.state).toBe("leased");
  });

  test("spend and wall time stop coordinator assignment", () => {
    const { run, units } = running();
    expect(kind(() => assignUnit({ ...run, spentUsd: 1000 }, units[0]!, coord, { agent: "w1", incarnation: "x" }, T0))).toBe("budget");
    const old = { ...run, startedAt: new Date(T0.getTime() - 48 * 3600_000).toISOString(), coordinator: { ...run.coordinator!, expiresAt: at(10_000).toISOString() } };
    expect(kind(() => assignUnit(old, units[0]!, coord, { agent: "w1", incarnation: "x" }, T0))).toBe("budget");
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
  test("run creation checks repository URL and base commit", () => {
    expect(kind(() => newRun("r", { ...task, repository: "git@github.com:x/y" }, T0))).toBe("invalid");
    expect(kind(() => newRun("r", { ...task, baseCommit: "abc" }, T0))).toBe("invalid");
  });
});
