// Claude Remote device (federated mode): the part that runs on each computer. It has no web UI, no HTTP listener and no user
// authentication of its own: it dials out to a coordinator over wss and answers that coordinator's requests (the same protocol the
// browser speaks, web/rpc.mjs). Runs keep going if the link drops; it reconnects with backoff.
//   CR_COORDINATOR    wss://host/device   (required; plain ws:// is refused unless CR_INSECURE_WS=1)
//   CR_DEVICE_TOKEN   this computer's own credential for the coordinator (required). It decides which device this is; give every
//                     computer a different one (on the coordinator: `node devices-cli.mjs add <id>`)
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

const NAME = (process.env.CR_DEVICE_NAME || os.hostname()).replace(/\.local$/, '');
const URL_ = process.env.CR_COORDINATOR, TOKEN = process.env.CR_DEVICE_TOKEN, insecure = process.env.CR_INSECURE_WS === '1';
if (!URL_ || !TOKEN) { console.error('Set CR_COORDINATOR (wss://<coordinator>/device) and CR_DEVICE_TOKEN.'); process.exit(1); }
try { assertSecure(URL_, insecure); } catch (e) { console.error(e.message); process.exit(1); }

// Attachment links are signed with a key only this device knows; kept across restarts so links already handed out stay valid.
const keyFile = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote', 'file.key');
fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const device = createDevice({ fileKey: fs.readFileSync(keyFile, 'utf8').trim() });
device.start();

const wsOptions = { maxPayload: MAX_MESSAGE, ...(process.env.CR_CA_FILE ? { ca: fs.readFileSync(process.env.CR_CA_FILE) } : {}) };
const link = new URL(URL_); link.searchParams.set('name', NAME);
connect({ url: link.href, token: TOKEN, handler: device, insecure, WebSocketImpl: WebSocket, wsOptions, pingMs: 25000,
  onStatus: (s) => console.log(`coordinator link: ${s}`), onAuthFail: () => { console.error('The coordinator rejected CR_DEVICE_TOKEN.'); process.exit(1); },
  // Not an exit: under launchd / systemd that would only restart us and start the tug of war over again. Stay up, idle, and say why.
  onReplaced: () => console.error(`!! Another connection is using this device's credential (a second copy of this device, or two computers given the same CR_DEVICE_TOKEN) and took our place. Not reconnecting: stop the duplicate, then restart this process. Runs here keep going.`) });
console.log(`Claude Remote device (${NAME}) dialling ${URL_}`);
