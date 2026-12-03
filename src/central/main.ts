import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { CentralAuth } from "./auth.ts";
import type { Credential } from "./domain/identity.ts";
import { CentralCommands } from "./data/commands.ts";
import { CentralRequests } from "./data/requests.ts";
import { SupervisorIdentityRegistry } from "./data/identity-registry.ts";
import { createCentralApp } from "./server.ts";
import { loadTlsFiles, tlsFilesFromEnv } from "./tls-files.ts";
import { createHostSocketServer, type HostSocketData } from "./host-socket-server.ts";
import type { Server } from "bun";
import { MeshReplicaStore } from "./data/mesh-replica.ts";
import { meshReplica, type MeshReplica } from "./application/mesh-replica.ts";
import { parseAddressPins, snapshotFetcher } from "../data/mesh-fetch.ts";
import { isKey } from "../domain/mesh.ts";

type MeshConfig = { operatorKey: string; seeds: string[]; peerTokenFile: string; seconds: number; pins: Map<string, string>; caFile?: string };
type Config = { databaseUrl: string; credentialsFile: string; hostname: "127.0.0.1"; port: number; tls?: { certFile: string; keyFile: string }; mesh?: MeshConfig };

// Central keeps a replica of the mesh logs only when all of these are set (spec 5.5); otherwise nothing changes.
export function centralMeshConfig(env: Record<string, string | undefined>): MeshConfig | undefined {
  const key = env.CENTRAL_MESH_OPERATOR_KEY, seeds = env.CENTRAL_MESH_SEEDS, tokenFile = env.CENTRAL_MESH_PEER_TOKEN_FILE;
  if (key === undefined && seeds === undefined && tokenFile === undefined) return undefined;
  if (!key || !isKey(key) || !seeds?.trim() || !tokenFile?.trim()) throw new Error("central mesh replica needs CENTRAL_MESH_OPERATOR_KEY, CENTRAL_MESH_SEEDS and CENTRAL_MESH_PEER_TOKEN_FILE together");
  const urls = seeds.split(",").map((u) => u.trim()).filter(Boolean).map((u) => {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("central mesh seeds must be http(s) URLs");
    return `${url.origin}/`;
  });
  const secondsText = env.CENTRAL_MESH_SYNC_SECONDS ?? "15";
  if (!/^\d+$/.test(secondsText) || Number(secondsText) < 5 || Number(secondsText) > 600) throw new Error("invalid central mesh sync seconds");
  return { operatorKey: key, seeds: urls, peerTokenFile: tokenFile, seconds: Number(secondsText), pins: parseAddressPins(env.CENTRAL_MESH_ADDRESSES), caFile: env.CENTRAL_MESH_CA?.trim() || undefined };
}

export function centralConfig(env: Record<string, string | undefined>): Config {
  const databaseUrl = env.CENTRAL_DATABASE_URL;
  const credentialsFile = env.CENTRAL_CREDENTIALS_FILE;
  if (!databaseUrl?.trim() || !credentialsFile?.trim()) throw new Error("central database URL and credentials file are required");
  if (env.CENTRAL_HOST !== undefined && env.CENTRAL_HOST !== "127.0.0.1") throw new Error("central listener must bind to 127.0.0.1");
  const portText = env.CENTRAL_PORT ?? "4872";
  if (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new Error("invalid central port");
  // TLS is optional and still loopback-only; it lets host agents use wss:// without a proxy.
  const tls = tlsFilesFromEnv(env.CENTRAL_TLS_CERT_FILE, env.CENTRAL_TLS_KEY_FILE, "central");
  const mesh = centralMeshConfig(env);
  return { databaseUrl, credentialsFile, hostname: "127.0.0.1", port: Number(portText), ...(tls ? { tls } : {}), ...(mesh ? { mesh } : {}) };
}

function parseCredentials(text: string): Credential[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some((key) => !["tokenHash", "principal"].includes(key)) || !item.principal || typeof item.principal !== "object" || Array.isArray(item.principal) || Object.keys(item.principal).some((key) => !["name", "role", "principalId", "hostId", "session"].includes(key)))) {
    throw new Error("invalid credentials");
  }
  return value as Credential[];
}

type Dependencies = {
  readCredentials(path: string): Promise<string>;
  createSql(url: string): SQL;
  readTlsFile?(path: string): Promise<string>;
  serve(options: { hostname: "127.0.0.1"; port: number; tls?: { cert: string; key: string }; fetch: (request: Request, server: Server<HostSocketData>) => Response | undefined | Promise<Response>; websocket: ReturnType<typeof createHostSocketServer>["websocket"] }): Pick<Server<HostSocketData>, "stop">;
};

const defaults: Dependencies = {
  readCredentials: (path) => Bun.file(path).text(),
  createSql: (url) => new SQL(url),
  serve: (options) => Bun.serve(options),
};

// How long stop() lets accepted requests finish and reply before force-closing connections.
// Same value as cooperative-main.ts; defined here so this entry point does not import that module graph.
export const CENTRAL_SHUTDOWN_GRACE_MS = 10_000;

export async function startCentral(env: Record<string, string | undefined> = process.env, deps: Dependencies = defaults, options: { shutdownGraceMs?: number } = {}) {
  const config = centralConfig(env);
  const shutdownGraceMs = options.shutdownGraceMs ?? CENTRAL_SHUTDOWN_GRACE_MS;
  if (!Number.isSafeInteger(shutdownGraceMs) || shutdownGraceMs < 1 || shutdownGraceMs > 2_147_483_647) throw new Error("invalid shutdown grace");
  let auth: CentralAuth;
  let credentials: Credential[];
  try {
    credentials = parseCredentials(await deps.readCredentials(config.credentialsFile));
    auth = new CentralAuth(credentials);
  }
  catch { throw new Error("invalid or unreadable central credentials file"); }
  const tls = config.tls ? await loadTlsFiles(config.tls, "central", deps.readTlsFile) : undefined;
  let db: SQL | undefined;
  try {
    db = deps.createSql(config.databaseUrl);
    const commands = new CentralCommands(db);
    const requests = new CentralRequests(db);
    const identityRegistry = new SupervisorIdentityRegistry(db);
    await commands.initialize();
    await requests.initialize();
    await identityRegistry.initialize();
    let replica: MeshReplica | undefined;
    let syncTimer: ReturnType<typeof setInterval> | undefined;
    if (config.mesh) {
      const store = new MeshReplicaStore(db);
      await store.initialize();
      const token = (await deps.readCredentials(config.mesh.peerTokenFile)).trim();
      if (!token) throw new Error("central mesh peer token file is empty");
      replica = meshReplica({ store, operatorKey: config.mesh.operatorKey, seeds: config.mesh.seeds, fetchJson: snapshotFetcher(token, undefined, undefined, config.mesh.pins, config.mesh.caFile ? readFileSync(config.mesh.caFile, "utf8") : undefined) });
      const r = replica;
      let busy = false;
      const round = async () => {
        if (busy) return;
        busy = true;
        try {
          const out = await r.syncOnce();
          for (const e of out.errors) console.warn(`mesh replica: ${e}`);
          for (const h of out.hosts) if (h.refused || h.error) console.warn(`mesh replica ${h.host}: ${h.refused ?? h.error}`);
        } catch (e) { console.error(`mesh replica round failed: ${e instanceof Error ? e.message : String(e)}`); }
        finally { busy = false; }
      };
      void round();
      syncTimer = setInterval(round, config.mesh.seconds * 1000);
    }
    for (const { principal } of credentials) {
      if (principal.role === "supervisor" && !await identityRegistry.matches(principal)) throw new Error("supervisor identity is not active");
    }
    const hostSocket = createHostSocketServer({ auth, onInventory: () => {} });
    const app = createCentralApp({ auth, commands, requests, identities: identityRegistry, listHosts: hostSocket.listHosts, ...(replica ? { meshReplica: replica } : {}) });
    const pending = new Set<Promise<Response>>();
    const server = deps.serve({
      hostname: config.hostname,
      port: config.port,
      ...(tls ? { tls } : {}),
      fetch: (request, server) => {
        if (new URL(request.url).pathname === "/api/host/socket") return hostSocket.fetch(request, server);
        const task = Promise.resolve(app.fetch(request));
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
        return task;
      },
      websocket: hostSocket.websocket,
    });
    const pool = db;
    let stopping: Promise<void> | undefined;
    // Stop accepting, close idle host WebSockets with 1001, let accepted requests reply
    // until the grace deadline, then force-close.
    // SQL work is always awaited (unbounded) before the pool closes under it.
    return { server, stop() {
      return stopping ??= (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        clearInterval(syncTimer);
        const deadline = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), shutdownGraceMs); });
        try {
          const graceful = Promise.allSettled([server.stop(false), ...pending]);
          hostSocket.closeAll();
          const drained = await Promise.race([graceful.then(() => true), deadline]);
          if (!drained) await server.stop(true);
        } finally {
          clearTimeout(timer);
          await Promise.allSettled([...pending]);
          await pool.close();
        }
      })();
    } };
  } catch {
    if (db) { try { await db.close(); } catch { /* Preserve the sanitized startup error. */ } }
    throw new Error("central startup failed");
  }
}

// SIGINT or SIGTERM starts a graceful stop. Both listeners are removed once stopping begins,
// so a second signal gets the default action and kills the process immediately.
if (import.meta.main) {
  startCentral().then((running) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      running.stop().catch(() => { console.error("central shutdown failed; in-flight outcomes may be unknown"); process.exitCode = 1; });
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }, () => {
    console.error("central startup failed; check local configuration");
    process.exitCode = 1;
  });
}
