// Signed per-host logs and their replication (spec 5.5). Every host writes only its own chain and pulls
// copies of every member's chain from every peer, from where its copy ends. Each copied entry is checked:
// signature, member key, and link to the previous entry. Swarm events are mirrored into the own chain, and
// operator-signed gate decisions are applied to a run held here and logged, so their proof travels with the log.
import { acceptGate, acceptRehome, checkLink, GENESIS, MAX_DATA_BYTES, parseBid, parseEntry, parseRehome, parseWork, type Bid, type GateDecision, type Head, type LogEntry, type RehomeDecision, type WorkRelay } from "../domain/ledger.ts";
import { budgetProblem, fitsNeeds, isDivergentKind, type MoveMark, type SwarmRun, type WorkUnit } from "../domain/swarm.ts";
import { canonicalJson, keyForEntry, MeshError, type Membership, type Signed } from "../domain/mesh.ts";
import { createHash } from "node:crypto";
import { verifySigned, type Signer } from "../data/host-key.ts";
import { entryHash, type LedgerStore } from "../data/ledger.ts";
import type { SwarmEvent } from "../data/swarm.ts";

export const PAGE = 200;
// A page is cut at this many bytes (at least one entry), well under the 1 MiB a peer fetch accepts.
export const PAGE_BYTES = 512 * 1024;
// Pages per peer per recovery round; a longer chain finishes over later rounds.
export const RECOVERY_PAGES = 50;
// Swarm event text whose JSON form is longer than this is kept as an excerpt plus the sha256 of the whole,
// so a long plan or escaped evidence never makes an entry too big to log and stalls the mirror.
const EVENT_DETAIL_BYTES = 8 * 1024;
const jsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s), "utf8");
export type FetchEntries = (url: string) => Promise<unknown>;
export type LedgerReceived = { appended: number; held: number; refused: { what: string; kind: string; message: string }[] };
export type PullOutcome = { peer: string; ok: boolean; error: string } & LedgerReceived;
// Current state of a run and its units, logged next to swarm events (only what changed) so another host can
// take the run over.
export type SwarmSnapshot = (runId: string) => { run: SwarmRun; units: WorkUnit[] } | null;
const canon = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
// A run snapshot names its units by count and one digest over (id, unit hash) pairs sorted by id, so its size
// does not grow with the number of units.
const unitsDigest = (pairs: [string, string][]) => canon([...pairs].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)));
// Clocks of two hosts may differ by this much; a coordinator lease is treated as live this much longer.
const LEASE_SKEW_MS = 30_000;
const PENDING_MOVE = "move-pending:";

export function ledgerUseCases(deps: {
  store: LedgerStore;
  membership: () => Membership | null;
  operatorKey: string;
  self: { name: string; signer: Signer };
  fetchEntries: FetchEntries;
  now?: () => Date;
  // Called for each copied entry that records a run moved to another host, after its operator signature checks.
  // Runs inside the transaction that stores the entry, on the same database. A throw is kept as pending work
  // and retried each round (retryPendingMoves), so one bad run never stops replication of that host's chain.
  onMovedAway?: (runId: string, to: string, by: string, move: MoveMark) => void;
  // Called for each copied swarm event, so a host that took a run over can report writes its old host made
  // after the move point when they arrive (after a partition heals). Same transaction as the entry.
  onCopiedEvent?: (host: string, seq: number, event: { runId?: string; unitId?: string | null; kind?: string; detail?: string }) => void;
  // Whether a member host's capability descriptor is live now. A run is not moved off a host that is.
  // This is this host's view: a host that is up but cut off from here looks lost (see docs, partitions).
  hostLive: (host: string) => boolean;
  // Called for each copied swarm.work entry (a worker on that host relaying work on a run). The host holding
  // the run applies it; others ignore it. Same transaction as the entry; a throw is logged, the entry stays.
  onCopiedWork?: (host: string, seq: number, work: WorkRelay) => void;
  // Live member hosts and what they offer, for matching units to hosts in the offers view.
  liveHosts?: () => { name: string; harnesses: string[]; models: string[] }[];
}) {
  const { store, self } = deps;
  // Hash of the last snapshot logged per run and unit in this process, so unchanged state is not logged again.
  const logged = new Map<string, string>();
  // A snapshot too big for one entry is replaced by a marker with its hash, so the mirror goes on and a later
  // takeover of that run fails with a clear reason instead of using an older snapshot.
  // Data that would not fit one entry is replaced by a marker with its hash (checked by size, before signing).
  // A unit marker leaves the unit out of the manifest's matching set, so a takeover from that point fails.
  const logSnapshot = (key: string, type: "swarm.run" | "swarm.unit", data: unknown) => {
    const h = canon(data);
    if (logged.get(key) === h) return;
    const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
    if (bytes > MAX_DATA_BYTES) {
      append("swarm.snapshot_too_big", { key, sha256: h, bytes });
      console.warn(`ledger: ${key} is ${bytes} bytes, over one log entry; that run cannot be taken over from this point`);
    } else append(type, data);
    logged.set(key, h);
  };
  // Units first, then the run with a manifest of every unit's hash, so a run snapshot is complete only when
  // all of its units were logged before it.
  const logRun = (snap: { run: SwarmRun; units: WorkUnit[] }) => {
    for (const u of snap.units) logSnapshot(`unit:${u.runId}/${u.id}`, "swarm.unit", { unit: u });
    const manifest = { count: snap.units.length, digest: unitsDigest(snap.units.map((u) => [u.id, canon({ unit: u })])) };
    logSnapshot(`run:${snap.run.id}`, "swarm.run", { run: snap.run, manifest });
  };
  const now = deps.now ?? (() => new Date());
  const memberKey = (host: string) => deps.membership()?.hosts.find((h) => h.name === host)?.key;

  // Writing needs membership under this key, and after a lost database the own chain must be rebuilt from
  // peers first (or the operator must accept a new chain), or the host would fork its own history.
  const writable = (): string | null => {
    if (memberKey(self.name) !== self.signer.publicKey) return `${self.name} is not a member under this key; not writing to the log`;
    if (store.cursor("own-chain-ready") !== 1) return `${self.name} has not recovered its own log from peers yet; not writing to the log`;
    // The membership's key history must hand the next seq to this key, or peers would refuse what we write.
    const next = (store.head(self.name)?.seq ?? 0) + 1;
    if (keyForEntry(deps.membership(), self.name, next) !== self.signer.publicKey) return `membership does not give ${self.name}#${next} to this key (check the key history); not writing to the log`;
    return null;
  };
  const append = (type: string, data: unknown, after?: () => void): Signed<LogEntry> => {
    const why = writable();
    if (why) throw new MeshError("forbidden", why);
    return store.appendOwn(self.name, (head) => {
      const body = parseEntry({ kind: "entry", host: self.name, seq: (head?.seq ?? 0) + 1, prev: head?.hash ?? GENESIS, at: now().toISOString(), type, data });
      return { doc: self.signer.sign(body), hash: entryHash(body) };
    }, after);
  };

  const receiveOne = (doc: unknown): "append" | "have" => {
    const signed = verifySigned(doc);
    const entry = parseEntry(signed.body);
    const hash = entryHash(entry);
    // Our own chain comes back from peers. Before recovery is done, a correctly signed, correctly linked copy
    // rebuilds it; after that, only exact copies of what we hold are accepted.
    if (entry.host === self.name && store.cursor("own-chain-ready") === 1) {
      const held = store.held(entry.host, entry.seq);
      if (held && held.hash === hash) return "have";
      throw new MeshError("fork", `peer offered ${self.name}#${entry.seq}, which differs from what this host wrote`);
    }
    return store.put({ ...signed, body: entry }, hash, (head, held) => checkLink(head, held, entry, hash, signed.signer, keyForEntry(deps.membership(), entry.host, entry.seq)),
      entry.type === "swarm.rehome" ? () => applyOrKeep(entry) : entry.type === "swarm.event" && deps.onCopiedEvent ? () => copiedEvent(entry) : entry.type === "swarm.work" && deps.onCopiedWork ? () => copiedWork(entry) : undefined);
  };

  const copiedWork = (entry: LogEntry) => {
    try { deps.onCopiedWork?.(entry.host, entry.seq, parseWork(entry.data)); }
    catch (e) { console.warn(`ledger: work in ${entry.host}#${entry.seq} not applied: ${e instanceof Error ? e.message : String(e)}`); }
  };

  // Where each open run lives now, from every host's latest run snapshot held here: the copy that is not
  // marked moved away. When two hosts each hold an unmoved copy (a move not copied here yet), the later move wins.
  const liveRuns = (): Map<string, { host: string; run: SwarmRun }> => {
    const out = new Map<string, { host: string; run: SwarmRun }>();
    for (const r of store.latest("swarm.run")) {
      const run = (r.data as { run?: SwarmRun }).run;
      if (!run || run.movedTo || run.state === "approved" || run.state === "stopped") continue;
      const held = out.get(run.id);
      const newer = !held || (run.move?.issuedAt ?? "") > (held.run.move?.issuedAt ?? "");
      if (newer) out.set(run.id, { host: r.host, run });
    }
    return out;
  };
  // Every open, unmoved copy of a run id (one per host), for callers that must pick by unit rather than by id.
  const liveCopies = (runId: string): { host: string; run: SwarmRun }[] =>
    store.latest("swarm.run").map((r) => ({ host: r.host, run: (r.data as { run?: SwarmRun }).run })).filter((x): x is { host: string; run: SwarmRun } => !!x.run && x.run.id === runId && !x.run.movedTo && x.run.state !== "approved" && x.run.state !== "stopped");
  const unitsOf = (host: string, runId: string): WorkUnit[] =>
    store.latest("swarm.unit").filter((r) => r.host === host && (r.data as { unit?: WorkUnit }).unit?.runId === runId).map((r) => (r.data as { unit: WorkUnit }).unit);

  const copiedEvent = (entry: LogEntry) => {
    try { deps.onCopiedEvent?.(entry.host, entry.seq, entry.data as { runId?: string }); }
    catch (e) { console.warn(`ledger: event ${entry.host}#${entry.seq} not checked for divergence: ${e instanceof Error ? e.message : String(e)}`); }
  };

  // Applies a copied move now, or keeps it for a later round when applying throws. The entry is stored either way.
  const applyOrKeep = (entry: LogEntry) => {
    try { movedAway(entry); }
    catch (e) {
      store.setCursor(`${PENDING_MOVE}${entry.host}#${entry.seq}`, 1);
      console.error(`ledger: move in ${entry.host}#${entry.seq} not applied yet, kept for retry: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // A rehome entry logged by the host a run was moved to. Any host holding that run marks its copy moved when
  // the move is later than its own (markMoved decides), so the run has one live copy. Only the target logs the
  // decision, after adopting the run in the same transaction. A malformed decision is reported and skipped;
  // an error from marking the run rolls the entry back, so it is retried with the next pull.
  const movedAway = (entry: LogEntry) => {
    let d: RehomeDecision, sig: string;
    try {
      const signed = verifySigned((entry.data as { decision?: unknown })?.decision);
      d = parseRehome(signed, deps.operatorKey);
      sig = signed.sig;
    } catch (e) {
      console.warn(`ledger: rehome entry ${entry.host}#${entry.seq} not applied: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (entry.host !== d.to || entry.host === self.name) return;
    deps.onMovedAway?.(d.runId, d.to, `operator key via ${entry.host}#${entry.seq}`, { issuedAt: d.issuedAt, sig });
  };

  // Pulls one host's chain from one peer, from where our copy ends. Throws on a fetch or page format failure.
  // `complete` is true only when the peer said there is no more and nothing was refused.
  const pullHost = async (peerUrl: string, host: string, maxPages: number): Promise<LedgerReceived & { complete: boolean }> => {
    const out: LedgerReceived & { complete: boolean } = { appended: 0, held: 0, refused: [], complete: false };
    for (let page = 0; page < maxPages; page++) {
      const after = store.head(host)?.seq ?? 0;
      const body = (await deps.fetchEntries(new URL(`api/ledger/entries?host=${encodeURIComponent(host)}&after=${after}&limit=${PAGE}`, peerUrl).href)) as { entries?: unknown; more?: unknown } | null;
      if (!body || !Array.isArray(body.entries) || body.entries.length > PAGE || typeof body.more !== "boolean") throw new Error("malformed entries page");
      const r = receive(body.entries);
      out.appended += r.appended; out.held += r.held; out.refused.push(...r.refused);
      if (r.refused.length) break;
      if (!body.more || !body.entries.length) { out.complete = true; break; }
    }
    return out;
  };

  const bounded = (e: SwarmEvent): SwarmEvent | (SwarmEvent & { detailSha256: string; detailChars: number }) => {
    if (jsonBytes(e.detail) <= EVENT_DETAIL_BYTES) return e;
    let excerpt = e.detail.slice(0, EVENT_DETAIL_BYTES);
    while (jsonBytes(excerpt) > EVENT_DETAIL_BYTES) excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2));
    return { ...e, detail: excerpt, detailSha256: createHash("sha256").update(e.detail).digest("hex"), detailChars: e.detail.length };
  };

  const receive = (docs: unknown[]): LedgerReceived => {
    const out: LedgerReceived = { appended: 0, held: 0, refused: [] };
    for (const d of docs) {
      try { receiveOne(d) === "append" ? out.appended++ : out.held++; }
      catch (e) {
        const b = (d as { body?: { host?: unknown; seq?: unknown } } | null)?.body;
        out.refused.push({ what: `${String(b?.host)}#${String(b?.seq)}`, kind: e instanceof MeshError ? e.kind : "error", message: e instanceof Error ? e.message : String(e) });
        // A broken link makes every later entry from this peer unplaceable; stop instead of logging each one.
        break;
      }
    }
    return out;
  };

  const api = {
    append,
    receive,

    head: (host: string): Head | null => store.head(host),
    heads: (): Head[] => store.heads(),
    writable,
    entries: (host: string, afterSeq: number, limit = PAGE) => store.entriesAfter(host, Math.max(0, afterSeq), Math.min(Math.max(1, limit), PAGE), PAGE_BYTES),

    // Recovery of the own chain at start. Asks every peer, one after another, for this host's entries after
    // what is already held, so the result is the longest correctly signed, linked chain any peer has. It is
    // done only when every peer gave its whole copy without a refusal; a peer that is down, refuses, or still
    // has pages left keeps it open for the next round, since that peer may hold more. A peer that is gone for
    // good is taken out by a new membership.
    async recoverOwnChain(): Promise<{ done: boolean; appended: number; failed: string[] }> {
      if (store.cursor("own-chain-ready") === 1) return { done: true, appended: 0, failed: [] };
      const m = deps.membership();
      if (!m || memberKey(self.name) !== self.signer.publicKey) return { done: false, appended: 0, failed: ["not a member under this key"] };
      const failed: string[] = [];
      let appended = 0;
      for (const peer of m.hosts.filter((h) => h.name !== self.name)) {
        try {
          const r = await pullHost(peer.url, self.name, RECOVERY_PAGES);
          appended += r.appended;
          if (r.refused.length) failed.push(`${peer.name}: refused ${r.refused[0]!.what}: ${r.refused[0]!.message}`);
          else if (!r.complete) failed.push(`${peer.name}: more entries to copy`);
        } catch (e) { failed.push(`${peer.name}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      if (failed.length) return { done: false, appended, failed };
      store.setCursor("own-chain-ready", 1);
      return { done: true, appended, failed };
    },
    // Marks the own chain as recovered without asking peers. For tests and a brand new host set up by hand;
    // no route calls it.
    acceptOwnChain: () => store.setCursor("own-chain-ready", 1),

    // Mirrors swarm events written since the last mirror into the own chain, one entry per event.
    // Bounded per call, so a cursor that stops moving cannot spin the gossip round forever.
    // With `snapshot`, the run's and unit's current state is logged before each event (once per change), so
    // the chain holds what another host needs to take the run over. A crash between the two repeats a snapshot,
    // which is harmless: the latest one wins.
    mirrorSwarm(events: (afterSeq: number, limit: number) => SwarmEvent[], maxPages = 50, snapshot?: SwarmSnapshot): number {
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const batch = events(store.cursor("swarm"), PAGE);
        for (const e of batch) {
          const snap = snapshot?.(e.runId);
          if (snap) logRun(snap);
          append("swarm.event", bounded(e), () => store.setCursor("swarm", e.seq));
          n++;
        }
        if (batch.length < PAGE) return n;
      }
      return n;
    },

    // Checks an operator-signed gate decision. The caller applies it to the run; the signed copy is logged.
    checkGate(doc: unknown): { decision: GateDecision; signed: Signed<unknown> } {
      const signed = verifySigned(doc);
      return { decision: acceptGate(signed, deps.operatorKey, self.name, now()), signed };
    },
    logGate: (signed: Signed<unknown>, outcome: string) => append("swarm.gate", { decision: signed, outcome }),

    // Copied moves that could not be applied when they arrived. Each round tries them again; one that applies
    // (or is a no-op now) is cleared. Returns what is still pending.
    retryPendingMoves(): { pending: string[] } {
      const pending: string[] = [];
      for (const name of store.cursorsWithPrefix(PENDING_MOVE)) {
        const [host, seq] = name.slice(PENDING_MOVE.length).split("#");
        const e = store.entry(host!, Number(seq));
        try {
          if (e) movedAway(e.body);
          store.deleteCursor(name);
        } catch (err) { pending.push(`${host}#${seq}: ${err instanceof Error ? err.message : String(err)}`); }
      }
      return { pending };
    },

    // Checks a rehome decision for this host and finds the run in the lost host's chain as of the entry the
    // operator named: the latest run and unit snapshots at or before that seq. The copy held here must contain
    // exactly that entry, so the operator and this host mean the same history.
    checkRehome(doc: unknown): { decision: RehomeDecision; signed: Signed<unknown>; run: SwarmRun; units: WorkUnit[] } {
      const signed = verifySigned(doc);
      const decision = acceptRehome(signed, deps.operatorKey, self.name, now());
      const held = store.held(decision.from, decision.fromSeq);
      if (!held) throw new MeshError("stale", `this host does not hold ${decision.from}#${decision.fromSeq} yet; wait for replication`);
      if (held.hash !== decision.fromHash) throw new MeshError("fork", `${decision.from}#${decision.fromSeq} held here has another hash than the decision names`);
      // A run can only be moved off a host that is not answering; otherwise both copies would take writes.
      if (deps.hostLive(decision.from)) throw new MeshError("forbidden", `${decision.from} is live; a run is moved only off a host that is lost`);
      // Every move of this run held here must be older than this one, and `from` must be where the latest
      // of them put it (or the run never moved).
      const mark = { issuedAt: decision.issuedAt, sig: signed.sig };
      let latest: { d: RehomeDecision; mark: MoveMark } | null = null;
      for (const e of store.entriesOfType("swarm.rehome")) {
        let d: RehomeDecision, s: Signed<unknown>;
        try { s = verifySigned((e.body.data as { decision?: unknown }).decision); d = parseRehome(s, deps.operatorKey); } catch { continue; }
        if (d.runId !== decision.runId || e.body.host !== d.to) continue;
        const m = { issuedAt: d.issuedAt, sig: s.sig };
        if (m.issuedAt > mark.issuedAt || (m.issuedAt === mark.issuedAt && m.sig >= mark.sig)) throw new MeshError("stale", `run ${decision.runId} was already moved by a decision issued ${d.issuedAt} (${d.from} to ${d.to})`);
        if (!latest || m.issuedAt > latest.mark.issuedAt || (m.issuedAt === latest.mark.issuedAt && m.sig > latest.mark.sig)) latest = { d, mark: m };
      }
      if (latest && latest.d.to !== decision.from) throw new MeshError("invalid", `run ${decision.runId} was last moved to ${latest.d.to}, not ${decision.from}`);
      // Newest complete snapshot at or before fromSeq: a run snapshot whose manifest matches the unit snapshots
      // logged before it. Scans back from fromSeq a page at a time.
      // Reads the source's whole held chain once: the state to take over is the newest complete snapshot at or
      // before fromSeq; the lease check uses the newest run snapshot held at any seq, so naming an older entry
      // cannot get past a coordinator that renewed later.
      const units = new Map<string, { unit: WorkUnit; h: string }>();
      let found: { run: SwarmRun; units: WorkUnit[] } | null = null;
      let newest: SwarmRun | null = null;
      for (let after = 0; ; ) {
        const page = store.entriesAfter(decision.from, after, PAGE);
        for (const e of page.entries) {
          after = e.body.seq;
          const data = e.body.data as { run?: SwarmRun; unit?: WorkUnit; manifest?: { count?: unknown; digest?: unknown }; key?: string };
          if (e.body.type === "swarm.run" && data.run?.id === decision.runId) newest = data.run;
          if (e.body.seq > decision.fromSeq) continue;
          if (e.body.type === "swarm.unit" && data.unit?.runId === decision.runId) units.set(data.unit.id, { unit: data.unit, h: canon({ unit: data.unit }) });
          if (e.body.type === "swarm.snapshot_too_big" && data.key?.startsWith(`unit:${decision.runId}/`)) units.delete(data.key.slice(`unit:${decision.runId}/`.length));
          if (e.body.type === "swarm.run" && data.run?.id === decision.runId && data.manifest && typeof data.manifest === "object") {
            const pairs = [...units].map(([id, x]) => [id, x.h] as [string, string]);
            const complete = data.manifest.count === units.size && data.manifest.digest === unitsDigest(pairs);
            // A run snapshot that does not match the units before it is skipped; the last complete one stands.
            if (complete) found = { run: data.run, units: [...units.values()].map((x) => x.unit) };
          }
          if (e.body.type === "swarm.snapshot_too_big" && data.key === `run:${decision.runId}`) found = null;
        }
        if (!page.more || !page.entries.length) break;
      }
      if (!found) throw new MeshError("invalid", `${decision.from}'s log up to #${decision.fromSeq} holds no complete snapshot of run ${decision.runId}; name a later entry or check for snapshots too big to log`);
      // A coordinator lease still live (with clock skew allowed) means the run may be moving on its host.
      const lease = (newest ?? found.run).coordinator;
      const leaseEnd = lease ? new Date(lease.expiresAt).getTime() : NaN;
      if (lease && !Number.isFinite(leaseEnd)) throw new MeshError("invalid", `coordinator lease of run ${decision.runId} has no readable end (${String(lease.expiresAt)})`);
      if (lease && leaseEnd + LEASE_SKEW_MS > now().getTime()) throw new MeshError("stale", `coordinator lease of run ${decision.runId} runs until ${lease.expiresAt} (plus ${LEASE_SKEW_MS / 1000} s for clock skew); wait for it to end`);
      return { decision, signed, run: found.run, units: found.units };
    },

    // Swarm events the source host logged for a run after the point it was moved from. They happened on a
    // copy that is no longer live; the target reports them for the coordinator or operator to look at.
    divergedAfter(from: string, fromSeq: number, runId: string): { seq: number; kind: string; detail: string }[] {
      const out: { seq: number; kind: string; detail: string }[] = [];
      for (const e of store.ownOfTypeAfter(from, "swarm.event", fromSeq)) {
        const ev = e.body.data as { runId?: string; kind?: string; unitId?: string | null; detail?: string };
        if (ev.runId === runId && isDivergentKind(ev.kind)) out.push({ seq: e.body.seq, kind: `${ev.kind}${ev.unitId ? ` ${ev.unitId}` : ""}`, detail: String(ev.detail ?? "").slice(0, 300) });
      }
      return out;
    },
    logRehome: (signed: Signed<unknown>, outcome: string) => append("swarm.rehome", { decision: signed, outcome }),

    // Mesh-wide offers (spec 5.3), read from the signed logs held here: every open run's ready units on the
    // host that holds the run, the live hosts whose capabilities fit each unit's needs, and unexpired bids.
    // Advisory: the coordinator (within budget) or the operator still assigns.
    offers(): { runs: { runId: string; host: string; state: string; coordinator: string; units: { id: string; title: string; needs: string[]; fits: string[]; bids: (Bid & { host: string })[] }[] }[] } {
      const at = now().getTime();
      const bids = store.latest("swarm.bid").map((r) => ({ ...(r.data as Bid), host: r.host })).filter((b) => Date.parse(b.expiresAt) > at);
      const hosts = deps.liveHosts?.() ?? [];
      // Spec 5.4: past any limit a run offers nothing new; a run on a host not seen live offers nothing either.
      const live = new Set(hosts.map((h) => h.name));
      const open = (run: SwarmRun) => run.state === "running" && !budgetProblem(run, "", new Date(at)); // "" = a new agent: a full run offers nothing
      const runs = [...liveRuns().values()].filter((x) => open(x.run) && live.has(x.host)).map(({ host, run }) => {
        const units = unitsOf(host, run.id);
        const done = new Set(units.filter((u) => u.state === "verified" || u.state === "integrated").map((u) => u.id));
        const ready = units.filter((u) => (u.state === "offered" || u.state === "outcome_unknown") && u.dependsOn.every((d) => done.has(d)));
        return {
          runId: run.id, host, state: run.state, coordinator: run.coordinatorAgent,
          units: ready.map((u) => ({ id: u.id, title: u.title, needs: u.needs ?? [], fits: hosts.filter((h) => fitsNeeds(u.needs, h)).map((h) => h.name), bids: bids.filter((b) => b.runId === run.id && b.unitId === u.id) })),
        };
      });
      return { runs };
    },

    // Units of runs on other hosts leased to agent@this-host, from the holding hosts' logs: how a remote
    // worker learns its assignment, epoch and lease end.
    assignedHere(agent: string): { runId: string; host: string; unit: WorkUnit }[] {
      const me = `${agent}@${self.name}`;
      return [...liveRuns().values()].filter((x) => x.host !== self.name).flatMap(({ host, run }) =>
        unitsOf(host, run.id).filter((u) => u.lease?.holder === me).map((unit) => ({ runId: run.id, host, unit })));
    },

    // A worker on this host acting on a unit of a run another host holds. Its incarnation token was checked by
    // the caller; this host signs the request into its log, and the holding host applies it when it copies it.
    relayWork(agent: string, incarnation: string, w: Omit<WorkRelay, "agent" | "incarnation" | "holder">): { holder: string; seq: number } {
      const me = `${agent}@${self.name}`;
      // Run ids are not unique across hosts: prefer the open copy whose unit names this worker.
      const copies = liveCopies(w.runId);
      const held = copies.find((c) => unitsOf(c.host, w.runId).some((u) => u.id === w.unitId && u.lease?.holder === me)) ?? liveRuns().get(w.runId);
      if (!held) throw new MeshError("invalid", `no open run ${w.runId} in the logs held here`);
      if (held.host === self.name) throw new MeshError("invalid", `run ${w.runId} is held on this host; use the local swarm tools`);
      const work = parseWork({ ...w, holder: held.host, agent, incarnation });
      // Relay only what the holder could accept: this host's log must already announce the incarnation (else
      // the holder refuses it), and the copy held here must lease the unit to agent@this-host.
      if (store.announcedIncarnation(self.name, agent) !== incarnation) throw new MeshError("stale", `incarnation ${incarnation} of ${agent} is not in this host's log yet; retry after the next round`);
      // A submit may also follow an expired lease (outcome_unknown): the holder then refuses it with an event
      // that keeps the branch and commit for the operator's late-result decision.
      const unit = unitsOf(held.host, w.runId).find((u) => u.id === w.unitId);
      const late = w.action === "submit" && unit?.state === "outcome_unknown";
      if (unit?.lease?.holder !== me && !late) throw new MeshError("forbidden", `unit ${w.unitId} of run ${w.runId} is not leased to ${me} in the copy held here`);
      const doc = append("swarm.work", work);
      return { holder: held.host, seq: doc.body.seq };
    },

    // An advisory bid by an agent of this host (incarnation token checked by the caller), logged in this host's
    // chain. Only on a unit the offers view shows as ready.
    logBid(agent: string, incarnation: string, b: Omit<Bid, "agent" | "incarnation">): Bid {
      const bid = parseBid({ ...b, agent, incarnation });
      const life = Date.parse(bid.expiresAt) - now().getTime();
      if (life <= 0 || life > 24 * 3600_000) throw new MeshError("invalid", "a bid expires within 24 hours");
      const run = api.offers().runs.find((r) => r.runId === bid.runId);
      if (!run?.units.some((u) => u.id === bid.unitId)) throw new MeshError("invalid", `unit ${bid.unitId} of run ${bid.runId} is not offered`);
      append("swarm.bid", bid);
      return bid;
    },

    // One replication round: from each other member, every other host's chain (members and retired hosts)
    // after our copy, a page at a time. Peers are asked one after another, so a later peer sees what an
    // earlier one already gave. One host's failure does not skip the rest.
    async pullOnce(maxPages = 20): Promise<PullOutcome[]> {
      const m = deps.membership();
      if (!m) return [];
      const names = [...m.hosts.map((h) => h.name), ...(m.retired ?? []).map((r) => r.name)].filter((n) => n !== self.name);
      const results: PullOutcome[] = [];
      for (const peer of m.hosts.filter((h) => h.name !== self.name)) {
        const out: PullOutcome = { peer: peer.name, ok: true, error: "", appended: 0, held: 0, refused: [] };
        const errors: string[] = [];
        for (const name of names) {
          try {
            const r = await pullHost(peer.url, name, maxPages);
            out.appended += r.appended; out.held += r.held; out.refused.push(...r.refused);
          } catch (e) { errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
        }
        if (errors.length) { out.ok = false; out.error = errors.join("; "); }
        results.push(out);
      }
      return results;
    },
  };
  return api;
}

export type LedgerUseCases = ReturnType<typeof ledgerUseCases>;
