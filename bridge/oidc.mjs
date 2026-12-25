// OpenID Connect relying party for tsidp (Tailscale's identity provider), used by the coordinator only. No dependencies: discovery, the JWKS,
// RS256 ID-token verification and the authorization-code exchange are done with node:crypto and fetch.
//
// How tsidp works, and why this is enough: its /authorize has no login page. It looks at the TCP connection (WhoIs) and issues a code for the
// Tailscale user who owns the node that is asking. So a browser on the phone and a headless device both "log in" just by asking, and the
// ID token says which user (`sub`) and which node (`nid`, `node`) it was. We only keep `sub` (the account) and `nid`/`node` (devices).
import crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
export const randomToken = (n = 32) => b64u(crypto.randomBytes(n));
export const pkceChallenge = (verifier) => b64u(crypto.createHash('sha256').update(verifier).digest());
const SKEW_S = 60;

export function createOidc({ issuer, clientId, clientSecret, fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 10000 }) {
  issuer = String(issuer).replace(/\/+$/, '');
  let meta = null, metaAt = 0, keys = null, keysAt = 0;

  async function getJson(url) {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.json();
  }
  async function discover() {
    if (meta && now() - metaAt < 3600e3) return meta;
    const m = await getJson(`${issuer}/.well-known/openid-configuration`);
    if (m.issuer !== issuer) throw new Error(`issuer mismatch: configured ${issuer}, provider says ${m.issuer}`);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (typeof m[k] !== 'string') throw new Error(`discovery document lacks ${k}`);
    meta = m; metaAt = now(); return meta;
  }
  async function loadKeys(force = false) {
    if (keys && !force && now() - keysAt < 3600e3) return keys;
    if (keys && force && now() - keysAt < 30e3) return keys; // an unknown kid must not make us hammer the provider
    const j = await getJson((await discover()).jwks_uri);
    const out = new Map();
    for (const jwk of j.keys || []) { if (jwk.kty === 'RSA' && jwk.kid && (!jwk.use || jwk.use === 'sig')) { try { out.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' })); } catch {} } }
    keys = out; keysAt = now(); return keys;
  }

  // -> the claims of a valid ID token (signature, issuer, audience, time, and the nonce when one is expected), or throws.
  async function verifyIdToken(jwt, { nonce = null } = {}) {
    const parts = String(jwt).split('.'); if (parts.length !== 3) throw new Error('malformed id_token');
    let header, claims;
    try { header = JSON.parse(Buffer.from(parts[0], 'base64url')); claims = JSON.parse(Buffer.from(parts[1], 'base64url')); } catch { throw new Error('malformed id_token'); }
    if (header?.alg !== 'RS256') throw new Error('unsupported id_token algorithm'); // never trust the header to pick "none" / HMAC
    let key = (await loadKeys()).get(header.kid); if (!key) key = (await loadKeys(true)).get(header.kid);
    if (!key) throw new Error('id_token signed by an unknown key');
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) throw new Error('bad id_token signature');
    const t = Math.floor(now() / 1000), aud = [].concat(claims.aud ?? []);
    if (claims.iss !== issuer) throw new Error('id_token issuer mismatch');
    if (!aud.includes(clientId)) throw new Error('id_token is for another client');
    if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < t) throw new Error('id_token expired');
    if (typeof claims.nbf === 'number' && claims.nbf - SKEW_S > t) throw new Error('id_token not valid yet');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('id_token has no subject');
    if (nonce !== null && claims.nonce !== nonce) throw new Error('id_token nonce mismatch');
    return claims;
  }

  async function authorizeUrl({ redirectUri, state, nonce, challenge, scope = 'openid email profile' }) {
    const u = new URL((await discover()).authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state, nonce, code_challenge: challenge, code_challenge_method: 'S256' })) u.searchParams.set(k, v);
    return u.href;
  }

  // authorization code -> verified ID-token claims. The tsidp access and refresh tokens that come with it are dropped on the floor.
  async function exchange({ code, redirectUri, verifier, nonce = null }) {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret, code_verifier: verifier });
    const r = await fetchImpl((await discover()).token_endpoint, { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || typeof j.id_token !== 'string') throw new Error(`token exchange failed: ${j.error || `HTTP ${r.status}`}`);
    return verifyIdToken(j.id_token, { nonce });
  }

  return { issuer, clientId, discover, verifyIdToken, authorizeUrl, exchange };
}
