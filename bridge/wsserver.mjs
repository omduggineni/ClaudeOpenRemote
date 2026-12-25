// Accepting WebSocket upgrades (library: `ws`). The credential arrives in the subprotocol list of the upgrade request (see web/rpc.mjs);
// a wrong one still completes the handshake and is then closed with code 4401, because a browser cannot see an HTTP 401 on a WebSocket
// but does see a close code. Nothing is read from such a connection.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { PROTOCOL, tokenFromProtocols } from '../web/rpc.mjs';

export const MAX_MESSAGE = 160 * 1024 * 1024; // a chat request can carry 10 images of ~14 MB base64 each
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false, handleProtocols: (set) => (set.has(PROTOCOL) ? PROTOCOL : false) });
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// liveness: ping every 30 s, drop a connection that did not answer the previous ping (phone asleep, network gone)
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch {} } }, 30_000).unref();

// -> Promise<ws | null>: an authenticated WebSocket (`ws.who` = the identity authenticate() gave), or null (refused / closed with 4401)
// `tokens`: the credentials that are accepted (users). `authenticate(given)` instead maps a credential to an identity (devices, or users in
// OIDC mode): it is `ws.who`, and null / undefined means refused.
export function acceptWs(req, socket, head, { tokens = [], authenticate = null }) {
  const given = tokenFromProtocols(req.headers['sec-websocket-protocol']);
  const who = given === null ? null : authenticate ? (authenticate(given) ?? null) : tokens.some((t) => t && safeEq(given, t)) ? true : null;
  const ok = who !== null;
  return new Promise((resolve) => {
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.binaryType = 'arraybuffer'; ws.isAlive = true; ws.on('pong', () => (ws.isAlive = true)); ws.on('message', () => (ws.isAlive = true));
        if (!ok) { ws.close(4401, 'unauthorized'); return resolve(null); }
        ws.who = who; ws.send('{"t":"hello"}'); // tells the client the credential was accepted (until then it must not treat the socket as usable)
        resolve(ws);
      });
    } catch { try { socket.destroy(); } catch {} resolve(null); }
  });
}
export const clientCount = () => wss.clients.size;
