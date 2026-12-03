// Operator signing tool for the mesh. The operator's Ed25519 private key lives only in the macOS login keychain
// (generic password, service fleet-control-operator-key); this tool reads it with `security` for each signature
// and never writes it to disk. Owner answer 3: keychain key; signatures need this Mac online and unlocked.
//
// Keychain item: created with an empty trusted-application list (-T ""), so each read asks on this Mac. The
// prompt names /usr/bin/security, not this tool, and "Always Allow" would restore unattended reads: answer
// "Allow" only for a signature you asked for. Reads fail over SSH without a GUI session. An item made before
// this rule keeps its old list; delete it in Keychain Access and run init again (and re-sign membership).
//
//   bun scripts/mesh-operator.ts init                       make the key if none exists; print the public key
//   bun scripts/mesh-operator.ts pub                        print the public key
//   bun scripts/mesh-operator.ts membership <file.json> [current.json]   sign {version, hosts, retired?} after
//                                                           checking it; with the signed current membership it
//                                                           must keep every host's keys (--revoke to skip that)
//                                                           (hosts: name, key, url, history?; retired: name, history)
//   bun scripts/mesh-operator.ts gate <host> <runId> <move> <state> <revision> [minutes] [note]
//   bun scripts/mesh-operator.ts rehome <runId> <from> <to> <fromSeq> <fromHash> [minutes] [note]
//
// Signed documents go to stdout as JSON, ready to POST to /api/mesh/membership, .../signed-gate or .../rehome.
import { createPrivateKey } from "node:crypto";
import { newKeyPem, signerFromPem } from "../src/data/host-key.ts";
import { checkSuccession, parseMembership } from "../src/domain/mesh.ts";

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
    // -T "" trusts no application, so every read (this tool's `security` included) asks the user on this Mac:
    // a process of the same user cannot read the key unattended.
    const b64 = (createPrivateKey(newKeyPem()).export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");
    const r = security(["add-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-l", "Fleet Control mesh operator key", "-T", "", "-w"], `${b64}\n${b64}\n`);
    if (r.code !== 0) throw new Error(`keychain write failed (security exit ${r.code}): ${r.err.trim()}`);
    console.log(signer().publicKey);
    break;
  }
  case "pub": console.log(signer().publicKey); break;
  case "membership": {
    // A key change keeps the old key as history and a removed host moves to retired, so every host's whole log
    // stays checkable; the file says so explicitly and is checked by the same parser the hosts use.
    const revoke = args.includes("--revoke");
    const [file, currentFile] = args.filter((a) => a !== "--revoke");
    if (!file) throw new Error("usage: membership <file.json> [current-signed.json] [--revoke]");
    const spec = JSON.parse(await Bun.file(file).text()) as { version: number; hosts: unknown[]; retired?: unknown[] };
    const body = parseMembership({ kind: "membership", version: spec.version, issuedAt: iso(Date.now()), hosts: spec.hosts, ...(spec.retired ? { retired: spec.retired } : {}) });
    if (currentFile) {
      const current = parseMembership((JSON.parse(await Bun.file(currentFile).text()) as { body: unknown }).body);
      if (body.version <= current.version) throw new Error(`version ${body.version} is not above the current ${current.version}`);
      if (!revoke) checkSuccession(current, body);
    } else if (body.version !== 1) throw new Error("pass the current signed membership for any version after 1");
    print(signer().sign(body));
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
