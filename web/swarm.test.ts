import { expect, test } from "bun:test";
import { armConfirmed, armMatches, gateMoves, keepArm, listFailure, needsConfirm, parseRunList, parseRunView, spendLine, stateText, unitLine, type ConfirmArm } from "./swarm.ts";

const run = { id: "r1", state: "running", revision: 4, task: { title: "fixture", limits: { maxSpendUsd: 25 } }, spentUsd: 1.13, overBudget: false, agents: ["w1"], coordinatorAgent: "coord", reviewer: "rev" };
const unit = { id: "u1", title: "a", state: "leased", lease: { holder: "w1" }, epoch: 2, branch: null, commit: null, mergeCommit: null, fixRounds: 0 };
const event = { seq: 3, unitId: "u1", kind: "assigned", actor: "coord", detail: "", at: "2026-12-01T08:00:00Z" };

test("a well-formed run list and view parse; a malformed one is unknown, not empty", () => {
  expect(parseRunList({ runs: [run], total: 1 })?.runs[0]).toMatchObject({ id: "r1", revision: 4, coordinator: "coord", reviewer: "rev", maxSpendUsd: 25 });
  expect(parseRunList({ runs: [], total: 0 })).toEqual({ runs: [], total: 0 });
  expect(parseRunList({ runs: [{ ...run, spentUsd: "1" }], total: 1 })).toBeNull();
  expect(parseRunList({ runs: [{ ...run, revision: undefined }], total: 1 })).toBeNull();
  expect(parseRunList({ runs: [] })).toBeNull();
  expect(parseRunList({})).toBeNull();
  expect(parseRunList(null)).toBeNull();
  const v = parseRunView({ run, units: [unit], events: [event] })!;
  expect(v.units[0]!.holder).toBe("w1");
  expect(v.events[0]!.kind).toBe("assigned");
  expect(parseRunView({ run, units: [{ ...unit, epoch: "2" }], events: [] })).toBeNull();
  expect(parseRunView({ run, units: [unit], events: [{ ...event, seq: null }] })).toBeNull();
  expect(parseRunView({ run: { ...run, task: {} }, units: [], events: [] })).toBeNull();
  expect(parseRunView({ run, units: [] })).toBeNull();
});

test("only the host's own not-configured answer hides the panel; any other failure is unknown", () => {
  expect(listFailure(503, "swarm runs not configured")).toBe("absent");
  expect(listFailure(404, "not found")).toBe("unknown");
  expect(listFailure(503, "command queue not configured")).toBe("unknown");
  expect(listFailure(null, "network")).toBe("unknown");
  expect(listFailure(500, "boom")).toBe("unknown");
});

test("only gate answers for the current state are offered, and closed runs offer none", () => {
  expect(gateMoves("awaiting_decomposition_gate")).toEqual(["approve_decomposition", "reject_decomposition", "stop"]);
  expect(gateMoves("awaiting_approval")).toEqual(["approve", "reject", "stop"]);
  expect(gateMoves("reviewing")).toEqual(["stop"]);
  expect(gateMoves("frozen")).toEqual(["stop"]);
  expect(gateMoves("approved")).toEqual([]);
  expect(gateMoves("stopped")).toEqual([]);
  expect(needsConfirm("stop") && needsConfirm("approve")).toBe(true);
  expect(needsConfirm("approve_decomposition")).toBe(false);
});

test("a typed confirmation covers one move on one revision and lapses when the run changes", () => {
  const arm: ConfirmArm = { runId: "r1", move: "stop", revision: 4, text: "r1" };
  expect(armConfirmed(arm, "r1", "stop", 4)).toBe(true);
  // Typing the id to stop does not enable approving.
  expect(armConfirmed(arm, "r1", "approve", 4)).toBe(false);
  expect(armMatches(arm, "r1", "approve", 4)).toBe(false);
  expect(armConfirmed(arm, "r1", "stop", 5)).toBe(false);
  expect(armConfirmed(arm, "r2", "stop", 4)).toBe(false);
  expect(armConfirmed({ ...arm, text: "r" }, "r1", "stop", 4)).toBe(false);
  expect(armConfirmed(null, "r1", "stop", 4)).toBe(false);
  expect(keepArm(arm, { id: "r1", revision: 4 })).toBe(arm);
  expect(keepArm(arm, { id: "r1", revision: 5 })).toBeNull();
  expect(keepArm(arm, null)).toBeNull();
});

test("unit, spend and state lines", () => {
  expect(unitLine({ id: "u1", title: "a", state: "integrated", holder: null, epoch: 1, branch: "b", commit: "a".repeat(40), mergeCommit: "b".repeat(40), fixRounds: 1 })).toBe("u1: integrated · merged bbbbbbb · fix round 1");
  expect(spendLine({ id: "r", title: "t", state: "running", revision: 1, coordinator: "c", reviewer: null, spentUsd: 30, maxSpendUsd: 25, overBudget: true, agents: [] })).toBe("30.00 of 25 USD · over budget, assignment needs you");
  expect(stateText("constructor")).toBe("constructor");
  expect(stateText("running")).toBe("workers running");
});
