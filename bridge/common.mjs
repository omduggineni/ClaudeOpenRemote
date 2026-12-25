// Startup helpers shared by the entry points (server.mjs = standalone, coordinator-main.mjs, device-main.mjs).
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Bearer token: $envName if set, else the token file (created on first use, mode 0600).
export function loadToken(envName, file) {
  if (process.env[envName]) return process.env[envName];
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}

// Tailscale IP only (never 0.0.0.0); BIND_HOST overrides (tests).
export function tailscaleIP() {
  if (process.env.BIND_HOST) return process.env.BIND_HOST;
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try { return execFileSync(bin, ['ip', '-4'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0]; } catch {}
  }
  return null;
}

// TLS: normally terminated by `tailscale serve` in front of the bridge (browsers and devices then speak https/wss to it). Set
// CR_TLS_CERT + CR_TLS_KEY (PEM files) to terminate TLS in this process instead.
export function makeServer(handler, onUpgrade) {
  const cert = process.env.CR_TLS_CERT, key = process.env.CR_TLS_KEY;
  if (!!cert !== !!key) { console.error('Set both CR_TLS_CERT and CR_TLS_KEY (or neither).'); process.exit(1); }
  const server = cert ? https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, handler) : http.createServer(handler);
  server.on('upgrade', onUpgrade);
  return { server, scheme: cert ? 'https' : 'http' };
}
