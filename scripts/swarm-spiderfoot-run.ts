// First real swarm run (spec section 7.1): Claude Code agents add unit tests for spiderfoot/tasks/ in
// kolezka/spiderfoottoe. One coordinator, up to three workers, one reviewer; maxAgents 5.
// Opt-in only: spends model tokens and pushes one branch to GitHub and opens a pull request (no merge).
// Usage: SWARM_SPIDERFOOT_RUN=1 bun scripts/swarm-spiderfoot-run.ts --python=/path/to/venv/bin/python [--model=sonnet] [--budget=8] [--no-pr]
// The script is the operator for this run: it starts incarnations, creates the run, answers the plan gate,
// checks ownership and tests itself, and only then approves and pushes. Agents work in their own clones of a
// local bare copy of the repository; only the script talks to GitHub, so agents hold no GitHub credentials.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, parseTokens, tokenLine } from "../src/auth.ts";
import { handleMcp } from "../src/mcp.ts";
import { SwarmStore } from "../src/data/swarm.ts";
import { swarmUseCases, type SwarmCaller } from "../src/application/swarm.ts";
import { pathsOutsideOwnership } from "../src/domain/swarm.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const MODEL = arg("model", "sonnet");
const BUDGET = Number(arg("budget", "8"));
const PY = arg("python", "");
const OPEN_PR = !process.argv.includes("--no-pr");
const REPO = "kolezka/spiderfoottoe";
const BASE_BRANCH = "master";
const claudeBin = process.env.CLAUDE_BIN ?? "claude";
const ghBin = process.env.GH_BIN ?? "gh";
const RUN_ID = arg("run", `sft-tasks-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`);
const ALLOWED = /^test\/unit\/test_tasks_[a-z_]+\.py$/;

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "fleet-control swarm", GIT_AUTHOR_EMAIL: "swarm@fleet-control.invalid", GIT_COMMITTER_NAME: "fleet-control swarm", GIT_COMMITTER_EMAIL: "swarm@fleet-control.invalid" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} in ${cwd}: exit ${code}\n${err}`);
  return out.trim();
}

type AgentResult = { name: string; exit: number; isError: unknown; costUsd: number; turns: unknown; result: string; stderrTail: string };

// Allowed shell commands are matched by prefix, so chained or wrapped commands are denied.
const SHELL_RULE = "Shell rule: run every command on its own, exactly as named (git ... or the full python path). No &&, ;, |, cd, env variables or redirects. If a command is denied, run it again in that plain form; give up only if the plain form is denied too.";

async function runClaude(name: string, cwd: string, mcpConfig: string, prompt: string, tools: string[], seconds = 1800): Promise<AgentResult> {
  const p = Bun.spawn([claudeBin, "-p", `${prompt}\n${SHELL_RULE}`, "--model", MODEL, "--mcp-config", mcpConfig, "--strict-mcp-config",
    "--permission-mode", "dontAsk", "--allowedTools", tools.join(","), "--disallowedTools", "WebFetch,WebSearch,Task,NotebookEdit",
    "--output-format", "json", "--max-turns", "120", "--max-budget-usd", String(BUDGET), "--no-session-persistence"],
    { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", USER: process.env.USER ?? "", TERM: "dumb" } });
  const timer = setTimeout(() => p.kill(), seconds * 1000);
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  let parsed: { is_error?: unknown; total_cost_usd?: number; num_turns?: unknown; result?: string } = {};
  try { parsed = JSON.parse(out); } catch { parsed = { is_error: "unparsed", result: out.slice(-500) }; }
  console.error(`[${new Date().toISOString()}] ${name}: exit ${exit}, cost ${parsed.total_cost_usd ?? 0}`);
  return { name, exit, isError: parsed.is_error, costUsd: parsed.total_cost_usd ?? 0, turns: parsed.num_turns, result: String(parsed.result ?? "").slice(-1200), stderrTail: err.slice(-500) };
}

const MCP = (tools: string[]) => tools.map((t) => `mcp__swarm__${t}`);
const git = (sub: string) => `Bash(git ${sub}:*)`;

function pytest(cwd: string, files: string[]) {
  const p = Bun.spawnSync([PY, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-o", "log_cli=false", ...files, "--cov=spiderfoot/tasks", "--cov-report=term"], { cwd, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString() + p.stderr.toString();
  const cov = Object.fromEntries([...out.matchAll(/^spiderfoot\/tasks\/(\w+)\.py\s+\d+\s+\d+\s+(\d+)%/gm)].map((m) => [m[1]!, Number(m[2])]));
  return { exit: p.exitCode, summary: out.match(/^=+ (.*(passed|failed|error).*) =+$/m)?.[1] ?? out.slice(-300), cov };
}

export async function runSpiderfootSwarm() {
  if (!PY) throw new Error("pass --python=<venv python with test/requirements.txt installed>");
  const dir = await mkdtemp(join(tmpdir(), "swarm-sft-"));
  console.error(`work dir ${dir}`);
  const agentToken = randomBytes(32).toString("base64url");
  const db = new Database(join(dir, "swarm.sqlite"));
  const swarm = swarmUseCases(new SwarmStore(db));
  const op: SwarmCaller = { kind: "operator", name: "operator (run script)" };
  const auth = new Auth(parseTokens(tokenLine("sft-agents", agentToken, "agent")));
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
  const spend = (a: AgentResult) => { agents.push(a); if (a.costUsd > 0) swarm.recordSpend(op, RUN_ID, null, a.costUsd, a.name); };
  try {
    // Local bare copy of GitHub master; agents push their branches here.
    const remote = join(dir, "remote.git");
    await sh(dir, "git", "clone", "-q", "--bare", "--single-branch", "-b", BASE_BRANCH, `https://github.com/${REPO}.git`, remote);
    const base = await sh(remote, "git", "rev-parse", BASE_BRANCH);
    const clone = async (name: string) => { const d = join(dir, name); await sh(dir, "git", "clone", "-q", remote, d); return d; };
    const check = await clone("operator");
    const baseFiles = (await sh(check, "git", "ls-files", "test/unit")).split("\n").filter((p) => ALLOWED.test(p));
    const before = pytest(check, baseFiles);
    if (before.exit !== 0) throw new Error(`baseline task tests fail: ${before.summary}`);
    const covText = Object.entries(before.cov).map(([m, c]) => `${m}.py ${c}%`).join(", ");

    const mcpConfig = join(dir, "mcp.json");
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { swarm: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${agentToken}` } } } }), { mode: 0o600 });

    const cred = (n: string) => { const c = swarm.startIncarnation(op, n); return { agent: n, incarnation: c.incarnation, token: c.token }; };
    const coord = cred("coord");
    const rev = cred("rev");
    const workers = ["w1", "w2", "w3"].map(cred);
    swarm.createRun(op, { runId: RUN_ID, coordinator: "coord", reviewer: "rev", task: {
      id: "spiderfoot-tasks-tests", title: "Add unit tests for spiderfoot/tasks/",
      acceptance: ["only test/unit/test_tasks_*.py files change", "all task tests pass", "line coverage of each targeted module rises", "no network, no real Celery broker, no sleeps"],
      repository: `https://github.com/${REPO}`, baseCommit: base, labels: ["tests", "first-real-run"],
      limits: { maxAgents: 5, maxWallHours: 6, maxSpendUsd: 80, maxFixRounds: 1 },
    } });
    const credText = (c: { agent: string; incarnation: string; token: string }) => `agent "${c.agent}", incarnation "${c.incarnation}", token "${c.token}"`;
    const pyTest = `Bash(${PY} -m pytest:*)`;
    const coordTools = [...MCP(["swarm_coordinator_claim", "swarm_coordinator_renew", "swarm_decomposition_propose", "swarm_unit_assign", "swarm_unit_verify", "swarm_unit_integrate", "swarm_run_move", "swarm_run_inspect", "swarm_events"]),
      "Read", "Glob", "Grep", git("status"), git("log"), git("diff"), git("fetch"), git("checkout"), git("merge"), git("push"), git("rev-parse"), git("branch"), pyTest];

    // 1. Coordinator decomposes.
    const coordDir = await clone("coord");
    spend(await runClaude("coord-decompose", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${RUN_ID}". Task: add unit tests for spiderfoot/tasks/ in ${REPO}. Your credentials: ${credText(coord)}.`,
      "Use only the swarm MCP tools, Read/Glob/Grep and the allowed git and pytest commands. Your working directory is a clone of the repository.",
      `Current line coverage of spiderfoot/tasks with the existing tests: ${covText}.`,
      "1. Call swarm_coordinator_claim with seconds 900. Note coordinatorEpoch.",
      "2. Read spiderfoot/tasks/*.py and test/unit/test_tasks_*.py to see what is untested.",
      "3. Propose two or three units with swarm_decomposition_propose that raise coverage where it is lowest (scan.py, report.py and agents.py first).",
      "   Each unit owns one or two existing files named test/unit/test_tasks_<module>.py and nothing else (no product code, no conftest, no other tests).",
      `   No two units share a file. dependsOn []. verify is the pytest command for its files, for example "${PY} -m pytest -q -p no:cacheprovider -o log_cli=false test/unit/test_tasks_scan.py".`,
      "   The title says which functions or branches to cover.",
      "4. Stop after the proposal. Finish with one line: PROPOSED <unit ids>.",
    ].join("\n"), coordTools));
    let view = swarm.inspect(RUN_ID);
    if (view.run.state !== "awaiting_decomposition_gate") throw new Error(`after decomposition the run is ${view.run.state}`);
    const planProblems = view.units.flatMap((u) => u.ownedPaths.filter((p) => !ALLOWED.test(p)).map((p) => `${u.id}: ${p}`));
    if (view.units.length < 1 || view.units.length > 3 || planProblems.length) {
      swarm.move(op, RUN_ID, "reject_decomposition", null, `operator: plan outside the task (${planProblems.join(", ") || `${view.units.length} units`})`);
      throw new Error(`plan refused: ${planProblems.join(", ") || `${view.units.length} units`}`);
    }
    swarm.move(op, RUN_ID, "approve_decomposition", null, "operator: units own only test/unit/test_tasks_*.py files");
    view = swarm.inspect(RUN_ID);

    // 2. Coordinator assigns.
    const assignments = view.units.map((u, i) => ({ unit: u.id, w: workers[i]! }));
    spend(await runClaude("coord-assign", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${RUN_ID}". Credentials: ${credText(coord)}. Coordinator epoch: ${view.run.coordinatorEpoch}.`,
      "1. Call swarm_coordinator_renew with seconds 900.",
      ...assignments.map((a) => `2. Call swarm_unit_assign for unit "${a.unit}" with toAgent "${a.w.agent}", toIncarnation "${a.w.incarnation}", seconds 900, and your credentials and epoch.`),
      "Do nothing else. Finish with one line: ASSIGNED.",
    ].join("\n"), coordTools));
    view = swarm.inspect(RUN_ID);
    if (!view.units.every((u) => u.state === "leased")) throw new Error(`after assignment: ${view.units.map((u) => `${u.id}=${u.state}`).join(", ")}`);

    // 3. Workers in parallel, each in its own clone.
    const workerTools = [...MCP(["swarm_unit_start", "swarm_unit_heartbeat", "swarm_unit_submit", "swarm_run_inspect"]),
      "Read", "Edit", "Write", "Glob", "Grep", git("status"), git("diff"), git("checkout"), git("add"), git("commit"), git("push"), git("rev-parse"), pyTest];
    const results = await Promise.all(assignments.map(async (a) => {
      const u = view.units.find((x) => x.id === a.unit)!;
      const d = await clone(a.w.agent);
      return runClaude(`worker-${a.w.agent}`, d, mcpConfig, [
        `You are worker ${a.w.agent} in swarm run "${RUN_ID}" on ${REPO}. Credentials: ${credText(a.w)}. Your unit: "${u.id}": ${u.title}. Unit epoch ${u.epoch}.`,
        `You may change only: ${u.ownedPaths.join(", ")}. Do not change product code, other tests, conftest or config. Verification: ${u.verify}.`,
        "Write focused pytest tests: mock Celery, the database, HTTP and the filesystem; no network, no sleeps, no reliance on test order. Keep the existing tests.",
        "Each test asserts behaviour (return values, calls, raised errors), not only that code ran.",
        "1. Call swarm_unit_start with your credentials, runId, unitId and epoch. The lease lasts 900 s: call swarm_unit_heartbeat with seconds 900 about every 8 minutes of work.",
        `2. git checkout -b swarm/${RUN_ID}/${u.id}. Add the tests. Run the verification until it passes, and also with --cov=spiderfoot/tasks --cov-report=term to see coverage rise.`,
        `3. git add only your owned paths, git commit -m "test(tasks): ${u.title.replaceAll('"', "'").slice(0, 60)}", git push -u origin swarm/${RUN_ID}/${u.id}. Get the full commit id with git rev-parse HEAD.`,
        "4. Call swarm_unit_submit with branch, the full 40-character commit id and the pytest summary and coverage lines as evidence.",
        "Finish with one line: SUBMITTED <commit>.",
      ].join("\n"), workerTools);
    }));
    results.forEach(spend);
    view = swarm.inspect(RUN_ID);
    if (!view.units.every((u) => u.state === "submitted")) throw new Error(`after workers: ${view.units.map((u) => `${u.id}=${u.state}`).join(", ")}`);

    // Ownership check by the operator, independent of the agents' own reports.
    const outside: Record<string, string[]> = {};
    for (const u of view.units) {
      await sh(check, "git", "fetch", "-q", "origin", u.branch!);
      const changed = (await sh(check, "git", "diff", "--name-only", base, u.commit!)).split("\n").filter(Boolean);
      outside[u.id] = [...pathsOutsideOwnership(u, changed), ...changed.filter((p) => !ALLOWED.test(p))];
    }
    if (Object.values(outside).some((o) => o.length)) throw new Error(`ownership violations: ${JSON.stringify(outside)}`);

    // 4. Coordinator verifies, integrates and requests review.
    const integration = `swarm/${RUN_ID}/integration`;
    const unitLines = view.units.map((u) => `- ${u.id}: branch ${u.branch}, commit ${u.commit}, unit epoch ${u.epoch}, verify: ${u.verify}`);
    spend(await runClaude("coord-integrate", coordDir, mcpConfig, [
      `You are the coordinator of swarm run "${RUN_ID}". Credentials: ${credText(coord)}. Coordinator epoch: ${view.run.coordinatorEpoch}.`,
      "Submitted units:", ...unitLines,
      "1. Call swarm_coordinator_renew with seconds 900.",
      "2. For each unit: git fetch origin, git checkout --detach <commit>, run its verify command yourself, and call swarm_unit_verify with that commit, passed true or false, and the output as evidence.",
      "3. If all passed: call swarm_run_move with role coordinator, move start_integration. If any failed, stop and say which.",
      `4. git checkout -b ${integration} origin/${BASE_BRANCH}. For each unit: git merge --no-ff --no-edit <commit>; after each merge take git rev-parse HEAD and call swarm_unit_integrate with that mergeCommit.`,
      `5. Run ${PY} -m pytest -q -p no:cacheprovider -o log_cli=false test/unit/ -k tasks on the integration branch. git push origin ${integration}.`,
      "6. Call swarm_run_move with role coordinator, move request_review, with a note on what you merged and the test result.",
      "Finish with one line: REVIEW_REQUESTED <integration head>.",
    ].join("\n"), coordTools));
    view = swarm.inspect(RUN_ID);
    if (view.run.state !== "reviewing") throw new Error(`after integration the run is ${view.run.state}`);

    // 5. Reviewer.
    const revDir = await clone("rev");
    spend(await runClaude("reviewer", revDir, mcpConfig, [
      `You are the reviewer of swarm run "${RUN_ID}" on ${REPO}. Credentials: ${credText(rev)}. You did no work on this run.`,
      `Task: add unit tests for spiderfoot/tasks/; only test/unit/test_tasks_*.py may change. Base commit ${base}; the integration branch is origin/${integration}.`,
      `1. git fetch origin, git checkout --detach origin/${integration}, git diff ${base} HEAD. Read every new test.`,
      `2. Run ${PY} -m pytest -q -p no:cacheprovider -o log_cli=false test/unit/ -k tasks --cov=spiderfoot/tasks --cov-report=term.`,
      "3. Check: tests assert behaviour, mock external systems, have no sleeps or network, do not depend on order, and only allowed files changed.",
      "4. Call swarm_run_move with role reviewer, move review_passed if all holds, otherwise review_failed. Put your findings in note.",
      "Finish with one line: REVIEW <passed|failed>.",
    ].join("\n"), [...MCP(["swarm_run_move", "swarm_run_inspect"]), "Read", "Glob", "Grep", git("fetch"), git("checkout"), git("diff"), git("log"), pyTest]));
    view = swarm.inspect(RUN_ID);

    // Independent check by the operator, then approval, push and pull request.
    await sh(check, "git", "fetch", "-q", "origin", integration);
    await sh(check, "git", "checkout", "-q", "--detach", "FETCH_HEAD");
    const head = await sh(check, "git", "rev-parse", "HEAD");
    const changed = (await sh(check, "git", "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
    const badPaths = changed.filter((p) => !ALLOWED.test(p));
    const taskFiles = (await sh(check, "git", "ls-files", "test/unit")).split("\n").filter((p) => ALLOWED.test(p));
    const after = pytest(check, taskFiles);
    const twice = pytest(check, taskFiles.slice().reverse());
    const covUp = Object.keys(before.cov).filter((m) => (after.cov[m] ?? 0) > (before.cov[m] ?? 0));
    const independent = { head, changed, badPaths, before: before.cov, after: after.cov, afterSummary: after.summary, afterExit: after.exit, reversedExit: twice.exit, coverageRose: covUp };
    let pr: string | null = null;
    if (view.run.state === "awaiting_approval" && after.exit === 0 && twice.exit === 0 && badPaths.length === 0 && covUp.length > 0) {
      swarm.move(op, RUN_ID, "approve", null, `operator: independent pytest passed, coverage rose in ${covUp.join(", ")}; opening a pull request, no merge`);
      if (OPEN_PR) {
        await sh(check, "git", "push", "-q", `git@github.com:${REPO}.git`, `HEAD:refs/heads/${integration}`);
        const units = swarm.inspect(RUN_ID).units;
        const body = [
          `Unit tests for \`spiderfoot/tasks/\`, written by a Fleet Control swarm run (\`${RUN_ID}\`): one coordinator, ${units.length} workers and one reviewer, all Claude ${MODEL}, each in its own clone. Only \`test/unit/test_tasks_*.py\` changed. No product code changed.`,
          "",
          "Line coverage of `spiderfoot/tasks` (operator's own pytest run, Python from the test requirements):",
          "",
          "| module | before | after |", "| --- | --- | --- |",
          ...Object.keys(before.cov).map((m) => `| ${m}.py | ${before.cov[m]}% | ${after.cov[m] ?? "?"}% |`),
          "",
          `pytest: ${after.summary}. Also passed with the files in reverse order.`,
          "",
          "Units:", ...units.map((u) => `- \`${u.id}\`: ${u.title} (${u.ownedPaths.join(", ")})`),
          "",
          "The swarm reviewer passed it; that reviewer is the same model family as the workers. Needs a human review before merge.",
        ].join("\n");
        pr = await sh(check, ghBin, "pr", "create", "-R", REPO, "--base", BASE_BRANCH, "--head", integration, "--title", "test(tasks): add unit tests for spiderfoot/tasks", "--body", body);
      }
    }
    const final = swarm.inspect(RUN_ID);
    return {
      ok: final.run.state === "approved" && (pr !== null || !OPEN_PR), runId: RUN_ID, runState: final.run.state, pr, independent,
      units: final.units.map((u) => ({ id: u.id, title: u.title, ownedPaths: u.ownedPaths, state: u.state, branch: u.branch, commit: u.commit, mergeCommit: u.mergeCommit })),
      spentUsdRecorded: final.run.spentUsd, costUsd: agents.reduce((s, a) => s + a.costUsd, 0), agents,
      events: swarm.events(0, 1000, RUN_ID).map((e) => `${e.kind}:${e.actor}:${e.detail.slice(0, 160)}`),
    };
  } catch (e) {
    let state: unknown = null;
    try { state = swarm.inspect(RUN_ID); } catch { /* run not created */ }
    return { ok: false, error: e instanceof Error ? e.message : String(e), costUsd: agents.reduce((s, a) => s + a.costUsd, 0), agents, state, events: swarm.events(0, 1000, RUN_ID).map((x) => `${x.kind}:${x.actor}:${x.detail.slice(0, 200)}`) };
  } finally {
    server.stop(true);
    db.close();
    console.error(`kept ${dir}`);
  }
}

if (import.meta.main) {
  if (process.env.SWARM_SPIDERFOOT_RUN !== "1") { console.error("set SWARM_SPIDERFOOT_RUN=1 (spends model tokens, pushes a branch and opens a PR)"); process.exit(2); }
  let result: Awaited<ReturnType<typeof runSpiderfootSwarm>> | { ok: false; error: string };
  try { result = await runSpiderfootSwarm(); } catch (e) { result = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
