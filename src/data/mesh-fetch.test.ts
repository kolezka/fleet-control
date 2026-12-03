import { afterAll, beforeAll, expect, test } from "bun:test";
import { snapshotFetcher } from "./mesh-fetch.ts";

let server: ReturnType<typeof Bun.serve>;
let seenAuth: (string | null)[] = [];
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const path = new URL(req.url).pathname;
    seenAuth.push(req.headers.get("authorization"));
    if (path === "/ok") return Response.json({ docs: [] });
    if (path === "/redirect") return Response.redirect(`${server.url}ok`, 302);
    if (path === "/big") return new Response(JSON.stringify({ docs: ["x".repeat(2000)] }), { headers: { "content-type": "application/json" } });
    if (path === "/stream") return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(600)); } }));
    return new Response("no", { status: 403 });
  } });
});
afterAll(() => server.stop(true));

test("a snapshot is read with the token, without following redirects, and within a byte cap", async () => {
  const get = snapshotFetcher("peer-token", 2000, 1000);
  expect(await get(`${server.url}ok`)).toEqual({ docs: [] });
  expect(seenAuth.at(-1)).toBe("Bearer peer-token");
  seenAuth = [];
  await expect(get(`${server.url}redirect`)).rejects.toThrow();
  await Bun.sleep(50);
  expect(seenAuth).toEqual(["Bearer peer-token"]); // the redirect target was never asked
  await expect(get(`${server.url}big`)).rejects.toThrow("over 1000");
  await expect(get(`${server.url}stream`)).rejects.toThrow("over 1000");
  await expect(get(`${server.url}denied`)).rejects.toThrow("HTTP 403");
});

// A TLS member reached by a pinned address: certificates made with openssl at test time, not real hosts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAddressPins } from "./mesh-fetch.ts";

test("a pinned address is dialled by IP while TLS still checks the member's name, and pins parse strictly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-pin-"));
  try {
    const make = async (name: string, san: string) => {
      const p = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${san}`,
        "-addext", `subjectAltName=DNS:${san}`, "-days", "2", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`)], { stdout: "ignore", stderr: "ignore" });
      expect(await p.exited).toBe(0);
      return { cert: await Bun.file(join(dir, `${name}.pem`)).text(), key: await Bun.file(join(dir, `${name}.key`)).text() };
    };
    const good = await make("good", "peer.mesh.test");
    const other = await make("other", "someone-else.test");
    let host = "";
    const serve = (pair: { cert: string; key: string }) => Bun.serve({ port: 0, hostname: "127.0.0.1", tls: pair, fetch(req) { host = req.headers.get("host") ?? ""; return Response.json({ docs: ["ok"] }); } });
    const s1 = serve(good);
    const s2 = serve(other);
    try {
      const pins = parseAddressPins("peer.mesh.test=127.0.0.1");
      expect(await snapshotFetcher("t", 3000, 1000, pins, good.cert)(`https://peer.mesh.test:${s1.port}/snap`)).toEqual({ docs: ["ok"] });
      expect(host).toBe(`peer.mesh.test:${s1.port}`);
      // Same pin, but the certificate there names another host: refused.
      await expect(snapshotFetcher("t", 3000, 1000, pins, other.cert)(`https://peer.mesh.test:${s2.port}/snap`)).rejects.toThrow(/peer\.mesh\.test|altnames|certificate/i);
      // Without the extra CA the private certificate is not trusted.
      await expect(snapshotFetcher("t", 3000, 1000, pins)(`https://peer.mesh.test:${s1.port}/snap`)).rejects.toThrow();
      // Without a pin the name is resolved as usual (and .test does not resolve).
      await expect(snapshotFetcher("t", 3000, 1000, new Map(), good.cert)(`https://peer.mesh.test:${s1.port}/snap`)).rejects.toThrow();
    } finally { s1.stop(true); s2.stop(true); }
    expect([...parseAddressPins(" A.b=1.2.3.4 , c=[fd7a::1]")]).toEqual([["a.b", "1.2.3.4"], ["c", "[fd7a::1]"]]);
    expect(() => parseAddressPins("a=example.com")).toThrow("must be name=IPv4");
    expect(() => parseAddressPins("a=999.1.1.1")).toThrow("is not a valid address");
    expect(() => parseAddressPins("a=[:::]")).toThrow("is not a valid address");
    expect(parseAddressPins(undefined).size).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
