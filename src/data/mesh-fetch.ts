// Pulls a peer's mesh snapshot over HTTP: no redirects (the token goes only to the member URL), a time limit,
// and a byte cap read as the body streams, since a member could otherwise send an endless body.
import { checkServerIdentity, rootCertificates } from "node:tls";

export const MAX_SNAPSHOT_BYTES = 1024 * 1024;

// Optional fixed addresses for member host names (name -> IP), for a host whose resolver cannot see the
// tailnet's names. The request goes to the IP, but TLS still checks the certificate against the name in the
// URL and the Host header carries the name, so a pin changes where we dial, never whom we trust.
export type AddressPins = ReadonlyMap<string, string>;

export function parseAddressPins(text: string | undefined): Map<string, string> {
  const pins = new Map<string, string>();
  for (const part of (text ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9.-]{1,253})=(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:]+\])$/.exec(part);
    if (!m) throw new Error(`address pin "${part}" must be name=IPv4 or name=[IPv6]`);
    // The URL parser normalizes a valid address and rejects an invalid one; a pin must survive it unchanged.
    let parsed = "";
    try { parsed = new URL(`http://${m[2]}/`).hostname; } catch { /* refused below */ }
    if (parsed !== m[2]!.toLowerCase()) throw new Error(`address pin "${part}" is not a valid address`);
    pins.set(m[1]!.toLowerCase(), m[2]!);
  }
  return pins;
}

// ca: extra trusted CA certificates (PEM) for members whose certificates come from a private CA, such as mkcert.
export function snapshotFetcher(token: string | null, timeoutMs = 5000, maxBytes = MAX_SNAPSHOT_BYTES, pins: AddressPins = new Map(), ca?: string) {
  return async (url: string): Promise<unknown> => {
    const target = new URL(url);
    const pinned = pins.get(target.hostname.toLowerCase());
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    let init: RequestInit & { tls?: unknown } = { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
    // Extra, not instead: the public roots stay trusted alongside the private CA.
    const cas = ca ? [...rootCertificates, ca] : undefined;
    if (cas && target.protocol === "https:") init = { ...init, tls: { ca: cas } };
    let dial = url;
    if (pinned) {
      const name = target.hostname;
      const via = new URL(url);
      via.hostname = pinned;
      if (via.hostname !== pinned.toLowerCase()) throw new Error(`address pin ${pinned} for ${name} was not applied`);
      dial = via.href;
      headers.host = target.host;
      if (target.protocol === "https:") init = { ...init, tls: { ...(cas ? { ca: cas } : {}), serverName: name, checkServerIdentity: (_host: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(name, cert) } };
    }
    const res = await fetch(dial, init);
    if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) { await res.body?.cancel(); throw new Error(`snapshot of ${declared} bytes is over ${maxBytes}`); }
    const reader = res.body?.getReader();
    if (!reader) throw new Error("snapshot has no body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error(`snapshot is over ${maxBytes} bytes`); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
}
