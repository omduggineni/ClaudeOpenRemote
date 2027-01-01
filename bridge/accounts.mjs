// The coordinator's device registry in OIDC mode: devices belong to a tsidp account (the `owner`), and a user only ever sees, routes to, or
// gets a default among the devices of the account they logged in with. Everything is reached through scope(owner), which has the same
// interface the coordinator uses in the other modes (list / defaultId / resolve); nothing in a scope can name another owner's device, so a
// request for one gets "unknown device" (404), the same answer as for a device that never existed.
//
// Devices announce an id (default: derived from the node name in their ID token) and a display name. They are remembered while offline
// (so the picker can show them, and a chat can wait for one to come back) in `file`; an id nobody used for KNOWN_DAYS is forgotten.
// `key(owner, id)` is the one globally unique name of a device; it is what a signed /api/file link carries (that route has no bearer).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ID_RE } from './devices.mjs';

const KNOWN_DAYS = 90;
const cleanName = (s) => String(s ?? '').replace(/[^\x20-\x7e -￿]/g, '').trim().slice(0, 64);
const ownerTag = (owner) => crypto.createHash('sha256').update(String(owner)).digest('hex').slice(0, 16);
export const deviceKey = (owner, id) => `${ownerTag(owner)}~${id}`;
// A usable device id from a node name such as "my-laptop.<tailnet>.ts.net" (or from whatever the device announced).
export function slugId(s) {
  const id = String(s || '').toLowerCase().split('.')[0].replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 32).replace(/[-._]+$/, '');
  return ID_RE.test(id) ? id : '';
}

export function createAccounts({ file = null, defaultId = null, log = console.log, now = () => Date.now() } = {}) {
  let known = {}; // owner -> id -> { name, seen }
  if (file) { try { known = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { known = {}; } }
  for (const [o, ds] of Object.entries(known)) { for (const [id, d] of Object.entries(ds)) if (!ID_RE.test(id) || now() - d.seen > KNOWN_DAYS * 864e5) delete ds[id]; if (!Object.keys(ds).length) delete known[o]; }
  const live = new Map();   // key -> { owner, id, peer, name, since }
  const order = {};         // owner -> [ids by connection time]
  const sticky = {};        // owner -> the implicit default device of that owner
  let timer = null;
  const persist = () => {
    if (!file || timer) return;
    timer = setTimeout(() => { timer = null; try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(known), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); } catch (e) { log(`accounts: cannot write ${file}: ${e.message}`); } }, 100);
    timer.unref?.();
  };

  const lost = { status: 503, body: { error: 'device disconnected' } };
  const refuse = (status, error) => { const r = { status, body: { error } }; return { call: async () => r, stream: async () => r, file: async () => r, start() {} }; };
  const forward = (key, m, none) => async (...a) => {
    const l = live.get(key); if (!l) return { status: 503, body: { error: none } };
    try { return await l.peer.remote[m](...a); } catch { return lost; }
  };
  const iface = (key, none) => ({ call: forward(key, 'call', none), stream: forward(key, 'stream', none), file: forward(key, 'file', none), start() {} });

  const reg = {
    // A device of `owner` connected. `exp` (epoch ms) is when its credential stops being valid: the connection is closed then (4401) so it logs in again.
    attach(owner, id, peer, announcedName = '', exp = 0) {
      const key = deviceKey(owner, id), old = live.get(key);
      if (old) { old.peer.close(4000, 'replaced by a newer connection'); order[owner].splice(order[owner].indexOf(id), 1); }
      const l = { owner, id, peer, name: cleanName(announcedName) || known[owner]?.[id]?.name || id, since: now() };
      live.set(key, l); (order[owner] ||= []).push(id);
      (known[owner] ||= {})[id] = { ...(known[owner][id] || {}), name: l.name, seen: now() }; persist(); // (keeps the remembered-default mark)
      let expiry = null;
      if (exp) { expiry = setTimeout(() => peer.close(4401, 'credential expired'), Math.min(Math.max(exp - now(), 0), 2 ** 31 - 1)); expiry.unref?.(); }
      log(`device ${id} connected (account ${ownerTag(owner).slice(0, 6)})`);
      peer.onclose = () => { clearTimeout(expiry); if (live.get(key) === l) { live.delete(key); order[owner].splice(order[owner].indexOf(id), 1); known[owner][id].seen = now(); persist(); log(`device ${id} disconnected (account ${ownerTag(owner).slice(0, 6)})`); } };
    },
    // The view of one account. This is all a user's connection ever gets.
    scope(owner) {
      const ids = () => Object.keys(known[owner] || {}).sort();
      const scoped = {
        owner, // (coordinator plugins' user ops are told which account is calling)
        list() { return ids().map((id) => { const l = live.get(deviceKey(owner, id)); return { id, name: l?.name || known[owner][id].name || id, connected: !!l, ...(l ? { since: l.since } : {}) }; }); },
        get defaultId() {
          if (defaultId) return known[owner]?.[defaultId] ? defaultId : null;
          if (sticky[owner] === undefined) sticky[owner] = Object.keys(known[owner] || {}).find((i) => known[owner][i].def) || null; // remembered across restarts
          if (!sticky[owner] || !known[owner]?.[sticky[owner]]) {
            const first = (order[owner] || []).find((i) => known[owner]?.[i]) || null;
            if (first) { sticky[owner] = first; for (const [i, d] of Object.entries(known[owner])) { if (i === first) d.def = true; else delete d.def; } persist(); }
            else sticky[owner] = null;
          }
          return sticky[owner];
        },
        key: (id) => deviceKey(owner, id),
        knows: (id) => !!known[owner]?.[String(id)],   // a device of THIS account (online or not)
        resolve(id) {
          const none = id === undefined || id === null || id === '';
          if (none) {
            const d = scoped.defaultId, key = d && deviceKey(owner, d);
            if (d && live.has(key)) return iface(key, 'no device connected');
            return refuse(503, d && (order[owner] || []).length ? `default device offline: ${d}` : 'no device connected');
          }
          id = String(id);
          if (!known[owner]?.[id]) return refuse(404, `unknown device: ${id.slice(0, 40)}`);
          const key = deviceKey(owner, id);
          return live.has(key) ? iface(key, `device offline: ${id}`) : refuse(503, `device offline: ${id}`);
        },
      };
      return scoped;
    },
    // For signed /api/file links, which have no bearer: the signature (checked by the device that made it) is the authorization, so the
    // link names the device by its global key.
    file(key, params) { return live.has(String(key)) ? iface(String(key), 'device offline').file(params) : Promise.resolve({ status: 404, body: { error: 'unknown device' } }); },
    get connected() { return live.size > 0; },
  };
  return reg;
}
