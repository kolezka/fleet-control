// Central as a replica peer (spec 5.5). It pulls the operator-signed membership and every member's signed log
// from the hosts, checks each entry exactly as a host does (signature, member key for that seq, chain link),
// and keeps verified copies. It writes no chain and holds no authority: the operator inbox it serves is read
// from what hosts logged, and answers still go to the run's host as operator-signed decisions.
import { checkLink, parseEntry, type Head, type LogEntry } from "../../domain/ledger.ts";
import { acceptMembership, keyForEntry, MeshError, type Membership, type Signed } from "../../domain/mesh.ts";
import { verifySigned } from "../../data/host-key.ts";
import { entryHash } from "../../data/ledger.ts";
import type { MeshReplicaStore } from "../data/mesh-replica.ts";

export const REPLICA_PAGE = 200;
const GATE_STATES = new Set(["awaiting_decomposition_gate", "awaiting_approval"]);

export type ReplicaRound = { hosts: { host: string; appended: number; refused?: string; error?: string }[]; membership: number | null; errors: string[] };
export type InboxItem = { runId: string; host: string; seq: number; state: string; revision: number; title: string; spentUsd: number; at: string };

export function meshReplica(deps: { store: MeshReplicaStore; operatorKey: string; seeds: string[]; fetchJson: (url: string) => Promise<unknown> }) {
  const { store, operatorKey } = deps;
  let membership: Membership | null = null;

  const loadMembership = async () => {
    if (membership) return membership;
    const doc = await store.membership();
    // A stored membership signed by another key (the operator key changed) is ignored, as on hosts.
    if (doc) try { membership = acceptMembership(null, verifySigned(doc), operatorKey); } catch { membership = null; }
    return membership;
  };

  // Takes a newer operator-signed membership from a peer's snapshot. Returns an error text or null.
  const takeMembership = async (snapshot: unknown): Promise<string | null> => {
    const docs = (snapshot as { docs?: unknown } | null)?.docs;
    if (!Array.isArray(docs)) return "malformed snapshot";
    const doc = docs.find((d) => (d as { body?: { kind?: unknown } } | null)?.body?.kind === "membership");
    if (!doc) return null;
    const current = await loadMembership();
    let next: Membership;
    try { next = acceptMembership(current, verifySigned(doc), operatorKey); }
    catch (e) { return e instanceof MeshError && e.kind === "stale" ? null : `membership refused: ${e instanceof Error ? e.message : String(e)}`; }
    if (await store.saveMembership(doc as Signed<unknown>, next.version)) membership = next;
    return null;
  };

  const receiveOne = async (doc: unknown): Promise<"append" | "have"> => {
    const signed = verifySigned(doc);
    const entry: LogEntry = parseEntry(signed.body);
    const hash = entryHash(entry);
    const key = keyForEntry(membership, entry.host, entry.seq);
    return store.put({ ...signed, body: entry } as Signed<LogEntry>, hash, (head, held) => checkLink(head, held, entry, hash, signed.signer, key));
  };

  // Pulls one host's chain from one peer until the peer says there is no more, a refusal, or maxPages.
  const pullHost = async (peerUrl: string, host: string, maxPages: number) => {
    let appended = 0;
    for (let page = 0; page < maxPages; page++) {
      const after = (await store.head(host))?.seq ?? 0;
      const body = (await deps.fetchJson(new URL(`api/ledger/entries?host=${encodeURIComponent(host)}&after=${after}&limit=${REPLICA_PAGE}`, peerUrl).href)) as { entries?: unknown; more?: unknown } | null;
      if (!body || !Array.isArray(body.entries) || body.entries.length > REPLICA_PAGE || typeof body.more !== "boolean") throw new Error("malformed entries page");
      for (const d of body.entries) {
        try { if ((await receiveOne(d)) === "append") appended++; }
        catch (e) { return { appended, refused: e instanceof Error ? e.message : String(e) }; }
      }
      if (!body.more || !body.entries.length) break;
    }
    return { appended };
  };

  return {
    // One sync round: learn the membership (from members, or from seeds when none is held yet), then copy
    // every member's and retired host's chain from each live member in turn until one answers.
    async syncOnce(maxPages = 20): Promise<ReplicaRound> {
      const errors: string[] = [];
      const known = await loadMembership();
      const sources = known ? known.hosts.map((h) => h.url) : deps.seeds;
      for (const url of sources) {
        try { const err = await takeMembership(await deps.fetchJson(new URL("api/mesh/snapshot", url).href)); if (err) errors.push(`${url}: ${err}`); }
        catch (e) { errors.push(`${url}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      const m = await loadMembership();
      const hosts: ReplicaRound["hosts"] = [];
      if (m) {
        const names = [...m.hosts.map((h) => h.name), ...(m.retired ?? []).map((r) => r.name)];
        for (const host of names) {
          const row: ReplicaRound["hosts"][number] = { host, appended: 0 };
          // The writer first, then the others; the first peer that answers completely is enough.
          const peers = [...m.hosts].sort((x, y) => Number(y.name === host) - Number(x.name === host));
          for (const p of peers) {
            try {
              const r = await pullHost(p.url, host, maxPages);
              row.appended += r.appended;
              if (r.refused) { row.refused = `${p.name}: ${r.refused}`; continue; }
              delete row.error;
              break;
            } catch (e) { row.error = `${p.name}: ${e instanceof Error ? e.message : String(e)}`; }
          }
          hosts.push(row);
        }
      }
      return { hosts, membership: m?.version ?? null, errors };
    },
    heads: (): Promise<Head[]> => store.heads(),
    membership: loadMembership,
    entries: (host: string, after: number, limit: number) => store.entriesAfter(host, after, Math.min(Math.max(1, limit), REPLICA_PAGE)),
    // Runs waiting for an operator answer, from the newest run snapshot each host logged. A run marked moved
    // away is skipped; when two hosts hold an unmoved copy, the later move wins, as on the hosts. Read-only: answers are
    // signed by the operator key and sent to the run's host.
    async inbox(): Promise<InboxItem[]> {
      const latest = new Map<string, InboxItem & { moved: boolean; moveAt: string }>();
      for (const doc of await store.ofType("swarm.run")) {
        const run = (doc.body.data as { run?: { id?: string; state?: string; revision?: number; task?: { title?: string }; spentUsd?: number; movedTo?: string; move?: { issuedAt?: string } } })?.run;
        if (!run?.id || typeof run.state !== "string") continue;
        const item = { runId: run.id, host: doc.body.host, seq: doc.body.seq, state: run.state, revision: run.revision ?? 0, title: run.task?.title ?? "", spentUsd: run.spentUsd ?? 0, at: doc.body.at, moved: !!run.movedTo, moveAt: run.move?.issuedAt ?? "" };
        const key = `${doc.body.host}/${run.id}`;
        latest.set(key, item); // ofType is ordered by seq within a host
      }
      const byRun = new Map<string, InboxItem & { moved: boolean; moveAt: string }>();
      for (const it of latest.values()) {
        if (it.moved) continue;
        const prev = byRun.get(it.runId);
        // Same rule as the hosts (liveRuns): the copy from the later move wins; host clocks do not decide.
        if (!prev || it.moveAt > prev.moveAt || (it.moveAt === prev.moveAt && it.at > prev.at)) byRun.set(it.runId, it);
      }
      return [...byRun.values()].filter((i) => GATE_STATES.has(i.state)).map(({ moved: _m, moveAt: _a, ...i }) => i).sort((a, b) => a.at.localeCompare(b.at));
    },
  };
}
export type MeshReplica = ReturnType<typeof meshReplica>;
