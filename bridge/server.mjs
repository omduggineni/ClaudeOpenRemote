// Pinwheel bridge, standalone mode: exposes the local `claude` CLI to the PWA over Tailscale.
// One process wiring the two halves together directly (device <-> coordinator are in-process function calls here):
//   device.mjs       the device core (runs, sessions, secrets, attachments): everything tied to this computer's `claude`
//   coordinator.mjs  the network side (PWA, auth, WebSocket + HTTP front ends)
// For a coordinator and devices in separate processes see coordinator-main.mjs and device-main.mjs.
import path from 'node:path';
import { createDevice } from './device.mjs';
import { createCoordinator } from './coordinator.mjs';
import os from 'node:os';
import { createPluginHost } from './coordinator-plugins/index.mjs';
import { loadToken, tailscaleIP, makeServer, allowedHosts } from './common.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const TOKEN = loadToken('BRIDGE_TOKEN', path.join(BRIDGE_DIR, 'token.txt'));

const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }

const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1'; // needed for `tailscale serve` (HTTPS) which proxies from 127.0.0.1

// The bearer token doubles as the attachment-link signing key, as it always has (links issued before a restart stay valid).
// The coordinator half's plugins (coordinator-plugins/) run in this process too: the device reaches them by a function call (identity local/local),
// so e.g. the secrets vault is stored by the coordinator half exactly as it is behind a separate coordinator.
const dataDir = process.env.CR_DATA_DIR || path.join(process.env.CR_HOME || os.homedir(), '.claude-remote', 'coordinator');
const plugins = await createPluginHost({ dataDir, admin: true });
const device = createDevice({ fileKey: TOKEN, coordinator: plugins.inProcess({ account: 'local', device: 'local' }) });
plugins.attachLocalDevice((set) => device.plugins.apply(set)); // (no link here: the coordinator half tells the device what to run by a function call)
const { handler, upgrade } = createCoordinator({ device, token: TOKEN, plugins, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK, allowedHosts: allowedHosts() });

plugins.start();
await device.start();
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) { const { server, scheme } = makeServer(handler, upgrade); server.listen(PORT, h, () => console.log(`Pinwheel bridge listening on ${scheme}://${h}:${PORT}`)); }
console.log(`Token: ${TOKEN}`);
