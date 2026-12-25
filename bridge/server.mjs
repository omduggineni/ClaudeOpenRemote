// Claude Remote bridge, standalone mode: exposes the local `claude` CLI to the iOS app / PWA over Tailscale.
// One process wiring the two halves together directly (device <-> coordinator are in-process function calls here):
//   device.mjs       the device core (runs, sessions, secrets, attachments): everything tied to this computer's `claude`
//   coordinator.mjs  the network side (PWA, auth, WebSocket + HTTP front ends)
// For a coordinator and devices in separate processes see coordinator-main.mjs and device-main.mjs.
import path from 'node:path';
import { createDevice } from './device.mjs';
import { createCoordinator } from './coordinator.mjs';
import { loadToken, tailscaleIP, makeServer, allowedHosts } from './common.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const TOKEN = loadToken('BRIDGE_TOKEN', path.join(BRIDGE_DIR, 'token.txt'));

const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }

const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1'; // needed for `tailscale serve` (HTTPS) which proxies from 127.0.0.1

// The bearer token doubles as the attachment-link signing key, as it always has (links issued before a restart stay valid).
const device = createDevice({ fileKey: TOKEN });
const { handler, upgrade } = createCoordinator({ device, token: TOKEN, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK, allowedHosts: allowedHosts() });

device.start();
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) { const { server, scheme } = makeServer(handler, upgrade); server.listen(PORT, h, () => console.log(`Claude Remote bridge listening on ${scheme}://${h}:${PORT}`)); }
console.log(`Token: ${TOKEN}`);
