// Mutation control for the swarm rules: removes one guard at a time and requires the unchanged tests to fail.
// Usage: bun scripts/mutate-swarm.ts. Restores every source after each mutation and checks it byte for byte.
const root = new URL("..", import.meta.url).pathname;

type Target = { file: string; test: string; mutations: Array<[string, string, string]> };

const targets: Target[] = [
  {
    file: "src/application/swarm.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["remote work for another holder applied", "if (w.holder !== opts.selfHost && !(run.movedFrom && w.holder === run.movedFrom)) return \"not_here\";", ""],
      ["moved-from work dropped", "if (w.holder !== opts.selfHost && !(run.movedFrom && w.holder === run.movedFrom)) return", "if (w.holder !== opts.selfHost) return"],
      ["refused submit drops commit", "...(w.action === \"submit\" ? { branch: w.branch, commit: w.commit } : {})", ""],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["relay before announcement", "if (store.announcedIncarnation(self.name, agent) !== incarnation) throw", "if (false) throw"],
      ["late submit blocked", "const late = w.action === \"submit\" && unit?.state === \"outcome_unknown\";", "const late = false;"],
      ["late for any action", "const late = w.action === \"submit\" && unit?.state === \"outcome_unknown\";", "const late = unit?.state === \"outcome_unknown\";"],
      ["relay without held lease", "if (unit?.lease?.holder !== me && !late) throw", "if (false) throw"],
      ["offers past limits", "run.state === \"running\" && !budgetProblem(run, \"\", new Date(at))", "run.state === \"running\""],
      ["offers on dead host", "filter((x) => open(x.run) && live.has(x.host))", "filter((x) => open(x.run))"],
    ],
  },
  {
    file: "src/domain/mesh.ts",
    test: "src/domain/mesh.test.ts",
    mutations: [
      ["succession allows dropped host", "if (!after) throw new MeshError(\"invalid\", `membership v${next.version} drops ${name}", "if (false) throw new MeshError(\"invalid\", `membership v${next.version} drops ${name}"],
      ["succession allows lost key", "if (lost.length) throw", "if (false) throw"],
    ],
  },
  {
    file: "src/domain/ledger.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["work without holder", "if (typeof w.holder !== \"string\" || !AGENT.test(w.holder)) throw", "if (false) throw"],
    ],
  },
  {
    file: "src/data/mesh-fetch.ts",
    test: "src/data/mesh-fetch.test.ts",
    mutations: [
      ["pin skips name check", "checkServerIdentity(name, cert)", "undefined"],
      ["pin ignored", "const pinned = pins.get(target.hostname.toLowerCase());", "const pinned = undefined as string | undefined;"],
      ["invalid pin address kept", "if (parsed !== m[2]!.toLowerCase()) throw", "if (false) throw"],
      ["pin parse loose", "if (!m) throw new Error(`address pin", "if (false) throw new Error(`address pin"],
    ],
  },
  {
    file: "src/central/application/mesh-replica.ts",
    test: "src/central/mesh-replica-routes-offline.test.ts",
    mutations: [
      ["inbox tie ignores time", "|| (it.moveAt === prev.moveAt && it.at > prev.at)", ""],
      ["inbox by host clock", "if (!prev || it.moveAt > prev.moveAt || (it.moveAt === prev.moveAt && it.at > prev.at))", "if (!prev || it.at > prev.at)"],
    ],
  },
  {
    // Needs CENTRAL_TEST_DATABASE_URL; without it the test skips and every mutation here shows as SURVIVED.
    file: "src/central/application/mesh-replica.ts",
    test: "src/central/mesh-replica-pg.test.ts",
    mutations: [
      ["replica skips member key", "checkLink(head, held, entry, hash, signed.signer, key)", "checkLink(head, held, entry, hash, signed.signer, signed.signer)"],
      ["replica takes any membership signer", "next = acceptMembership(current, verifySigned(doc), operatorKey);", "next = acceptMembership(current, verifySigned(doc), (verifySigned(doc) as { signer: string }).signer);"],
      ["replica ignores seeds", "const sources = known ? known.hosts.map((h) => h.url) : deps.seeds;", "const sources = known ? known.hosts.map((h) => h.url) : [];"],
    ],
  },
  {
    file: "src/central/data/mesh-replica.ts",
    test: "src/central/mesh-replica-pg.test.ts",
    mutations: [
      ["replica put without lock", "await tx`SELECT pg_advisory_xact_lock(hashtext(${`central-mesh:${host}`}))`;", ""],
      ["replica membership downgrade", "WHERE central_mesh_membership.version < excluded.version", ""],
    ],
  },
  {
    file: "src/central/application/mesh-replica.ts",
    test: "src/central/mesh-replica-routes-offline.test.ts",
    mutations: [
      ["replica inbox keeps moved copies", "if (it.moved) continue;", ""],
      ["replica inbox shows all states", ".filter((i) => GATE_STATES.has(i.state))", ""],
      ["replica inbox keeps older copy", "if (!prev || it.moveAt > prev.moveAt || (it.moveAt === prev.moveAt && it.at > prev.at)) byRun.set", "if (!prev) byRun.set"],
    ],
  },
  {
    file: "src/central/server.ts",
    test: "src/central/mesh-replica-routes-offline.test.ts",
    mutations: [
      ["replica entries unchecked", "if (!/^[A-Za-z0-9._-]{1,64}$/.test(host) || !Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) return", "if (false) return"],
    ],
  },
  {
    file: "src/central/main.ts",
    test: "src/central/mesh-replica-routes-offline.test.ts",
    mutations: [
      ["replica config partial", "if (!key || !isKey(key) || !seeds?.trim() || !tokenFile?.trim()) throw", "if (!key || !seeds?.trim()) throw"],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["remote assign skips announced incarnation", "if (announced !== to.incarnation) throw new SwarmError", "if (false) throw new SwarmError"],
      ["remote assign to self host", "if (remote.host === opts.selfHost) throw", "if (false) throw"],
      ["relayed work skips announced incarnation", "if (announced !== w.incarnation) throw new SwarmError", "if (false) throw new SwarmError"],
      ["relayed work acts as bare agent", "const name = `${w.agent}@${host}`;", "const name = w.agent;"],
      ["relay refusal not logged", 'tx.event(w.runId, w.unitId, "remote_refused"', 'void (w.runId, w.unitId, "remote_refused"'],
      ["requireAgent lets operator", 'if (caller.kind !== "agent") throw new SwarmError("forbidden", "only an agent with', 'if (false) throw new SwarmError("forbidden", "only an agent with'],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["copied work not applied", 'entry.type === "swarm.work" && deps.onCopiedWork ? () => copiedWork(entry)', 'entry.type === "swarm.work" && deps.onCopiedWork ? undefined'],
      ["offers ignore dependencies", "&& u.dependsOn.every((d) => done.has(d)));", ");"],
      ["offers ignore needs", "fits: hosts.filter((h) => fitsNeeds(u.needs, h))", "fits: hosts.filter((h) => fitsNeeds([], h))"],
      ["expired bids shown", ".filter((b) => Date.parse(b.expiresAt) > at);", ";"],
      ["bid on unoffered unit", "if (!run?.units.some((u) => u.id === bid.unitId)) throw", "if (false) throw"],
      ["bid lifetime unbounded", "if (life <= 0 || life > 24 * 3600_000) throw", "if (false) throw"],
      ["relay to run held here", "if (held.host === self.name) throw", "if (false) throw"],
      ["assignedHere ignores holder", "filter((u) => u.lease?.holder === me)", "filter((u) => !!u.lease)"],
    ],
  },
  {
    file: "src/domain/swarm.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["remote coordinator allowed", 'if (remoteWorker(to.agent)) throw new SwarmError("invalid", "the coordinator runs', 'if (false) throw new SwarmError("invalid", "the coordinator runs'],
      ["needs dropped from units", "...(u.needs?.length ? { needs: [...u.needs] } : {})", "...({})"],
    ],
  },
  {
    file: "src/domain/ledger.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["submit relay without commit", 'if (w.action === "submit" && (', 'if (false && ('],
    ],
  },
  {
    file: "src/data/ledger.ts",
    test: "src/mesh-work-offline.test.ts",
    mutations: [
      ["announced incarnation is the oldest", "ORDER BY seq DESC LIMIT 1\",", "ORDER BY seq ASC LIMIT 1\","],
      ["latest index keeps old seq", "WHERE excluded.seq > ledger_latest.seq", "WHERE excluded.seq < ledger_latest.seq"],
    ],
  },
  {
    file: "src/domain/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["move events counted as divergence", 'const NOT_DIVERGENT = new Set(["moved", "lease_ended_by_move", "answer_refused"]);', 'const NOT_DIVERGENT = new Set(["moved"]);'],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["unreadable lease taken as ended", "if (lease && !Number.isFinite(leaseEnd)) throw", "if (false) throw"],
      ["divergence at the move ignored", "if (ev.runId === runId && isDivergentKind(ev.kind)) out.push(", "if (false) out.push("],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["refusal logged on a moved copy", "      if (!run || run.movedTo) return;\n      store.write((tx) => {", "      if (!run) return;\n      store.write((tx) => {"],
      ["copied late writes ignored", "if (typeof ev.runId !== \"string\" || !isDivergentKind(ev.kind)) return;", "return;"],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/swarm-http-offline.test.ts",
    mutations: [
      ["refused answer not logged", "                try { swarm.noteRefusedAnswer(", "                try { void (0 as unknown as typeof swarm.noteRefusedAnswer)("],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["rehome off a live host", "if (deps.hostLive(decision.from)) throw", "if (false) throw"],
      ["rehome over a later move", "if (m.issuedAt > mark.issuedAt || (m.issuedAt === mark.issuedAt && m.sig >= mark.sig)) throw", "if (false) throw"],
      ["rehome from the wrong host", "if (latest && latest.d.to !== decision.from) throw", "if (false) throw"],
      ["incomplete snapshot accepted", "const complete = data.manifest.count === units.size && data.manifest.digest === unitsDigest(pairs);", "const complete = true;"],
      ["live coordinator lease ignored", "if (lease && leaseEnd + LEASE_SKEW_MS > now().getTime()) throw", "if (false) throw"],
      ["lease from the move point only", "const lease = (newest ?? found.run).coordinator;", "const lease = found.run.coordinator;"],
      ["no clock skew for the lease", "const LEASE_SKEW_MS = 30_000;", "const LEASE_SKEW_MS = 0;"],
      ["failed move not kept", "      store.setCursor(`${PENDING_MOVE}${entry.host}#${entry.seq}`, 1);\n", "\n"],
      ["failed move stalls replication", "    try { movedAway(entry); }\n    catch (e) {", "    try { movedAway(entry); }\n    catch (e) { throw e;"],
      ["pending move cleared without applying", "          if (e) movedAway(e.body);\n", "\n"],
      ["late events not reported", "entry.type === \"swarm.event\" && deps.onCopiedEvent ? () => copiedEvent(entry)", "false ? () => copiedEvent(entry)"],
      ["latest-move scan trusts any host", "if (d.runId !== decision.runId || e.body.host !== d.to) continue;", "if (d.runId !== decision.runId) continue;"],
      ["moved-away applied on own entry", "if (entry.host !== d.to || entry.host === self.name) return;", "if (entry.host === self.name) return;"],
      ["units logged after run", "    for (const u of snap.units) logSnapshot(", "    for (const u of snap.units.slice(1)) logSnapshot("],
    ],
  },
  {
    file: "src/domain/swarm.ts",
    test: "src/domain/swarm.test.ts",
    mutations: [
      ["snapshot unchecked", "  checkRunSnapshot(run, units);\n", "\n"],
      ["overBudget unchecked", 'run.overBudget !== run.spentUsd > run.task.limits.maxSpendUsd) throw', 'false) throw'],
      ["late result by the coordinator", 'if (actor.role !== "operator") throw new SwarmError("forbidden", "only the operator records a late result");', ''],
      ["frozen without frozenFrom", 'if ((run.state === "frozen") !== (run.frozenFrom !== null)) throw', 'if (false) throw'],
      ["submitted without commit", 'if (done && (!u.commit || !u.branch)) throw', 'if (false) throw'],
      ["verified commit unchecked", 'if ((u.state === "verified" || u.state === "integrated") && u.verifiedCommit !== u.commit) throw', 'if (false) throw'],
      ["integrated without merge", 'if (u.state === "integrated" && !u.mergeCommit) throw', 'if (false) throw'],
      ["late result on any unit", 'if (unit.state !== "outcome_unknown") throw', 'if (false) throw'],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["older move applied", "if (!laterMove(move, run.move)) return false;", ""],
      ["renewal not logged", "        tx.event(runId, null, \"coordinator_renewed\",", "        void (runId as unknown as null, \"coordinator_renewed\","],
    ],
  },
  {
    file: "src/data/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["adopt over a live run", "if (!old.movedTo) throw", "if (false) throw"],
      ["adopt over a later move", "if (!run.move || !laterMove(run.move, old.move)) throw", "if (false) throw"],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["divergence not noted", "if (diverged.length) swarm.noteDiverged(", "if (false) swarm.noteDiverged("],
    ],
  },
  {
    file: "src/domain/swarm.ts",
    test: "src/domain/swarm.test.ts",
    mutations: [
      ["adopted run not frozen", 'const next: SwarmRun = { ...run, state: "frozen",', 'const next: SwarmRun = { ...run, state: run.state,'],
      ["adopted run keeps coordinator", 'frozenFrom: run.state === "frozen" ? run.frozenFrom : run.state, coordinator: null, movedFrom: from,', 'frozenFrom: run.state === "frozen" ? run.frozenFrom : run.state, movedFrom: from,'],
      ["adopted leases rerun", 'ended.includes(u) ? { ...u, state: "outcome_unknown" as const, lease: null }', 'ended.includes(u) ? { ...u, state: "offered" as const, lease: null }'],
      ["adopt closed run", "  requireOpen(run);\n  if (run.movedTo) throw", "  if (run.movedTo) throw"],
      ["adopt moved run", "if (run.movedTo) throw new SwarmError(\"state\", `run ${run.id} had already moved", "if (false) throw new SwarmError(\"state\", `run ${run.id} had already moved"],
      ["task size unchecked", "  validateTask(task);\n", ""],
    ],
  },
  {
    file: "src/domain/ledger.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["rehome any signer", 'if (signed.signer !== operatorKey) throw new MeshError("forbidden", "rehome decision', 'if (false) throw new MeshError("forbidden", "rehome decision'],
      ["rehome any host", "if (d.to !== host) throw", "if (false) throw"],
      ["rehome lifetime unbounded", "if (life <= 0 || life > MAX_GATE_LIFETIME_SECONDS) throw new MeshError(\"invalid\", `rehome decision", "if (false) throw new MeshError(\"invalid\", `rehome decision"],
      ["rehome expiry ignored", "if (Date.parse(d.expiresAt) <= now.getTime()) throw", "if (false) throw"],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["rehome without held entry", "if (!held) throw new MeshError(\"stale\", `this host does not hold", "if (false) throw new MeshError(\"stale\", `this host does not hold"],
      ["rehome hash unchecked", "if (held.hash !== decision.fromHash) throw", "if (false) throw"],
      ["unit snapshots not logged", '    for (const u of snap.units) logSnapshot(', '    for (const u of []) logSnapshot('],
      ["move away ignored", "    deps.onMovedAway?.(d.runId, d.to,", "    if (false) deps.onMovedAway?.(d.runId, d.to,"],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["moved run still writable", "if (run.movedTo) throw new SwarmError(\"state\", `run ${runId} was moved", "if (false) throw new SwarmError(\"state\", `run ${runId} was moved"],
      ["adopt by agent", "      const actor = operatorOnly(caller);\n      const runId = snapshot.run.id;", "      const actor = { name: \"x\" };\n      const runId = snapshot.run.id;"],
      ["adopt not logged", "        record?.();\n      });\n      return view(runId);\n    },\n\n    // The operator moved", "      });\n      return view(runId);\n    },\n\n    // The operator moved"],
    ],
  },
  {
    file: "src/data/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["moved runs swept", " AND json_extract(doc, '$.movedTo') IS NULL", ""],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["rehome for another run", "if (decision.runId !== req.params.id) return Response.json({ error: { kind: \"invalid\", message: \"decision is for another run\" } }, { status: 400 });\n            const why", "if (false) return Response.json({ error: { kind: \"invalid\", message: \"decision is for another run\" } }, { status: 400 });\n            const why"],
      ["rehome by viewer", "requirePermission(who ?? undefined, \"write\");\n            const { decision, signed, run, units }", "const { decision, signed, run, units }"],
    ],
  },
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
      ["foreign units in integration", "    if (foreign.length) throw", "    if (false) throw"],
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
      ["agent permission", "requirePermission(principal, \"write\");\n    return { kind: \"agent\", role,", "return { kind: \"agent\", role,"],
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
      ["no transaction", "const run = this.db.transaction(() => fn(tx));", "const run = Object.assign(() => fn(tx), { immediate: () => fn(tx) });"],
      ["open runs include closed", "WHERE json_extract(doc, '$.state') NOT IN ('approved', 'stopped')", "WHERE 1 = 1"],
      ["no incarnation event", "VALUES (?, NULL, 'incarnation_started',", "VALUES (?, NULL, 'unlogged',"],
      ["revision does not move", "const revision = ((JSON.parse(held.doc) as SwarmRun).revision ?? 0) + 1;", "const revision = (JSON.parse(held.doc) as SwarmRun).revision ?? 0;"],
      ["recent events are the oldest", "ORDER BY seq DESC LIMIT ?\").all(runId, limit).reverse();", "ORDER BY seq LIMIT ?\").all(runId, limit);"],
      ["list oldest first", "ORDER BY json_extract(doc, '$.startedAt') DESC, id LIMIT ?", "ORDER BY id DESC LIMIT ?"],
      ["missing run is not not_found", "if (!row) throw new SwarmError(\"not_found\", `run ${id} not found`);", "if (!row) throw new SwarmError(\"invalid\", `run ${id} not found`);"],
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
      ["stale gate state accepted", "if (expected && (run.state !== expected.state || run.revision !== expected.revision)) throw", "if (expected && run.revision !== expected.revision) throw"],
      ["stale gate revision accepted", "if (expected && (run.state !== expected.state || run.revision !== expected.revision)) throw", "if (expected && run.state !== expected.state) throw"],
      ["gate accepts agent moves", "if (!isGateMove(move)) throw", "if (false) throw"],
      ["gate accepts agents", "if (caller.kind !== \"operator\") throw new SwarmError(\"forbidden\", \"only the operator answers gates\");", ""],
      ["missing run view is not not_found", "if (!run) throw new SwarmError(\"not_found\", `run ${runId} not found`);", "if (!run) throw new SwarmError(\"invalid\", `run ${runId} not found`);"],
      ["reused unit ids", "if (clash) throw", "if (false) throw"],
      ["no over_budget event", "if (next.overBudget && !run.overBudget) tx.event(", "if (false) tx.event("],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/swarm-http-offline.test.ts",
    mutations: [
      ["gate without answer permission", "requirePermission(who ?? undefined, \"answer\");\n            const body: unknown", "const body: unknown"],
      ["gate from a foreign origin", "if (!swarm) return noSwarm();\n          if (!originAllowed(req) || req.headers.get(\"origin\") === null) return forbidden();", "if (!swarm) return noSwarm();\n          if (req.headers.get(\"origin\") === null) return forbidden();"],
      ["gate without any origin", "if (!swarm) return noSwarm();\n          if (!originAllowed(req) || req.headers.get(\"origin\") === null) return forbidden();", "if (!swarm) return noSwarm();\n          if (!originAllowed(req)) return forbidden();"],
      ["gate without expected revision", "typeof b.expectedRevision !== \"number\") return", "false) return"],
      ["not_found maps to 400", "{ invalid: 400, not_found: 404,", "{ invalid: 400, not_found: 400,"],
      ["run view shows oldest events", "const events = swarm.recentEvents(req.params.id, 50);", "const events = swarm.events(0, 50, req.params.id);"],
    ],
  },
  {
    file: "src/client-gateway.ts",
    test: "src/gateway-swarm.test.ts",
    mutations: [
      ["gateway drops gate route", "  if (seg.length === 4 && a === \"swarm\" && b === \"runs\" && ok(c) && seg[3] === \"gate\") return", "  if (false) return"],
      ["gateway drops run list", "  if (seg.length === 2 && a === \"swarm\" && b === \"runs\") return", "  if (false) return"],
    ],
  },
  {
    file: "web/swarm.ts",
    test: "web/swarm.test.ts",
    mutations: [
      ["any failure hides the panel", "return status === 503 && message === \"swarm runs not configured\" ? \"absent\" : \"unknown\";", "return status === 503 || status === 404 ? \"absent\" : \"unknown\";"],
      ["confirm covers every move", "!!arm && arm.runId === runId && arm.move === move && arm.revision === revision;", "!!arm && arm.runId === runId && arm.revision === revision;"],
      ["confirm survives a new revision", "!!arm && arm.runId === runId && arm.move === move && arm.revision === revision;", "!!arm && arm.runId === runId && arm.move === move;"],
      ["confirm needs no typing", "armMatches(arm, runId, move, revision) && arm!.text === runId;", "armMatches(arm, runId, move, revision);"],
      ["arm kept across changes", "arm && run && arm.runId === run.id && arm.revision === run.revision ? arm : null;", "arm;"],
      ["revision optional", "!str(x.state) || !num(x.revision) ||", "!str(x.state) ||"],
    ],
  },
  {
    file: "src/domain/mesh.ts",
    test: "src/domain/mesh.test.ts",
    mutations: [
      ["membership from any key", "if (signed.signer !== operatorKey) throw", "if (false) throw"],
      ["key listed for two hosts", "if (o !== undefined && o !== h.name) throw", "if (false) throw"],
      ["history spans need not rise", "(s.untilSeq as number) <= last)", "false)"],
      ["membership may go backwards", "if (current && next.version <= current.version) throw", "if (false) throw"],
      ["descriptor for another host", "if (member.key !== signed.signer) throw", "if (false) throw"],
      ["descriptor from a non-member", "if (!member) throw new MeshError(\"forbidden\", `${c.host} is not a member`);", ""],
      ["descriptor replay", "&& c.seq <= held.body.seq) {", "&& false) {"],
      ["lapsed descriptor blocks a restart", "if (held && held.signer === signed.signer && Date.parse(held.body.expiresAt) > now.getTime() &&", "if (held &&"],
      ["url rewritten silently", "if (h.url !== url.origin + \"/\") throw", "if (false) throw"],
      ["unbounded version", "v >= 1 && v <= MAX_COUNTER;", "v >= 1;"],
      ["unknown fields kept", "if (extra.length) throw", "if (false) throw"],
      ["non-canonical key spelling", "const KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;", "const KEY = /^[A-Za-z0-9_-]{43}$/;"],
      ["future descriptor accepted", "if (issued - now.getTime() > MAX_CLOCK_SKEW_SECONDS * 1000) throw", "if (false) throw"],
      ["overlong descriptor accepted", "if (expires <= issued || expires - issued > MAX_TTL_SECONDS * 1000) throw", "if (expires <= issued) throw"],
      ["re-keyed descriptor live", "if (!d || d.signer !== h.key) return", "if (!d) return"],
      ["lapsed descriptor still live", "if (Date.parse(c.expiresAt) <= now.getTime()) return { name: h.name, url: h.url, status: \"unknown\"", "if (false) return { name: h.name, url: h.url, status: \"unknown\""],
    ],
  },
  {
    file: "src/data/host-key.ts",
    test: "src/data/host-key.test.ts",
    mutations: [
      ["signature not checked", "if (!verify(null, bytes, pub, Buffer.from(d.sig, \"base64url\"))) throw", "if (false) throw"],
      ["readable key accepted", "if (st.mode & 0o077) throw", "if (false) throw"],
      ["key created world readable", "writeFileSync(path, newKeyPem(), { mode: 0o600, flag: \"wx\" });", "writeFileSync(path, newKeyPem(), { mode: 0o644, flag: \"wx\" });"],
    ],
  },
  {
    file: "src/data/mesh.ts",
    test: "src/data/mesh.test.ts",
    mutations: [
      ["removed host keeps descriptor", "if (!kept.has(d.body.host)) this.db.query", "if (false) this.db.query"],
    ],
  },
  {
    file: "src/application/mesh.ts",
    test: "src/application/mesh.test.ts",
    mutations: [
      ["publish under a rotated key", "if (me.key !== self.signer.publicKey) throw", "if (false) throw"],
      ["snapshot relays lapsed descriptors", ".filter((c) => Date.parse(c.body.expiresAt) > t)", ""],
      ["stored membership from an old operator key", "return m && m.signer === operatorKey ? m : null;", "return m;"],
      ["seeds ignored", ": (deps.seeds ?? []).map((url) => ({ name: `seed ${url}`, url }));", ": [];"],
      ["snapshot size unbounded", "if (body.docs.length > MAX_SNAPSHOT_DOCS) return", "if (false) return"],
      ["peer failure is fatal", "return { host: h.name, ok: false, error: e instanceof Error ? e.message : String(e), accepted: [], refused: [] };", "throw e;"],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/mesh-http-offline.test.ts",
    mutations: [
      ["membership with any token", "requirePermission(who ?? undefined, \"answer\");\n            const doc: unknown", "const doc: unknown"],
      ["descriptor posted as membership", "if ((doc as { body?: { kind?: unknown } } | null)?.body?.kind !== \"membership\") return", "if (false) return"],
      ["membership from a foreign origin", "if (!mesh) return noMesh();\n          if (!originAllowed(req)) return forbidden();", "if (!mesh) return noMesh();"],
    ],
  },
  {
    file: "src/data/mesh-fetch.ts",
    test: "src/data/mesh-fetch.test.ts",
    mutations: [
      ["redirects followed", "redirect: \"error\", ", ""],
      ["no streamed cap", "if (size > maxBytes) { await reader.cancel(); throw", "if (false) { await reader.cancel(); throw"],
      ["token not sent", "const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};", "const headers: Record<string, string> = {};"],
    ],
  },
  {
    file: "src/domain/ledger.ts",
    test: "src/application/ledger.test.ts",
    mutations: [
      ["foreign signer accepted", "if (signer !== signerKey) throw", "if (false) throw"],
      ["fork accepted", "throw new MeshError(\"fork\", `fork:", "return \"append\"; throw new MeshError(\"fork\", `fork:"],
      ["gap accepted", "if (entry.seq !== expectSeq) throw", "if (false) throw"],
      ["broken link accepted", "if (entry.prev !== expectPrev) throw", "if (false) throw"],
      ["data cap removed", "> MAX_DATA_BYTES) throw", "> Infinity) throw"],
      ["gate from any key", "if (signed.signer !== operatorKey) throw new MeshError(\"forbidden\", \"gate decision", "if (false) throw new MeshError(\"forbidden\", \"gate decision"],
      ["gate extra fields", "if (extra.length) throw new MeshError(\"invalid\", `gate decision", "if (false) throw new MeshError(\"invalid\", `gate decision"],
      ["gate any host", "if (g.host !== host) throw", "if (false) throw"],
      ["gate never expires", "if (Date.parse(g.expiresAt) <= now.getTime()) throw", "if (false) throw"],
      ["gate lifetime unbounded", "if (life <= 0 || life > MAX_GATE_LIFETIME_SECONDS) throw new MeshError(\"invalid\", `gate decision", "if (false) throw new MeshError(\"invalid\", `gate decision"],
      ["gate from the future", "if (Date.parse(g.issuedAt) > now.getTime() + 30_000) throw", "if (false) throw"],
    ],
  },
  {
    file: "src/domain/mesh.ts",
    test: "src/application/ledger.test.ts",
    mutations: [
      ["history ignored", "if (span) return span.key;", ""],
      ["retired history ignored", "?? membership.retired?.find((r) => r.name === host)?.history ", ""],
    ],
  },
  {
    file: "src/application/ledger.ts",
    test: "src/application/ledger.test.ts",
    mutations: [
      ["non-member writes", "if (memberKey(self.name) !== self.signer.publicKey) return", "if (false) return"],
      ["write before recovery", "if (store.cursor(\"own-chain-ready\") !== 1) return", "if (false) return"],
      ["write a seq the history gives to another key", "if (keyForEntry(deps.membership(), self.name, next) !== self.signer.publicKey) return", "if (false) return"],
      ["recovery done after a refusal", "if (r.refused.length) failed.push(", "if (false) failed.push("],
      ["recovery done with pages left", "else if (!r.complete) failed.push(", "else if (false) failed.push("],
      ["recovery done with a peer down", "if (failed.length) return { done: false, appended, failed };", ""],
      ["own chain from peers after recovery", "throw new MeshError(\"fork\", `peer offered", "return \"have\"; throw new MeshError(\"fork\", `peer offered"],
      ["batch continues after refusal", "        break;\n", "\n"],
      ["mirror cursor not saved", "() => store.setCursor(\"swarm\", e.seq)", "() => {}"],
      ["mirror cursor outside transaction", "append(\"swarm.event\", bounded(e), () => store.setCursor(\"swarm\", e.seq));", "append(\"swarm.event\", bounded(e)); store.setCursor(\"swarm\", e.seq);"],
      ["huge detail kept", "if (jsonBytes(e.detail) <= EVENT_DETAIL_BYTES) return e;", "return e;"],
      ["no paging", "if (!body.more || !body.entries.length) { out.complete = true; break; }", "out.complete = true; break;"],
      ["one host failure skips the rest", "} catch (e) { errors.push(", "} catch (e) { throw e; errors.push("],
      ["retired hosts not pulled", "...(m.retired ?? []).map((r) => r.name)", ""],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["gate log outside the move transaction", "        });\n        record?.();\n      });\n      return view(runId);", "        });\n      });\n      record?.();\n      return view(runId);"],
    ],
  },
  {
    file: "src/data/mesh.ts",
    test: "src/data/mesh.test.ts",
    mutations: [
      ["self seq ignores returned own descriptor", "seq = max(seq + 1, ?1)", "seq = seq + 1"],
      ["self seq starts at returned descriptor", "SELECT seq FROM mesh_capabilities WHERE host = ?\").get(host)?.seq ?? 0;", "SELECT 0 AS seq\").get()?.seq ?? 0;"],
    ],
  },
  {
    file: "src/data/ledger.ts",
    test: "src/application/ledger.test.ts",
    mutations: [
      ["hash ignores body", "createHash(\"sha256\").update(canonicalJson(body))", "createHash(\"sha256\").update(body.host)"],
      ["head is oldest", "WHERE host = ? ORDER BY seq DESC LIMIT 1\").get(host);\n    return r ? { host, seq: r.seq", "WHERE host = ? ORDER BY seq LIMIT 1\").get(host);\n    return r ? { host, seq: r.seq"],
      ["page not cut by size", "if (entries.length && bytes > maxBytes) return { entries, more: true };", ""],
    ],
  },
  {
    file: "src/server.ts",
    test: "src/ledger-http-offline.test.ts",
    mutations: [
      ["signed gate with viewer token", "requirePermission(who ?? undefined, \"write\");\n            const { decision, signed }", "const { decision, signed }"],
      ["signed gate for another run", "if (decision.runId !== req.params.id) return Response.json({ error: { kind: \"invalid\", message: \"decision is for another run\" } }, { status: 400 });\n            // Refuse before", "if (false) return Response.json({ error: { kind: \"invalid\", message: \"decision is for another run\" } }, { status: 400 });\n            // Refuse before"],
      ["signed gate not logged", "ledger.logGate(signed,", "void (signed),("],
      ["signed gate moves before log check", "if (why) return Response.json({ error: { kind: \"unavailable\", message: why } }, { status: 503 });\n            const key = `${signed.signer.slice(0, 8)}… sig ${signed.sig.slice(0, 8)}…`;\n            const run =", "const key = `${signed.signer.slice(0, 8)}… sig ${signed.sig.slice(0, 8)}…`;\n            const run ="],
      ["entries accept negative cursor", "after < 0 ||", ""],
    ],
  },
  {
    file: "src/domain/swarm.ts",
    test: "src/application/swarm.test.ts",
    mutations: [
      ["fix plan by any role", "if (actor.role !== \"coordinator\") throw new SwarmError(\"forbidden\", \"only the coordinator plans fix work\");", ""],
      ["fix plan outside integrating", "if (run.state !== \"integrating\") throw new SwarmError(\"state\", `run ${run.id} is ${run.state}; fix work", "if (false) throw new SwarmError(\"state\", `run ${run.id} is ${run.state}; fix work"],
      ["fix limit ignored", "if (rounds >= run.task.limits.maxFixRounds) throw", "if (false) throw"],
      ["fix ids reused", "if (clash) throw new SwarmError(\"invalid\", `unit id ${clash.id} is already used", "if (false) throw new SwarmError(\"invalid\", `unit id ${clash.id} is already used"],
      ["fix reject restarts decomposing", "u.state === \"integrated\") ? \"integrating\" : rule.to", "u.state === \"integrated\") ? rule.to : rule.to"],
    ],
  },
  {
    file: "src/application/swarm.ts",
    test: "src/application/swarm.test.ts",
    mutations: [
      ["reject drops integrated work", "if (u.state !== \"offered\") continue;", "if (u.state === \"dropped\") continue;"],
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
