// The coordinator's /auth/* endpoints (OIDC mode, tsidp). Two ways to log in, deliberately different:
//
//   Browser (the PWA):  GET /auth/login -> tsidp /authorize -> GET /auth/callback. State, nonce and PKCE verifier are kept here and the state
//                       is also bound to the browser by a short-lived cookie, so a callback that someone else started (login CSRF: you
//                       would end up in the attacker's account, talking to the attacker's computers) is refused. On success the page stores
//                       the new session in localStorage (where the PWA keeps its bearer token) and goes to /.
//   Device (headless):  the device asks tsidp /authorize itself (redirect not followed), reads the code from the Location header and POSTs
//                       it, with its PKCE verifier and nonce, to POST /auth/device. There is NO server-side "pending login" the device
//                       polls: tsidp approves without a click, so a link someone else crafted must never be able to finish a device's login.
//                       /auth/device/callback exists only so that the redirect URI can be registered; visiting it does nothing.
//
// The ID token's `sub` is the account (owner); `nid` / `node` identify the node a device logs in from. The tsidp tokens themselves are not kept.
import crypto from 'node:crypto';
import { randomToken, pkceChallenge } from './oidc.mjs';
import { slugId } from './accounts.mjs';

const DAY = 864e5;
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const text = (res, code, msg) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(msg); };
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readSmallBody = (req, max = 8192) => new Promise((resolve, reject) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > max) { reject(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } }); req.on('error', reject); });
const cookieOf = (req, name) => { for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0 && p.slice(0, i).trim() === name) return p.slice(i + 1).trim(); } return ''; };

export function createAuth({ oidc, creds, publicUrl, allowedUsers = [], userTtlMs = 14 * DAY, deviceTtlMs = 12 * 3600e3, log = console.log, now = () => Date.now() }) {
  publicUrl = String(publicUrl).replace(/\/+$/, '');
  const secure = publicUrl.startsWith('https:'), CB = `${publicUrl}/auth/callback`, DEVICE_CB = `${publicUrl}/auth/device/callback`;
  const allowed = new Set(allowedUsers.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const pending = new Map(); // state -> { nonce, verifier, bind, exp }   (browser logins in progress)
  const sweep = () => { for (const [k, v] of pending) if (v.exp < now()) pending.delete(k); };
  const labelOf = (c) => String(c.email || c.preferred_username || c.username || c.sub).slice(0, 80);
  const permitted = (c) => !allowed.size || [c.email, c.preferred_username, c.username, c.sub].some((v) => typeof v === 'string' && allowed.has(v.toLowerCase()));

  const auth = {
    mode: 'oidc',
    config: () => ({ mode: 'oidc', issuer: oidc.issuer, clientId: oidc.clientId, deviceRedirectUri: DEVICE_CB, scope: 'openid email profile' }),
    // credential -> { owner, label, exp, ... } or null
    user: (t) => creds.lookup(t, 'user'),
    device: (t) => creds.lookup(t, 'device'),

    async handle(req, res, url) {
      const p = url.pathname;
      try {
        if (req.method === 'GET' && p === '/auth/config') return json(res, 200, auth.config());
        if (req.method === 'GET' && p === '/auth/login') return await login(req, res);
        if (req.method === 'GET' && p === '/auth/callback') return await callback(req, res, url);
        if (req.method === 'GET' && p === '/auth/device/callback') return text(res, 400, 'Not a login endpoint.');
        if (req.method === 'POST' && p === '/auth/device') return await deviceLogin(req, res);
        if (req.method === 'POST' && p === '/auth/logout') { creds.revoke((req.headers.authorization || '').replace(/^Bearer /, '')); return json(res, 200, { ok: true }); }
        return json(res, 404, { error: 'not found' });
      } catch (e) { log(`auth error: ${e.message}`); return text(res, 502, 'Sign-in failed.'); }
    },
  };

  async function login(req, res) {
    sweep(); if (pending.size > 500) return text(res, 503, 'Too many sign-ins in progress; try again shortly.');
    const state = randomToken(24), nonce = randomToken(16), verifier = randomToken(32), bind = randomToken(24);
    pending.set(state, { nonce, verifier, bind, exp: now() + 10 * 60e3 });
    const to = await oidc.authorizeUrl({ redirectUri: CB, state, nonce, challenge: pkceChallenge(verifier) });
    // SameSite=Lax (not Strict): the cookie must come back on the top-level redirect from tsidp.
    res.writeHead(302, { location: to, 'set-cookie': `cr_oauth=${bind}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600${secure ? '; Secure' : ''}`, 'cache-control': 'no-store' });
    res.end();
  }

  async function callback(req, res, url) {
    const q = url.searchParams, st = q.get('state') || '', rec = pending.get(st);
    pending.delete(st); // one try per state
    const clear = { 'set-cookie': `cr_oauth=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0${secure ? '; Secure' : ''}` };
    const bad = (code, msg) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...clear }); res.end(msg); };
    if (!rec || rec.exp < now()) return bad(400, 'This sign-in link expired or was not started here. Open the app and try again.');
    const given = cookieOf(req, 'cr_oauth');
    if (!given || !safeEq(given, rec.bind)) return bad(400, 'This sign-in was not started in this browser. Open the app and try again.');
    if (q.get('error')) return bad(403, `Sign-in refused: ${q.get('error_description') || q.get('error')}`);
    const code = q.get('code'); if (!code) return bad(400, 'No code.');
    let claims; try { claims = await oidc.exchange({ code, redirectUri: CB, verifier: rec.verifier, nonce: rec.nonce }); } catch (e) { log(`login failed: ${e.message}`); return bad(502, 'Sign-in failed.'); }
    if (!permitted(claims)) { log(`login refused: ${labelOf(claims)} is not in CR_ALLOWED_USERS`); return bad(403, `${labelOf(claims)} is not allowed to use this coordinator.`); }
    const { token } = creds.issue({ kind: 'user', owner: claims.sub, label: labelOf(claims), ttlMs: userTtlMs, nid: claims.nid != null ? String(claims.nid) : null, node: claims.node || '' });
    log(`login: ${labelOf(claims)} (user session)`);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; script-src 'self'; base-uri 'none'", ...clear });
    res.end(`<!doctype html><meta charset="utf-8"><title>Signing in…</title><body data-t="${token}">Signing in…<script src="/auth-done.js"></script></body>`);
  }

  async function deviceLogin(req, res) {
    let b; try { b = await readSmallBody(req); } catch { return json(res, 400, { error: 'bad request' }); }
    const { code, verifier, nonce } = b || {};
    if (![code, verifier, nonce].every((v) => typeof v === 'string' && v.length >= 8 && v.length <= 512)) return json(res, 400, { error: 'code, verifier and nonce are required' });
    let claims; try { claims = await oidc.exchange({ code, redirectUri: DEVICE_CB, verifier, nonce }); } catch (e) { log(`device login failed: ${e.message}`); return json(res, 401, { error: 'login failed' }); }
    if (!permitted(claims)) { log(`device login refused: ${labelOf(claims)} is not in CR_ALLOWED_USERS`); return json(res, 403, { error: 'not allowed' }); }
    if (claims.nid == null) return json(res, 401, { error: 'the token does not identify a node' });
    const id = slugId(claims.node) || 'device';
    const { token, exp } = creds.issue({ kind: 'device', owner: claims.sub, label: labelOf(claims), ttlMs: deviceTtlMs, nid: String(claims.nid), node: String(claims.node || '') });
    log(`device login: ${labelOf(claims)} from ${claims.node || claims.nid}`);
    return json(res, 200, { token, exp, id, account: labelOf(claims) });
  }

  return auth;
}
