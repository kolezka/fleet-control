// Signed per-host logs and their replication (spec 5.5). Every host writes only its own chain and pulls
// copies of every member's chain from every peer, from where its copy ends. Each copied entry is checked:
// signature, member key, and link to the previous entry. Swarm events are mirrored into the own chain, and
// operator-signed gate decisions are applied to a run held here and logged, so their proof travels with the log.
import { acceptGate, checkLink, GENESIS, parseEntry, type GateDecision, type Head, type LogEntry } from "../domain/ledger.ts";
import { MeshError, type Membership, type Signed } from "../domain/mesh.ts";
import { verifySigned, type Signer } from "../data/host-key.ts";
import { entryHash, type LedgerStore } from "../data/ledger.ts";
import type { SwarmEvent } from "../data/swarm.ts";

export const PAGE = 200;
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

  const append = (type: string, data: unknown): Signed<LogEntry> => {
    if (memberKey(self.name) !== self.signer.publicKey) throw new MeshError("forbidden", `${self.name} is not a member under this key; not writing to the log`);
    return store.appendOwn(self.name, (head) => {
      const body = parseEntry({ kind: "entry", host: self.name, seq: (head?.seq ?? 0) + 1, prev: head?.hash ?? GENESIS, at: now().toISOString(), type, data });
      return { doc: self.signer.sign(body), hash: entryHash(body) };
    });
  };

  const receiveOne = (doc: unknown): "append" | "have" => {
    const signed = verifySigned(doc);
    const entry = parseEntry(signed.body);
    if (entry.host === self.name) {
      // Our own chain comes back from peers; accept only an exact copy of what we hold.
      const held = store.held(entry.host, entry.seq);
      if (held && held.hash === entryHash(entry)) return "have";
      throw new MeshError("forbidden", `peer offered ${self.name}#${entry.seq}, which this host did not write`);
    }
    const hash = entryHash(entry);
    return store.put({ ...signed, body: entry }, hash, (head, held) => checkLink(head, held, entry, hash, signed.signer, memberKey(entry.host)));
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
    entries: (host: string, afterSeq: number, limit = PAGE) => store.entriesAfter(host, Math.max(0, afterSeq), Math.min(Math.max(1, limit), PAGE)),

    // Mirrors swarm events written since the last mirror into the own chain, one entry per event.
    // Bounded per call, so a cursor that stops moving cannot spin the gossip round forever.
    mirrorSwarm(events: (afterSeq: number, limit: number) => SwarmEvent[], maxPages = 50): number {
      let n = 0;
      for (let page = 0; page < maxPages; page++) {
        const batch = events(store.cursor("swarm"), PAGE);
        for (const e of batch) {
          append("swarm.event", e);
          store.setCursor("swarm", e.seq);
          n++;
        }
        if (batch.length < PAGE) return n;
      }
      return n;
    },

    // Checks an operator-signed gate decision. The caller applies it to the run; the signed copy is logged.
    checkGate(doc: unknown): { decision: GateDecision; signed: Signed<unknown> } {
      const signed = verifySigned(doc);
      return { decision: acceptGate(signed, deps.operatorKey), signed };
    },
    logGate: (signed: Signed<unknown>, outcome: string) => append("swarm.gate", { decision: signed, outcome }),

    // One replication round: from each other member, every member's chain after our copy, a page at a time.
    async pullOnce(maxPages = 20): Promise<PullOutcome[]> {
      const m = deps.membership();
      if (!m) return [];
      const peers = m.hosts.filter((h) => h.name !== self.name);
      return Promise.all(peers.map(async (peer): Promise<PullOutcome> => {
        const out: PullOutcome = { peer: peer.name, ok: true, error: "", appended: 0, held: 0, refused: [] };
        for (const h of m.hosts) {
          if (h.name === self.name) continue;
          for (let page = 0; page < maxPages; page++) {
            const after = store.head(h.name)?.seq ?? 0;
            let body: { entries?: unknown };
            try {
              body = (await deps.fetchEntries(new URL(`api/ledger/entries?host=${encodeURIComponent(h.name)}&after=${after}&limit=${PAGE}`, peer.url).href)) as { entries?: unknown };
            } catch (e) {
              return { ...out, ok: false, error: e instanceof Error ? e.message : String(e) };
            }
            if (!body || !Array.isArray(body.entries) || body.entries.length > PAGE) return { ...out, ok: false, error: "malformed entries page" };
            const r = receive(body.entries);
            out.appended += r.appended; out.held += r.held; out.refused.push(...r.refused);
            if (r.refused.length || body.entries.length < PAGE) break;
          }
        }
        return out;
      }));
    },
  };
}

export type LedgerUseCases = ReturnType<typeof ledgerUseCases>;
