/**
 * Runtime-neutral WebSocket plumbing.
 *
 * The call logic only needs "send / close / receive text / closed / error". Cloudflare Workers
 * provide the standard WebSocket API (server sockets from WebSocketPair, client sockets from
 * `fetch()` with `Upgrade: websocket`), while local Node scripts use the `ws` package. Both are
 * adapted to `DuplexSocket` so services don't care where they run.
 */

export interface DuplexSocket {
  readonly isOpen: boolean;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  onText(cb: (text: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
  onError(cb: (err: Error) => void): void;
}

/** Thrown by a SocketOpener when the server answers the upgrade with an HTTP error instead of 101. */
export class UpgradeRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`WebSocket upgrade refused (${status}): ${body.slice(0, 200)}`);
    this.name = 'UpgradeRefusedError';
  }
}

/** Opens an outbound WebSocket with custom headers (e.g. Authorization). */
export type SocketOpener = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<DuplexSocket>;

const decoder = new TextDecoder();

/**
 * Adapt a standard (WHATWG / Workers) WebSocket that is already open/accepted.
 * Callers should set `binaryType = 'arraybuffer'` before `accept()`: on compatibility dates from
 * 2026-03-17 Workers default binary messages to Blob.
 */
export function wrapStandardWebSocket(ws: WebSocket): DuplexSocket {
  let open = true;
  ws.addEventListener('close', () => (open = false));
  return {
    get isOpen() {
      return open && ws.readyState === 1; // OPEN
    },
    send: (data) => ws.send(data as string | ArrayBuffer),
    close: (code, reason) => {
      open = false;
      try {
        ws.close(code, reason);
      } catch {
        /* already closed */
      }
    },
    onText: (cb) =>
      ws.addEventListener('message', (e: MessageEvent) => {
        const d = e.data as unknown;
        if (typeof d === 'string') cb(d);
        else if (d instanceof ArrayBuffer) cb(decoder.decode(d));
      }),
    onClose: (cb) => ws.addEventListener('close', (e: CloseEvent) => cb(e.code, e.reason)),
    onError: (cb) => ws.addEventListener('error', (e: Event) => cb(new Error((e as ErrorEvent).message ?? 'WebSocket error'))),
  };
}

/**
 * Cloudflare Workers outbound WebSocket: `fetch()` the https:// form of the URL with an
 * `Upgrade: websocket` header; a successful upgrade returns `response.webSocket`, which must be
 * `accept()`ed. A refused upgrade is an ordinary HTTP response with an error body.
 */
export const openWorkerSocket: SocketOpener = async (url, headers, timeoutMs) => {
  // Time out the handshake only. (An AbortSignal on the fetch could also tear down the socket
  // after it is established, so it is deliberately not used here.)
  let timer: ReturnType<typeof setTimeout> | undefined;
  const res = await Promise.race([
    fetch(url.replace(/^wss:/, 'https:'), { headers: { ...headers, Upgrade: 'websocket' } }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`WebSocket handshake timed out after ${timeoutMs} ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  const ws = (res as Response & { webSocket?: WebSocket & { accept(): void } }).webSocket;
  if (!ws) throw new UpgradeRefusedError(res.status, await res.text().catch(() => ''));
  ws.binaryType = 'arraybuffer';
  ws.accept();
  return wrapStandardWebSocket(ws);
};
