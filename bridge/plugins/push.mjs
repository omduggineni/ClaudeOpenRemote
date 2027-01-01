// Push plugin: Web Push notifications to the phone when a run needs you (permission, question, secret request) or has finished / failed,
// even when the PWA is closed. The PWA side (web/ext/push.mjs) subscribes the browser and registers the subscription here; the service
// worker (web/sw.js) shows what arrives. This computer sends the pushes itself (bridge/webpush.mjs: VAPID + aes128gcm, no dependency),
// straight to the browser's push service (Apple / Google / Mozilla / Microsoft only), so it works the same standalone or behind a coordinator.
//
// Stored in ~/.claude-remote (CR_HOME), mode 0600:
//   push-vapid.json   the VAPID key pair (CR_PUSH_VAPID_FILE to put it elsewhere). A browser subscription is bound to ONE key, so every
//                     computer that notifies the same phone must use the same one. Behind a coordinator that is automatic: the coordinator
//                     owns the key and hands it over the device link when this computer connects (op `link.pushKey`, which users cannot
//                     call); it is saved here so pushes still work while the coordinator is away. Standalone, the computer makes its own.
//   push-subs.json    subscriptions: { endpoint, keys: { p256dh, auth }, key (the VAPID key it was made for), dev, label, at }.
//                     When the key changes, subscriptions made for another key are dropped (the browser has to subscribe again).
// CR_PUSH_SUBJECT: the VAPID `sub` claim the push services see (default a neutral placeholder; set a mailto: or https: URL of your own).
//
// Not notified: the chat the subscribing client has on screen (the PWA reports it with pushPresence while visible), replayed events of a
// run adopted after a restart, and anything while no subscription exists. Payloads stay short (tool name, first line of the reply): they
// are built from events after every other plugin's filterEvent (e.g. secret redaction) ran.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateVapid, saveVapid, validVapid, send, endpointAllowed, unb64u } from '../webpush.mjs';

const DIR = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote');
const ok = (body) => ({ status: 200, body });
const bad = (error) => ({ status: 400, body: { error } });
const PRESENCE_MS = 30000; // a visible PWA reports every ~20 s
const MAX_SUBS = 50;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') console.error(`push: could not read ${file}:`, e.message); return null; } }
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 }); fs.renameSync(tmp, file);
}
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export default function createPushPlugin({ runs, harness }) {
  const who = (run) => (run.harness && run.harness !== 'claude' ? harness?.(run.harness)?.name || 'The agent' : 'Claude');
  const VAPID_FILE = process.env.CR_PUSH_VAPID_FILE || path.join(DIR, 'push-vapid.json');
  const SUBS_FILE = path.join(DIR, 'push-subs.json');
  const subject = process.env.CR_PUSH_SUBJECT || 'mailto:claude-remote@example.com';
  let keys = null, subs = [];
  const presence = new Map(); // endpoint -> { chatId, until }
  const host = os.hostname().replace(/\.local$/, '');

  function loadKeys() {
    const k = loadOrCreateVapid(VAPID_FILE);
    if (k.created) console.log(`push: created a VAPID key pair in ${VAPID_FILE}`);
    keys = { publicKey: k.publicKey, privateKey: k.privateKey };
  }
  // The coordinator's key (sent when this computer connects to it): used from now on, and subscriptions made for another key are dropped.
  function adoptKey(k) {
    if (!validVapid(k)) return false;
    if (keys?.publicKey === k.publicKey && keys?.privateKey === k.privateKey) return true;
    keys = { publicKey: k.publicKey, privateKey: k.privateKey };
    try { saveVapid(VAPID_FILE, keys); } catch (e) { console.error('push: could not save the coordinator\'s key:', e.message); }
    const n = subs.length; subs = subs.filter((s) => s.key === keys.publicKey); if (subs.length !== n) saveSubs();
    console.log(`push: using the coordinator's VAPID key${n !== subs.length ? ` (dropped ${n - subs.length} subscription(s) made for the old key)` : ''}`);
    return true;
  }
  const saveSubs = () => { try { writeJson(SUBS_FILE, subs); } catch (e) { console.error('push: could not save subscriptions:', e.message); } };
  const find = (endpoint) => subs.find((s) => s.endpoint === endpoint);

  // What an event is worth telling the phone about (null: nothing). `tag` makes a newer notification replace an older one of the same thing.
  function notification(run, e) {
    const where = clip(path.basename(run.cwd || '') || host, 40);
    switch (e.kind) {
      case 'permission': return { title: `Approve ${clip(e.tool, 40)}? · ${where}`, body: `${who(run)} is waiting for your permission.`, tag: `p-${e.requestId}`, urgency: 'high' };
      case 'question': return { title: `${who(run)} has a question · ${where}`, body: clip(e.questions?.[0]?.question, 140) || `${who(run)} is waiting for your answer.`, tag: `q-${e.requestId}`, urgency: 'high' };
      case 'secret': return { title: `${who(run)} asks for $${clip(e.name, 40)} · ${where}`, body: clip(e.description, 140) || 'Open the chat to enter it.', tag: `s-${e.requestId}`, urgency: 'high' };
      case 'done': return { title: `${e.isError ? `${who(run)} stopped with an error` : `${who(run)} finished`} · ${where}`, body: clip(e.text, 160) || 'Done.', tag: `d-${run.id}` };
      case 'error': return { title: `${who(run)} failed · ${where}`, body: clip(e.text, 160), tag: `d-${run.id}` };
      default: return null;
    }
  }

  async function deliver(sub, payload, urgency) {
    try {
      const r = await send(sub, payload, { keys, subject }, { urgency, ttl: urgency === 'high' ? 4 * 3600 : 24 * 3600 });
      if (r.status === 404 || r.status === 410) { subs = subs.filter((s) => s !== sub); saveSubs(); console.log(`push: subscription expired (${r.status}), removed`); }
      else if (r.status >= 300) console.error(`push: ${new URL(sub.endpoint).host} answered ${r.status} ${r.reason}`);
      return r;
    } catch (err) { console.error(`push: send failed: ${err.message}`); return { status: 0, reason: err.message }; }
  }

  return {
    name: 'push',
    clientUI: false, // notifications are about every run on this computer, whichever client started it
    info: () => (keys ? { push: { key: keys.publicKey } } : {}),
    onEvent(run, e) {
      if (run.replaying || !keys || !subs.length) return;
      const n = notification(run, e); if (!n) return;
      const now = Date.now();
      for (const sub of subs) {
        const p = presence.get(sub.endpoint);
        if (p && p.until > now && p.chatId === run.id) continue; // the user is looking at this chat
        deliver(sub, { title: n.title, body: n.body, tag: n.tag, chat: { chatId: run.id, sessionId: run.sessionId || null, cwd: run.cwd || '', dev: sub.dev || '' } }, n.urgency || 'normal');
      }
    },
    ops: {
      // -> { key, subscribed }: this computer's VAPID public key, and whether `endpoint` (the asking browser's subscription) is registered
      pushStatus: async (p) => ok({ key: keys?.publicKey || null, subscribed: !!find(String(p.endpoint || '')), count: subs.length }),
      pushSubscribe: async (p) => {
        const s = p.subscription || {}, k = s.keys || {};
        if (!keys) return bad('push is not configured on this computer');
        if (p.key !== keys.publicKey) return bad('the subscription was made for another VAPID key');
        if (!endpointAllowed(s.endpoint)) return bad('not a known push service');
        try { if (unb64u(k.p256dh).length !== 65 || unb64u(k.auth).length < 16) throw 0; } catch { return bad('bad subscription keys'); }
        const entry = { endpoint: s.endpoint, keys: { p256dh: String(k.p256dh), auth: String(k.auth) }, key: keys.publicKey, dev: clip(p.dev, 100), label: clip(p.label, 100), at: Date.now() };
        subs = subs.filter((x) => x.endpoint !== s.endpoint); subs.push(entry);
        if (subs.length > MAX_SUBS) subs = subs.slice(-MAX_SUBS);
        saveSubs(); return ok({ ok: true });
      },
      pushUnsubscribe: async (p) => { const n = subs.length; subs = subs.filter((x) => x.endpoint !== p.endpoint); presence.delete(p.endpoint); if (subs.length !== n) saveSubs(); return ok({ ok: subs.length !== n }); },
      pushPresence: async (p) => { // the PWA is visible with chat `chatId` on screen (null: the home screen), or hidden (visible: false)
        const e = String(p.endpoint || ''); if (!find(e)) return ok({ ok: false });
        if (p.visible === false) presence.delete(e); else presence.set(e, { chatId: typeof p.chatId === 'string' ? p.chatId : null, until: Date.now() + PRESENCE_MS });
        return ok({ ok: true });
      },
      // From the coordinator only (it refuses `link.*` ops from users): its VAPID key, so that all of an account's computers share one.
      'link.pushKey': async (p) => (adoptKey(p || {}) ? ok({ ok: true }) : bad('not a VAPID key pair')),
      pushTest: async (p) => {
        const sub = find(String(p.endpoint || '')); if (!sub) return bad('not subscribed');
        const r = await deliver(sub, { title: `Test from ${host}`, body: 'Notifications from this computer work.', tag: 'test', chat: null }, 'normal');
        return ok({ ok: r.status >= 200 && r.status < 300, status: r.status, reason: r.reason }); // (reason: e.g. Apple's "BadJwtToken")
      },
    },
    start() {
      try { loadKeys(); } catch (e) { console.error(`push: could not set up the VAPID key (${e.message}); notifications are off until a coordinator sends one`); }
      const s = readJson(SUBS_FILE); if (Array.isArray(s)) subs = s.filter((x) => x && endpointAllowed(x.endpoint) && x.keys).map((x) => ({ key: keys?.publicKey, ...x })); // (entries from before `key` was stored: made for the key of that time)
    },
  };
}
