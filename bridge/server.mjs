// Claude Remote bridge, standalone mode: exposes the local `claude` CLI to the iOS app / PWA over Tailscale.
// One process wiring the two halves together directly:
//   device.mjs       the device core (runs, sessions, secrets, attachments): everything tied to this computer's `claude`
//   coordinator.mjs  the HTTP side (PWA, bearer-token auth, /api routing, SSE framing)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createDevice } from './device.mjs';
import { createCoordinator } from './coordinator.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 7878);
const TOKEN_FILE = path.join(BRIDGE_DIR, 'token.txt');

// ---- token
let TOKEN = process.env.BRIDGE_TOKEN;
if (!TOKEN) {
  if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
}

// ---- bind address: Tailscale IP only (never 0.0.0.0)
function tailscaleIP() {
  if (process.env.BIND_HOST) return process.env.BIND_HOST;
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try { return execFileSync(bin, ['ip', '-4'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0]; } catch {}
  }
  return null;
}
const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }

const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1'; // needed for `tailscale serve` (HTTPS) which proxies from 127.0.0.1

// The bearer token doubles as the attachment-link signing key, as it always has (links issued before a restart stay valid).
const device = createDevice({ fileKey: TOKEN });
const handler = createCoordinator({ device, token: TOKEN, webDir: path.join(BRIDGE_DIR, '..', 'web'), loopbackOk: LOOPBACK_OK });

device.start();
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) http.createServer(handler).listen(PORT, h, () => console.log(`Claude Remote bridge listening on http://${h}:${PORT}`));
console.log(`Token: ${TOKEN}`);
