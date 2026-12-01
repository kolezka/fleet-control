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
  ["no freeze", "return { ...run, state: \"frozen\", coordinator: null };", "return run;"],
  ["coordinator budget bypass", "if (problem && actor.role !== \"operator\") throw", "if (false) throw"],
  ["approval by coordinator", "approve: { from: [\"awaiting_approval\"], to: \"approved\", by: [\"operator\"] }", "approve: { from: [\"awaiting_approval\"], to: \"approved\", by: [\"operator\", \"coordinator\"] }"],
  ["self review", "if (actor.role === \"reviewer\" && run.agents.includes(actor.name)) throw", "if (false) throw"],
  ["integration before verification", "if (open.length) throw", "if (false) throw"],
  ["overlap check", "if (owner !== u.id && (q === norm", "if (false && (q === norm"],
  ["limit ceiling", "if (n > ceiling[key]) throw", "if (false) throw"],
  ["fix round limit", "if (unit.fixRounds >= run.task.limits.maxFixRounds) throw", "if (false) throw"],
  ["drop while leased", "if (unit.lease && leaseLive(unit.lease, now)) throw", "if (false) throw"],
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
