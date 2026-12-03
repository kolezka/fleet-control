// Operator signing tool for the mesh. The operator's Ed25519 private key lives only in the macOS login keychain
// (generic password, service fleet-control-operator-key); this tool reads it with `security` for each signature
// and never writes it to disk. Owner answer 3: keychain key; signatures need this Mac online and unlocked.
//
//   bun scripts/mesh-operator.ts init                       make the key if none exists; print the public key
//   bun scripts/mesh-operator.ts pub                        print the public key
//   bun scripts/mesh-operator.ts membership <version> name|key|url ...   print a signed membership
//   bun scripts/mesh-operator.ts gate <host> <runId> <move> <state> <revision> [minutes] [note]
//   bun scripts/mesh-operator.ts rehome <runId> <from> <to> <fromSeq> <fromHash> [minutes] [note]
//
// Signed documents go to stdout as JSON, ready to POST to /api/mesh/membership, .../signed-gate or .../rehome.
import { createPrivateKey } from "node:crypto";
import { newKeyPem, signerFromPem } from "../src/data/host-key.ts";

const SERVICE = "fleet-control-operator-key";
const ACCOUNT = "operator";
const security = (args: string[], stdin?: string) => {
  const p = Bun.spawnSync(["/usr/bin/security", ...args], { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const readPem = (): string | null => {
  const r = security(["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"]);
  if (r.code === 44) return null; // not found
  if (r.code !== 0) throw new Error(`keychain read failed (security exit ${r.code}): ${r.err.trim()}`);
  // Stored as base64 PKCS8 DER (64 characters): `security` cuts a prompted secret at 128 characters.
  return createPrivateKey({ key: Buffer.from(r.out.trim(), "base64"), format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" }).toString();
};
const signer = () => {
  const pem = readPem();
  if (!pem) throw new Error(`no operator key in the keychain (service ${SERVICE}); run init`);
  return signerFromPem(pem);
};
const iso = (ms: number) => new Date(ms).toISOString();
const print = (v: unknown) => console.log(JSON.stringify(v));

const [cmd, ...args] = process.argv.slice(2);
switch (cmd) {
  case "init": {
    if (readPem()) { console.log(signer().publicKey); break; }
    // -w as the last option reads the secret from stdin (prompted twice when interactive; here piped).
    const b64 = (createPrivateKey(newKeyPem()).export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");
    const r = security(["add-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-l", "Fleet Control mesh operator key", "-w"], `${b64}\n${b64}\n`);
    if (r.code !== 0) throw new Error(`keychain write failed (security exit ${r.code}): ${r.err.trim()}`);
    console.log(signer().publicKey);
    break;
  }
  case "pub": console.log(signer().publicKey); break;
  case "membership": {
    const [version, ...hosts] = args;
    if (!version || !hosts.length) throw new Error("usage: membership <version> name|key|url ...");
    print(signer().sign({ kind: "membership", version: Number(version), issuedAt: iso(Date.now()), hosts: hosts.map((h) => { const [name, key, url] = h.split("|"); return { name, key, url }; }) }));
    break;
  }
  case "gate": {
    const [host, runId, move, expectedState, revision, minutes = "60", note = ""] = args;
    if (!host || !runId || !move || !expectedState || !revision) throw new Error("usage: gate <host> <runId> <move> <state> <revision> [minutes] [note]");
    const t = Date.now();
    print(signer().sign({ kind: "gate", host, runId, move, expectedState, expectedRevision: Number(revision), issuedAt: iso(t), expiresAt: iso(t + Number(minutes) * 60_000), note }));
    break;
  }
  case "rehome": {
    const [runId, from, to, fromSeq, fromHash, minutes = "60", note = ""] = args;
    if (!runId || !from || !to || !fromSeq || !fromHash) throw new Error("usage: rehome <runId> <from> <to> <fromSeq> <fromHash> [minutes] [note]");
    const t = Date.now();
    print(signer().sign({ kind: "rehome", runId, from, to, fromSeq: Number(fromSeq), fromHash, issuedAt: iso(t), expiresAt: iso(t + Number(minutes) * 60_000), note }));
    break;
  }
  default:
    throw new Error("commands: init | pub | membership | gate | rehome");
}
