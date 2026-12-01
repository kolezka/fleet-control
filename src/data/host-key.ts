// Ed25519 keys for mesh documents. A host key lives in one file, created once with mode 0600 and never rewritten;
// losing it means a new key and a new membership entry, not a silent replacement.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, isKey, MeshError, type Signed } from "../domain/mesh.ts";

export type Signer = { publicKey: string; sign<T>(body: T): Signed<T> };

const rawPublic = (k: KeyObject) => (createPublicKey(k).export({ format: "jwk" }) as { x: string }).x;

export function signerFromPem(pem: string): Signer {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new MeshError("invalid", "key is not Ed25519");
  const publicKey = rawPublic(key);
  return {
    publicKey,
    sign: (body) => ({ body, signer: publicKey, sig: sign(null, Buffer.from(canonicalJson(body)), key).toString("base64url") }),
  };
}

export function newKeyPem(): string {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}

// Loads the key at `path`, creating it if absent. Refuses a key file others can read.
export function loadOrCreateHostKey(path: string): Signer {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, newKeyPem(), { mode: 0o600, flag: "wx" });
  }
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new MeshError("invalid", `host key ${path} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  return signerFromPem(readFileSync(path, "utf8"));
}

// Checks the signature against the key the document names. The caller then decides whether that key may say it.
export function verifySigned(doc: unknown): Signed<unknown> {
  const d = doc as Partial<Signed<unknown>> | null;
  if (!d || typeof d !== "object" || !isKey(d.signer) || typeof d.sig !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(d.sig) || d.body === undefined) {
    throw new MeshError("signature", "not a signed document");
  }
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: d.signer }, format: "jwk" });
  let bytes: Buffer;
  try { bytes = Buffer.from(canonicalJson(d.body)); } catch { throw new MeshError("signature", "body has no canonical form"); }
  if (!verify(null, bytes, pub, Buffer.from(d.sig, "base64url"))) throw new MeshError("signature", "signature does not match");
  return { body: d.body, signer: d.signer, sig: d.sig };
}
