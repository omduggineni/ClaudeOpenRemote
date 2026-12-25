// Claude Remote coordinator (federated mode): serves the PWA and the HTTP/WebSocket API, authenticates users, and forwards everything
// to a device that dials in over wss (see device-main.mjs). It holds no run state and does not load the device core at all.
//   BRIDGE_TOKEN / bridge/token.txt   what users (PWA, iOS app) present
//   CR_DEVICE_TOKEN                   what a device presents to /device (required, must differ from the user token)
//   PORT, BIND_HOST, SERVE_LOOPBACK   as in server.mjs;   CR_TLS_CERT + CR_TLS_KEY: terminate TLS here (otherwise `tailscale serve` does)
import path from 'node:path';
import { createCoordinator } from './coordinator.mjs';
import { createDeviceLink } from './device-link.mjs';
import { loadToken, tailscaleIP, makeServer, allowedHosts } from './common.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const TOKEN = loadToken('BRIDGE_TOKEN', path.join(BRIDGE_DIR, 'token.txt'));
const DEVICE_TOKEN = process.env.CR_DEVICE_TOKEN;
if (!DEVICE_TOKEN || DEVICE_TOKEN.length < 16) { console.error('Set CR_DEVICE_TOKEN (at least 16 characters): the credential devices use to connect.'); process.exit(1); }
if (DEVICE_TOKEN === TOKEN) { console.error('CR_DEVICE_TOKEN must differ from the user token.'); process.exit(1); }

const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }
const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1';

const link = createDeviceLink({ token: DEVICE_TOKEN });
const { handler, upgrade } = createCoordinator({ device: link.device, token: TOKEN, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK, deviceLink: link, allowedHosts: allowedHosts() });
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) { const { server, scheme } = makeServer(handler, upgrade); server.listen(PORT, h, () => console.log(`Claude Remote coordinator listening on ${scheme}://${h}:${PORT} (devices: /device, users: /ws and /api)`)); }
console.log(`User token: ${TOKEN}`);
