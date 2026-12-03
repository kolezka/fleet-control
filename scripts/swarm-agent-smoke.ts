// Real-agent swarm smoke (spec phase 2): one coordinator, three workers and one reviewer, all Claude Code
// processes, run one task on a fixture repository through the swarm MCP tools with bearer auth.
// Opt-in only: spends model tokens. Usage: SWARM_AGENT_SMOKE=1 bun scripts/swarm-agent-smoke.ts [--model=sonnet] [--budget=3]
// The script is the test operator: it starts incarnations, creates the run and answers the gates for this
// fixture only. The "GitHub" remote is a local bare repository; task.repository is a placeholder URL.
// Agents get Read/Edit/Write plus a short list of git and python commands, in their own clone only.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, parseTokens, tokenLine } from "../src/auth.ts";
import { handleMcp } from "../src/mcp.ts";
import { SwarmStore } from "../src/data/swarm.ts";
import { swarmUseCases, type SwarmCaller } from "../src/application/swarm.ts";
import { pathsOutsideOwnership } from "../src/domain/swarm.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const MODEL = arg("model", "sonnet");
const BUDGET = Number(arg("budget", "3"));
const claudeBin = process.env.CLAUDE_BIN ?? "claude";

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} in ${cwd}: exit ${code}\n${err}`);
  return out.trim();
}

// Three independent modules with failing tests. Each can be done without touching the others.
const FIXTURE: Record<string, string> = {
  "README.md": "Small fixture. Implement the stubs in calc/ so `python3 -m unittest discover -s tests` passes. Do not edit tests.\n",
  "calc/__init__.py": "",
  "calc/stats.py": "def mean(xs):\n    raise NotImplementedError\n\n\ndef median(xs):\n    raise NotImplementedError\n",
  "calc/text.py": "def slugify(s):\n    \"\"\"Lowercase, keep [a-z0-9], join runs of anything else with one '-', strip '-' at both ends.\"\"\"\n    raise NotImplementedError\n",
  "calc/dates.py": "def is_leap(year):\n    raise NotImplementedError\n",
  "tests/__init__.py": "",
  "tests/test_stats.py": "import unittest\nfrom calc.stats import mean, median\n\n\nclass T(unittest.TestCase):\n    def test_mean(self):\n        self.assertEqual(mean([1, 2, 3, 4]), 2.5)\n\n    def test_median(self):\n        self.assertEqual(median([3, 1, 2]), 2)\n        self.assertEqual(median([4, 1, 3, 2]), 2.5)\n\n    def test_empty(self):\n        with self.assertRaises(ValueError):\n            mean([])\n",
  "tests/test_text.py": "import unittest\nfrom calc.text import slugify\n\n\nclass T(unittest.TestCase):\n    def test_slug(self):\n        self.assertEqual(slugify('  Hello, World!! '), 'hello-world')\n        self.assertEqual(slugify('a__b--c'), 'a-b-c')\n        self.assertEqual(slugify('***'), '')\n",
  "tests/test_dates.py": "import unittest\nfrom calc.dates import is_leap\n\n\nclass T(unittest.TestCase):\n    def test_leap(self):\n        self.assertTrue(is_leap(2024))\n        self.assertFalse(is_leap(1900))\n        self.assertTrue(is_leap(2000))\n        self.assertFalse(is_leap(2023))\n",
};

type AgentResult = { name: string; exit: number; isError: unknown; costUsd: number; turns: unknown; result: string; stderrTail: string };

async function runClaude(name: string, cwd: string, mcpConfig: string, prompt: string, tools: string[], seconds = 900): Promise<AgentResult> {
  const p = Bun.spawn([claudeBin, "-p", prompt, "--model", MODEL, "--mcp-config", mcpConfig, "--strict-mcp-config",
    "--permission-mode", "dontAsk", "--allowedTools", tools.join(","), "--disallowedTools", "WebFetch,WebSearch,Task,NotebookEdit",
    "--output-format", "json", "--max-turns", "60", "--max-budget-usd", String(BUDGET), "--no-session-persistence"],
    { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", USER: process.env.USER ?? "", TERM: "dumb" } });
  const timer = setTimeout(() => p.kill(), seconds * 1000);
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  let parsed: { is_error?: unknown; total_cost_usd?: number; num_turns?: unknown; result?: string } = {};
  try { parsed = JSON.parse(out); } catch { parsed = { is_error: "unparsed", result: out.slice(-500) }; }
  return { name, exit, isError: parsed.is_error, costUsd: parsed.total_cost_usd ?? 0, turns: parsed.num_turns, result: String(parsed.result ?? "").slice(-800), stderrTail: err.slice(-500) };
}

const MCP = (tools: string[]) => tools.map((t) => `mcp__swarm__${t}`);
const git = (sub: string) => `Bash(git ${sub}:*)`;

export async function runSwarmSmoke() {
  const dir = await mkdtemp(join(tmpdir(), "swarm-smoke-"));
  const agentToken = randomBytes(32).toString("base64url");
  const db = new Database(join(dir, "swarm.sqlite"));
  const swarm = swarmUseCases(new SwarmStore(db));
  const op: SwarmCaller = { kind: "operator", name: "smoke-operator" };
  const auth = new Auth(parseTokens(tokenLine("smoke-agents", agentToken, "agent")));
  let port = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req): Promise<Response> {
      const who = auth.principal(req);
      if (!who) return new Response("unauthorized", { status: 401 });
      return handleMcp(req, { commands: {} as never, deliverer: {} as never, swarm }, [`127.0.0.1:${port}`], who);
    },
  });
  port = server.port!;
  const agents: AgentResult[] = [];
  try {
    // Fixture repository and its "remote".
    const remote = join(dir, "remote.git");
    const seed = join(dir, "seed");
    await mkdir(seed);
    for (const [path, body] of Object.entries(FIXTURE)) { await mkdir(join(seed, path, ".."), { recursive: true }); await writeFile(join(seed, path), body); }
    await sh(seed, "git", "init", "-q", "-b", "main");
    await sh(seed, "git", "add", ".");
    await sh(seed, "git", "commit", "-q", "-m", "fixture");
    await sh(dir, "git", "clone", "-q", "--bare", seed, remote);
    const base = await sh(seed, "git", "rev-parse", "HEAD");
    const clone = async (name: string) => { const d = join(dir, name); await sh(dir, "git", "clone", "-q", remote, d); return d; };

    const mcpConfig = join(dir, "mcp.json");
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { swarm: { type: "http", url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: `Bearer ${agentToken}` } } } }), { mode: 0o600 });

    const names = { coord: "coord", rev: "rev", workers: ["w1", "w2", "w3"] };
    const cred = (n: string) => { const c = swarm.startIncarnation(op, n); return { agent: n, incarnation: c.incarnation, token: c.token }; };
    const coord = cred(names.coord);
    const rev = cred(names.rev);
    const workers = names.workers.map(cred);
    const runId = "smoke1";
    swarm.createRun(op, { runId, coordinator: names.coord, reviewer: names.rev, task: {
      id: "fixture-calc", title: "Implement the calc stubs", acceptance: ["python3 -m unittest discover -s tests passes", "tests are not edited"],
      repository: "https://github.com/fleet-control-smoke/calc-fixture", baseCommit: base, labels: ["smoke"], limits: { maxAgents: 5, maxWallHours: 2, maxSpendUsd: 25, maxFixRounds: 1 },
    } });
    const credText = (c: { agent: string; incarnation: string; token: string }) => `agent "${c.agent}", incarnation "${c.incarnation}", token "${c.token}"`;
    const coordTools = [...MCP(["swarm_coordinator_claim", "swarm_coordinator_renew", "swarm_decomposition_propose", "swarm_unit_assign", "swarm_unit_verify", "swarm_unit_integrate", "swarm_run_move", "swarm_run_inspect", "swarm_events"]),
      "Read", "Glob", "Grep", git("status"), git("log"), git("diff"), git("fetch"), git("checkout"), git("merge"), git("push"), git("rev-parse"), git("branch"), "Bash(python3 -m unittest:*)"];

    // 1. Coordinator decomposes.
    const coordDir = await clone("coord");
    const spend = (a: AgentResult) => { agents.push(a); if (a.costUsd > 0) swarm.recordSpend(op, runId, null, a.costUsd, `${a.name}`); };
    spend(await runClaude("coord-decompose", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${runId}" in a local smoke test. Your credentials: ${credText(coord)}.`,
      "Use only the swarm MCP tools, Read/Glob/Grep and the allowed git/python commands. Your working directory is a clone of the task repository.",
      "1. Call swarm_coordinator_claim with seconds 900. Note coordinatorEpoch.",
      "2. Read README.md, calc/ and tests/. Propose exactly three units with swarm_decomposition_propose, one per module:",
      "   ids u-stats, u-text, u-dates; ownedPaths only the module file (for example [\"calc/stats.py\"]); dependsOn []; verify the matching command, e.g. \"python3 -m unittest tests.test_stats\".",
      "3. Stop after the proposal. Finish with one line: PROPOSED <unit ids>.",
    ].join("\n"), coordTools));
    let view = swarm.inspect(runId);
    if (view.run.state !== "awaiting_decomposition_gate") throw new Error(`after decomposition the run is ${view.run.state}`);
    swarm.move(op, runId, "approve_decomposition", null, "smoke test operator: fixture run");

    // 2. Coordinator assigns.
    const assignments = view.units.map((u, i) => ({ unit: u.id, w: workers[i]! }));
    spend(await runClaude("coord-assign", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${runId}". Credentials: ${credText(coord)}. Coordinator epoch: ${view.run.coordinatorEpoch}.`,
      "1. Call swarm_coordinator_renew with seconds 900.",
      ...assignments.map((a) => `2. Call swarm_unit_assign for unit "${a.unit}" with toAgent "${a.w.agent}", toIncarnation "${a.w.incarnation}", seconds 900, and your credentials and epoch.`),
      "Do nothing else. Finish with one line: ASSIGNED.",
    ].join("\n"), coordTools));
    view = swarm.inspect(runId);
    if (!view.units.every((u) => u.state === "leased")) throw new Error(`after assignment: ${view.units.map((u) => `${u.id}=${u.state}`).join(", ")}`);

    // 3. Workers in parallel, each in its own clone.
    const workerTools = [...MCP(["swarm_unit_start", "swarm_unit_heartbeat", "swarm_unit_submit", "swarm_run_inspect"]),
      "Read", "Edit", "Write", "Glob", "Grep", git("status"), git("diff"), git("checkout"), git("add"), git("commit"), git("push"), git("rev-parse"), "Bash(python3 -m unittest:*)"];
    const results = await Promise.all(assignments.map(async (a) => {
      const u = view.units.find((x) => x.id === a.unit)!;
      const d = await clone(a.w.agent);
      return runClaude(`worker-${a.w.agent}`, d, mcpConfig, [
        `You are worker ${a.w.agent} in swarm run "${runId}". Credentials: ${credText(a.w)}. Your unit: "${u.id}" (${u.title}), unit epoch ${u.epoch}.`,
        `You may change only: ${u.ownedPaths.join(", ")}. Verification: ${u.verify}. Never edit tests.`,
        "1. Call swarm_unit_start with your credentials, runId, unitId and epoch.",
        `2. git checkout -b ${a.w.agent}/${u.id}. Implement the unit. Run the verification until it passes.`,
        `3. git add only your owned paths, git commit -m "${u.id}", git push -u origin ${a.w.agent}/${u.id}. Get the full commit id with git rev-parse HEAD.`,
        "4. Call swarm_unit_submit with branch, the full 40-character commit id and the test output summary as evidence.",
        "Finish with one line: SUBMITTED <commit>.",
      ].join("\n"), workerTools);
    }));
    results.forEach(spend);
    view = swarm.inspect(runId);
    if (!view.units.every((u) => u.state === "submitted")) throw new Error(`after workers: ${view.units.map((u) => `${u.id}=${u.state}`).join(", ")}`);

    // Ownership check by the operator, independent of the agents' own reports.
    const outside: Record<string, string[]> = {};
    for (const u of view.units) {
      await sh(seed, "git", "fetch", "-q", remote, `${u.branch}:${u.branch}`);
      const changed = (await sh(seed, "git", "diff", "--name-only", base, u.commit!)).split("\n").filter(Boolean);
      outside[u.id] = pathsOutsideOwnership(u, changed);
    }

    // 4. Coordinator verifies, integrates and requests review.
    const unitLines = view.units.map((u) => `- ${u.id}: branch ${u.branch}, commit ${u.commit}, unit epoch ${u.epoch}, verify: ${u.verify}`);
    spend(await runClaude("coord-integrate", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${runId}". Credentials: ${credText(coord)}. Coordinator epoch: ${view.run.coordinatorEpoch}.`,
      "Submitted units:", ...unitLines,
      "1. Call swarm_coordinator_renew with seconds 900.",
      "2. For each unit: git fetch origin, git checkout --detach <commit>, run its verify command yourself, and call swarm_unit_verify with that commit, passed true or false, and the output as evidence.",
      "3. If all passed: call swarm_run_move with role coordinator, move start_integration.",
      "4. git checkout -b integration origin/main. For each unit: git merge --no-ff --no-edit <commit>; after each merge take git rev-parse HEAD and call swarm_unit_integrate with that mergeCommit.",
      "5. Run python3 -m unittest discover -s tests on the integration branch. git push origin integration.",
      "6. Call swarm_run_move with role coordinator, move request_review, with a note on what you merged and the test result.",
      "Finish with one line: REVIEW_REQUESTED <integration head>.",
    ].join("\n"), coordTools));
    view = swarm.inspect(runId);
    if (view.run.state !== "reviewing") throw new Error(`after integration the run is ${view.run.state}`);

    // 5. Reviewer.
    const revDir = await clone("rev");
    spend(await runClaude("reviewer", revDir, mcpConfig, [
      `You are the reviewer of swarm run "${runId}". Credentials: ${credText(rev)}. You did no work on this run.`,
      `Task: implement the calc stubs; tests must pass and must not be edited. Base commit ${base}; the integration branch is origin/integration.`,
      `1. git fetch origin, git checkout --detach origin/integration, git diff ${base} HEAD. Read the changes.`,
      "2. Run python3 -m unittest discover -s tests.",
      "3. Call swarm_run_move with role reviewer, move review_passed if the change is correct, tests pass and no test file changed; otherwise review_failed. Put your findings in note.",
      "Finish with one line: REVIEW <passed|failed>.",
    ].join("\n"), [...MCP(["swarm_run_move", "swarm_run_inspect"]), "Read", "Glob", "Grep", git("fetch"), git("checkout"), git("diff"), git("log"), "Bash(python3 -m unittest:*)"]));
    view = swarm.inspect(runId);

    // Independent check of the integrated result by the operator.
    const check = join(dir, "check");
    await sh(dir, "git", "clone", "-q", "-b", "integration", remote, check);
    const testRun = Bun.spawnSync(["python3", "-m", "unittest", "discover", "-s", "tests"], { cwd: check, stdout: "pipe", stderr: "pipe" });
    const testsChanged = (await sh(check, "git", "diff", "--name-only", base, "HEAD", "--", "tests")).split("\n").filter(Boolean);
    let approved = false;
    if (view.run.state === "awaiting_approval" && testRun.exitCode === 0 && testsChanged.length === 0 && Object.values(outside).every((o) => o.length === 0)) {
      swarm.move(op, runId, "approve", null, "smoke test operator: independent tests passed on integration");
      approved = true;
    }
    const final = swarm.inspect(runId);
    const events = swarm.events(0, 1000, runId).map((e) => `${e.kind}:${e.actor}`);
    const cost = agents.reduce((s, a) => s + a.costUsd, 0);
    return {
      ok: approved && final.run.state === "approved" && final.units.every((u) => u.state === "integrated" && u.mergeCommit),
      runState: final.run.state, units: final.units.map((u) => ({ id: u.id, state: u.state, branch: u.branch, commit: u.commit, verifiedCommit: u.verifiedCommit, mergeCommit: u.mergeCommit })),
      ownershipViolations: outside, independentTests: { exit: testRun.exitCode, tail: (testRun.stderr.toString() + testRun.stdout.toString()).slice(-300) }, testsChanged,
      spentUsdRecorded: final.run.spentUsd, costUsd: cost, agents, events,
    };
  } catch (e) {
    // A failed step still reports what was spent and what the run recorded.
    let state: unknown = null;
    try { state = swarm.inspect("smoke1"); } catch { /* run not created */ }
    return { ok: false, error: e instanceof Error ? e.message : String(e), costUsd: agents.reduce((s, a) => s + a.costUsd, 0), agents, state, events: swarm.events(0, 1000, "smoke1").map((x) => `${x.kind}:${x.actor}:${x.detail.slice(0, 200)}`) };
  } finally {
    server.stop(true);
    db.close();
    if (process.env.SWARM_SMOKE_KEEP !== "1") await rm(dir, { recursive: true, force: true });
    else console.error(`kept ${dir}`);
  }
}

if (import.meta.main) {
  if (process.env.SWARM_AGENT_SMOKE !== "1") { console.error("set SWARM_AGENT_SMOKE=1 (spends model tokens)"); process.exit(2); }
  let result: Awaited<ReturnType<typeof runSwarmSmoke>> | { ok: false; error: string };
  try { result = await runSwarmSmoke(); } catch (e) { result = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
