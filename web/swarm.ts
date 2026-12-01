// Swarm runs in the supervisor panel: parsing the host's answer and deciding which gate answers to offer.
// Pure functions only, so the rules are tested without a DOM.

export type SwarmUnitRow = { id: string; title: string; state: string; holder: string | null; epoch: number; branch: string | null; commit: string | null; mergeCommit: string | null; fixRounds: number };
export type SwarmRunRow = { id: string; title: string; state: string; coordinator: string; reviewer: string | null; spentUsd: number; maxSpendUsd: number; overBudget: boolean; agents: string[] };
export type SwarmEventRow = { seq: number; unitId: string | null; kind: string; actor: string; detail: string; at: string };
export type SwarmRunView = { run: SwarmRunRow; units: SwarmUnitRow[]; events: SwarmEventRow[] };
export type GateMove = "approve_decomposition" | "reject_decomposition" | "approve" | "reject" | "stop";

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const strOrNull = (v: unknown) => (str(v) ? v : null);

function parseRun(r: unknown): SwarmRunRow | null {
  const x = r as Record<string, unknown> | null;
  const task = x?.task as Record<string, unknown> | undefined;
  const limits = task?.limits as Record<string, unknown> | undefined;
  if (!x || !str(x.id) || !str(x.state) || !task || !str(task.title) || !limits || !num(limits.maxSpendUsd) || !num(x.spentUsd)) return null;
  if (!Array.isArray(x.agents) || !x.agents.every(str)) return null;
  return {
    id: x.id, title: task.title, state: x.state, coordinator: str(x.coordinatorAgent) ? x.coordinatorAgent : "",
    reviewer: strOrNull(x.reviewer), spentUsd: x.spentUsd, maxSpendUsd: limits.maxSpendUsd, overBudget: x.overBudget === true, agents: x.agents,
  };
}

export function parseRunList(body: unknown): SwarmRunRow[] | null {
  const b = body as { runs?: unknown } | null;
  if (!b || !Array.isArray(b.runs)) return null;
  const runs = b.runs.map(parseRun);
  return runs.every((r): r is SwarmRunRow => r !== null) ? runs : null;
}

export function parseRunView(body: unknown): SwarmRunView | null {
  const b = body as { run?: unknown; units?: unknown; events?: unknown } | null;
  if (!b || !Array.isArray(b.units) || !Array.isArray(b.events)) return null;
  const run = parseRun(b.run);
  if (!run) return null;
  const units: SwarmUnitRow[] = [];
  for (const u of b.units as Record<string, unknown>[]) {
    if (!u || !str(u.id) || !str(u.title) || !str(u.state) || !num(u.epoch)) return null;
    const lease = u.lease as { holder?: unknown } | null | undefined;
    units.push({ id: u.id, title: u.title, state: u.state, holder: lease && str(lease.holder) ? lease.holder : null, epoch: u.epoch, branch: strOrNull(u.branch), commit: strOrNull(u.commit), mergeCommit: strOrNull(u.mergeCommit), fixRounds: num(u.fixRounds) ? u.fixRounds : 0 });
  }
  const events: SwarmEventRow[] = [];
  for (const e of b.events as Record<string, unknown>[]) {
    if (!e || !num(e.seq) || !str(e.kind) || !str(e.actor) || !str(e.detail) || !str(e.at)) return null;
    events.push({ seq: e.seq, unitId: strOrNull(e.unitId), kind: e.kind, actor: e.actor, detail: e.detail, at: e.at });
  }
  return { run, units, events };
}

// The gate answers a person can give in this state. Coordinator and reviewer moves are never offered here.
export function gateMoves(state: string): GateMove[] {
  const open = !["approved", "stopped"].includes(state);
  const gate: GateMove[] = state === "awaiting_decomposition_gate" ? ["approve_decomposition", "reject_decomposition"]
    : state === "awaiting_approval" ? ["approve", "reject"] : [];
  return open ? [...gate, "stop"] : [];
}

export const GATE_LABEL: Record<GateMove, string> = {
  approve_decomposition: "Approve plan", reject_decomposition: "Reject plan", approve: "Approve result", reject: "Send back", stop: "Stop run",
};

// Destructive or final answers need the run id typed back, as for stopping an agent.
export const needsConfirm = (m: GateMove) => m === "stop" || m === "approve";

export const STATE_TEXT: Record<string, string> = {
  decomposing: "coordinator is planning", awaiting_decomposition_gate: "plan waits for your approval", running: "workers running",
  frozen: "frozen: coordinator lost, needs transfer", integrating: "integrating", reviewing: "under review",
  awaiting_approval: "result waits for your approval", approved: "approved", stopped: "stopped",
};
export const stateText = (s: string) => STATE_TEXT[s] ?? s;

// One line per unit for the panel. Commits are shortened; the full id is in the run view.
export function unitLine(u: SwarmUnitRow): string {
  const who = u.holder ? ` · ${u.holder}` : "";
  const commit = u.mergeCommit ? ` · merged ${u.mergeCommit.slice(0, 7)}` : u.commit ? ` · ${u.commit.slice(0, 7)}` : "";
  const fix = u.fixRounds ? ` · fix round ${u.fixRounds}` : "";
  return `${u.id}: ${u.state}${who}${commit}${fix}`;
}

export const spendLine = (r: SwarmRunRow) => `${r.spentUsd.toFixed(2)} of ${r.maxSpendUsd} USD${r.overBudget ? " · over budget, assignment needs you" : ""}`;
