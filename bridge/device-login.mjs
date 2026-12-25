// A device's tsidp login (OIDC mode of the coordinator). tsidp's /authorize needs no click: it asks WhoIs who owns the node that is asking
// and answers with a redirect carrying a code. A device is a node on the tailnet, so it simply asks and does not follow the redirect:
//
//   GET <coordinator>/auth/config                       -> issuer, client id, the redirect URI registered for devices
//   GET <issuer>/authorize?...&code_challenge=...       -> 302 Location: <redirect>?code=...   (the redirect is read, never followed)
//   POST <coordinator>/auth/device {code, verifier, nonce} -> { token, exp, id, account }
//
// The coordinator exchanges the code (it holds the client secret) and checks the ID token (signature, audience, our nonce). The device never
// holds a secret, and the code goes nowhere but from tsidp's reply to the coordinator. Nodes with a tag (no owner) are refused by tsidp.
import { randomToken, pkceChallenge } from './oidc.mjs';

export async function deviceLogin({ coordinatorUrl, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  const base = new URL(coordinatorUrl); base.protocol = base.protocol === 'wss:' ? 'https:' : base.protocol === 'ws:' ? 'http:' : base.protocol; base.pathname = '/'; base.search = '';
  const get = (u, opts = {}) => fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs), ...opts });
  const cr = await get(new URL('/auth/config', base));
  const cfg = cr.ok ? await cr.json().catch(() => null) : null;
  if (cfg?.mode !== 'oidc') return null; // this coordinator does not use tsidp
  const state = randomToken(16), nonce = randomToken(16), verifier = randomToken(32);
  const au = new URL(cfg.issuer.replace(/\/+$/, '') + '/authorize');
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.deviceRedirectUri, scope: cfg.scope, state, nonce, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256' })) au.searchParams.set(k, v);
  const ar = await get(au, { redirect: 'manual' });
  const loc = ar.headers.get('location');
  if (!loc) throw new Error(`tsidp refused the login (HTTP ${ar.status}): ${(await ar.text().catch(() => '')).trim().slice(0, 200)}`);
  const back = new URL(loc, au);
  if (back.origin + back.pathname !== new URL(cfg.deviceRedirectUri).origin + new URL(cfg.deviceRedirectUri).pathname) throw new Error('tsidp redirected somewhere unexpected');
  if (back.searchParams.get('error')) throw new Error(`tsidp refused the login: ${back.searchParams.get('error_description') || back.searchParams.get('error')} (a node with a tag has no owner to log in as)`);
  if (back.searchParams.get('state') !== state || !back.searchParams.get('code')) throw new Error('tsidp answered with an unexpected redirect');
  const r = await get(new URL('/auth/device', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: back.searchParams.get('code'), verifier, nonce }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(`the coordinator refused the login (HTTP ${r.status}${j.error ? `: ${j.error}` : ''})`);
  return j; // { token, exp, id, account }
}
