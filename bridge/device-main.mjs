// Pinwheel device (federated mode): the part that runs on each computer. It has no web UI, no HTTP listener and no user
// authentication of its own: it dials out to a coordinator over wss and answers that coordinator's requests (the same protocol the
// browser speaks, web/rpc.mjs). Runs keep going if the link drops; it reconnects with backoff.
//   CR_COORDINATOR    wss://host/device   (required; plain ws:// is refused unless CR_INSECURE_WS=1)
//   CR_DEVICE_TOKEN   this computer's own credential for the coordinator. It decides which device this is; give every computer a different
//                     one (on the coordinator: `node devices-cli.mjs add <id>`). NOT needed when the coordinator signs devices in with tsidp
//                     (OIDC mode): then leave it unset and the device logs in with this computer's Tailscale identity by itself, again
//                     whenever its login expires. The computer must belong to a Tailscale user (a node with a tag has no account to log in as),
//                     and it only ever appears to users of that same account.
//   CR_DEVICE_ID      OIDC mode: the id this computer is listed under (default: derived from its Tailscale node name)
//   CR_DEVICE_NAME    how this computer is labelled in the device picker (default: the hostname), unless the coordinator has a name for it
//   CR_CA_FILE        extra CA certificate (PEM) to trust, for a coordinator with a private / self-signed certificate
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { createDevice } from './device.mjs';
import { connect, assertSecure } from '../web/rpc.mjs';
import { MAX_MESSAGE } from './wsserver.mjs';
import { deviceLogin } from './device-login.mjs';

const NAME = (process.env.CR_DEVICE_NAME || os.hostname()).replace(/\.local$/, '');
const URL_ = process.env.CR_COORDINATOR, TOKEN = process.env.CR_DEVICE_TOKEN, insecure = process.env.CR_INSECURE_WS === '1';
if (!URL_) { console.error('Set CR_COORDINATOR (wss://<coordinator>/device), and CR_DEVICE_TOKEN unless the coordinator uses tsidp.'); process.exit(1); }
try { assertSecure(URL_, insecure); } catch (e) { console.error(e.message); process.exit(1); }

// Attachment links are signed with a key only this device knows; kept across restarts so links already handed out stay valid.
const keyFile = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote', 'file.key');
fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
// Plugins reach the coordinator's plugins over this link (coordinator-plugins/): 503 while it is down, and the caller retries.
let coordLink = null; // the current connection's `remote`
const coordinator = { call: async (op, params) => { if (!coordLink) return { status: 503, body: { error: 'coordinator not connected' } }; try { return await coordLink.call(op, params); } catch (e) { return { status: 503, body: { error: e.message } }; } } };
const device = createDevice({ fileKey: fs.readFileSync(keyFile, 'utf8').trim(), coordinator });
await device.start();

const wsOptions = { maxPayload: MAX_MESSAGE, ...(process.env.CR_CA_FILE ? { ca: fs.readFileSync(process.env.CR_CA_FILE) } : {}) };
function dial(token, { onAuthFail, ...rest } = {}) {
  const link = new URL(URL_); link.searchParams.set('name', NAME); if (process.env.CR_DEVICE_ID) link.searchParams.set('id', process.env.CR_DEVICE_ID);
  const c = connect({ url: link.href, token, handler: device, insecure, WebSocketImpl: WebSocket, wsOptions, pingMs: 25000,
    onStatus: (s) => console.log(`coordinator link: ${s}`), onAuthFail,
    // Not an exit: under launchd / systemd that would only restart us and start the tug of war over again. Stay up, idle, and say why.
    onReplaced: () => console.error(`!! Another connection is using this device's credential (a second copy of this device, or two computers given the same CR_DEVICE_TOKEN / CR_DEVICE_ID) and took our place. Not reconnecting: stop the duplicate, then restart this process. Runs here keep going.`), ...rest });
  coordLink = c.remote;
  return c;
}

if (TOKEN) {
  dial(TOKEN, { onAuthFail: () => { console.error('The coordinator rejected CR_DEVICE_TOKEN.'); process.exit(1); } });
} else {
  // tsidp login: ask tsidp who this node belongs to, trade the answer for a credential, connect with it, and do it all again when the
  // credential expires (the coordinator then closes the link with 4401) or the coordinator forgot it.
  let conn = null;
  const login = async (attempt = 0) => {
    let cred;
    try { cred = await deviceLogin({ coordinatorUrl: URL_ }); } catch (e) {
      const wait = Math.min(5000 * 2 ** attempt, 300000); console.error(`tsidp login failed: ${e.message}. Trying again in ${Math.round(wait / 1000)}s.`);
      return void setTimeout(() => login(attempt + 1), wait).unref?.();
    }
    if (!cred) { console.error('This coordinator does not sign devices in with tsidp: set CR_DEVICE_TOKEN.'); process.exit(1); }
    console.log(`signed in with tsidp as ${cred.account}`);
    conn = dial(cred.token, { onAuthFail: () => { conn?.close(); console.log('login expired; signing in again'); setTimeout(() => login(0), 1000); } });
  };
  login();
}
console.log(`Pinwheel device (${NAME}) dialling ${URL_}`);
// A device lives until it is stopped. The link's reconnect timers are unref'd (web/rpc.mjs is shared with the PWA), so without this the
// process would exit as soon as the coordinator went away, unless something else (a plugin's socket) happened to hold the event loop.
setInterval(() => {}, 1 << 30);
