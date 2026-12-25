// A fake tsidp for the tests (test/oidc.mjs, test/browser-oidc.mjs): behaves like the real one where it matters. /authorize approves without a
// click for whoever `idp.who` currently is (the real one asks WhoIs about the connection), codes are single use, PKCE is checked, ID tokens
// are RS256 with a JWKS. `idp.fault` makes the next tokens bad on purpose. GET /__who/<alice|bob|alice2|bobsame|tagged> switches who (for a browser).
import http from 'node:http';
import crypto from 'node:crypto';

export const CLIENT = { id: 'client-abc', secret: 'client-secret-xyz' };
export const IDENTITIES = {
  alice: { sub: 'userid:1', email: 'alice@example.com', nid: 11, node: 'alpha-mac.tail1234.ts.net' },
  alice2: { sub: 'userid:1', email: 'alice@example.com', nid: 12, node: 'work-pc.tail1234.ts.net' },
  bob: { sub: 'userid:2', email: 'bob@example.com', nid: 22, node: 'bobs-laptop.tail1234.ts.net' },
  bobsame: { sub: 'userid:2', email: 'bob@example.com', nid: 23, node: 'alpha-mac.tail1234.ts.net' }, // same node name as alice's: ids only collide, accounts do not
  tagged: { tagged: true, nid: 99, node: 'server.tail1234.ts.net' },
};

// `redirects`: the redirect URIs registered for the client. -> { url, idp, close }
export async function createFakeTsidp({ redirects }) {
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), otherKp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const idp = { who: IDENTITIES.alice, fault: null, codes: new Map(), url: '' };
  const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  function signJwt(claims, { alg = 'RS256', key = kp.privateKey } = {}) {
    const head = b64({ alg, typ: 'JWT', kid: 'k1' }), body = b64(claims);
    if (alg === 'none') return `${head}.${body}.`;
    return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
  }
  const readForm = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(new URLSearchParams(b))); });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'), send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname.startsWith('/__who/')) { idp.who = IDENTITIES[u.pathname.slice(7)] || idp.who; return send(200, { who: idp.who.email || 'tagged' }); }
    if (u.pathname === '/.well-known/openid-configuration') return send(200, { issuer: idp.url, authorization_endpoint: idp.url + '/authorize', token_endpoint: idp.url + '/token', jwks_uri: idp.url + '/.well-known/jwks.json' });
    if (u.pathname === '/.well-known/jwks.json') return send(200, { keys: [{ ...kp.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (u.pathname === '/authorize') {
      const q = u.searchParams, redirect = q.get('redirect_uri');
      if (q.get('client_id') !== CLIENT.id) return send(400, { error: 'invalid_client' });
      if (!redirects.includes(redirect)) return send(400, { error: 'redirect_uri mismatch' });
      const back = new URL(redirect); if (q.get('state')) back.searchParams.set('state', q.get('state'));
      if (idp.who.tagged) { back.searchParams.set('error', 'access_denied'); back.searchParams.set('error_description', "tagged node doesn't have a user identity"); }
      else { const code = crypto.randomBytes(16).toString('hex'); idp.codes.set(code, { who: idp.who, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect, used: false }); back.searchParams.set('code', code); }
      res.writeHead(302, { location: back.href }); return res.end();
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const f = await readForm(req), c = idp.codes.get(f.get('code'));
      if (f.get('client_id') !== CLIENT.id || f.get('client_secret') !== CLIENT.secret) return send(401, { error: 'invalid_client' });
      if (!c || c.used || c.redirect !== f.get('redirect_uri')) return send(400, { error: 'invalid_grant' });
      c.used = true;
      if (c.challenge && crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
      const t = Math.floor(Date.now() / 1000), F = idp.fault;
      const claims = { iss: F === 'iss' ? 'https://evil.example' : idp.url, sub: c.who.sub, aud: F === 'aud' ? ['someone-else'] : [CLIENT.id], iat: t, nbf: t - 30, exp: F === 'expired' ? t - 3600 : t + 300,
        nonce: F === 'nonce' ? 'not-the-nonce' : c.nonce, nid: c.who.nid, node: c.who.node, email: c.who.email, tailnet: 'tail1234.ts.net' };
      const id_token = F === 'alg' ? signJwt(claims, { alg: 'none' }) : signJwt(claims, { key: F === 'sig' ? otherKp.privateKey : kp.privateKey });
      return send(200, { id_token, access_token: 'at', token_type: 'Bearer', expires_in: 300, refresh_token: 'rt' });
    }
  send(404, { error: 'nope' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); idp.url = `http://127.0.0.1:${server.address().port}`;
  return { url: idp.url, idp, close: () => server.close() };
}
