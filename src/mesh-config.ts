// Mesh settings from the environment. All three of name, key file and operator key, or none (mesh off).
import { isKey } from "./domain/mesh.ts";

export type MeshSettings = {
  name: string; // this host's name in the signed membership
  keyFile: string; // Ed25519 host key, created with mode 0600 on first start
  operatorKey: string; // operator public key (base64url raw Ed25519); only it signs membership
  peerTokenFile: string | null; // file holding the bearer token this host presents when pulling peers' snapshots
  harnesses: string[];
  models: string[];
  maxAgents: number;
  gossipSeconds: number;
  seeds: string[]; // service URLs to pull from while this host holds no membership
  addressPins: string | undefined; // FLEET_CONTROL_MESH_ADDRESSES, parsed by the fetcher (name=IP,...)
  caFile: string | undefined; // FLEET_CONTROL_MESH_CA: PEM file of extra CAs trusted for members' certificates
};

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function meshSettingsFromEnv(env: Record<string, string | undefined>): MeshSettings | null {
  const name = env.FLEET_CONTROL_MESH_NAME?.trim();
  const keyFile = env.FLEET_CONTROL_MESH_KEY?.trim();
  const operatorKey = env.FLEET_CONTROL_MESH_OPERATOR_KEY?.trim();
  if (!name && !keyFile && !operatorKey) return null;
  if (!name || !keyFile || !operatorKey) throw new Error("FLEET_CONTROL_MESH_NAME, FLEET_CONTROL_MESH_KEY and FLEET_CONTROL_MESH_OPERATOR_KEY go together");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error("FLEET_CONTROL_MESH_NAME must be 1-64 of A-Z a-z 0-9 . _ -");
  if (!isKey(operatorKey)) throw new Error("FLEET_CONTROL_MESH_OPERATOR_KEY is not a base64url Ed25519 public key");
  const maxAgents = Number(env.FLEET_CONTROL_MESH_MAX_AGENTS ?? "0");
  if (!Number.isSafeInteger(maxAgents) || maxAgents < 0 || maxAgents > 64) throw new Error("FLEET_CONTROL_MESH_MAX_AGENTS must be 0-64");
  const gossipSeconds = Number(env.FLEET_CONTROL_MESH_GOSSIP_SECONDS ?? "15");
  // Below the 60 s descriptor lifetime with room for a missed round, so a live host does not flicker to unknown.
  if (!Number.isSafeInteger(gossipSeconds) || gossipSeconds < 6 || gossipSeconds > 25) throw new Error("FLEET_CONTROL_MESH_GOSSIP_SECONDS must be 6-25");
  const seeds = list(env.FLEET_CONTROL_MESH_SEEDS).map((s) => {
    let u: URL;
    try { u = new URL(s); } catch { throw new Error(`FLEET_CONTROL_MESH_SEEDS: ${s} is not a URL`); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error(`FLEET_CONTROL_MESH_SEEDS: ${s} must be http(s) without credentials`);
    return u.origin + "/";
  });
  const peerTokenFile = env.FLEET_CONTROL_MESH_PEER_TOKEN_FILE?.trim() || null;
  return { name, keyFile, operatorKey, peerTokenFile, harnesses: list(env.FLEET_CONTROL_MESH_HARNESSES), models: list(env.FLEET_CONTROL_MESH_MODELS), maxAgents, gossipSeconds, seeds, addressPins: env.FLEET_CONTROL_MESH_ADDRESSES?.trim() || undefined, caFile: env.FLEET_CONTROL_MESH_CA?.trim() || undefined };
}
