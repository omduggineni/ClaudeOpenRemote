// The coordinator's registry of devices: who may connect, who is connected, and a device-interface object (call / stream / file) per
// device that forwards over that device's socket.
//
// Identity is bound to the credential, never claimed by the device: every device has its own token and the id is whichever token it
// presented. (A shared token would let one computer register as another and receive its prompts, approvals and secret values.)
//   CR_DEVICES_FILE   JSON { "<id>": "<token>" | { "token": "<token>", "name": "Display name" }, ... }, re-read when it changes: adding
//                     a device needs no restart, and removing one (or changing its token) drops its connection. Manage it with devices-cli.mjs.
//   CR_DEVICE_TOKEN   single-device fallback: one more credential, whose device id is `main`
//   CR_DEFAULT_DEVICE the device used when a request names none (iOS app, plain HTTP routes, old attachment links). Set it whenever
//                     there is more than one device. It never falls back: if it is offline, untagged requests get 503. Without it the
//                     default is the first device to connect after the coordinator started, and it stays that one for the process's
//                     lifetime (offline included): an untagged request never silently lands on a different computer.
// A newer connection with the same id replaces the older one. A device that is configured but not connected is listed as offline.
import fs from 'node:fs';
import crypto from 'node:crypto';

export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cleanName = (s) => String(s ?? '').replace(/[^\x20-\x7e -￿]/g, '').trim().slice(0, 64);

// Reads and validates the devices file -> { id: { token, name } }. Throws on a bad file (the caller decides whether that is fatal).
export function readDevicesFile(file) {
  const out = {}, raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: expected a JSON object { "<id>": "<token>" }`);
  for (const [id, v] of Object.entries(raw)) {
    const token = typeof v === 'string' ? v : v?.token, name = typeof v === 'object' ? cleanName(v?.name) : '';
    if (!ID_RE.test(id)) throw new Error(`${file}: bad device id "${id}" (lowercase letters, digits, . _ - ; at most 32)`);
    if (typeof token !== 'string' || token.length < 16) throw new Error(`${file}: device "${id}" needs a token of at least 16 characters`);
    out[id] = { token, name };
  }
  return out;
}

export function createDevices({ file = null, sharedToken = null, userToken = null, defaultId = null, log = console.log } = {}) {
  let config = {}, fileStamp = null;      // id -> { token, name }
  const live = new Map();                  // id -> { peer, name, since }
  const order = [];                        // ids by connection time (oldest first)
  let sticky = null;                       // the implicit default: first device to connect, kept while it is configured

  function load() {
    let cfg = {};
    if (file) {
      let st = null; try { st = fs.statSync(file); } catch {}
      const stamp = st ? `${st.mtimeMs}:${st.size}` : 'none';
      if (stamp === fileStamp) return;
      try { cfg = st ? readDevicesFile(file) : {}; } catch (e) { log(`devices file ignored: ${e.message}`); return; } // keep the last good configuration
      fileStamp = stamp;
    }
    if (sharedToken) cfg = { ...cfg, main: { token: sharedToken, name: cfg.main?.name || '' } };
    for (const [id, c] of Object.entries(cfg)) if (userToken && c.token === userToken) { log(`device "${id}" ignored: its token equals the user token`); delete cfg[id]; }
    const seen = new Set();
    for (const [id, c] of Object.entries(cfg)) { if (seen.has(c.token)) { log(`device "${id}" ignored: same token as another device`); delete cfg[id]; } else seen.add(c.token); }
    config = cfg;
    for (const [id, l] of live) if (config[id]?.token !== l.token) l.peer.close(4401, 'credential removed'); // revoked / changed while connected
  }
  load();
  if (file) fs.watchFile?.(file, { interval: 2000, persistent: false }, () => load());

  const lost = { status: 503, body: { error: 'device disconnected' } };
  const forward = (id, m, none) => async (...a) => {
    const l = live.get(id); if (!l) return { status: 503, body: { error: none } };
    try { return await l.peer.remote[m](...a); } catch { return lost; }
  };
  const iface = (id, none) => ({ call: forward(id, 'call', none), stream: forward(id, 'stream', none), file: forward(id, 'file', none), start() {} });
  const refuse = (status, error) => { const r = { status, body: { error } }; return { call: async () => r, stream: async () => r, file: async () => r, start() {} }; };

  const reg = {
    // -> the device id this credential belongs to, or null
    authenticate(given) { load(); let hit = null; for (const [id, c] of Object.entries(config)) if (safeEq(given, c.token) && !hit) hit = id; return hit; },
    attach(id, peer, announcedName = '') {
      const old = live.get(id); if (old) { old.peer.close(4000, 'replaced by a newer connection'); order.splice(order.indexOf(id), 1); }
      const l = { peer, token: config[id]?.token, name: config[id]?.name || cleanName(announcedName), since: Date.now() };
      live.set(id, l); order.push(id); log(`device ${id} connected`);
      peer.onclose = () => { if (live.get(id) === l) { live.delete(id); order.splice(order.indexOf(id), 1); log(`device ${id} disconnected`); } };
    },
    list() { load(); return Object.keys(config).sort().map((id) => { const l = live.get(id); return { id, name: l?.name || config[id].name || id, connected: !!l, ...(l ? { since: l.since } : {}) }; }); },
    get defaultId() { if (defaultId) return config[defaultId] ? defaultId : null; if (!sticky || !config[sticky]) sticky = order.find((i) => config[i]) || null; return sticky; },
    // -> a device interface for `id` (or the default device when id is empty). Always returns something usable: failures answer with a status.
    resolve(id) {
      if (id === undefined || id === null || id === '') {
        const d = reg.defaultId;
        if (d && live.has(d)) return iface(d, 'no device connected');
        return refuse(503, d && live.size ? `default device offline: ${d}` : 'no device connected');
      }
      id = String(id);
      if (!config[id]) return refuse(404, `unknown device: ${id.slice(0, 40)}`);
      return live.has(id) ? iface(id, `device offline: ${id}`) : refuse(503, `device offline: ${id}`);
    },
    get connected() { return live.size > 0; },
  };
  return reg;
}

// Standalone mode: the one in-process device presented through the same registry interface (id `local`).
export function singleDevice(device, name) {
  const info = { id: 'local', name, connected: true };
  return {
    list: () => [info], defaultId: 'local', connected: true,
    resolve(id) { if (!id || id === 'local') return device; const r = { status: 404, body: { error: `unknown device: ${String(id).slice(0, 40)}` } }; return { call: async () => r, stream: async () => r, file: async () => r }; },
  };
}
