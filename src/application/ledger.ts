// Signed per-host logs and their replication (spec 5.5). Every host writes only its own chain and pulls
// copies of every member's chain from every peer, from where its copy ends. Each copied entry is checked:
// signature, member key, and link to the previous entry. Swarm events are mirrored into the own chain, and
// operator-signed gate decisions are applied to a run held here and logged, so their proof travels with the log.
import { acceptGate, checkLink, GENESIS, parseEntry, type GateDecision, type Head, type LogEntry } from "../domain/ledger.ts";
import { keyForEntry, MeshError, type Membership, type Signed } from "../domain/mesh.ts";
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

export function ledgerUseCases(deps: {
  store: LedgerStore;
  membership: () => Membership | null;
  operatorKey: string;
  self: { name: string; signer: Signer };
  fetchEntries: FetchEntries;
  now?: () => Date;
}) {
  const { store, self } = deps;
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
    return store.put({ ...signed, body: entry }, hash, (head, held) => checkLink(head, held, entry, hash, signed.signer, keyForEntry(deps.membership(), entry.host, entry.seq)));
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

  return {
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
    mirrorSwarm(events: (afterSeq: number, limit: number) => SwarmEvent[], maxPages = 50): number {
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const batch = events(store.cursor("swarm"), PAGE);
        for (const e of batch) {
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
}

export type LedgerUseCases = ReturnType<typeof ledgerUseCases>;
