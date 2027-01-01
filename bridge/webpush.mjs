// Web Push sender with node:crypto only (no npm dependency): VAPID (RFC 8292) + aes128gcm message encryption (RFC 8291 / RFC 8188).
// Used by plugins/push.mjs. Pure functions except send(), which POSTs to the browser's push service.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const unb64u = (s) => Buffer.from(String(s), 'base64url');

// A VAPID key pair: P-256, public key as the 65-byte uncompressed point (what the browser's applicationServerKey wants), private as 32 bytes.
export function generateVapidKeys() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(e.getPrivateKey()) };
}
export const validVapid = (k) => { try { return unb64u(k.publicKey).length === 65 && unb64u(k.publicKey)[0] === 4 && unb64u(k.privateKey).length === 32 && !!privateKeyObject(k); } catch { return false; } };
// The key pair in `file` (created, mode 0600, when missing). Throws if the file exists but is not a key pair (never silently replaced).
export function loadOrCreateVapid(file) {
  let k = null;
  try { k = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`); }
  if (k) { if (!validVapid(k)) throw new Error(`${file} is not a VAPID key pair`); return { publicKey: k.publicKey, privateKey: k.privateKey, created: false }; }
  k = generateVapidKeys(); saveVapid(file, k); return { ...k, created: true };
}
export function saveVapid(file, { publicKey, privateKey }) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ publicKey, privateKey }), { mode: 0o600 }); fs.renameSync(tmp, file);
}
function privateKeyObject({ publicKey, privateKey }) {
  const pub = unb64u(publicKey);
  return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64u(unb64u(privateKey)), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
}
// `Authorization` header value for a push to `endpoint`: an ES256 JWT for the endpoint's origin, valid 12 h, plus the public key.
export function vapidHeader(endpoint, keys, subject, now = Date.now()) {
  const enc = (o) => b64u(JSON.stringify(o));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.publicKey}`;
}

// Encrypt `plaintext` for a subscription's keys ({ p256dh, auth }, base64url) as one aes128gcm record (RFC 8291 §3-4).
// `salt` / `asPrivateKey` are for the RFC's fixed test vector only; normally both are fresh per message.
export function encrypt(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16), asPrivateKey = null, rs = 4096 } = {}) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  if (ua.length !== 65 || ua[0] !== 4) throw new Error('bad p256dh key');
  if (secret.length < 16) throw new Error('bad auth secret');
  const ecdh = crypto.createECDH('prime256v1');
  if (asPrivateKey) ecdh.setPrivateKey(unb64u(asPrivateKey)); else ecdh.generateKeys();
  const as = ecdh.getPublicKey(), shared = ecdh.computeSecret(ua);
  const hkdf = (ikm, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(shared, secret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]); // single (last) record: delimiter 0x02, no padding
  if (data.length + 16 > rs) throw new Error('payload too large');
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21); salt.copy(header, 0); header.writeUInt32BE(rs, 16); header[20] = as.length;
  return Buffer.concat([header, as, body]);
}

// Send one push. Resolves to { status, reason }: the push service's HTTP status (201 = accepted; 404 / 410 = the subscription is gone)
// and, on failure, a short reason from its reply (Apple: JSON { reason }, e.g. BadJwtToken; others: text).
export async function send(sub, payload, { keys, subject }, { ttl = 24 * 3600, urgency = 'normal', topic, signal } = {}) {
  const headers = { TTL: String(ttl), Urgency: urgency, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: vapidHeader(sub.endpoint, keys, subject) };
  if (topic) headers.Topic = topic; // (max 32 base64url chars: a newer push with the same topic replaces an undelivered one)
  const r = await fetch(sub.endpoint, { method: 'POST', headers, body: encrypt(JSON.stringify(payload), sub.keys), signal: signal || AbortSignal.timeout(15000), redirect: 'error' });
  const text = await r.text().catch(() => '');
  if (r.ok) return { status: r.status, reason: '' };
  let reason = text; try { reason = JSON.parse(text).reason || text; } catch {}
  return { status: r.status, reason: String(reason).replace(/\s+/g, ' ').trim().slice(0, 120) };
}

// Push services a subscription may point at (anything else is refused: a client must not make this computer POST to arbitrary URLs,
// e.g. on the tailnet). CR_PUSH_ALLOW_ENDPOINT (tests): an extra URL prefix that is also accepted, http allowed.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
export function endpointAllowed(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  const extra = process.env.CR_PUSH_ALLOW_ENDPOINT; if (extra && endpoint.startsWith(extra)) return true;
  let u; try { u = new URL(endpoint); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.username && PUSH_HOSTS.some((re) => re.test(u.hostname.toLowerCase()));
}
