// The page `plugins-cli.mjs ui` serves: the same things the command line does (read a package, install exactly what you read, start / stop / remove
// plugins, trust a signing key), in a browser on THIS machine. It is a thin skin over the same control socket as the CLI: whoever can use the page
// is whoever could run the CLI, and the coordinator and the phone app have no way in (this is a separate little server, not part of the PWA).
//
// A page on localhost is a known target, so it is locked down on every side:
//   - it listens on 127.0.0.1 only, on a random port, and closes itself after a while without use (or with Quit / Ctrl-C);
//   - a browser signs in with a ONE-TIME token. By default the token never appears in a URL, a process list or the terminal: it is in a private
//     (0600) launcher file that the browser opens and that posts it to /login, and the file is deleted as soon as it is used. With --no-open the
//     one-time link is printed instead. The session is an HttpOnly, SameSite=Strict cookie;
//   - every request must carry Host: 127.0.0.1:<port> exactly (a web page on another name that resolves to 127.0.0.1 - "DNS rebinding" - sends its
//     own name), and the API also needs the page's own Origin, a custom header and JSON (which another site cannot send without a CORS preflight,
//     and this server never answers one);
//   - only the ops in UI_OPS pass through: not publish / unpublish (they need the publisher key: CLI only), nothing else;
//   - the page is served with a strict Content-Security-Policy (its own script and style only) and builds everything with textContent: a package's
//     description or a store's error message is shown as text and can never become markup.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as PS from './plugin-state.mjs';

export const UI_OPS = ['status', 'available', 'inspect', 'read', 'install', 'enable', 'disable', 'remove', 'config', 'trust', 'untrust', 'remote'];
const COOKIE = 'crp';
const MAX_API_BODY = 1024 * 1024;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': CSP };
const rnd = () => crypto.randomBytes(32).toString('hex');
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));   // (constant time, whatever the lengths)
const cookieOf = (req) => { for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim(); } return null; };
const readBody = (req, max) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0, over = false;
  req.on('data', (c) => { n += c.length; if (n > max) over = true; else chunks.push(c); });
  req.on('end', () => (over ? reject(Object.assign(new Error('request too large'), { status: 413 })) : resolve(Buffer.concat(chunks).toString('utf8'))));
  req.on('error', reject);
});

// call(op, params) -> body, or throws an error with .status (the CLI's `call`). Resolves once it is listening; `closed` resolves when it has shut down.
export async function serveUi({ call, role = 'device', open = true, port: wantPort = 0, idleMs = Number(process.env.CR_UI_IDLE_MS) || 15 * 60 * 1000, say = (m) => console.log(m) } = {}) {
  const token = rnd(), sessions = new Set();
  let spent = false, port = 0, launcher = null, idle = null, done = false, closedResolve;
  const closed = new Promise((r) => { closedResolve = r; });
  const origin = () => `http://127.0.0.1:${port}`;
  const removeLauncher = () => { if (launcher) { try { fs.rmSync(launcher, { force: true }); } catch {} launcher = null; } };
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => { say('The plugin manager closed: nobody used it for a while.'); close(); }, idleMs); };
  const redeem = (t) => { if (spent || typeof t !== 'string' || !same(t, token)) return false; spent = true; removeLauncher(); return true; };   // (one use, then gone)
  const newSession = () => { const sid = rnd(); sessions.add(digest(sid).toString('hex')); return sid; };
  const authed = (req) => { const sid = cookieOf(req); return sid != null && sessions.has(digest(sid).toString('hex')); };
  const setCookie = (sid) => `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`;

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8', extra = {}) => { res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra }); res.end(body); };
    const json = (status, obj, extra) => send(status, JSON.stringify(obj ?? {}), 'application/json; charset=utf-8', extra);
    try {
      // DNS rebinding: whatever name the page used, the browser sends it as Host. Only the exact loopback address and port is ours.
      if (req.headers.host !== `127.0.0.1:${port}`) return send(403, 'wrong host');
      if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) return send(400, 'bad request');
      const qi = req.url.indexOf('?'), pathname = qi < 0 ? req.url : req.url.slice(0, qi), query = new URLSearchParams(qi < 0 ? '' : req.url.slice(qi + 1));
      const signedIn = authed(req);
      const site = req.headers['sec-fetch-site'];                                   // (modern browsers say where a request came from)
      const fromUs = !site || site === 'same-origin' || site === 'none';   // (not 'cross-site', and not another port on this machine: 'same-site')
      if (signedIn) touch();

      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname === '/favicon.ico') return send(204, '');
        if (pathname === '/') {
          if (signedIn && fromUs) return query.has('t') ? send(302, '', 'text/plain', { Location: '/' }) : send(200, PAGE, 'text/html; charset=utf-8');
          if (!signedIn && query.has('t') && redeem(query.get('t'))) return send(302, '', 'text/plain', { Location: '/', 'Set-Cookie': setCookie(newSession()) });
          return send(403, LOGIN_HELP);
        }
        if (signedIn && fromUs && pathname === '/app.js') return send(200, APP_JS, 'text/javascript; charset=utf-8');
        if (signedIn && fromUs && pathname === '/app.css') return send(200, APP_CSS, 'text/css; charset=utf-8');
        return send(signedIn ? 404 : 403, signedIn ? 'not found' : LOGIN_HELP);
      }

      if (req.method === 'POST' && pathname === '/login') {   // (the launcher file posts the one-time token here)
        const o = req.headers.origin;
        if (o !== undefined && o !== 'null' && o !== origin()) return send(403, 'wrong origin');   // (a file: page sends "null")
        let form; try { form = new URLSearchParams(await readBody(req, 2048)); } catch { return send(400, 'bad request'); }
        if (!redeem(form.get('t'))) return send(403, LOGIN_HELP);
        // A page, not a redirect: the next navigation then starts on this site, so the Strict cookie goes with it.
        return send(200, '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>Opening…</title><p>Opening the plugin manager… <a href="/">continue</a></p>', 'text/html; charset=utf-8', { 'Set-Cookie': setCookie(newSession()) });
      }

      if (req.method === 'POST' && pathname.startsWith('/api/')) {
        if (!signedIn) return json(403, { error: 'not signed in: open the link the command printed' });
        if (req.headers.origin !== origin() || req.headers['x-cr-ui'] !== '1' || !fromUs) return json(403, { error: 'not from the plugin manager page' });
        if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON only' });
        const op = pathname.slice(5);
        if (op === '_quit') { json(200, { ok: true }); setTimeout(close, 50); return; }
        if (!UI_OPS.includes(op)) return json(404, { error: 'unknown op' });
        let params; try { params = JSON.parse((await readBody(req, MAX_API_BODY)) || '{}'); } catch (e) { return json(e.status || 400, { error: e.status ? e.message : 'bad JSON' }, e.status ? { Connection: 'close' } : {}); }
        if (!params || typeof params !== 'object' || Array.isArray(params)) return json(400, { error: 'the request must be a JSON object' });
        try { return json(200, await call(op, params)); }
        catch (e) { return json(e.status || 500, { error: e.status ? e.message : `failed: ${e.message}` }); }
      }
      return send(405, 'method not allowed');
    } catch (e) { try { send(500, 'error'); } catch {} }
  });
  server.on('clientError', (_e, sock) => { try { sock.destroy(); } catch {} });

  const onSignal = () => close();
  function close() {
    if (done) return; done = true; clearTimeout(idle); removeLauncher();
    process.off('exit', removeLauncher); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    server.close(() => closedResolve()); server.closeAllConnections?.();
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(wantPort, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  port = server.address().port;
  process.on('exit', removeLauncher);
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  touch();

  const link = `${origin()}/?t=${token}`;
  if (open) {
    const dir = PS.homeDir(); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    launcher = path.join(dir, `ui-open-${process.pid}-${crypto.randomBytes(4).toString('hex')}.html`);
    fs.writeFileSync(launcher, `<!doctype html><meta charset="utf-8"><title>Opening…</title>\n<body onload="document.forms[0].submit()">\n<form method="post" action="${origin()}/login"><input type="hidden" name="t" value="${token}"><noscript><button>Open the plugin manager</button></noscript></form>\n`, { mode: 0o600, flag: 'wx' });
    const cmd = process.env.CR_UI_OPENER || (process.platform === 'darwin' ? 'open' : 'xdg-open');
    const fallback = () => say(`(Could not start a browser with "${cmd}". Run this again with --no-open and paste the link it prints into a browser on this computer.)`);
    try { const c = spawn(cmd, [launcher], { stdio: 'ignore', detached: true }); c.on('error', fallback); c.unref(); } catch { fallback(); }
    say(`The plugin manager for ${role === 'device' ? 'this computer' : 'the coordinator'} is opening in your browser (${origin()}/).\nIt only answers this computer, and only the browser it was opened in. Use Quit in the page, or Ctrl-C here, to close it.`);
  } else {
    say(`Open this link in a browser ON THIS COMPUTER. It works once, then the page keeps its own session:\n  ${link}\nUse Quit in the page, or Ctrl-C here, to close it.`);
  }
  return { port, url: link, address: server.address(), closed, close };
}

const LOGIN_HELP = 'This plugin manager needs its one-time link, and this one is missing or was already used.\nRun `plugins-cli.mjs ui` again for a new one.\n';

const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Plugins</title><link rel="stylesheet" href="/app.css"></head><body><main id="app"><p>Loading…</p></main><script src="/app.js"></script></body></html>';

// ---- the page. (No template literals and no innerHTML in here: everything shown goes through textContent.)
const APP_JS = String.raw`'use strict';
var app = document.getElementById('app');
var S = { status: null, available: null, availError: null, review: null, banner: null, busy: false, editing: null, confirmRemove: null, draft: {}, quit: false };

async function api(op, params) {
  var r = await fetch('/api/' + op, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CR-UI': '1' }, body: JSON.stringify(params || {}) });
  var body = null; try { body = await r.json(); } catch (e) {}
  if (!r.ok) { var err = new Error((body && body.error) || ('failed (' + r.status + ')')); err.status = r.status; throw err; }
  return body;
}

function h(tag, props) {
  var e = document.createElement(tag), kids = Array.prototype.slice.call(arguments, 2);
  Object.keys(props || {}).forEach(function (k) {
    var v = props[k]; if (v == null || v === false) return;
    if (k === 'class') e.className = v;
    else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') e[k] = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  });
  (function add(c) { if (c == null || c === false) return; if (Array.isArray(c)) return c.forEach(add); e.appendChild(c instanceof Node ? c : document.createTextNode(String(c))); })(kids);
  return e;
}
// the same ordering as the server's cmpVersion (bridge/plugin-bundle.mjs): 1.2.3 < 1.10.0, and a release is newer than its own pre-release
function cmpVersion(a, b) {
  var pa = a.split(/-(.*)/), pb = b.split(/-(.*)/), ra = pa[1] || '', rb = pb[1] || '', na = pa[0].split('.').map(Number), nb = pb[0].split('.').map(Number);
  for (var i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] - nb[i];
  if (ra === rb) return 0; if (!ra) return 1; if (!rb) return -1; return ra < rb ? -1 : 1;
}
var badge = function (text, kind) { return h('span', { class: 'badge ' + (kind || '') }, text); };
var isTrusted = function (fp) { return !!fp && !!S.status && S.status.trusted.some(function (t) { return t.fingerprint === fp; }); };
var sigBadge = function (x) {
  if (x.signature === 'valid') { var t = x.trusted !== undefined ? x.trusted : isTrusted(x.signer); return badge('signed ' + x.signer.slice(0, 16) + '…' + (t ? ' (trusted)' : ' (not trusted)'), t ? 'ok' : 'warn'); }
  if (x.signature === 'invalid') return badge('SIGNATURE DOES NOT VERIFY', 'bad');
  return badge('unsigned', 'warn');
};
var btn = function (label, onclick, opts) { opts = opts || {}; return h('button', { class: opts.kind || '', disabled: S.busy || opts.disabled, onclick: onclick, title: opts.title }, label); };

async function refresh() {
  try {
    S.status = await api('status'); S.available = null; S.availError = null;
    if (S.status.allowRemote) { try { S.available = (await api('available')).packages; } catch (e) { S.availError = e.message; } }
  } catch (e) { S.banner = { bad: true, text: e.message }; }
  render();
}
async function act(fn, okText) {
  S.banner = null; S.busy = true; render();
  try { var r = await fn(); if (okText) S.banner = { text: typeof okText === 'function' ? okText(r) : okText }; }
  catch (e) { S.banner = { bad: true, text: e.message }; }
  S.busy = false; await refresh();
}
async function quit() { try { await api('_quit'); } catch (e) {} S.quit = true; render(); }

async function openReview(sha, keepBanner) {
  S.review = { sha: sha, loading: true }; if (!keepBanner) S.banner = null; render(); window.scrollTo(0, 0);
  try { S.review = { sha: sha, info: await api('inspect', { sha256: sha }), file: null, text: null, ack: false, enable: false }; }
  catch (e) { S.review = null; S.banner = { bad: true, text: e.message }; }
  render();
}
async function viewFile(path) {
  var r = S.review; if (!r) return;
  try { var f = await api('read', { sha256: r.info.sha256, file: path }); r.file = path; r.text = f.text; } catch (e) { S.banner = { bad: true, text: e.message }; }
  render();
}

function remoteCard(s) {
  return h('section', {}, h('h2', {}, 'Remote plugins'),
    h('p', {}, s.allowRemote ? 'ON. This machine may list and download the packages in the store. Nothing is installed or run until you approve a package below.' : 'OFF. Nothing is downloaded from the store. Turn it on to browse what is offered.'),
    s.allowRemote && !s.canReachStore ? h('p', { class: 'note' }, 'This process has no connection to a store right now.') : null,
    btn(s.allowRemote ? 'Turn off' : 'Turn on', function () { act(function () { return api('remote', { on: !s.allowRemote }); }, s.allowRemote ? 'Remote plugins are off.' : 'Remote plugins are on.'); }));
}
function builtinCard(s) {
  return h('section', {}, h('h2', {}, 'Built in'),
    s.envOverride ? h('p', { class: 'note' }, 'CR_PLUGINS is set in this process\'s environment: it decides which of these run.') : null,
    h('ul', {}, s.builtins.map(function (b) {
      return h('li', { class: 'row' }, h('span', { class: 'name' }, b.id), badge(b.enabled ? 'on' : 'off', b.enabled ? 'ok' : ''),
        b.enabled !== b.loaded && s.started ? h('span', { class: 'note' }, b.enabled ? 'starts at the next restart' : 'stops at the next restart') : null,
        btn(b.enabled ? 'Switch off' : 'Switch on', function () { act(function () { return api(b.enabled ? 'disable' : 'enable', { id: b.id }); }, b.id + ' is switched ' + (b.enabled ? 'off' : 'on') + '; this applies at the next restart.'); }));
    })));
}
function installedCard(s) {
  return h('section', {}, h('h2', {}, 'Installed from the store'), s.plugins.length ? null : h('p', { class: 'note' }, 'Nothing installed.'),
    h('ul', {}, s.plugins.map(function (p) {
      var newer = (S.available || []).filter(function (a) { return a.id === p.id && cmpVersion(a.version, p.version) > 0; }).sort(function (x, y) { return cmpVersion(y.version, x.version); })[0];   // (only newer ones are offered as an update)
      var state = p.loaded ? badge('running', 'ok') : p.enabled ? badge(p.error ? 'on, but it failed' : 'on', p.error ? 'bad' : 'warn') : badge('off', '');
      return h('li', { class: 'plugin' },
        h('div', { class: 'row' }, h('span', { class: 'name' }, p.id), h('span', { class: 'ver' }, p.version), state, sigBadge(p)),
        p.description ? h('p', { class: 'desc' }, p.description) : null,
        p.error ? h('p', { class: 'note bad' }, 'Error: ' + p.error) : null,
        h('div', { class: 'row' },
          btn(p.enabled ? 'Stop' : 'Start', function () { act(function () { return api(p.enabled ? 'disable' : 'enable', { id: p.id }); }, function (r) { return p.id + (r.loaded ? ' is running.' : r.enabled ? ' is on, but did not start' + (r.error ? ': ' + r.error : '.') : ' is off.'); }); }),
          btn('Settings', function () { S.editing = S.editing === p.id ? null : p.id; render(); }),
          newer ? btn('Review ' + newer.version, function () { openReview(newer.sha256); }, { kind: 'primary' }) : null,
          S.confirmRemove === p.id
            ? [h('span', { class: 'note' }, 'Remove ' + p.id + ' and its files?'), btn('Yes, remove', function () { S.confirmRemove = null; act(function () { return api('remove', { id: p.id }); }, p.id + ' was removed.'); }, { kind: 'danger' }), btn('Cancel', function () { S.confirmRemove = null; render(); })]
            : btn('Remove', function () { S.confirmRemove = p.id; render(); })),
        S.editing === p.id ? configEditor(p) : null);
    })));
}
function configEditor(p) {
  var key = 'config:' + p.id, value = S.draft[key] !== undefined ? S.draft[key] : JSON.stringify(p.config || {}, null, 2);
  return h('div', { class: 'editor' }, h('label', {}, 'Settings for ' + p.id + ' (JSON; a running plugin restarts with them)'),
    h('textarea', { rows: 6, spellcheck: 'false', value: value, oninput: function (e) { S.draft[key] = e.target.value; } }),
    btn('Save settings', function () {
      var cfg; try { cfg = JSON.parse(S.draft[key] !== undefined ? S.draft[key] : value); } catch (e) { S.banner = { bad: true, text: 'Those settings are not valid JSON.' }; render(); return; }
      delete S.draft[key]; S.editing = null; act(function () { return api('config', { id: p.id, config: cfg }); }, p.id + ': settings saved.');
    }, { kind: 'primary' }));
}
function availableCard(s) {
  if (!s.allowRemote) return null;
  return h('section', {}, h('h2', {}, 'Offered by the store'),
    S.availError ? h('p', { class: 'note bad' }, 'The store could not be reached: ' + S.availError) : null,
    S.available && !S.available.length ? h('p', { class: 'note' }, 'The store has nothing with a ' + (s.role === 'device' ? 'computer' : 'coordinator') + ' part.') : null,
    h('ul', {}, (S.available || []).map(function (a) {
      return h('li', { class: 'plugin' },
        h('div', { class: 'row' }, h('span', { class: 'name' }, a.id), h('span', { class: 'ver' }, a.version), sigBadge(a),
          a.installed ? badge('installed', 'ok') : a.installedVersion ? badge('installed: ' + a.installedVersion, '') : null,
          btn(a.installed ? 'Installed' : 'Review', function () { openReview(a.sha256); }, { disabled: a.installed, kind: a.installed ? '' : 'primary' })),
        a.description ? h('p', { class: 'desc' }, a.description) : null);
    })));
}
function trustCard(s) {
  var fpKey = 'trust:fp', noteKey = 'trust:note';
  return h('section', {}, h('h2', {}, 'Trusted signing keys'),
    h('p', { class: 'note' }, 'A package signed by a key you trust installs without the "not signed" acknowledgement. Trust a key only if you got its fingerprint from the author by another route.'),
    s.trusted.length ? null : h('p', { class: 'note' }, 'No keys are trusted.'),
    h('ul', {}, s.trusted.map(function (t) {
      return h('li', { class: 'row' }, h('code', {}, t.fingerprint), t.note ? h('span', { class: 'note' }, t.note) : null,
        btn('Stop trusting', function () { act(function () { return api('untrust', { fingerprint: t.fingerprint }); }, 'No longer trusted.'); }));
    })),
    h('div', { class: 'row' },
      h('input', { type: 'text', placeholder: 'fingerprint (64 hex characters)', value: S.draft[fpKey] || '', oninput: function (e) { S.draft[fpKey] = e.target.value; }, size: 66, spellcheck: 'false' }),
      h('input', { type: 'text', placeholder: 'note', value: S.draft[noteKey] || '', oninput: function (e) { S.draft[noteKey] = e.target.value; } }),
      btn('Trust this key', function () { var fp = (S.draft[fpKey] || '').trim().toLowerCase(), note = S.draft[noteKey] || ''; S.draft[fpKey] = ''; S.draft[noteKey] = ''; act(function () { return api('trust', { fingerprint: fp, note: note }); }, 'Key trusted.'); })));
}

function reviewPanel(s) {
  var r = S.review;
  if (r.loading) return h('section', { class: 'review' }, h('p', {}, 'Downloading the package to show it to you…'));
  var i = r.info, hereRole = s.role === 'device' ? 'computer' : 'coordinator';
  var blocked = i.signature === 'invalid' ? 'The signature does not verify: this package cannot be installed.' : !i.hasPart ? 'This package has no ' + hereRole + ' part, so it cannot be installed here.' : null;
  var diff = i.diff ? ['added', 'removed', 'changed'].filter(function (k) { return i.diff[k].length; }).map(function (k) { return k + ' ' + i.diff[k].join(', '); }).join('; ') || 'nothing' : null;
  return h('section', { class: 'review', role: 'dialog', 'aria-label': 'Review a package' },
    h('h2', {}, 'Review ' + i.id + ' ' + i.version), i.description ? h('p', {}, i.description) : null,
    h('p', {}, 'sha256 ', h('code', { class: 'hash' }, i.sha256)),
    h('div', { class: 'row' }, sigBadge(i), i.signature === 'valid' && !i.trusted ? btn('Trust this key', function () {
      act(function () { return api('trust', { fingerprint: i.signer, note: 'trusted from the plugin manager (' + i.id + ')' }); }, 'Key trusted.').then(function () { return openReview(i.sha256, true); });
    }) : null),
    i.signer ? h('p', { class: 'note' }, 'signer fingerprint ', h('code', {}, i.signer)) : null,
    i.installed ? h('p', { class: 'note' }, 'Installed now: ' + i.installed.version + (i.installed.sha256 === i.sha256 ? ' (this exact package)' : '') + (diff ? '. Changes: ' + diff + '.' : '')) : null,
    h('h3', {}, 'Files (read them before you decide)'),
    h('ul', { class: 'files' }, i.files.map(function (f) { return h('li', { class: 'row' }, h('code', {}, f.path), h('span', { class: 'note' }, f.size + ' B'), btn(r.file === f.path ? 'Viewing' : 'View', function () { viewFile(f.path); }, { disabled: r.file === f.path })); })),
    r.text != null ? h('pre', { class: 'source', 'aria-label': 'source of ' + r.file }, r.text) : null,
    h('p', { class: 'warn-box' }, 'Starting it runs this code INSIDE the ' + (s.role === 'device' ? 'device process' : 'coordinator') + ' with everything that process can reach: files, the network and secrets. It is not sandboxed.'),
    blocked ? h('p', { class: 'note bad' }, blocked) : null,
    !blocked && i.needsAck ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: r.ack, onchange: function (e) { r.ack = e.target.checked; render(); } }), i.signature === 'valid' ? 'It is signed by a key I have not trusted, and I want to install it anyway.' : 'It is not signed, and I want to install it anyway.') : null,
    !blocked ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: r.enable, onchange: function (e) { r.enable = e.target.checked; render(); } }), 'Start it right away.') : null,
    h('div', { class: 'row' },
      !blocked ? btn('Install exactly this package (' + i.sha256.slice(0, 12) + '…)', function () {
        var sha = i.sha256, ack = r.ack, enable = r.enable; S.review = null;
        act(function () { return api('install', { sha256: sha, ack: { untrusted: ack }, enable: enable }); }, function (x) { return (x.updated ? 'Updated ' : 'Installed ') + x.id + ' ' + x.version + (x.loaded ? ' and it is running.' : x.enabled ? ' (on, but it did not start' + (x.error ? ': ' + x.error : '') + ').' : '. It is not running yet.'); });
      }, { kind: 'primary', disabled: i.needsAck && !r.ack }) : null,
      btn('Close', function () { S.review = null; render(); })));
}

function render() {
  var s = S.status;
  if (S.quit) { app.replaceChildren(h('p', {}, 'The plugin manager is closed. You can close this tab.')); return; }
  app.replaceChildren(h('div', {},
    h('header', {}, h('h1', {}, s ? (s.role === 'device' ? 'Plugins on this computer' : 'Plugins on the coordinator') : 'Plugins'), btn('Quit', quit, { kind: 'quiet' })),
    h('p', { class: 'note' }, 'Only you can change this: it is a page on this computer, and the coordinator and the phone app cannot reach it.'),
    S.banner ? h('p', { class: 'banner' + (S.banner.bad ? ' bad' : ''), role: S.banner.bad ? 'alert' : 'status' }, S.banner.text) : null,
    s ? [S.review ? reviewPanel(s) : null, remoteCard(s), builtinCard(s), installedCard(s), availableCard(s), trustCard(s)] : null));
}
render(); refresh();
`;

const APP_CSS = `:root { color-scheme: light dark; --bg:#f6f6f8; --fg:#1b1b1f; --mut:#5f626b; --card:#fff; --line:#d9dbe1; --acc:#2a5bd7; --ok:#1a7f37; --warn:#8a5a00; --bad:#c62828; }
@media (prefers-color-scheme: dark) { :root { --bg:#17181b; --fg:#e7e8ec; --mut:#9a9da8; --card:#1f2024; --line:#34363d; --acc:#8aa9ff; --ok:#4cc26a; --warn:#e0b341; --bad:#ff7a70; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 840px; margin: 0 auto; padding: 16px 16px 64px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h1 { font-size: 22px; margin: 8px 0; } h2 { font-size: 16px; margin: 0 0 8px; } h3 { font-size: 14px; margin: 14px 0 6px; }
section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 14px 0; }
section.review { border-color: var(--acc); }
ul { list-style: none; margin: 0; padding: 0; }
li.plugin { padding: 10px 0; border-top: 1px solid var(--line); } li.plugin:first-child { border-top: 0; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 4px 0; }
.name { font-weight: 600; } .ver, .note, .desc { color: var(--mut); } .desc { margin: 2px 0; } .note { font-size: 13px; }
.bad { color: var(--bad); } .warn-box { border-left: 3px solid var(--warn); padding: 4px 10px; background: color-mix(in srgb, var(--warn) 10%, transparent); }
.badge { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--mut); }
.badge.ok { color: var(--ok); border-color: var(--ok); } .badge.warn { color: var(--warn); border-color: var(--warn); } .badge.bad { color: var(--bad); border-color: var(--bad); }
.banner { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--ok); color: var(--ok); } .banner.bad { border-color: var(--bad); color: var(--bad); }
button { font: inherit; padding: 4px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--fg); cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--acc); } button:disabled { opacity: .5; cursor: default; }
button.primary { background: var(--acc); border-color: var(--acc); color: #fff; } button.danger { border-color: var(--bad); color: var(--bad); } button.quiet { border-color: transparent; color: var(--mut); }
code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; } code.hash { user-select: all; }
pre.source { max-height: 340px; overflow: auto; padding: 10px; border: 1px solid var(--line); border-radius: 8px; font: 12.5px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
textarea, input[type=text] { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; padding: 6px 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); max-width: 100%; }
textarea { width: 100%; display: block; margin: 6px 0; } .editor { margin-top: 6px; } .check { display: flex; gap: 8px; align-items: center; margin: 6px 0; }
`;
