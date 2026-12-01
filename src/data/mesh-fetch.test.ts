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
