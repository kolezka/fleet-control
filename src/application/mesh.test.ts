import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MeshStore } from "../data/mesh.ts";
import { newKeyPem, signerFromPem, type Signer } from "../data/host-key.ts";
import type { Membership } from "../domain/mesh.ts";
import { meshUseCases, type FetchSnapshot } from "./mesh.ts";

const operator = signerFromPem(newKeyPem());
const ws4 = signerFromPem(newKeyPem());
const ws15 = signerFromPem(newKeyPem());
const intruder = signerFromPem(newKeyPem());

function membershipDoc(version: number, hosts: [string, Signer][], signer = operator) {
  const body: Membership = { kind: "membership", version, issuedAt: new Date(Date.UTC(2026, 11, 1, 9)).toISOString(), hosts: hosts.map(([name, s], i) => ({ name, key: s.publicKey, url: `http://10.0.0.${i + 1}:4871/` })) };
  return signer.sign(body);
}

function node(name: string, signer: Signer, peers: Record<string, () => ReturnType<typeof meshUseCases>> = {}, clock = { t: Date.UTC(2026, 11, 1, 10) }) {
  const fetchSnapshot: FetchSnapshot = async (url) => {
    const host = Object.keys(peers).find((p) => url === `http://10.0.0.${p === "ws4" ? 1 : 2}:4871/api/mesh/snapshot`);
    if (!host) throw new Error(`unreachable ${url}`);
    return peers[host]!().snapshot();
  };
  const uc = meshUseCases({ store: new MeshStore(new Database(":memory:")), operatorKey: operator.publicKey, self: { name, signer }, describe: () => ({ harnesses: ["claude"], models: ["sonnet"], maxAgents: 3, runningAgents: 0 }), fetchSnapshot, now: () => new Date(clock.t) });
  return { uc, clock };
}

test("membership is accepted only from the operator key and only forward", () => {
  const { uc } = node("ws4", ws4);
  const forged = uc.receive([membershipDoc(1, [["ws4", ws4]], intruder)]);
  expect(forged.refused.map((r) => r.kind)).toEqual(["forbidden"]);
  expect(uc.membership()).toBeNull();
  expect(uc.receive([membershipDoc(2, [["ws4", ws4], ["ws15", ws15]])]).accepted).toEqual(["membership v2"]);
  expect(uc.receive([membershipDoc(1, [["ws4", ws4]])]).refused.map((r) => r.kind)).toEqual(["stale"]);
  const tampered = membershipDoc(3, [["ws4", ws4]]);
  tampered.body.hosts[0]!.key = intruder.publicKey;
  expect(uc.receive([tampered]).refused.map((r) => r.kind)).toEqual(["signature"]);
  expect(uc.membership()!.version).toBe(2);
});

test("a host publishes only under its member key, and two hosts learn each other by pulling", async () => {
  let a!: ReturnType<typeof node>, b!: ReturnType<typeof node>;
  const clock = { t: Date.UTC(2026, 11, 1, 10) };
  a = node("ws4", ws4, { ws15: () => b.uc }, clock);
  b = node("ws15", ws15, { ws4: () => a.uc }, clock);
  expect(() => a.uc.publishSelf()).toThrow("ws4 is not in the membership");
  a.uc.receive([membershipDoc(1, [["ws4", ws4], ["ws15", ws15]])]);
  a.uc.publishSelf();
  // b knows nothing yet; one pull from a brings membership and a's descriptor.
  expect(b.uc.status().hosts).toEqual([]);
  const pulled = await b.uc.gossipOnce();
  expect(pulled).toEqual([]);
  b.uc.receive(a.uc.snapshot().docs);
  b.uc.publishSelf();
  const round = await a.uc.gossipOnce();
  expect(round.map((r) => [r.host, r.ok])).toEqual([["ws15", true]]);
  expect(round[0]!.accepted).toContain("capability ws15#1");
  expect(a.uc.status().hosts.map((h) => [h.name, h.status])).toEqual([["ws4", "live"], ["ws15", "live"]]);
  // Replayed documents (membership, a's own descriptor relayed by b, b's descriptor) are refused, not counted as news.
  expect((await a.uc.gossipOnce())[0]!.refused.map((r) => r.what)).toEqual(["membership v1", "capability ws15#1", "capability ws4#1"]);
  // Silence makes a host unknown, never free.
  clock.t += 61_000;
  expect(a.uc.status().hosts.map((h) => [h.name, h.status])).toEqual([["ws4", "unknown"], ["ws15", "unknown"]]);
  expect(a.uc.snapshot().docs.map((d) => (d.body as { kind: string }).kind)).toEqual(["membership"]);
});

test("one host cannot speak for another, and a removed host's descriptor is dropped at once", () => {
  const { uc, clock } = node("ws4", ws4);
  uc.receive([membershipDoc(1, [["ws4", ws4], ["ws15", ws15]])]);
  const at = new Date(clock.t).toISOString(), until = new Date(clock.t + 60_000).toISOString();
  const fake = intruder.sign({ kind: "capability", host: "ws15", seq: 1, issuedAt: at, expiresAt: until, harnesses: [], models: [], maxAgents: 9, runningAgents: 0 });
  expect(uc.receive([fake]).refused.map((r) => r.kind)).toEqual(["forbidden"]);
  const real = ws15.sign({ ...fake.body, maxAgents: 2 });
  expect(uc.receive([real]).accepted).toEqual(["capability ws15#1"]);
  uc.receive([membershipDoc(2, [["ws4", ws4]])]);
  expect(uc.status().hosts.map((h) => h.name)).toEqual(["ws4"]);
  expect(uc.snapshot().docs.some((d) => (d.body as { host?: string }).host === "ws15")).toBe(false);
});

test("a key rotated out of the membership cannot publish, and an unreachable peer is reported, not fatal", async () => {
  const { uc } = node("ws4", ws4);
  uc.receive([membershipDoc(1, [["ws4", intruder], ["ws15", ws15]])]);
  expect(() => uc.publishSelf()).toThrow("membership lists another key for ws4");
  const out = await uc.gossipOnce();
  expect(out).toEqual([{ host: "ws15", ok: false, error: "unreachable http://10.0.0.2:4871/api/mesh/snapshot", accepted: [], refused: [] }]);
});
