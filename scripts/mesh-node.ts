// Scratch mesh node for two-host tests: the host service's mesh routes only, no fleet, its own database.
// Not the installed service. Usage:
//   FLEET_CONTROL_MESH_NAME=ws4 FLEET_CONTROL_MESH_KEY=~/.config/fleet-control-mesh/host.key \
//   FLEET_CONTROL_MESH_OPERATOR_KEY=<b64url> FLEET_CONTROL_MESH_PEER_TOKEN_FILE=<file> \
//   MESH_NODE_TOKENS=<tokens file> MESH_NODE_DB=<sqlite path> bun scripts/mesh-node.ts <bind address> <port>
import { readFileSync } from "node:fs";
import { Auth, parseTokens } from "../src/auth.ts";
import { Commands } from "../src/data/commands.ts";
import { Deliverer } from "../src/application/delivery.ts";
import { Store } from "../src/data/store.ts";
import { MeshStore } from "../src/data/mesh.ts";
import { loadOrCreateHostKey, readPrivateFile } from "../src/data/host-key.ts";
import { snapshotFetcher } from "../src/data/mesh-fetch.ts";
import { meshUseCases } from "../src/application/mesh.ts";
import { meshSettingsFromEnv } from "../src/mesh-config.ts";
import { serve } from "../src/server.ts";

const [hostname = "127.0.0.1", portArg = "4890"] = process.argv.slice(2);
const settings = meshSettingsFromEnv(process.env);
if (!settings) throw new Error("set FLEET_CONTROL_MESH_NAME, FLEET_CONTROL_MESH_KEY and FLEET_CONTROL_MESH_OPERATOR_KEY");
const tokensFile = process.env.MESH_NODE_TOKENS;
if (!tokensFile) throw new Error("set MESH_NODE_TOKENS");
const store = new Store(process.env.MESH_NODE_DB ?? ":memory:");
const commands = new Commands(store.db);
const signer = loadOrCreateHostKey(settings.keyFile);
const peerToken = settings.peerTokenFile ? readPrivateFile(settings.peerTokenFile, "mesh peer token").trim() : null;
const mesh = meshUseCases({
  store: new MeshStore(store.db),
  operatorKey: settings.operatorKey,
  self: { name: settings.name, signer },
  describe: () => ({ harnesses: settings.harnesses, models: settings.models, maxAgents: settings.maxAgents, runningAgents: 0 }),
  fetchSnapshot: snapshotFetcher(peerToken),
  seeds: settings.seeds,
});
const fleet = { screen: async () => "", status: async () => ({ sessions: [] }) } as never;
const server = serve({ fleet, store, control: { commands, deliverer: new Deliverer(commands, async () => ({ exitCode: 1, stdout: "", stderr: "no fleet on a mesh node" })), mesh } }, Number(portArg), {
  hostname, auth: new Auth(parseTokens(readFileSync(tokensFile, "utf8"))), hostName: settings.name,
});
console.log(`mesh node ${settings.name} on ${server.url} key ${signer.publicKey}`);
const round = async () => {
  try { mesh.publishSelf(); } catch (e) { console.warn(`publish: ${e instanceof Error ? e.message : String(e)}`); }
  for (const p of await mesh.gossipOnce()) {
    if (!p.ok) console.warn(`pull ${p.host}: ${p.error}`);
    for (const r of p.refused) if (r.kind !== "stale") console.warn(`pull ${p.host}: refused ${r.what}: ${r.message}`);
    if (p.accepted.length) console.log(`pull ${p.host}: ${p.accepted.join(", ")}`);
  }
};
void round();
setInterval(() => void round(), settings.gossipSeconds * 1000);
