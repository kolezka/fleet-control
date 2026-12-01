// Mutation control for the swarm rules: removes one guard at a time and requires the unchanged tests to fail.
// Usage: bun scripts/mutate-swarm.ts. Restores every source after each mutation and checks it byte for byte.
const root = new URL("..", import.meta.url).pathname;

type Target = { file: string; test: string; mutations: Array<[string, string, string]> };

const targets: Target[] = [
  {
    file: "src/domain/swarm.ts",
    test: "src/domain/swarm.test.ts",
    mutations: [
      ["epoch check", "if (epoch !== lease.epoch) throw", "if (false) throw"],
      ["incarnation check", "actor.name !== lease.holder || actor.incarnation !== lease.incarnation", "actor.name !== lease.holder"],
      ["unit lease expiry check", "if (!leaseLive(lease, now)) throw new SwarmError(\"lease_expired\", `unit", "if (false) throw new SwarmError(\"lease_expired\", `unit"],
      ["expiry requeues", "!leaseLive(u.lease, now) ? { ...u, state: \"outcome_unknown\" as const, lease: null }", "!leaseLive(u.lease, now) ? { ...u, state: \"offered\" as const, lease: null }"],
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
      ["reviewer given work", "if (input.agent === run.reviewer) throw", "if (false) throw"],
      ["reviewer made coordinator", "if (to.agent === run.reviewer) throw", "if (false) throw"],
      ["transfer keeps old coordinator name", "    coordinatorAgent: to.agent,\n", ""],
      ["reviewer may be coordinator at creation", "(!ID.test(reviewer) || reviewer === coordinatorAgent)", "(!ID.test(reviewer))"],
      ["reserved run id accepted", "if (!ID.test(id) || id === NO_RUN) throw", "if (!ID.test(id)) throw"],
      ["drop while leased", "if (unit.lease && leaseLive(unit.lease, now)) throw", "if (false) throw"],
      ["unnamed coordinator claims", "if (actor.name !== run.coordinatorAgent) throw", "if (false) throw"],
      ["unnamed reviewer", "if (actor.role === \"reviewer\" && actor.name !== run.reviewer) throw", "if (false) throw"],
      ["non-operator names reviewer", "if (actor.role !== \"operator\") throw new SwarmError(\"forbidden\", \"only the operator may name the reviewer\")", "if (false) throw new SwarmError(\"forbidden\", \"only the operator may name the reviewer\")"],
      ["run agent as reviewer", "if (reviewer === run.coordinatorAgent || run.agents.includes(reviewer)) throw", "if (false) throw"],
      ["close keeps leases", "u.state === \"leased\" || u.state === \"running\" ? { ...u, state: \"outcome_unknown\" as const, lease: null } : u", "u"],
      ["merge commit dropped", "return { ...unit, state: \"integrated\", mergeCommit };", "return { ...unit, state: \"integrated\", mergeCommit: null };"],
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
    ],
  },
  {
    file: "src/swarm-mcp.ts",
    test: "src/swarm-mcp-offline.test.ts",
    mutations: [
      ["operator permission", "requirePermission(principal, \"answer\");", ""],
      ["agent permission", "requirePermission(principal, \"write\");", ""],
      ["partial credential becomes operator", "if (given > 0) throw", "if (false) throw"],
      ["via not passed", "via: principal?.name };", "};"],
    ],
  },
  {
    file: "src/data/swarm.ts",
    test: "src/application/swarm.test.ts",
    mutations: [
      ["old incarnation stays active", "this.db.query(\"UPDATE swarm_incarnations SET active = 0 WHERE agent = ? AND active = 1\").run(agent);", "this.db.query(\"DROP INDEX IF EXISTS swarm_one_active_incarnation\").run();"],
      ["token not checked", "WHERE id = ? AND agent = ? AND token_hash = ? AND active = 1\").get(incarnation, agent, digest(token))", "WHERE id = ? AND agent = ? AND ? <> '' AND active = 1\").get(incarnation, agent, digest(token))"],
      ["no transaction", "return this.db.transaction(() => fn(tx)).immediate();", "return fn(tx);"],
      ["open runs include closed", "WHERE json_extract(doc, '$.state') NOT IN ('approved', 'stopped')", "WHERE 1 = 1"],
      ["no incarnation event", "VALUES (?, NULL, 'incarnation_started',", "VALUES (?, NULL, 'unlogged',"],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/application/swarm.test.ts",
    mutations: [
      ["operator check", "if (caller.kind !== \"operator\") throw new SwarmError(\"forbidden\", \"only the operator may do this\");", ""],
      ["incarnation not checked", "if (!store.activeIncarnation(c.agent, c.incarnation, c.token)) throw", "if (false) throw"],
      ["sweep does not expire", "const after = expireLeases(before, at);", "const after = before;"],
      ["sweep does not freeze", "const frozen = freezeIfCoordinatorLost(run, at);", "const frozen = run;"],
      ["reject keeps units", "tx.saveUnit({ ...u, state: \"dropped\" });", ""],
      ["no per-unit drop event", "tx.event(runId, u.id, \"dropped\", who(caller, actor), \"decomposition rejected\");", ""],
      ["stop keeps leases", "const closed = endLeasesOnClose(next, units);", "const closed = units;"],
      ["dead assignment target", "        requireLive(input);\n", ""],
      ["dead transfer target", "        requireLive(to);\n", ""],
      ["principal not logged", "caller.kind === \"agent\" && caller.via && caller.via !== actor.name ?", "false ?"],
      ["sweep stops at first page", "const ids = store.openRunIds();", "const ids = store.openRunIds().slice(0, 1);"],
      ["stale gate answer accepted", "if (expectedState !== undefined && run.state !== expectedState) throw", "if (false) throw"],
      ["reused unit ids", "if (clash) throw", "if (false) throw"],
      ["no over_budget event", "if (next.overBudget && !run.overBudget) tx.event(", "if (false) tx.event("],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/swarm-http-offline.test.ts",
    mutations: [
      ["gate without answer permission", "requirePermission(who ?? undefined, \"answer\");", ""],
      ["gate from another origin", "if (!swarm) return noSwarm();\n          if (!originAllowed(req) || req.headers.get(\"origin\") === null) return forbidden();", "if (!swarm) return noSwarm();"],
      ["gate accepts agent moves", "if (typeof b.move !== \"string\" || !GATE_MOVES.has(b.move)) return", "if (typeof b.move !== \"string\") return"],
      ["gate without expected state", "if (typeof b.expectedState !== \"string\") return", "if (false) return"],
    ],
  },
];

let failures = 0;
for (const t of targets) {
  const path = `${root}${t.file}`;
  const original = await Bun.file(path).text();
  try {
    for (const [name, from, to] of t.mutations) {
      const count = original.split(from).length - 1;
      if (count !== 1) {
        console.log(`SETUP-FAIL ${t.file} ${name}: pattern found ${count} times`);
        failures++;
        continue;
      }
      await Bun.write(path, original.replace(from, to));
      const proc = Bun.spawnSync(["bun", "test", t.test], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const out = proc.stdout.toString() + proc.stderr.toString();
      const failed = [...new Set((out.match(/^\(fail\) .*$/gm) ?? []).map((l) => l.replace(/ \[[\d.]+ms\]$/, "")))];
      if (proc.exitCode === 0) {
        console.log(`SURVIVED ${t.file} ${name} (exit 0)`);
        failures++;
      } else if (!failed.length) {
        console.log(`NO-ASSERTION ${t.file} ${name} (exit ${proc.exitCode}): failed outside a test, likely setup`);
        failures++;
      } else console.log(`KILLED ${t.file} ${name} (exit ${proc.exitCode}): ${failed.join(" | ")}`);
    }
  } finally {
    await Bun.write(path, original);
  }
  const restored = await Bun.file(path).text();
  if (restored !== original) failures++;
  console.log(restored === original ? `${t.file} restored byte for byte` : `${t.file} NOT RESTORED`);
}
process.exit(failures ? 1 : 0);
