// Claude Remote coordinator (federated mode): serves the PWA and the HTTP/WebSocket API, authenticates users, and forwards everything
// to a device that dials in over wss (see device-main.mjs). It holds no run state and does not load the device core at all.
//   BRIDGE_TOKEN / bridge/token.txt   what users (the PWA) present
//   CR_DEVICES_FILE                   per-device credentials (default bridge/devices.json; manage with `node devices-cli.mjs add <id>`):
//                                     each computer gets its own token, and the token decides which device it is. Re-read on change.
//   CR_DEVICE_TOKEN                   optional single-device credential (device id `main`), for setups with just one computer
//   CR_DEFAULT_DEVICE                 the device used when a request names none (default: the longest-connected one)
//   Tsidp login (OIDC mode) is switched on by CR_OIDC_ISSUER. Then the two token settings above are NOT used and no static token is accepted:
//     CR_OIDC_ISSUER         the tsidp URL, e.g. https://tsidp-omscloset.<tailnet>.ts.net
//     CR_OIDC_CLIENT_ID / CR_OIDC_CLIENT_SECRET   the client registered in tsidp, with redirect URIs <CR_PUBLIC_URL>/auth/callback and
//                            <CR_PUBLIC_URL>/auth/device/callback
//     CR_PUBLIC_URL          where users and devices reach this coordinator, e.g. https://claude-omscloset.<tailnet>.ts.net
//     CR_DATA_DIR            state (default bridge/data): credentials.json (hashes of issued sessions), known-devices.json
//     CR_USER_TTL_S / CR_DEVICE_TTL_S   how long a sign-in lasts (default 14 days for the PWA, 12 hours for a device; devices sign in again by themselves)
//     CR_CACHE_MAX_MB        size cap of the session-history cache under CR_DATA_DIR/history (default 1024)
//     CR_ALLOWED_USERS       optional, comma separated: only these tsidp accounts (email / login / sub) may sign in (default: any tailnet user,
//                            each seeing only their own devices)
//   CR_PUSH_VAPID_FILE      the Web Push (VAPID) key pair this coordinator hands to every device that connects, so one browser subscription
//                          works with all of them (default CR_DATA_DIR/push-vapid.json, created on first start; CR_DATA_DIR defaults to bridge/data
//                          in both modes). CR_PUSH_VAPID_FILE=off: devices keep their own keys.
//   PORT, BIND_HOST, SERVE_LOOPBACK   as in server.mjs;   CR_TLS_CERT + CR_TLS_KEY: terminate TLS here (otherwise `tailscale serve` does)
import path from 'node:path';
import { createCoordinator } from './coordinator.mjs';
import fs from 'node:fs';
import { createDevices, readDevicesFile } from './devices.mjs';
import { loadToken, tailscaleIP, makeServer, allowedHosts } from './common.mjs';
import { createOidc } from './oidc.mjs';
import { createCredentials } from './credentials.mjs';
import { createAccounts } from './accounts.mjs';
import { createAuth } from './auth-routes.mjs';
import { createHistory } from './history.mjs';
import { loadOrCreateVapid } from './webpush.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const OIDC = !!process.env.CR_OIDC_ISSUER;
let TOKEN = null, DEVICE_TOKEN = null, DEVICES_FILE = null;
if (OIDC) {
  for (const k of ['CR_OIDC_CLIENT_ID', 'CR_OIDC_CLIENT_SECRET', 'CR_PUBLIC_URL']) if (!process.env[k]) { console.error(`CR_OIDC_ISSUER is set, so ${k} is required.`); process.exit(1); }
  if (process.env.BRIDGE_TOKEN || process.env.CR_DEVICE_TOKEN) console.log('OIDC mode: BRIDGE_TOKEN / CR_DEVICE_TOKEN are ignored (no static token is accepted).');
} else {
  TOKEN = loadToken('BRIDGE_TOKEN', path.join(BRIDGE_DIR, 'token.txt'));
  DEVICE_TOKEN = process.env.CR_DEVICE_TOKEN || null;
  DEVICES_FILE = process.env.CR_DEVICES_FILE || path.join(BRIDGE_DIR, 'devices.json');
  if (DEVICE_TOKEN && DEVICE_TOKEN.length < 16) { console.error('CR_DEVICE_TOKEN must be at least 16 characters.'); process.exit(1); }
  if (DEVICE_TOKEN === TOKEN) { console.error('CR_DEVICE_TOKEN must differ from the user token.'); process.exit(1); }
  if (!DEVICE_TOKEN && !fs.existsSync(DEVICES_FILE)) { console.error(`No device credentials: run \`node devices-cli.mjs add <id>\` (writes ${DEVICES_FILE}), or set CR_DEVICE_TOKEN for a single device.`); process.exit(1); }
  if (fs.existsSync(DEVICES_FILE)) { try { readDevicesFile(DEVICES_FILE); } catch (e) { console.error(e.message); process.exit(1); } } // a bad file is fatal at startup (and ignored, keeping the last good one, when it changes later)
}

const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }
const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1';

const dataDir = process.env.CR_DATA_DIR || path.join(BRIDGE_DIR, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
let pushKey = null;
if (process.env.CR_PUSH_VAPID_FILE !== 'off') {
  const file = process.env.CR_PUSH_VAPID_FILE || path.join(dataDir, 'push-vapid.json');
  try { const k = loadOrCreateVapid(file); pushKey = { publicKey: k.publicKey, privateKey: k.privateKey }; if (k.created) console.log(`push: created the VAPID key pair in ${file}`); }
  catch (e) { console.error(`push: ${e.message}; devices keep their own keys`); }
}
let mode;
if (OIDC) {
  const oidc = createOidc({ issuer: process.env.CR_OIDC_ISSUER, clientId: process.env.CR_OIDC_CLIENT_ID, clientSecret: process.env.CR_OIDC_CLIENT_SECRET });
  const auth = createAuth({ oidc, creds: createCredentials({ file: path.join(dataDir, 'credentials.json') }), publicUrl: process.env.CR_PUBLIC_URL, allowedUsers: (process.env.CR_ALLOWED_USERS || '').split(','),
    ...(process.env.CR_USER_TTL_S ? { userTtlMs: Number(process.env.CR_USER_TTL_S) * 1000 } : {}), ...(process.env.CR_DEVICE_TTL_S ? { deviceTtlMs: Number(process.env.CR_DEVICE_TTL_S) * 1000 } : {}) });
  const accounts = createAccounts({ file: path.join(dataDir, 'known-devices.json'), defaultId: process.env.CR_DEFAULT_DEVICE || null });
  const history = createHistory({ dir: path.join(dataDir, 'history'), maxBytes: Number(process.env.CR_CACHE_MAX_MB || 1024) * 1048576 });
  mode = { auth, accounts, history };
  oidc.discover().then(() => console.log(`tsidp reachable: ${oidc.issuer}`), (e) => console.error(`WARNING: cannot reach tsidp yet (${e.message}); sign-in will fail until it can.`));
} else {
  mode = { devices: createDevices({ file: DEVICES_FILE, sharedToken: DEVICE_TOKEN, userToken: TOKEN, defaultId: process.env.CR_DEFAULT_DEVICE || null }), token: TOKEN };
}
const { handler, upgrade } = createCoordinator({ ...mode, pushKey, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK, allowedHosts: allowedHosts() });
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) { const { server, scheme } = makeServer(handler, upgrade); server.listen(PORT, h, () => console.log(`Claude Remote coordinator listening on ${scheme}://${h}:${PORT} (devices: /device, users: /ws and /api)`)); }
if (!OIDC && !process.env.BRIDGE_TOKEN) console.log(`User token: ${TOKEN}`); // not when it came from the environment (a container's logs would keep it)
