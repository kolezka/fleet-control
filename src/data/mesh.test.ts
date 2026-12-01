import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MeshStore } from "./mesh.ts";
import type { Capability, Membership, Signed } from "../domain/mesh.ts";

const m = (version: number, hosts: string[]): Signed<Membership> => ({ body: { kind: "membership", version, issuedAt: "2026-12-01T10:00:00.000Z", hosts: hosts.map((name) => ({ name, key: name, url: `http://${name}/` })) }, signer: "op", sig: "" });
const c = (host: string, seq: number): Signed<Capability> => ({ body: { kind: "capability", host, seq, issuedAt: "2026-12-01T10:00:00.000Z", expiresAt: "2026-12-01T10:01:00.000Z", harnesses: [], models: [], maxAgents: 1, runningAgents: 0 }, signer: host, sig: "" });

test("saving membership deletes the rows the caller does not keep, in the same write", () => {
  const store = new MeshStore(new Database(":memory:"));
  expect(store.saveMembership(m(1, ["a", "b"]), () => true, (d) => d)).toBe(true);
  store.saveCapability(c("a", 1), () => true);
  store.saveCapability(c("b", 1), () => true);
  expect(store.saveMembership(m(2, ["a"]), () => true, (d) => d.filter((x) => x.body.host === "a"))).toBe(true);
  expect(store.capabilities().map((d) => d.body.host)).toEqual(["a"]);
  // A refused replacement changes nothing, rows included.
  expect(store.saveMembership(m(3, []), () => false, () => [])).toBe(false);
  expect(store.membership()!.body.version).toBe(2);
  expect(store.capabilities().map((d) => d.body.host)).toEqual(["a"]);
});

test("the self sequence only rises, and after a lost database continues above the own descriptor peers returned", () => {
  const store = new MeshStore(new Database(":memory:"));
  expect([store.nextSelfSeq("a"), store.nextSelfSeq("a"), store.nextSelfSeq("a")]).toEqual([1, 2, 3]);
  const fresh = new MeshStore(new Database(":memory:"));
  fresh.saveCapability(c("a", 348), () => true);
  fresh.saveCapability(c("b", 900), () => true);
  expect([fresh.nextSelfSeq("a"), fresh.nextSelfSeq("a")]).toEqual([349, 350]);
  // A database restored from an older copy already has a self row, below what peers hold.
  store.saveCapability(c("a", 500), () => true);
  expect(store.nextSelfSeq("a")).toBe(501);
});
