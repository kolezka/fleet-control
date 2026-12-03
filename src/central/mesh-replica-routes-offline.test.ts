// Central's mesh replica routes: operator only, 503 when not configured, inputs checked.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { CentralAuth } from "./auth.ts";
import { createCentralApp } from "./server.ts";
import { centralMeshConfig } from "./main.ts";
import type { MeshReplica } from "./application/mesh-replica.ts";

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const auth = new CentralAuth([
  { tokenHash: hash("operator"), principal: { name: "operator", role: "operator" } },
  { tokenHash: hash("host"), principal: { name: "host-a", role: "host", hostId: "host-a" } as never },
]);
const identities = { async matches() { return true; } };
const commands = {} as never;
const calls: unknown[][] = [];
const replica = {
  inbox: async () => [{ runId: "r1", host: "ws4", seq: 3, state: "awaiting_approval", revision: 4, title: "t", spentUsd: 1, at: "2026-12-03T00:00:00.000Z" }],
  heads: async () => [{ host: "ws4", seq: 3, hash: "h" }],
  entries: async (...a: unknown[]) => { calls.push(a); return []; },
} as unknown as MeshReplica;
const get = (app: ReturnType<typeof createCentralApp>, path: string, token = "operator") => app.fetch(new Request(`http://127.0.0.1${path}`, { headers: { authorization: `Bearer ${token}` } }));

test("mesh replica routes answer the operator, refuse others, and say when the replica is off", async () => {
  const app = createCentralApp({ auth, commands, identities, meshReplica: replica });
  const inbox = await get(app, "/api/mesh/inbox");
  expect(inbox.status).toBe(200);
  expect((await inbox.json() as { inbox: { runId: string }[] }).inbox.map((i) => i.runId)).toEqual(["r1"]);
  expect((await get(app, "/api/mesh/heads")).status).toBe(200);
  expect((await get(app, "/api/mesh/inbox", "host")).status).toBe(403);
  expect((await get(app, "/api/mesh/inbox", "nobody")).status).toBe(401);
  expect((await get(app, "/api/mesh/entries?host=ws4&after=2&limit=10")).status).toBe(200);
  expect(calls).toEqual([["ws4", 2, 10]]);
  for (const q of ["host=../x&after=0&limit=1", "host=ws4&after=-1&limit=1", "host=ws4&after=0&limit=0", "after=0&limit=1"]) expect((await get(app, `/api/mesh/entries?${q}`)).status).toBe(400);
  const off = createCentralApp({ auth, commands, identities });
  for (const p of ["/api/mesh/inbox", "/api/mesh/heads", "/api/mesh/entries?host=ws4&after=0&limit=1"]) expect((await get(off, p)).status).toBe(503);
});

test("the replica config is all or nothing, with a valid operator key and http(s) seeds", () => {
  const key = "S55jwoSDqrfh1Mhtn-rtiY-Tw64qLQMCOM4reOJy0UQ";
  expect(centralMeshConfig({})).toBeUndefined();
  expect(centralMeshConfig({ CENTRAL_MESH_OPERATOR_KEY: key, CENTRAL_MESH_SEEDS: "http://100.64.0.6:4871/x, https://h:1", CENTRAL_MESH_PEER_TOKEN_FILE: "/t" })).toEqual({ operatorKey: key, seeds: ["http://100.64.0.6:4871/", "https://h:1/"], peerTokenFile: "/t", seconds: 15, pins: new Map() });
  expect(() => centralMeshConfig({ CENTRAL_MESH_OPERATOR_KEY: key })).toThrow("together");
  expect(() => centralMeshConfig({ CENTRAL_MESH_OPERATOR_KEY: "short", CENTRAL_MESH_SEEDS: "http://a/", CENTRAL_MESH_PEER_TOKEN_FILE: "/t" })).toThrow("together");
  expect(() => centralMeshConfig({ CENTRAL_MESH_OPERATOR_KEY: key, CENTRAL_MESH_SEEDS: "ftp://a/", CENTRAL_MESH_PEER_TOKEN_FILE: "/t" })).toThrow("http(s)");
  expect(() => centralMeshConfig({ CENTRAL_MESH_OPERATOR_KEY: key, CENTRAL_MESH_SEEDS: "http://a/", CENTRAL_MESH_PEER_TOKEN_FILE: "/t", CENTRAL_MESH_SYNC_SECONDS: "1" })).toThrow("seconds");
});

test("the inbox shows only runs waiting at a gate, skips copies moved away, and takes the newer of two live copies", async () => {
  const { meshReplica } = await import("./application/mesh-replica.ts");
  const run = (host: string, seq: number, at: string, run: Record<string, unknown>) => ({ body: { kind: "entry", host, seq, prev: "", at, type: "swarm.run", data: { run: { task: { title: "t" }, revision: 1, spentUsd: 0, ...run } } }, signer: "", sig: "" });
  const docs = [
    run("ws15", 1, "2026-12-03T00:00:01.000Z", { id: "moved", state: "awaiting_approval" }),
    run("ws15", 2, "2026-12-03T00:00:02.000Z", { id: "moved", state: "awaiting_approval", movedTo: "ws4" }),
    // The run was adopted on ws4 before ws15 copied the move and marked its own copy moved.
    run("ws4", 1, "2026-12-03T00:00:01.500Z", { id: "moved", state: "running" }),
    run("ws4", 2, "2026-12-03T00:00:04.000Z", { id: "plan", state: "awaiting_decomposition_gate" }),
    run("ws4", 3, "2026-12-03T00:00:05.000Z", { id: "busy", state: "running" }),
    // Two unmoved copies (a move not copied yet): the copy from the later move wins, as on the hosts, even
    // when the other host's clock stamps its snapshot later.
    run("ws15", 3, "2026-12-03T00:00:09.500Z", { id: "dup", state: "running", move: { issuedAt: "2026-12-03T00:00:00.000Z", sig: "a" } }),
    run("ws4", 5, "2026-12-03T00:00:05.700Z", { id: "dup", state: "awaiting_approval", move: { issuedAt: "2026-12-03T00:00:03.000Z", sig: "b" } }),
  ];
  const r = meshReplica({ store: { ofType: async () => docs } as never, operatorKey: "", seeds: [], fetchJson: async () => null });
  expect((await r.inbox()).map((i) => [i.runId, i.host, i.state])).toEqual([["plan", "ws4", "awaiting_decomposition_gate"], ["dup", "ws4", "awaiting_approval"]]);
  docs.push(run("ws4", 4, "2026-12-03T00:00:06.000Z", { id: "moved", state: "awaiting_approval" }));
  expect((await r.inbox()).map((i) => [i.runId, i.host, i.seq])).toEqual([["plan", "ws4", 2], ["dup", "ws4", 5], ["moved", "ws4", 4]]);
  // Neither copy moved (same id on two hosts): the newer snapshot decides, not the order hosts are read in.
  docs.push(run("ws15", 4, "2026-12-03T00:00:08.000Z", { id: "twin", state: "awaiting_approval" }));
  docs.push(run("ws4", 6, "2026-12-03T00:00:07.000Z", { id: "twin", state: "running" }));
  expect((await r.inbox()).find((i) => i.runId === "twin")?.host).toBe("ws15");
  docs.splice(-2, 2, run("ws15", 4, "2026-12-03T00:00:07.000Z", { id: "twin", state: "awaiting_approval" }), run("ws4", 6, "2026-12-03T00:00:08.000Z", { id: "twin", state: "running" }));
  expect((await r.inbox()).find((i) => i.runId === "twin")).toBeUndefined();
});
