/** Node implementation of `SocketOpener` (the `ws` package), for local scripts only. */
import WebSocket from 'ws';
import { UpgradeRefusedError, type DuplexSocket, type SocketOpener } from '../src/platform/socket.js';

export const openNodeSocket: SocketOpener = (url, headers, timeoutMs) =>
  new Promise<DuplexSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: timeoutMs });
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => reject(new UpgradeRefusedError(res.statusCode ?? 0, body)));
    });
    ws.on('error', (err) => reject(err));
    ws.on('open', () =>
      resolve({
        get isOpen() {
          return ws.readyState === WebSocket.OPEN;
        },
        send: (d) => ws.send(d as Buffer),
        close: (code, reason) => ws.close(code, reason),
        onText: (cb) => ws.on('message', (d, isBinary) => !isBinary && cb(d.toString())),
        onClose: (cb) => ws.on('close', (code, reason) => cb(code, reason.toString())),
        onError: (cb) => ws.on('error', cb),
      }),
    );
  });
