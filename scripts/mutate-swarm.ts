// Mutation control for src/domain/swarm.ts: removes one guard at a time and requires the unchanged tests to fail.
// Usage: bun scripts/mutate-swarm.ts. Restores the source after every mutation and checks it byte for byte.
const path = new URL("../src/domain/swarm.ts", import.meta.url).pathname;
const original = await Bun.file(path).text();

const mutations: Array<[string, string, string]> = [
  ["epoch check", "if (epoch !== lease.epoch) throw", "if (false) throw"],
  ["incarnation check", "actor.name !== lease.holder || actor.incarnation !== lease.incarnation", "actor.name !== lease.holder"],
  ["unit lease expiry check", "if (!leaseLive(lease, now)) throw new SwarmError(\"lease_expired\", `unit", "if (false) throw new SwarmError(\"lease_expired\", `unit"],
  ["expiry requeues", "state: \"outcome_unknown\" as const, lease: null", "state: \"offered\" as const, lease: null"],
  ["epoch does not rise", "const epoch = unit.epoch + 1;", "const epoch = unit.epoch;"],
  ["coordinator reclaim allowed", "if (run.coordinator !== null || run.coordinatorEpoch !== 0) throw", "if (run.coordinator !== null) throw"],
  ["non-operator transfer", "if (actor.role !== \"operator\") throw new SwarmError(\"forbidden\", \"only the operator may transfer", "if (false) throw new SwarmError(\"forbidden\", \"only the operator may transfer"],
  ["no freeze", "return { ...run, state: \"frozen\", frozenFrom: run.state, coordinator: null };", "return run;"],
  ["transfer skips gate", "run.state === \"frozen\" ? run.frozenFrom ?? \"running\" : run.state", "run.state === \"frozen\" ? \"running\" : run.state"],
  ["coordinator budget bypass", "if (problem && actor.role !== \"operator\") throw", "if (false) throw"],
  ["approval by coordinator", "approve: { from: [\"awaiting_approval\"], to: \"approved\", by: [\"operator\"] }", "approve: { from: [\"awaiting_approval\"], to: \"approved\", by: [\"operator\", \"coordinator\"] }"],
  ["self review", "if (actor.role === \"reviewer\" && run.agents.includes(actor.name)) throw", "if (false) throw"],
  ["integration before verification", "if (open.length) throw", "if (false) throw"],
  ["integration without units", "if (!units || units.length === 0) throw", "if (false) throw"],
  ["foreign units in integration", "if (foreign.length) throw", "if (false) throw"],
  ["overlap check", "if (owner !== u.id && (q === norm", "if (false && (q === norm"],
  ["limit ceiling", "if (n > ceiling[key]) throw", "if (false) throw"],
  ["fix round limit", "if (unit.fixRounds >= run.task.limits.maxFixRounds && actor.role !== \"operator\") throw", "if (false) throw"],
  ["drop while leased", "if (unit.lease && leaseLive(unit.lease, now)) throw", "if (false) throw"],
  ["lease seconds bound", "if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LEASE_SECONDS) throw", "if (false) throw"],
  ["coordinator epoch", "if (epoch !== c.epoch) throw new SwarmError(\"stale_epoch\", `run ${run.id}: epoch ${epoch} does not match coordinator epoch ${c.epoch}`);\n  if (!leaseLive(c, now)) throw new SwarmError(\"lease_expired\", `coordinator lease of run", "if (!leaseLive(c, now)) throw new SwarmError(\"lease_expired\", `coordinator lease of run"],
  ["closed run writes", "if (CLOSED.includes(run.state)) throw", "if (false) throw"],
  ["same run check", "if (unit.runId !== run.id) throw", "if (false) throw"],
  ["verify commit binding", "if (commit !== unit.commit) throw", "if (false) throw"],
  ["assign unit state", "if (unit.state !== \"offered\" && unit.state !== \"outcome_unknown\") throw", "if (false) throw"],
  ["verify needs submitted", "if (unit.state !== \"submitted\") throw", "if (false) throw"],
  ["assign needs running run", "if (run.state !== \"running\") throw new SwarmError(\"state\", `run ${run.id} is ${run.state}, not running`);\n  const unit", "const unit"],
  ["dependency wait", "if (waiting.length) throw", "if (false) throw"],
  ["only coordinator claims", "if (actor.role !== \"coordinator\") throw new SwarmError(\"forbidden\", \"only a coordinator agent", "if (false) throw new SwarmError(\"forbidden\", \"only a coordinator agent"],
  ["renew holder check", "if (actor.name !== c.holder || actor.incarnation !== c.incarnation) throw new SwarmError(\"forbidden\", `${actor.name} is not the coordinator`);", ""],
  ["renew expiry check", "if (!leaseLive(c, now)) throw new SwarmError(\"lease_expired\", `coordinator lease expired", "if (false) throw new SwarmError(\"lease_expired\", `coordinator lease expired"],
  ["submit keeps lease", "branch, commit, verifiedCommit: null, lease: null", "branch, commit, verifiedCommit: null"],
  ["over budget flag", "overBudget: run.overBudget || spentUsd > run.task.limits.maxSpendUsd", "overBudget: run.overBudget"],
  ["spend unfenced", "export function recordSpend(run: SwarmRun, actor: Actor, coordEpoch: number | null, usd: number, now: Date): SwarmRun {\n  requireCoordinator(run, actor, coordEpoch, now);", "export function recordSpend(run: SwarmRun, actor: Actor, coordEpoch: number | null, usd: number, now: Date): SwarmRun {"],
  ["closed run keeps coordinator", "{ ...next, coordinator: null, frozenFrom: null }", "next"],
  ["branch validation", "if (!BRANCH.test(branch) || branch.includes(\"..\") || branch.startsWith(\"/\") || branch.startsWith(\"-\")) throw", "if (false) throw"],
  ["parent path in plan", "if (!p || p.startsWith(\"/\") || p.split(\"/\").includes(\"..\")) throw", "if (false) throw"],
];

let failures = 0;
try {
  for (const [name, from, to] of mutations) {
    if (original.split(from).length !== 2) {
      console.log(`SETUP-FAIL ${name}: pattern found ${original.split(from).length - 1} times`);
      failures++;
      continue;
    }
    await Bun.write(path, original.replace(from, to));
    const proc = Bun.spawnSync(["bun", "test", "src/domain/swarm.test.ts"], { cwd: new URL("..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" });
    const out = proc.stdout.toString() + proc.stderr.toString();
    const failed = (out.match(/^\(fail\) .*$/gm) ?? []).map((l) => l.replace(/ \[[\d.]+ms\]$/, ""));
    if (proc.exitCode === 0) {
      console.log(`SURVIVED ${name} (exit 0)`);
      failures++;
    } else console.log(`KILLED ${name} (exit ${proc.exitCode}): ${failed.join(" | ")}`);
  }
} finally {
  await Bun.write(path, original);
}
const restored = await Bun.file(path).text();
console.log(restored === original ? "source restored byte for byte" : "SOURCE NOT RESTORED");
process.exit(failures || restored !== original ? 1 : 0);
