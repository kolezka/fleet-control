// Pulls a peer's mesh snapshot over HTTP: no redirects (the token goes only to the member URL), a time limit,
// and a byte cap read as the body streams, since a member could otherwise send an endless body.
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;

export function snapshotFetcher(token: string | null, timeoutMs = 5000, maxBytes = MAX_SNAPSHOT_BYTES) {
  return async (url: string): Promise<unknown> => {
    const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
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
