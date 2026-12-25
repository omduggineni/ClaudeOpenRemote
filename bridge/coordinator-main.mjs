// Claude Remote coordinator (federated mode): serves the PWA and the HTTP/WebSocket API, authenticates users, and forwards everything
// to a device that dials in over wss (see device-main.mjs). It holds no run state and does not load the device core at all.
//   BRIDGE_TOKEN / bridge/token.txt   what users (PWA, iOS app) present
//   CR_DEVICES_FILE                   per-device credentials (default bridge/devices.json; manage with `node devices-cli.mjs add <id>`):
//                                     each computer gets its own token, and the token decides which device it is. Re-read on change.
//   CR_DEVICE_TOKEN                   optional single-device credential (device id `main`), for setups with just one computer
//   CR_DEFAULT_DEVICE                 the device used when a request names none (default: the longest-connected one)
//   PORT, BIND_HOST, SERVE_LOOPBACK   as in server.mjs;   CR_TLS_CERT + CR_TLS_KEY: terminate TLS here (otherwise `tailscale serve` does)
import path from 'node:path';
import { createCoordinator } from './coordinator.mjs';
import fs from 'node:fs';
import { createDevices, readDevicesFile } from './devices.mjs';
import { loadToken, tailscaleIP, makeServer, allowedHosts } from './common.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const TOKEN = loadToken('BRIDGE_TOKEN', path.join(BRIDGE_DIR, 'token.txt'));
const DEVICE_TOKEN = process.env.CR_DEVICE_TOKEN || null;
const DEVICES_FILE = process.env.CR_DEVICES_FILE || path.join(BRIDGE_DIR, 'devices.json');
if (DEVICE_TOKEN && DEVICE_TOKEN.length < 16) { console.error('CR_DEVICE_TOKEN must be at least 16 characters.'); process.exit(1); }
if (DEVICE_TOKEN === TOKEN) { console.error('CR_DEVICE_TOKEN must differ from the user token.'); process.exit(1); }
if (!DEVICE_TOKEN && !fs.existsSync(DEVICES_FILE)) { console.error(`No device credentials: run \`node devices-cli.mjs add <id>\` (writes ${DEVICES_FILE}), or set CR_DEVICE_TOKEN for a single device.`); process.exit(1); }
if (fs.existsSync(DEVICES_FILE)) { try { readDevicesFile(DEVICES_FILE); } catch (e) { console.error(e.message); process.exit(1); } } // a bad file is fatal at startup (and ignored, keeping the last good one, when it changes later)

const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }
const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1';

const devices = createDevices({ file: DEVICES_FILE, sharedToken: DEVICE_TOKEN, userToken: TOKEN, defaultId: process.env.CR_DEFAULT_DEVICE || null });
const { handler, upgrade } = createCoordinator({ devices, token: TOKEN, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK, allowedHosts: allowedHosts() });
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) { const { server, scheme } = makeServer(handler, upgrade); server.listen(PORT, h, () => console.log(`Claude Remote coordinator listening on ${scheme}://${h}:${PORT} (devices: /device, users: /ws and /api)`)); }
console.log(`User token: ${TOKEN}`);
