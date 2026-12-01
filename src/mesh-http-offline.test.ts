// Two host services on loopback, each with its own key and database, learning each other by pulling signed snapshots.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Auth, parseTokens, tokenLine } from "./auth.ts";
import { Commands } from "./data/commands.ts";
import { Deliverer } from "./application/delivery.ts";
import type { Sender } from "./domain/delivery.ts";
import { Store } from "./data/store.ts";
import { MeshStore } from "./data/mesh.ts";
import { newKeyPem, signerFromPem, type Signer } from "./data/host-key.ts";
import { meshUseCases, type MeshUseCases } from "./application/mesh.ts";
import type { Membership } from "./domain/mesh.ts";
import { serve } from "./server.ts";

const fakeSend: Sender = async () => ({ exitCode: 0, stdout: "", stderr: "" });
const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const TOKENS = { operator: "operator-token-0123456789", agent: "agent-token-0123456789ab", viewer: "viewer-token-0123456789a" };
const operatorKey = signerFromPem(newKeyPem());
const intruder = signerFromPem(newKeyPem());

type Host = { name: string; signer: Signer; mesh: MeshUseCases; server: ReturnType<typeof serve> };
const hosts: Host[] = [];

function start(name: string): Host {
  const store = new Store(":memory:");
  const commands = new Commands(store.db);
  const signer = signerFromPem(newKeyPem());
  const mesh = meshUseCases({
    store: new MeshStore(new Database(":memory:")), operatorKey: operatorKey.publicKey, self: { name, signer },
    describe: () => ({ harnesses: ["claude"], models: ["sonnet"], maxAgents: 2, runningAgents: 0 }),
    // Peers pull with a viewer token: reading signed documents needs no more.
    fetchSnapshot: async (url) => { const r = await fetch(url, { headers: { authorization: `Bearer ${TOKENS.viewer}` } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); },
  });
  const auth = new Auth(parseTokens(Object.entries(TOKENS).map(([role, t]) => tokenLine(`${role}-1`, t, role as "operator")).join("\n")));
  const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, fakeSend), mesh } }, 0, { auth });
  const h = { name, signer, mesh, server };
  hosts.push(h);
  return h;
}

let a: Host, b: Host;
beforeAll(() => { a = start("ws4"); b = start("ws15"); });
afterAll(() => { for (const h of hosts) h.server.stop(true); });

const membership = (version: number, signer = operatorKey) => {
  const body: Membership = { kind: "membership", version, issuedAt: new Date().toISOString(), hosts: [a, b].map((h) => ({ name: h.name, key: h.signer.publicKey, url: h.server.url.href })) };
  return signer.sign(body);
};
const post = (h: Host, token: string, body: unknown, origin: string | null = null) =>
  fetch(`${h.server.url}api/mesh/membership`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

test("membership is delivered only with an operator token, counts only with the operator key, and never goes backwards", async () => {
  expect((await post(a, TOKENS.agent, membership(1))).status).toBe(403);
  expect((await post(a, TOKENS.operator, membership(1), "http://evil.example"))).toHaveProperty("status", 403);
  const forged = await post(a, TOKENS.operator, membership(1, intruder));
  expect(forged.status).toBe(403);
  expect(((await forged.json()) as { error: { kind: string } }).error.kind).toBe("forbidden");
  const tampered = membership(1);
  tampered.body.hosts[1]!.key = intruder.publicKey;
  expect((await post(a, TOKENS.operator, tampered)).status).toBe(400);
  expect((await post(a, TOKENS.operator, "not signed")).status).toBe(400);
  const ok = await post(a, TOKENS.operator, membership(2));
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { accepted: string[] }).accepted).toEqual(["membership v2"]);
  expect((await post(a, TOKENS.operator, membership(1))).status).toBe(409);
});

test("after one host gets membership, both see each other live through pulls alone", async () => {
  // a holds v2 from the previous test; b holds nothing.
  a.mesh.publishSelf();
  const first = await b.mesh.gossipOnce();
  expect(first).toEqual([]); // b has no membership yet, so it knows no peers to pull
  // Seed b by one pull from a, as the timer would after an operator posts membership to any one host.
  const snap = await fetch(`${a.server.url}api/mesh/snapshot`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } });
  expect(snap.status).toBe(200);
  b.mesh.receive(((await snap.json()) as { docs: unknown[] }).docs);
  b.mesh.publishSelf();
  const round = await a.mesh.gossipOnce();
  expect(round.map((r) => [r.host, r.ok, r.error])).toEqual([["ws15", true, ""]]);
  const status = await fetch(`${a.server.url}api/mesh/status`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } });
  const body = (await status.json()) as { membershipVersion: number; hosts: { name: string; status: string }[] };
  expect(body.membershipVersion).toBe(2);
  expect(body.hosts.map((h) => [h.name, h.status])).toEqual([["ws4", "live"], ["ws15", "live"]]);
});

test("without a token the snapshot is refused; without mesh it is unavailable", async () => {
  expect((await fetch(`${a.server.url}api/mesh/snapshot`)).status).toBe(401);
  const store = new Store(":memory:");
  const commands = new Commands(store.db);
  const plain = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, fakeSend) } }, 0, { auth: new Auth(parseTokens(tokenLine("viewer-1", TOKENS.viewer, "viewer"))) });
  try {
    expect((await fetch(`${plain.url}api/mesh/status`, { headers: { authorization: `Bearer ${TOKENS.viewer}` } })).status).toBe(503);
  } finally { plain.stop(true); }
});

test("the membership route takes only membership documents and maps a malformed signer to 400", async () => {
  a.mesh.publishSelf();
  const descriptor = a.mesh.snapshot().docs.find((d) => (d.body as { kind: string }).kind === "capability");
  expect((await post(a, TOKENS.operator, descriptor)).status).toBe(400);
  const bad = { ...membership(3), signer: "a".repeat(43) };
  expect((await post(a, TOKENS.operator, bad)).status).toBe(400);
});
