import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshError } from "../domain/mesh.ts";
import { loadOrCreateHostKey, newKeyPem, signerFromPem, verifySigned } from "./host-key.ts";

const kind = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return e instanceof MeshError ? e.kind : String(e); } };

test("a signed document verifies, and any change to body, signer or signature does not", () => {
  const a = signerFromPem(newKeyPem());
  const b = signerFromPem(newKeyPem());
  const doc = a.sign({ kind: "x", n: 1, list: [1, 2] });
  expect(verifySigned(doc).signer).toBe(a.publicKey);
  // Key order does not matter; the signature covers canonical JSON.
  expect(kind(() => verifySigned({ ...doc, body: { list: [1, 2], n: 1, kind: "x" } }))).toBe("ok");
  expect(kind(() => verifySigned({ ...doc, body: { ...doc.body, n: 2 } }))).toBe("signature");
  expect(kind(() => verifySigned({ ...doc, body: { ...doc.body, list: [2, 1] } }))).toBe("signature");
  expect(kind(() => verifySigned({ ...doc, signer: b.publicKey }))).toBe("signature");
  expect(kind(() => verifySigned({ ...doc, sig: b.sign(doc.body).sig }))).toBe("signature");
  expect(kind(() => verifySigned({ ...doc, sig: "x" }))).toBe("signature");
  expect(kind(() => verifySigned({ body: doc.body, signer: doc.signer }))).toBe("signature");
  expect(kind(() => verifySigned(null))).toBe("signature");
});

test("the host key is created once with mode 0600, kept across loads, and refused when others can read it", () => {
  const dir = mkdtempSync(join(tmpdir(), "fc-key-"));
  const path = join(dir, "nested", "host.key");
  const first = loadOrCreateHostKey(path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const pem = readFileSync(path, "utf8");
  expect(loadOrCreateHostKey(path).publicKey).toBe(first.publicKey);
  expect(readFileSync(path, "utf8")).toBe(pem);
  chmodSync(path, 0o644);
  expect(kind(() => loadOrCreateHostKey(path))).toBe("invalid");
  const other = join(dir, "rsa.key");
  writeFileSync(other, "not a key", { mode: 0o600 });
  expect(kind(() => loadOrCreateHostKey(other))).not.toBe("ok");
});
