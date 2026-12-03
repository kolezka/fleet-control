// Mesh membership and capability gossip (spec 5.1, 5.2). Every document is checked on arrival: the signature,
// then whether its signer may say it. Hosts pull peers' snapshots; nothing is trusted for coming from a peer.
import { acceptCapability, acceptMembership, DESCRIPTOR_TTL_SECONDS, hostStatuses, keptDescriptors, MeshError, type Capability, type HostStatus, type Membership, type Signed } from "../domain/mesh.ts";
import { verifySigned, type Signer } from "../data/host-key.ts";
import type { MeshStore } from "../data/mesh.ts";

export type Describe = () => { harnesses: string[]; models: string[]; maxAgents: number; runningAgents: number };
// Reads a peer's snapshot. Throws on transport failure; returns the parsed JSON body otherwise.
export type FetchSnapshot = (url: string) => Promise<unknown>;
export type Received = { accepted: string[]; refused: { what: string; kind: MeshError["kind"] | "error"; message: string }[] };
// A snapshot holds one membership and at most one descriptor per member (64), so more is not a mesh peer talking.
export const MAX_SNAPSHOT_DOCS = 1 + 64;
export type PeerOutcome = { host: string; ok: boolean; error: string } & Received;

export function meshUseCases(deps: { store: MeshStore; operatorKey: string; self: { name: string; signer: Signer }; describe: Describe; fetchSnapshot: FetchSnapshot; seeds?: string[]; now?: () => Date }) {
  const { store, operatorKey, self } = deps;
  const now = deps.now ?? (() => new Date());
  // A stored membership counts only while the configured operator key signed it, so rotating that key retires
  // whatever the old key signed, including an inflated version.
  const signedMembership = () => { const m = store.membership(); return m && m.signer === operatorKey ? m : null; };
  const membership = () => signedMembership()?.body ?? null;
  const held = () => new Map(store.capabilities().map((c) => [c.body.host, c] as [string, Signed<Capability>]));

  // One document: verify, decide, store. Returns what it was for the outcome list.
  const receiveOne = (doc: unknown): string => {
    const signed = verifySigned(doc);
    const kind = (signed.body as { kind?: unknown } | null)?.kind;
    if (kind === "membership") {
      const next = acceptMembership(membership(), signed, operatorKey);
      // Stored as signed; the parsed copy is only for deciding. Parsing refuses, never rewrites, so the two agree.
      const doc = signed as Signed<Membership>;
      const saved = store.saveMembership(doc,
        (current) => !current || current.signer !== operatorKey || current.body.version < next.version,
        (descs) => keptDescriptors(next, descs));
      if (!saved) throw new MeshError("stale", `membership version ${next.version} is not newer`);
      return `membership v${next.version}`;
    }
    if (kind === "capability") {
      const body = signed.body as { host?: unknown };
      const m = membership();
      const c = acceptCapability(m, typeof body.host === "string" ? held().get(body.host) : undefined, signed, now());
      const doc = signed as Signed<Capability>;
      const at = now();
      // Checked again inside the transaction, so a concurrent newer descriptor is not overwritten.
      const saved = store.saveCapability(doc, (h) => { try { acceptCapability(m, h, signed, at); return true; } catch { return false; } });
      if (!saved) throw new MeshError("stale", `descriptor seq ${c.seq} for ${c.host} is not newer`);
      return `capability ${c.host}#${c.seq}`;
    }
    throw new MeshError("invalid", "unknown document kind");
  };

  const receive = (docs: unknown[]): Received => {
    const out: Received = { accepted: [], refused: [] };
    // Membership first, so descriptors are judged by the newest member list in the batch.
    const ordered = [...docs].sort((a, b) => rank(a) - rank(b));
    for (const d of ordered) {
      try { out.accepted.push(receiveOne(d)); }
      catch (e) {
        const what = describeDoc(d);
        if (e instanceof MeshError) out.refused.push({ what, kind: e.kind, message: e.message });
        else out.refused.push({ what, kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  };

  return {
    receive,

    // Signs a fresh descriptor for this host if it is a member under this key; otherwise says why not.
    publishSelf(): Signed<Capability> {
      const m = membership();
      const me = m?.hosts.find((h) => h.name === self.name);
      if (!me) throw new MeshError("forbidden", `${self.name} is not in the membership`);
      if (me.key !== self.signer.publicKey) throw new MeshError("forbidden", `membership lists another key for ${self.name}`);
      const at = now();
      const body: Capability = { kind: "capability", host: self.name, seq: store.nextSelfSeq(self.name), issuedAt: at.toISOString(), expiresAt: new Date(at.getTime() + DESCRIPTOR_TTL_SECONDS * 1000).toISOString(), ...deps.describe() };
      const doc = self.signer.sign(body);
      const r = receive([doc]);
      if (r.refused.length) throw new MeshError(r.refused[0]!.kind === "error" ? "invalid" : r.refused[0]!.kind as MeshError["kind"], `own descriptor refused: ${r.refused[0]!.message}`);
      return doc;
    },

    // What a peer pulls: the signed membership and descriptors that have not lapsed.
    snapshot(): { docs: Signed<unknown>[] } {
      const t = now().getTime();
      const m = signedMembership();
      if (!m) return { docs: [] };
      return { docs: [m, ...keptDescriptors(m.body, store.capabilities()).filter((c) => Date.parse(c.body.expiresAt) > t)] };
    },

    status(): { self: string; key: string; membershipVersion: number | null; hosts: HostStatus[] } {
      const m = membership();
      return { self: self.name, key: self.signer.publicKey, membershipVersion: m?.version ?? null, hosts: hostStatuses(m, held(), now()) };
    },

    // One gossip round: pull every other member's snapshot. A failed peer is reported, not fatal.
    async gossipOnce(): Promise<PeerOutcome[]> {
      const m = membership();
      // Without a membership a host knows no members; it asks the seed URLs it was given. What they send is
      // verified like anything else, so a seed is a place to look, not a source of trust.
      const peers = m ? m.hosts.filter((h) => h.name !== self.name) : (deps.seeds ?? []).map((url) => ({ name: `seed ${url}`, url }));
      return Promise.all(peers.map(async (h): Promise<PeerOutcome> => {
        try {
          const body = (await deps.fetchSnapshot(new URL("api/mesh/snapshot", h.url).href)) as { docs?: unknown } | null;
          if (!body || !Array.isArray(body.docs)) return { host: h.name, ok: false, error: "malformed snapshot", accepted: [], refused: [] };
          if (body.docs.length > MAX_SNAPSHOT_DOCS) return { host: h.name, ok: false, error: `snapshot has ${body.docs.length} documents, more than ${MAX_SNAPSHOT_DOCS}`, accepted: [], refused: [] };
          return { host: h.name, ok: true, error: "", ...receive(body.docs) };
        } catch (e) {
          return { host: h.name, ok: false, error: e instanceof Error ? e.message : String(e), accepted: [], refused: [] };
        }
      }));
    },

    membership: (): Membership | null => membership(),
  };
}

const rank = (d: unknown) => ((d as { body?: { kind?: unknown } } | null)?.body?.kind === "membership" ? 0 : 1);
function describeDoc(d: unknown): string {
  const b = (d as { body?: Record<string, unknown> } | null)?.body;
  if (!b || typeof b !== "object") return "document";
  if (b.kind === "membership") return `membership v${String(b.version)}`;
  if (b.kind === "capability") return `capability ${String(b.host)}#${String(b.seq)}`;
  return "document";
}

export type MeshUseCases = ReturnType<typeof meshUseCases>;
