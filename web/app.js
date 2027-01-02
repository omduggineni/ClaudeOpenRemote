// Pinwheel PWA — talks to the bridge on the same origin (Tailscale-only). Drives Claude Code, OpenCode, Antigravity, ... ("harnesses").
const $app = document.getElementById('app');
// The plugin kernel (kernel.mjs), given to setup() by boot.mjs. Everything optional (slash bar, extension menu, extensions, the client's own
// slash commands) is a plugin of it; this file is the classic shell they hang on. `viewScope` lives as long as the current screen: slot
// components mounted into it are disposed when the screen is rebuilt.
let kernel = null, viewScope = null;
const setView = (h) => { viewScope?.dispose(); viewScope = kernel?.extend('view') ?? null; $app.innerHTML = h; };
const mountSlot = (name, el, props) => kernel?.inject('ui')?.mountSlot(name, el, props, viewScope);
const LS = localStorage;
const S = {
  token: LS.token || '', model: LS.model || 'sonnet', effort: LS.effort || 'medium', perm: LS.perm || 'acceptEdits', folder: LS.folder || '', harness: LS.harness || 'claude',
  info: null, sessions: [], online: false, query: '', searching: false,
  dev: LS.dev || '', devices: [], // the computer (device) whose sessions the home screen shows; '' = whatever the coordinator's default is
  chat: null, // {sessionId, cwd, msgs:[], running, reqId, error, pending:[]}
  voice: { on: false, listening: false },
};
const MODELS = { sonnet: 'Sonnet 5.5', opus: 'Opus 5.5', haiku: 'Haiku 5.5' };
const EFFORTS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const PERMS = { acceptEdits: 'Accept edits', auto: 'Auto', plan: 'Plan mode', default: 'Ask for everything', bypassPermissions: 'Bypass all (dangerous)' };
// ---- harnesses: the device lists them in info.harnesses (absent = Claude Code only). A session's harness is in its id: bare UUID = Claude
// Code, otherwise `<harness>:<id>`. Each harness has its own model choice (Claude Code keeps the old `model` key).
const CLAUDE_H = { id: 'claude', name: 'Claude Code', color: '#D97757', models: Object.entries(MODELS).map(([id, name]) => ({ id, name })), features: { btw: true, effort: true, questions: true } };
const harnesses = () => (S.info?.harnesses?.length ? S.info.harnesses : [CLAUDE_H]);
const multiH = () => harnesses().length > 1;
const hOf = (id) => harnesses().find((h) => h.id === id) || (id === 'claude' ? CLAUDE_H : { id, name: id, color: '#8a8a8e', models: [], features: {} });
const sidHarness = (sid) => (typeof sid === 'string' && /^[a-z][a-z0-9-]*:/.test(sid) ? sid.slice(0, sid.indexOf(':')) : 'claude');
const newHarness = () => (harnesses().some((h) => h.id === S.harness) ? S.harness : harnesses()[0].id);
const chatHarness = (c) => (c?.sessionId ? sidHarness(c.sessionId) : c?.harness || newHarness());
const curH = () => hOf(S.chat ? chatHarness(S.chat) : newHarness());
const modelKey = (h) => (h === 'claude' ? 'model' : 'model:' + h);
const modelOf = (h) => (h === 'claude' ? S.model : LS[modelKey(h)] || ''); // '' = the harness's own default
const modelsOf = (h) => (h === 'claude' ? MODELS : Object.fromEntries(hOf(h).models.map((m) => [m.id, m.name])));
const hDot = (h, cls = 'hdot') => `<span class="${cls}" style="background:${esc(h.color)}" title="${esc(h.name)}"></span>`;
const save = (k, v) => { S[k] = v; LS[k] = v; if (k === 'folder' && S.dev) LS['folder:' + S.dev] = v; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const base = (p) => (p || '').split('/').filter(Boolean).pop() || '/';
// The home screen lists the sessions of ALL the account's computers (S.all, from /api/allsessions), narrowed by the two pills at the bottom
// (S.filters: computer, folder; '' = all) and the search box. The same pills choose where a NEW chat starts (S.dev, S.folder: the last concrete choice). S.noAll: a server without the unified list (older coordinator): the per-computer list is used.
Object.assign(S, { filters: { dev: '', cwd: '' }, all: null, noAll: false, hits: null, indexing: null, noSearch: false });
const opts = (o, cur) => Object.entries(o).map(([k, v]) => `<option value="${esc(k)}" ${k === cur ? 'selected' : ''}>${esc(v)}</option>`).join('');

// ---------- API
// Everything except the static files and attachment downloads goes over ONE WebSocket (rpc.mjs). It is wss:// whenever the page itself
// is https (the normal case, via `tailscale serve`); a page opened over plain http:// (e.g. the Tailscale IP) can only use ws://.
const rpcMod = import('/rpc.mjs');
let RPC = null, rpcToken = null;
async function rpc() {
  const m = await rpcMod;
  if (!RPC || rpcToken !== S.token) {
    RPC?.close(); rpcToken = S.token; const secure = location.protocol === 'https:';
    RPC = m.connect({ url: `${secure ? 'wss' : 'ws'}://${location.host}/ws`, token: S.token, insecure: !secure,
      onAuthFail: () => { S.token = ''; delete LS.token; render(); } });
  }
  return RPC;
}
// Several computers can be connected to the coordinator; a request names the one it is for (`device` in its params). Anything a chat does
// must name the chat's own device (c.dev), NOT the one currently selected on the home screen: a run keeps streaming (and re-attaching)
// in the background after you have switched computers. `dev` defaults to the home screen's device.
async function api(path, body, dev = S.dev) { // same call shape as the old fetch-based helper; returns the reply body
  const m = await rpcMod, u = new URL(path, location.href), r = m.route(body ? 'POST' : 'GET', u.pathname, u.searchParams);
  if (!r || r.kind !== 'call') throw new Error('unknown endpoint ' + path);
  const params = r.post ? body : r.params;
  const res = await (await rpc()).remote.call(r.op, dev ? { ...params, device: dev } : params);
  if (res.status === 503 || /^unknown device/.test(res.body?.error || '')) throw new Error(res.body?.error || 'unavailable'); // e.g. "device offline: beta" (not a body to parse as data)
  return res.body;
}
// The device list. The saved choice survives while that device still exists; otherwise the coordinator's default (or the first one).
async function refreshDevices() {
  try {
    const r = await api('/api/devices', undefined, ''); S.devices = r.devices || []; // (a coordinator without device support answers 404: no list, nothing to name)
    if (S.devices.length && !S.devices.some((d) => d.id === S.dev)) { const d = S.devices.find((x) => x.id === r.default) || S.devices.find((x) => x.connected) || S.devices[0]; selectDevice(d.id); }
  } catch {} // (link down: keep what we have)
}
const devName = (id) => { const d = S.devices.find((x) => x.id === id); return d ? d.name : ''; };
// Switch the computer shown on the home screen (its folders, sessions and remembered folder are its own).
function selectDevice(id) {
  if (id === S.dev && S.info) return;
  S.dev = id; if (id) LS.dev = id; else delete LS.dev;
  S.info = null; S.sessions = []; S.online = false; S.cmdsFor = null; S.cmds = null; kernel?.inject('deviceCommands')?.set([]);
  S.folder = (id && LS['folder:' + id]) || (!id && LS.folder) || '';
}
async function loadAll() {
  try { const r = await api('/api/allsessions', undefined, ''); if (Array.isArray(r?.sessions)) { S.all = r.sessions; S.indexing = r.indexing || null; S.noAll = false; } else S.noAll = true; } catch {} // (link down: keep what we have)
}
async function refresh() {
  await refreshDevices();
  const all = loadAll(), dev = S.dev;
  try { const [i, s] = await Promise.all([api('/api/info'), api('/api/sessions')]); if (dev !== S.dev) return; S.info = i; S.sessions = s; kernel?.notify('app/info'); { const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); } /* (harnesses are known now) */ S.online = !S.devices.length || devOn(dev); // (the user may have switched computers meanwhile; a coordinator that caches history answers for an offline computer too: shown as offline)
    if (!S.folder || !i.folders.includes(S.folder)) save('folder', i.folders[0] || ''); }
  catch { if (dev === S.dev) S.online = false; }
  await all;
  if (!S.chat && S.token) renderHome();
}

// ---------- code blocks: fenced ``` / ~~~ (any length >= 3, may be indented e.g. inside list items); an unclosed fence (mid-stream) runs to the end
const HL_KW = new Set(('if else elif for while do return function func fn def class struct enum interface impl trait type let const var val mut import from export default as async await yield try catch except finally raise throw new delete in of is not and or with match case switch break continue pass lambda public private protected static final void int float double bool boolean char string str self this super null nil None true false True False undefined package use mod pub where extends implements then fi done esac local echo select insert update into values create table where join on group by order limit go defer chan map range guard extension protocol init deinit override typeof instanceof require module namespace using template typename sizeof unsafe dyn loop crate println').split(' '));
const HL_LANG = { py: 'h', python: 'h', sh: 'h', bash: 'h', zsh: 'h', shell: 'h', console: 'h', rb: 'h', ruby: 'h', yaml: 'h', yml: 'h', toml: 'h', r: 'h', perl: 'h', dockerfile: 'h', makefile: 'h', ini: 'h', conf: 'h', sql: 'd', lua: 'd', hs: 'd', haskell: 'd', json: 'n', jsonc: 's', html: 'x', xml: 'x', svg: 'x', css: 'c' };
function hl(code, lang) {
  lang = lang.toLowerCase();
  if (!lang || /^(text|txt|plain|plaintext|output|log|diff|patch|md|markdown)$/.test(lang)) {
    if (/^(diff|patch)$/.test(lang)) return code.split('\n').map((l) => /^\+(?!\+\+)/.test(l) ? `<span class="hl-add">${esc(l)}</span>` : /^-(?!--)/.test(l) ? `<span class="hl-del">${esc(l)}</span>` : /^@@/.test(l) ? `<span class="hl-c">${esc(l)}</span>` : esc(l)).join('\n');
    return esc(code);
  }
  const kind = HL_LANG[lang] || 's'; // s = C-like (// and /* */), h = #, d = --, n = no comments, x = <!-- -->, c = /* */ only
  const cm = { s: String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`, h: String.raw`#[^\n]*`, d: String.raw`--[^\n]*`, n: '(?!)', x: String.raw`<!--[\s\S]*?(?:-->|$)`, c: String.raw`\/\*[\s\S]*?(?:\*\/|$)` }[kind];
  const sq = /^(rs|rust)$/.test(lang) ? String.raw`'(?:\\.|[^'\\\n])'` : String.raw`'(?:[^'\\\n]|\\.)*'`; // Rust: char literals only, so lifetimes ('a) don't pair up
  const re = new RegExp(`(${cm})|("(?:[^"\\\\\\n]|\\\\.)*"|${sq}|\`(?:[^\`\\\\]|\\\\.)*\`?)|(\\b(?:0x[\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)|([A-Za-z_$][\\w$]*)`, 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index)); last = re.lastIndex;
    const [tok, c, s, n, w] = m;
    if (kind === 'x' && !c) { out += esc(tok); continue; } // markup: only comments + plain text
    out += c ? `<span class="hl-c">${esc(tok)}</span>` : s ? `<span class="hl-s">${esc(tok)}</span>` : n ? `<span class="hl-n">${tok}</span>`
      : w && HL_KW.has(w) && kind !== 'c' ? `<span class="hl-k">${tok}</span>` : esc(tok);
  }
  return out + esc(code.slice(last));
}
const codeHTML = (code, lang) => `<div class="cb"><div class="cbh"><span>${esc(lang || 'code')}</span><button class="cpy" type="button">Copy</button></div><pre><code>${hl(code, lang)}</code></pre></div>`;

// ---------- tiny markdown (escaped first)
function md(t) {
  const blocks = [], hold = (h) => (blocks.push(h), `\u0000${blocks.length - 1}\u0000`);
  const src = String(t ?? '').split('\n'), kept = [];
  for (let k = 0; k < src.length; k++) {
    const f = src[k].match(/^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/);
    if (!f) { kept.push(src[k]); continue; }
    const [, ind, fence, lang] = f, body = [];
    const close = new RegExp(`^\\s*${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
    for (k++; k < src.length && !close.test(src[k]); k++) body.push(ind ? src[k].replace(new RegExp(`^ {0,${ind.length}}`), '') : src[k]);
    kept.push(ind + hold(codeHTML(body.join('\n'), lang.replace(/^\{?\.?|\}$/g, '')))); // fence content is never parsed as markdown/attachments
  }
  t = kept.join('\n').replace(/^[ \t]*\[\[attachment:([^\]|\n]+?)(?:\|([^\]\n]*))?\]\][ \t]*$/gm, (_, p, cap) => hold(attHTML(p.trim(), (cap || '').trim())));
  t = esc(t);
  const inline = (x) => x.replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, b, c) => hold(`<code>${c.trim() || c}</code>`)).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  let out = '', para = [], list = null;
  const flushP = () => { if (para.length) out += `<p>${para.join('<br>')}</p>`; para = []; };
  const flushL = () => { if (list) out += `<${list.tag}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.tag}>`; list = null; };
  const lines = t.split('\n');
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
  const isSep = (l) => l != null && l.includes('-') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes('|');
  for (let k = 0; k < lines.length; k++) {
    const ln = lines[k];
    let m;
    if ((m = ln.match(/^(\s*)(\u0000\d+\u0000)\s*$/))) { // block (code / attachment) on its own line
      flushP();
      if (list && m[1].length >= 2) list.items[list.items.length - 1] += m[2]; else { flushL(); out += m[2]; }
      continue;
    }
    if (ln.includes('|') && isSep(lines[k + 1]) && cells(ln).length === cells(lines[k + 1]).length) { // GFM table
      flushP(); flushL();
      const al = cells(lines[k + 1]).map((c) => (c.startsWith(':') ? (c.endsWith(':') ? 'center' : 'left') : c.endsWith(':') ? 'right' : ''));
      const td = (tag, c, i) => `<${tag}${al[i] ? ` style="text-align:${al[i]}"` : ''}>${inline(c || '')}</${tag}>`;
      let h = `<div class="tbl"><table><thead><tr>${cells(ln).map((c, i) => td('th', c, i)).join('')}</tr></thead><tbody>`;
      for (k += 2; k < lines.length && lines[k].includes('|') && lines[k].trim(); k++) { const r = cells(lines[k]); h += `<tr>${al.map((_, i) => td('td', r[i], i)).join('')}</tr>`; }
      k--; out += h + '</tbody></table></div>'; continue;
    }
    if ((m = ln.match(/^\s*[-*•]\s+(.*)/))) { flushP(); if (list?.tag !== 'ul') { flushL(); list = { tag: 'ul', items: [] }; } list.items.push(inline(m[1])); }
    else if ((m = ln.match(/^\s*\d+[.)]\s+(.*)/))) { flushP(); if (list?.tag !== 'ol') { flushL(); list = { tag: 'ol', items: [] }; } list.items.push(inline(m[1])); }
    else if ((m = ln.match(/^#{1,4}\s+(.*)/))) { flushP(); flushL(); out += `<p><b>${inline(m[1])}</b></p>`; }
    else if (!ln.trim()) { flushP(); if (list && /^\s{2,}\S/.test(lines[k + 1] || '')) continue; flushL(); }
    else if (list && /^\s{2,}\S/.test(ln)) list.items[list.items.length - 1] += '<br>' + inline(ln.trim());
    else { flushL(); para.push(inline(ln)); }
  }
  flushP(); flushL();
  for (let i = 0; i < 3 && out.includes('\u0000'); i++) out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
  return out;
}
async function copyText(s) {
  try { await navigator.clipboard.writeText(s); return true; } catch {}
  const ta = Object.assign(document.createElement('textarea'), { value: s }); ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;opacity:0';
  document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, s.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch {} ta.remove(); return ok;
}

// ---------- attachments ([[attachment:/path|caption]] in assistant text)
const ATT = new Map(); // "device\0cwd\0path" -> info | 'loading'  (info = {name,size,kind,url} or {missing:true}); the same path is a different file on another computer
const attKey = (dev, cwd, p) => (dev || '') + '\0' + cwd + '\0' + p;
const ATT_ICON = { video: '🎬', audio: '🎵', pdf: '📄', text: '📝', file: '📎', image: '🖼' };
const fmtSize = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
function attHTML(p, cap) {
  const cwd = S.chat?.cwd || '', key = attKey(S.chat?.dev, cwd, p), i = ATT.get(key), label = esc(cap || (i && i.name) || base(p));
  const data = `data-p="${esc(p)}"`;
  if (!i || i === 'loading') return `<div class="att" ${data}><span class="ai">⏳</span><span class="an">${label}</span></div>`;
  if (i.missing) return `<div class="att missing" ${data}><span class="ai">⚠️</span><span class="an">${label}<small>File not found: ${esc(p)}</small></span></div>`;
  const dl = `<a class="adl" href="${esc(i.url)}&download=1" download="${esc(i.name)}" aria-label="Download">⬇</a>`;
  const open = `data-open="${esc(key)}"`;
  if (i.kind === 'image') return `<div class="att img" ${data}><img src="${esc(i.url)}" alt="${label}" loading="lazy" ${open}><div class="arow"><span class="an">${label}<small>${fmtSize(i.size)}</small></span>${dl}</div></div>`;
  return `<div class="att" ${data}><button class="abtn" ${open}><span class="ai">${ATT_ICON[i.kind] || '📎'}</span><span class="an">${label}<small>${esc(i.name)} · ${fmtSize(i.size)}</small></span></button>${dl}</div>`;
}
// Resolve any attachment markers not yet known, then re-render once.
function resolveAttachments(msgs, cwd, dev) {
  const need = new Set();
  for (const m of msgs) if (m.r === 'a' && m.t) for (const x of m.t.matchAll(/^[ \t]*\[\[attachment:([^\]|\n]+?)(?:\|[^\]\n]*)?\]\][ \t]*$/gm)) { const p = x[1].trim(); if (!ATT.has(attKey(dev, cwd, p))) need.add(p); }
  if (!need.size) return;
  for (const p of need) ATT.set(attKey(dev, cwd, p), 'loading');
  api('/api/attachments', { paths: [...need], cwd }, dev).then((items) => { for (const it of items) ATT.set(attKey(dev, cwd, it.path), it); })
    .catch(() => { for (const p of need) ATT.delete(attKey(dev, cwd, p)); }).then(() => { if (S.chat && S.chat.cwd === cwd && S.chat.dev === dev) renderChat(true); });
}
function openViewer(key) {
  const i = ATT.get(key); if (!i || i === 'loading' || i.missing) return;
  const body = i.kind === 'image' ? `<img src="${esc(i.url)}" alt="">` : i.kind === 'video' ? `<video src="${esc(i.url)}" controls autoplay playsinline></video>`
    : i.kind === 'audio' ? `<audio src="${esc(i.url)}" controls autoplay></audio>` : `<iframe src="${esc(i.url)}" title="${esc(i.name)}"></iframe>`;
  const v = document.createElement('div'); v.className = 'viewer';
  v.innerHTML = `<div class="vbar"><b>${esc(i.name)}</b><a href="${esc(i.url)}&download=1" download="${esc(i.name)}">Download</a><button aria-label="Close">✕</button></div><div class="vbody">${body}</div>`;
  const close = () => { v.querySelector('video,audio')?.pause(); v.remove(); };
  v.querySelector('button').onclick = close; v.querySelector('.vbody').onclick = (e) => { if (e.target.classList.contains('vbody')) close(); };
  document.body.appendChild(v);
}

// ---------- views
function render() {
  if (!S.token) return renderSetup();
  S.chat ? buildChat() : buildHome();
}

async function renderSetup() {
  setView(`<div class="setup"><h1>Pinwheel</h1></div>`);
  let cfg = null; try { cfg = await (await fetch('/auth/config')).json(); } catch {}
  if (S.token) return; // signed in while we were asking
  if (cfg?.mode === 'oidc') { // this coordinator signs people in with tsidp (a Tailscale account); there is no token to type
    setView(`<div class="setup"><h1>Pinwheel</h1>
      <p>Sign in with your Tailscale account to reach your computers.</p>
      <a class="go" id="go" href="/auth/login">Sign in with Tailscale</a><p id="err"></p></div>`);
    return;
  }
  setView(`<div class="setup"><h1>Pinwheel</h1>
    <p>Connected to <b>${esc(location.host)}</b>. Enter the bridge token printed by <code>run-bridge.sh</code> on your Mac.</p>
    <input id="tok" type="password" placeholder="Bridge token" autocapitalize="off" autocorrect="off">
    <button class="go" id="go">Connect</button><p id="err"></p></div>`);
  document.getElementById('go').onclick = async () => {
    S.token = document.getElementById('tok').value.trim(); LS.token = S.token;
    try { await api('/api/info'); await refresh(); render(); } catch { document.getElementById('err').textContent = 'Could not connect — check the token.'; }
  };
}

const devOn = (id) => !!S.devices.find((d) => d.id === id)?.connected;
const deviceOptions = () => `<option value="" ${S.filters.dev ? '' : 'selected'}>All computers</option>` + S.devices.map((d) => `<option value="${esc(d.id)}" ${d.id === S.filters.dev ? 'selected' : ''}>${esc(d.name)}${d.connected ? '' : ' (offline)'}</option>`).join('');
const folderOptions = () => `<option value="" ${S.filters.cwd ? '' : 'selected'}>All folders</option>` + (S.info?.folders || []).map((f) => `<option value="${esc(f)}" ${f === S.filters.cwd ? 'selected' : ''}>${esc(base(f))}</option>`).join('');
function composerHTML(id, placeholder, showPills) {
  const folders = S.info?.folders || [];
  return `<div class="composer">
    <div class="vstatus" id="vstatus">${voiceStatus()}</div>
    <div class="slashbar" id="slashbar" hidden></div>
    ${showPills ? `<div class="pills">
      ${S.devices.length > 1 ? `<label class="pill"><i class="devdot ${devOn(S.dev) ? 'on' : ''}"></i><select id="device" aria-label="Computer">${deviceOptions()}</select></label>` : ''}
      <label class="pill">📁 <select id="folder">${folderOptions()}</select></label></div>` : ''}
    <div class="box"><div class="thumbs" id="thumbs"></div><textarea id="${id}" rows="1" placeholder="${placeholder}"></textarea>
      <div class="row">
        <button class="btn" id="attach" title="Attach image">${ICON.clip}</button><input type="file" id="file" accept="image/*" multiple hidden>
        <button class="mdl" id="opts" title="Model, effort & permissions">${optsLabel()}</button>
        <span class="sp"></span>
        <button class="btn ${S.voice.listening && !S.voice.on ? 'rec' : ''}" id="mic" title="Dictate">${ICON.mic}</button>
        <button class="btn voice ${S.voice.on ? 'on' : ''}" id="voice" title="Voice mode">${ICON.wave}</button>
        <button class="btn send" id="send" title="Send">${ICON.up}</button>
      </div></div></div>`;
}
const ICON = {
  clip: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12l-8.5 8.5a5 5 0 0 1-7-7L14 5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 8"/></svg>',
  mic: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  wave: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/></svg>',
  up: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  chev: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
};
const optsLabel = () => {
  const h = curH(), m = modelsOf(h.id)[modelOf(h.id)] || (h.id === 'claude' ? MODELS.sonnet : 'Default model');
  return `${multiH() ? hDot(h) : ''}<span>${esc(m)}</span>${h.features?.effort ? `<em>${esc(EFFORTS[S.effort])}</em>` : ''}${ICON.chev}`;
};
const voiceStatus = () => (S.voice.on ? (S.voice.listening ? '🎙 Listening…' : S.chat?.running ? '💭 Thinking…' : '🔊 Voice mode on') : '');

// bottom sheet for model / effort / permissions
function openOptions() {
  const sec = (title, key, map) => `<div class="sec"><h4>${title}</h4>${Object.entries(map).map(([k, v]) => `<button class="opt ${S[key] === k ? 'sel' : ''}" data-k="${key}" data-v="${esc(k)}"><span>${esc(v)}</span><i>✓</i></button>`).join('')}</div>`;
  const el = document.createElement('div'); el.className = 'sheetbg';
  const h = curH(), canPick = multiH() && !S.chat?.sessionId; // a session stays with the harness it was started in
  const hsec = canPick ? `<div class="sec"><h4>Agent</h4>${harnesses().map((x) => `<button class="opt ${x.id === h.id ? 'sel' : ''}" data-k="harness" data-v="${esc(x.id)}"><span>${hDot(x)}${esc(x.name)}</span><i>✓</i></button>`).join('')}</div>` : '';
  const models = h.id === 'claude' ? MODELS : { '': 'Default', ...modelsOf(h.id) };
  const msec = `<div class="sec"><h4>Model${multiH() ? ` (${esc(h.name)})` : ''}</h4>${Object.entries(models).map(([k, v]) => `<button class="opt ${modelOf(h.id) === k ? 'sel' : ''}" data-k="${esc(modelKey(h.id))}" data-v="${esc(k)}"><span>${esc(v)}</span><i>✓</i></button>`).join('')}</div>`;
  el.innerHTML = `<div class="sheet"><div class="grab"></div>${hsec}${msec}${h.features?.effort ? sec('Effort', 'effort', EFFORTS) : ''}${sec('Permissions', 'perm', PERMS)}</div>`;
  el.onclick = (e) => {
    const b = e.target.closest('.opt');
    if (b && b.dataset.k === 'harness') { save('harness', b.dataset.v); if (S.chat && !S.chat.sessionId) S.chat.harness = b.dataset.v; S.cmdsFor = null; el.remove(); openOptions(); const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); }
    else if (b) { save(b.dataset.k, b.dataset.v); b.parentElement.querySelectorAll('.opt').forEach((x) => x.classList.toggle('sel', x === b)); const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); }
    else if (e.target === el) el.remove();
  };
  document.body.appendChild(el);
}

// ---------- image attachments
// Downscaled to <=1600px JPEG in the browser so phone photos stay small over Tailscale; sent base64 with the next prompt.
S.images ||= [];
async function shrink(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(bmp, 0, 0, cv.width, cv.height);
  const url = cv.toDataURL('image/jpeg', 0.85);
  return { mediaType: 'image/jpeg', data: url.split(',')[1], url };
}
function renderThumbs() {
  const el = document.getElementById('thumbs'); if (!el) return;
  el.hidden = !S.images.length;
  el.innerHTML = S.images.map((im, i) => `<div class="th"><img src="${im.url}" alt=""><button data-i="${i}" aria-label="Remove">✕</button></div>`).join('');
  el.querySelectorAll('button').forEach((b) => (b.onclick = () => { S.images.splice(+b.dataset.i, 1); renderThumbs(); }));
}

function wireComposer(id, onSend) {
  const ta = document.getElementById(id);
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; };
  ta.oninput = grow; // (the slash bar plugin listens to the same input events)
  const go = () => { const t = ta.value.trim(); if (t || S.images.length) { ta.value = ''; grow(); ta.dispatchEvent(new Event('input')); routeSend(t, onSend); } };
  const file = document.getElementById('file');
  document.getElementById('attach').onclick = () => file.click();
  file.onchange = async () => {
    for (const f of [...file.files].slice(0, 10 - S.images.length)) { try { S.images.push(await shrink(f)); } catch { alert('Could not read ' + f.name); } }
    file.value = ''; renderThumbs();
  };
  renderThumbs();
  mountSlot('composer-slash', document.getElementById('slashbar'), { ta, grow, load: loadCommands });
  // while a run is going the button is Stop, unless a /btw side question is typed
  document.getElementById('send').onclick = () => (id === 'reply' && S.chat?.running && !clientCmd(ta.value.trim())?.def.midRun ? stopChat() : go());
  document.getElementById('opts').onclick = openOptions;
  // the pills are filters of the list AND the target of a new chat: a concrete choice sets both, "All" only widens the list (a new chat then goes where it last did)
  const f = document.getElementById('folder'); if (f) f.onchange = (e) => { S.filters.cwd = e.target.value; if (e.target.value) save('folder', e.target.value); refilter(); };
  const dv = document.getElementById('device'); if (dv) dv.onchange = (e) => { S.filters.dev = e.target.value; S.filters.cwd = ''; if (e.target.value) { selectDevice(e.target.value); buildHome(); refresh(); } else { buildHome(); refilter(); } };
  document.getElementById('mic').onclick = () => dictate(ta, grow);
  document.getElementById('voice').onclick = () => toggleVoice(onSend);
  S.voice.fill = (t) => { ta.value = t; grow(); };
  S.voice.send = go;
}

// ---------- slash commands
// Handled in the client: /btw (side question, works mid-run), /model, /effort, /clear (the bridge starts a fresh CLI process per
// message, so process-local state would not stick). Everything else (/compact, /context, skills, …) goes to the CLI as a normal prompt.
const clientCmd = (t) => { const m = t.match(/^\/(\w[\w:-]*)\s*([\s\S]*)$/); const name = m?.[1].toLowerCase(); return m && kernel?.registry('commands').has(name) ? { name, arg: m[2].trim(), def: kernel.registry('commands').get(name) } : null; };
function routeSend(t, onSend) {
  const hit = clientCmd(t);
  const pm = !hit && t.match(/^\/(\w[\w:-]*)\s*([\s\S]*)$/);
  if (pm && S.pluginCmds?.has(pm[1].toLowerCase()) && !S.images.length) { // a command a plugin on the computer runs itself (op `command`)
    const c = S.chat, note = (x) => { if (c) { c.msgs.push({ r: 's', t: x }); renderChat(true); } else alert(x); };
    return extCall('command', { name: pm[1].toLowerCase(), params: { arg: pm[2].trim(), sessionId: c?.sessionId || null, cwd: c?.cwd || S.folder } }, c ? c.dev : S.dev)
      .then((r) => note(r.body?.text ?? r.body?.error ?? `/${pm[1]}: done`), (e) => note(e.message));
  }
  if (!hit) return onSend(t);
  if (S.images.length) return alert('Images can only be attached to a regular message, not a /' + hit.name + ' command.');
  const c = S.chat, note = (x) => { if (c) { c.msgs.push({ r: 's', t: x }); renderChat(true); } else alert(x); };
  hit.def.run(hit.arg, { chat: c, note });
}
async function btw(c, question) {
  const b = { r: 'b', q: question, a: null, loading: true }; c.msgs.push(b); renderChat();
  try {
    const r = await api('/api/btw', { question, sessionId: c.sessionId, cwd: c.cwd, model: S.model }, c.dev);
    b.a = r.answer; b.err = r.isError;
  } catch (e) { b.a = e.message; b.err = true; }
  b.loading = false; if (S.chat === c) renderChat(true);
}
async function loadCommands() {
  const dev = S.chat ? S.chat.dev : S.dev, key = (dev || '') + '\0' + (S.chat?.cwd || S.folder) + '\0' + curH().id; if (S.cmdsFor === key) return false; S.cmdsFor = key;
  try { S.cmds = await api('/api/commands?cwd=' + encodeURIComponent(S.chat?.cwd || S.folder || '') + (curH().id !== 'claude' ? '&harness=' + encodeURIComponent(curH().id) : '') + '&detail=1', undefined, dev); if (!Array.isArray(S.cmds)) { S.pluginCmds = new Set(S.cmds?.plugin || []); S.cmds = S.cmds?.names || []; } else S.pluginCmds = new Set(); /* (an older computer answers a plain list) */ kernel?.inject('deviceCommands')?.set(S.cmds || []); return true; } catch { S.cmdsFor = null; return false; }
}
const unified = () => !S.noAll && Array.isArray(S.all);
const sessLabel = () => {
  if (unified()) return `Sessions${S.devices.length > 1 ? ` (${S.devices.length} computers)` : S.info?.name ? ` (${esc(S.info.name)})` : ''}${S.online ? '' : ` · ${esc(devName(S.dev) || 'computer')} offline`}`;
  const n = (S.devices.length > 1 && devName(S.dev)) || S.info?.name; return `Sessions${n ? ` (${esc(n)})` : ''}${S.online ? '' : ' · offline'}`;
};
const inFolder = (cwd, f) => !f || cwd === f || (cwd || '').startsWith(f + '/');
const rowMatches = (s) => (!S.filters.dev || s.device === S.filters.dev) && inFolder(s.cwd, S.filters.cwd) && (!S.query || s.title.toLowerCase().includes(S.query.toLowerCase()));
function rowHTML(s) {
  const tag = S.devices.length > 1 && (s.deviceName || devName(s.device)) ? `<span class="devtag-i">${esc(s.deviceName || devName(s.device))}</span> · ` : '';
  const hd = multiH() || sidHarness(s.id) !== 'claude' ? hDot(hOf(sidHarness(s.id))) : '';
  return `<button class="sess ${s.running ? 'live' : ''} ${s.offline ? 'off' : ''}" data-id="${esc(s.id)}" data-cwd="${esc(s.cwd || '')}" data-dev="${esc(s.device || '')}"><b>${s.running ? `<i class="live-dot ${s.waiting ? 'wait' : ''}"></i>` : ''}${hd}${esc(s.title)}</b><small>${s.running ? `<span class="live-tag ${s.waiting ? 'wait' : ''}">${s.waiting ? 'Needs approval' : 'Running'}</span> · ` : ''}${tag}${esc(base(s.cwd))} · ${new Date(s.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></button>`;
}
function sessionsHTML() {
  const rows = unified() ? S.all.filter(rowMatches) : S.sessions.filter((s) => !S.query || s.title.toLowerCase().includes(S.query.toLowerCase())).map((s) => ({ ...s, device: S.dev }));
  return rows.map(rowHTML).join('') || `<div class="label">${S.all?.length && unified() ? 'No sessions match' : 'No sessions yet'}</div>`;
}
const mark = (t) => esc(t).replace(/‹/g, '<mark>').replace(/›/g, '</mark>');
function hitsHTML() {
  if (!S.hits || (S.query || '').trim().length < 2) return '';
  const note = S.indexing && S.indexing.total && S.indexing.done < S.indexing.total ? `<div class="note">Indexing history… ${S.indexing.done}/${S.indexing.total} chats searchable</div>` : '';
  const rows = S.hits.map((h) => `<button class="sess hit ${h.offline ? 'off' : ''}" data-id="${esc(h.id)}" data-cwd="${esc(h.cwd || '')}" data-dev="${esc(h.device)}"><b>${esc(h.title)}</b>`
    + h.hits.map((x) => `<small class="snip">${x.role === 'user' ? 'You' : x.role === 'tool' ? 'Tool' : esc(hOf(sidHarness(h.id)).name)}: ${mark(x.snippet)}</small>`).join('')
    + `<small>${S.devices.length > 1 ? `<span class="devtag-i">${esc(h.deviceName)}</span> · ` : ''}${esc(base(h.cwd))} · ${new Date(h.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></button>`).join('');
  return `<div class="label">Matches in chats</div>${note}${rows || '<div class="note">Nothing found in any chat</div>'}`;
}
function wireSessions() { document.querySelectorAll('.sess').forEach((b) => (b.onclick = () => openChat(b.dataset.id, b.dataset.cwd || S.folder, undefined, b.dataset.dev || undefined))); }
let searchTimer = null, searchSeq = 0;
function onSearchInput(v) {
  S.query = v; document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions();
  clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300);
}
async function runSearch() {
  const q = (S.query || '').trim(), seq = ++searchSeq;
  if (q.length < 2 || S.noSearch) { S.hits = null; return renderHits(); }
  try {
    const r = await api(`/api/search?q=${encodeURIComponent(q)}${S.filters.dev ? `&only=${encodeURIComponent(S.filters.dev)}` : ''}${S.filters.cwd ? `&cwd=${encodeURIComponent(S.filters.cwd)}` : ''}`, undefined, '');
    if (seq !== searchSeq) return;
    if (!Array.isArray(r?.results)) { S.noSearch = true; S.hits = null; } else { S.hits = r.results; S.indexing = r.indexing || S.indexing; }
  } catch { return; }
  renderHits();
}
function renderHits() { const el = document.getElementById('hits'); if (el) { el.innerHTML = hitsHTML(); wireSessions(); } }
// the two pills at the bottom filter the list too
function refilter() { document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions(); if (S.query) runSearch(); }

// Only the parts that changed are updated, so the composer (text, focus, keyboard) is never torn down by background refreshes.
function renderHome() { return document.getElementById('sessions') && !S.chat ? updateHome() : buildHome(); }
function updateHome() {
  document.getElementById('sesslabel').innerHTML = sessLabel();
  document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions();
  document.querySelectorAll('.pills .dot').forEach((d) => d.classList.toggle('on', S.online));
  // the composer is built before /api/info arrives; fill in the folder list once it has
  const fs = document.getElementById('folder'), opts = folderOptions(); if (fs && fs.innerHTML !== opts) fs.innerHTML = opts;
  const dv = document.getElementById('device'), dopts = deviceOptions();
  if (!!dv !== S.devices.length > 1) return buildHome(); // the second computer just connected / the only other one was removed
  if (dv) { if (dv.innerHTML !== dopts) dv.innerHTML = dopts; dv.previousElementSibling?.classList.toggle('on', devOn(S.dev)); }
}
function buildHome() {
  const draft = document.getElementById('prompt')?.value || '';
  setView(`<div class="screen">
    <div class="header"><button class="circle" id="refresh" title="Refresh"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg></button>
      <div class="pillbar">${S.searching ? '' : '<span class="chat-actions" id="home-actions"></span>'}${S.searching ? `<input id="q" placeholder="Search sessions and chats" value="${esc(S.query)}">` : `<button class="ic" id="srch" aria-label="Search"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg></button>`}<button class="dots" id="menu" aria-label="${S.searching ? 'Close search' : 'Sign out'}">${S.searching ? '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' : '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>'}</button></div></div>
    <div class="scroll"><h1>Code</h1>
      <div class="label" id="sesslabel">${sessLabel()}</div>
      <div id="sessions">${sessionsHTML()}</div>
      <div id="hits">${hitsHTML()}</div>
    </div>${composerHTML('prompt', `Start a coding session${S.devices.length > 1 && !S.filters.dev && devName(S.dev) ? ` on ${esc(devName(S.dev))}` : ''}`, true)}</div>`);
  document.getElementById('refresh').onclick = refresh;
  const srch = document.getElementById('srch'); if (srch) srch.onclick = () => { S.searching = true; buildHome(); document.getElementById('q').focus(); };
  const q = document.getElementById('q'); if (q) q.oninput = (e) => onSearchInput(e.target.value);
  mountSlot('home-actions', document.getElementById('home-actions'), {});
  document.getElementById('menu').onclick = () => { if (S.searching) { S.searching = false; S.query = ''; S.hits = null; buildHome(); } else if (confirm('Sign out and forget token?')) { fetch('/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${S.token}` } }).catch(() => {}); delete LS.token; S.token = ''; render(); } };
  wireSessions();
  wireComposer('prompt', (t) => openChat(null, S.folder, t));
  if (draft) { const ta = document.getElementById('prompt'); ta.value = draft; ta.dispatchEvent(new Event('input')); }
}

// Long chats load lazily: the last PAGE items first, older pages as you scroll near the top.
const PAGE = 60;
const toMsg = (m) => m.role === 'user' ? { r: 'u', t: m.text, nimg: m.images } : m.role === 'assistant' ? { r: 'a', t: m.text } : m.role === 'compact' ? { r: 'c', t: m.text }
  : { r: 't', id: m.id, name: m.name, t: m.input, res: m.result, err: m.isError, kids: m.kids?.map((k) => ({ id: k.id, name: k.name, t: k.input, res: k.result, err: k.isError })) };
async function loadTranscript(c) {
  const t = await api(`/api/sessions/${c.sessionId}?limit=${PAGE}`, undefined, c.dev); if (t.cwd) c.cwd = t.cwd;
  c.msgs = t.items.map(toMsg); c.histStart = t.start;
}
async function loadOlder() {
  const c = S.chat; if (!c?.histStart || c.loadingOlder) return;
  c.loadingOlder = true; const ob = document.getElementById('older'); if (ob) ob.textContent = 'Loading earlier messages…';
  try {
    const t = await api(`/api/sessions/${c.sessionId}?limit=${PAGE}&before=${c.histStart}`, undefined, c.dev);
    if (S.chat !== c) return;
    const m = document.getElementById('msgs'), fromBottom = m.scrollHeight - m.scrollTop;
    c.msgs.unshift(...t.items.map(toMsg)); c.histStart = t.start;
    renderChat(true);
    m.scrollTop = m.scrollHeight - fromBottom; // keep the same message under the finger
  } catch (e) { c.histErr = true; } finally { c.loadingOlder = false; }
  // still near the top (short page, or a quick flick): keep going
  const m = document.getElementById('msgs'); if (m && S.chat === c && !c.histErr && m.scrollTop < 400) loadOlder();
}

// Tool calls made by a subagent are nested under the parent Agent card (same conversation).
function addTool(c, parent, t) {
  if (!parent) return c.msgs.push({ r: 't', ...t });
  const p = c.msgs.findLast((x) => x.id === parent); if (!p) return;
  (p.kids ||= []).push(t);
}
function setToolResult(c, parent, id, res, err) {
  const list = parent ? c.msgs.findLast((x) => x.id === parent)?.kids : c.msgs;
  const x = list?.findLast((y) => y.id === id); if (x) { x.res = res; x.err = err; }
}

async function openChat(sessionId, cwd, initial, dev) { // `dev`: the computer the session is on (a row of the all-computers list); default the home screen's
  if (!S.dev && !S.devices.length) await refreshDevices(); // pin the chat to a computer now: its calls must not follow a default that can change
  const c = (S.chat = { dev: dev || S.dev, sessionId, harness: sessionId ? sidHarness(sessionId) : newHarness(), cwd, msgs: [], running: false, pending: [], questions: [], error: null, lastSeq: 0, reqId: null });
  renderChat();
  if (sessionId) {
    try {
      await loadTranscript(c);
      // a run may still be going on the Mac (e.g. started earlier, screen was locked): re-attach to it
      const run = (await api('/api/runs', undefined, c.dev)).find((r) => r.sessionId === sessionId);
      if (run && S.chat === c && !c.running) { c.reqId = run.chatId; c.lastSeq = run.seq; c.attached = true; c.newBlock = true; renderChat(true); return streamRun(attachOpener(c)); }
    } catch (e) { c.error = e.message; }
    renderChat(true);
  }
  if (initial) sendChat(initial);
}

function toolHTML(m, open) {
  const kids = m.kids?.length ? `<div class="kids">${m.kids.map((k) => `<div class="kid ${k.err ? 'err' : ''}"><span class="st">${k.res == null ? '…' : k.err ? '✕' : '✓'}</span><b>${esc(k.name)}</b><span class="arg">${esc(k.t)}</span></div>`).join('')}</div>` : '';
  const cnt = m.kids?.length ? `<span class="cnt">${m.kids.length} step${m.kids.length > 1 ? 's' : ''}</span>` : '';
  return `<details class="tool ${m.err ? 'err' : ''}" data-id="${esc(m.id)}" ${open ? 'open' : ''}><summary><span class="st">${m.res == null ? '…' : m.err ? '✕' : '✓'}</span><span class="nm">${esc(m.name)}</span><span class="arg">${esc(m.t)}</span>${cnt}</summary><pre>${esc(m.t)}</pre>${kids}${m.res != null ? `<pre class="res">${esc(m.res)}</pre>` : ''}</details>`;
}
// Plugins can draw a message themselves: ctx.add('renderers', 'tool:<ToolName>' | 'msg:<u|a|c|s|b>', (m, { esc, md, open, chat }) => html string | undefined).
// Returning undefined (or throwing) falls back to the built-in rendering. The string is inserted as HTML: escape everything with esc().
function customHTML(m, c) {
  const reg = kernel?.registry('renderers'); if (!reg?.size) return undefined;
  const fn = reg.get(m.r === 't' ? `tool:${m.name}` : `msg:${m.r}`); if (!fn) return undefined;
  try { const h = fn(m, { esc, md, open: c.open.has(m.id), chat: c }); return typeof h === 'string' ? h : undefined; } catch (e) { console.error('renderer failed', e); return undefined; }
}
// The message list in three parts: the "load earlier" button, one HTML string per message, and what follows (approval cards, questions, spinner, error).
// Classic rendering joins them into #msgs; a `chat-view` plugin (plugins/chat-messages.mjs) instead redraws only the parts whose string changed.
function msgsParts() {
  const c = S.chat; c.open ||= new Set();
  const items = c.msgs.map((m) => customHTML(m, c) ?? (m.r === 'u' ? `<div class="u">${m.imgs?.length ? `<div class="uimgs">${m.imgs.map((u) => `<img src="${u}" alt="">`).join('')}</div>` : m.nimg ? `<div class="note">🖼 ${m.nimg} image${m.nimg > 1 ? 's' : ''}</div>` : ''}${esc(m.t)}</div>` : m.r === 'a' ? `<div class="a">${md(m.t)}</div>`
    : m.r === 'c' ? `<div class="divider"><span>${esc(m.t)}</span></div>` : m.r === 's' ? `<div class="note">${esc(m.t)}</div>`
    : m.r === 'b' ? `<div class="btw"><div class="bq"><b>/btw</b> ${esc(m.q)}<button class="bx" data-x="${c.msgs.indexOf(m)}" aria-label="Dismiss">✕</button></div>${m.loading ? '<div class="spin">●●●</div>' : `<div class="${m.err ? 'err-t' : 'a'}">${md(m.a || '')}</div>`}</div>`
    : toolHTML(m, c.open.has(m.id))));
  const qs = (c.questions || []).map(questionHTML).join('');
  const perms = c.pending.map((p) => `<div class="perm" data-rid="${esc(p.requestId)}"><h3>Allow ${esc(p.tool)}?</h3>${p.description ? `<div style="color:var(--sec);margin-bottom:6px">${esc(p.description)}</div>` : ''}<code>${esc(p.detail)}</code>
    <div class="acts"><button class="allow" data-a="1">Allow</button>${p.canRemember ? '<button data-a="1" data-r="1">Always allow</button>' : ''}<button class="deny" data-a="0">Deny</button></div></div>`).join('');
  const older = c.histStart > 0 ? `<button class="older" id="older">${c.loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}</button>` : '';
  return { older, items, rest: `${perms}${qs}${c.running && !c.pending.length && !c.questions?.length ? `<div class="spin">${c.status ? esc(c.status) + ' ' : ''}●●●</div>` : ''}${c.error ? `<div class="err-t">${esc(c.error)}</div>` : ''}` };
}

const msgsHTML = () => { const p = msgsParts(); return p.older + p.items.join('') + p.rest; };

// Build the chat screen once; afterwards only the message list is updated so the input box keeps its text, focus and keyboard.
function renderChat(keepScroll) { return document.getElementById('msgs') ? updateMsgs(keepScroll) : buildChat(); }
const chatTitleHTML = (c) => (multiH() || chatHarness(c) !== 'claude' ? hDot(hOf(chatHarness(c))) : '') + esc(base(c.cwd)) + (S.devices.length > 1 && devName(c.dev) ? `<small class="devtag">${esc(devName(c.dev))}</small>` : '');
function buildChat() {
  const c = S.chat;
  setView(`<div class="screen"><div class="chat-head"><button class="circle sm" id="back" aria-label="Back">‹</button><b>${chatTitleHTML(c)}</b><span class="chat-actions" id="chat-actions"></span></div>
    <div class="msgs" id="msgs"></div>${composerHTML('reply', 'Reply', false)}</div>`);
  const m = document.getElementById('msgs');
  m.addEventListener('scroll', () => { if (m.scrollTop < 400 && S.chat?.histStart && !S.chat.histErr) loadOlder(); }, { passive: true });
  m.addEventListener('toggle', (e) => { const d = e.target; if (d.matches?.('details.tool')) (d.open ? S.chat.open.add(d.dataset.id) : S.chat.open.delete(d.dataset.id)); }, true);
  m.addEventListener('click', async (e) => { const b = e.target.closest('.cpy'); if (!b) return;
    const ok = await copyText(b.closest('.cb').querySelector('code').textContent); b.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(() => { if (b.isConnected) b.textContent = 'Copy'; }, 1500); });
  document.getElementById('back').onclick = () => { stopVoice(); extLeave(); S.chat = null; refresh(); buildHome(); };
  mountSlot('chat-actions', document.getElementById('chat-actions'), { chat: S.chat, info: () => S.info });
  wireComposer('reply', sendChat);
  updateMsgs(false);
}
function updateMsgs(keepScroll) {
  const c = S.chat, m = document.getElementById('msgs');
  const stick = m.scrollHeight - m.scrollTop - m.clientHeight < 80;
  const top = m.scrollTop;
  const view = kernel?.inject('chat-view'); // a plugin may draw the list (and redraw only what changed)
  if (view) view.update(m, msgsParts(), viewScope); else m.innerHTML = msgsHTML();
  m.scrollTop = stick || !keepScroll ? m.scrollHeight : top;
  wireQuestions(m);
  const ob = document.getElementById('older'); if (ob) ob.onclick = () => { c.histErr = false; loadOlder(); };
  if (c.histStart && !c.histErr && !c.loadingOlder && m.scrollTop < 400) setTimeout(loadOlder); // first page doesn't fill the screen
  m.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => openViewer(b.dataset.open)));
  resolveAttachments(c.msgs, c.cwd, c.dev);
  m.querySelectorAll('.bx').forEach((b) => (b.onclick = () => { c.msgs.splice(Number(b.dataset.x), 1); renderChat(true); }));
  m.querySelectorAll('.perm:not(.qcard) button').forEach((b) => (b.onclick = () => answerPerm(b.closest('.perm').dataset.rid, b.dataset.a === '1', b.dataset.r === '1')));
  const send = document.getElementById('send'); const want = c.running ? 'stop' : 'up';
  if (send.dataset.icon !== want) { send.innerHTML = c.running ? ICON.stop : ICON.up; send.dataset.icon = want; }
  const t = document.querySelector('.chat-head b'); if (t) t.innerHTML = chatTitleHTML(c);
}

// ---------- AskUserQuestion: option cards (single/multi select, "Other" free text)
function questionHTML(q) {
  const st = (q.state ||= { sel: {}, other: {} });
  const body = q.questions.map((qq, i) => {
    const sel = (st.sel[i] ||= new Set());
    const opts = qq.options.map((o) => `<button class="qopt ${sel.has(o.label) ? 'sel' : ''}" data-q="${i}" data-l="${esc(o.label)}"><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ''}</button>`).join('');
    return `<div class="qq">${qq.header ? `<span class="chip">${esc(qq.header)}</span>` : ''}<div class="qt">${esc(qq.question)}${qq.multiSelect ? ' <small>(choose any)</small>' : ''}</div>${opts}
      <input class="qother" data-q="${i}" placeholder="Other…" value="${esc(st.other[i] || '')}"></div>`;
  }).join('');
  const ready = q.questions.every((qq, i) => st.sel[i]?.size || (st.other[i] || '').trim());
  return `<div class="perm qcard" data-rid="${esc(q.requestId)}"><h3>${esc(curH().name)} has a question</h3>${body}
    <div class="acts"><button class="allow" data-act="submit" ${ready ? '' : 'disabled'}>Submit</button><button class="deny" data-act="dismiss">Skip</button></div></div>`;
}
function wireQuestions(root) {
  const c = S.chat;
  root.querySelectorAll('.qcard').forEach((card) => {
    const q = c.questions.find((x) => x.requestId === card.dataset.rid); if (!q) return;
    const refresh = () => { card.querySelector('[data-act=submit]').disabled = !q.questions.every((qq, i) => q.state.sel[i]?.size || (q.state.other[i] || '').trim()); };
    card.querySelectorAll('.qopt').forEach((b) => (b.onclick = () => {
      const i = +b.dataset.q, l = b.dataset.l, sel = q.state.sel[i];
      if (q.questions[i].multiSelect) sel.has(l) ? sel.delete(l) : sel.add(l); else { sel.clear(); sel.add(l); q.state.other[i] = ''; card.querySelector(`.qother[data-q="${i}"]`).value = ''; }
      card.querySelectorAll(`.qopt[data-q="${i}"]`).forEach((x) => x.classList.toggle('sel', sel.has(x.dataset.l))); refresh();
    }));
    card.querySelectorAll('.qother').forEach((inp) => (inp.oninput = () => {
      const i = +inp.dataset.q; q.state.other[i] = inp.value;
      if (inp.value && !q.questions[i].multiSelect) { q.state.sel[i].clear(); card.querySelectorAll(`.qopt[data-q="${i}"]`).forEach((x) => x.classList.remove('sel')); }
      refresh();
    }));
    card.querySelector('[data-act=submit]').onclick = () => {
      const answers = {};
      q.questions.forEach((qq, i) => { const v = [...q.state.sel[i]]; const o = (q.state.other[i] || '').trim(); if (o) v.push(o); answers[qq.question] = qq.multiSelect ? v : v[0]; });
      answerQuestion(q.requestId, answers);
    };
    card.querySelector('[data-act=dismiss]').onclick = () => answerQuestion(q.requestId, null);
  });
}
async function answerQuestion(requestId, answers) {
  const c = S.chat; c.questions = c.questions.filter((x) => x.requestId !== requestId); renderChat(true);
  await api('/api/answer', { chatId: c.reqId, requestId, answers, dismiss: !answers }, c.dev);
}

// ---------- extensions: optional features, each an ES module in web/ext/ (listed in web/ext/index.mjs), imported in-page before the first
// render. A module default-exports a factory: (host) => ({ ...extension })
// host: { api(path, body?, dev?), call(op, params?, dev?) (any device op, e.g. a plugin's own; -> { status, body }), esc(text),
//         state() -> { chat, dev, devices } (the chat on screen or null, the home screen's computer, the computer list) }.
// The extension object (all but `id`/`name` optional):
//   id, name                          id = the name of the bridge plugin (bridge/plugins/) it is the UI of. Every run this client starts
//                                     announces the loaded ids (`extensions`), and the bridge only activates a plugin for runs whose client has its UI.
//   available(info) -> bool           whether the computer (its `info` reply) has the feature; decides if its menu items are shown
//   events: { kind: (chat, event, visible) }   run events this extension handles (visible: the chat is the one on screen)
//   promptKinds: [kind]               of those, the ones that are prompts re-delivered until answered (never dropped as already seen)
//   menu(chat) -> [{ icon, label, run() }]   items in the chat's Extensions menu (🧩 in the header)
//   onCancel(chat, requestId)         a prompt was answered elsewhere or withdrawn
//   onLeave()                         the chat was closed or its run ended: close any dialog
async function extCall(op, params = {}, dev = S.dev) { return (await rpc()).remote.call(op, dev ? { ...params, device: dev } : params); }
// Open a chat from outside the page (a tapped notification: sw.js posts it, or opens /#open=<json> when no window was left).
function openFromLink(t) {
  if (!t || typeof t !== 'object') return;
  if (S.chat && t.sessionId && S.chat.sessionId === t.sessionId && (S.chat.dev || '') === (t.dev || S.chat.dev || '')) return; // already on screen
  if (S.chat) { stopVoice(); extLeave(); S.chat = null; }
  if (t.sessionId) openChat(t.sessionId, t.cwd || S.folder, undefined, t.dev || undefined); else { refresh(); buildHome(); }
}
// Extensions register in the kernel's `extensions` registry (plugins/extensions.mjs); reading it live means an extension can be unloaded.
const exts = () => (kernel ? kernel.registry('extensions').entries().map(([, x]) => x) : []);
const extIds = () => exts().map((x) => x.id).filter(Boolean);
const extEvent = (kind) => exts().find((x) => x.events?.[kind])?.events[kind];
const promptKinds = () => new Set(['permission', 'question', ...exts().flatMap((x) => x.promptKinds || [])]);
const extLeave = () => exts().forEach((x) => x.onLeave?.());
// ---------- chat streaming
// The run lives on the Mac and keeps going if this page is suspended/closed. We re-attach and replay missed events.
// An opener starts a stream and resolves to { status, json() } (refused: 409 / 404 ...) or { status: 200, events } (async iterable of events).
// Aborting the signal unsubscribes; a dropped socket just ends `events`, and streamRun re-attaches from the last seq it saw.
const streamOpener = (op, params, dev) => async (signal) => {
  const client = await rpc(), q = []; let ended = false, wake = null;
  const sink = { open() {}, write(e) { q.push(e); wake?.(); }, end() { ended = true; wake?.(); } };
  const r = await client.remote.stream(op, dev ? { ...params, device: dev } : params, sink);
  if (!r.close) return { status: r.status, json: async () => r.body };
  const stop = () => { r.close(); ended = true; wake?.(); };
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  return { status: 200, events: (async function* () { for (;;) { while (q.length) yield q.shift(); if (ended) return; await new Promise((res) => (wake = res)); } })() };
};
const attachOpener = (c) => streamOpener('events', { id: c.reqId, after: c.lastSeq }, c.dev);
const newId = () => { const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128; const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendChat(prompt) {
  const c = S.chat; if (c.running) return;
  const images = S.images; S.images = []; renderThumbs();
  // client-chosen run id: if the POST response is lost, retrying with the same id re-attaches instead of starting a second run
  const id = newId();
  const h = chatHarness(c); c.harness = h;
  c.msgs.push({ r: 'u', t: prompt, imgs: images.map((i) => i.url) }); c.error = null; c.lastSeq = 0; c.reqId = id; c.gotEvent = false; c.attached = false; c.offlineTries = 0;
  await streamRun(streamOpener('chat', { id, prompt, images: images.map(({ mediaType, data }) => ({ mediaType, data })), cwd: c.cwd, sessionId: c.sessionId, model: modelOf(h) || undefined, effort: S.effort, permissionMode: S.perm, ...(h !== 'claude' ? { harness: h } : {}), caps: ['question'], extensions: extIds() }, c.dev));
}

async function streamRun(open) {
  const c = S.chat; c.running = true; c.stopped = false; c.sawDone = false; show(c);
  let spoken = '', fails = 0; const first = open;
  for (;;) {
    const ac = (c.abort = new AbortController());
    try {
      const r = await open(ac.signal);
      if (r.status === 401) throw new Error('Unauthorized');
      if (r.status === 409) { // session already has a live run on the Mac: join it instead of starting a parallel one
        const j = await r.json().catch(() => ({})); if (!j.chatId) { c.error = j.error || 'Conflict'; break; }
        c.reqId = j.chatId; c.lastSeq = 0; c.attached = true; c.error = 'This session is still running, so your message was not sent. Attached to the live run.';
        open = attachOpener(c); continue;
      }
      if (r.status === 404) { c.error = c.sawDone ? c.error : 'Run is no longer available on the Mac.'; break; }
      if (r.status === 503 && !c.gotEvent && !c.attached) { // starting a run while its computer is away: wait for it (a coordinator restart is over in seconds), then give up
        if (++c.offlineTries > 25) { c.error = (await r.json().catch(() => ({}))).error || 'The computer is not connected.'; break; }
        c.status = `Waiting for ${devName(c.dev) || 'the computer'}…`; show(c, true);
      }
      spoken += await consume(r, c);
      if (c.sawDone || c.stopped) break;      // finished normally
    } catch (e) {
      if (c.stopped) break;
      if (e.message === 'Unauthorized' || (!c.gotEvent && ++fails > 30)) { c.error = e.message; break; }
    }
    // connection dropped (screen locked, network blip, page suspended) → wait, then re-attach and replay what we missed
    await sleep(600); while (document.hidden) await sleep(500);
    // if we never saw an event the server may not have received the POST: repeat it (same id = idempotent) instead of attaching
    open = c.gotEvent || c.attached ? attachOpener(c) : first;
  }
  c.running = false; c.pending = []; c.questions = []; c.status = null; extLeave();
  if (c.attached && c.sessionId) { try { await loadTranscript(c); } catch {} }
  show(c, true); refreshQuiet();
  if (S.voice.on && !c.error && S.chat === c) { const last = c.msgs.findLast((m) => m.r === 'a'); speak(last?.t || spoken, () => listen()); }
}

// A run keeps streaming into its own chat object even after the user navigates to another chat; only render if it's the visible one.
const show = (c, keep) => { if (S.chat === c) renderChat(keep); };
async function consume(r, c) {
  let spoken = '';
  for await (const e of r.events || []) spoken += onEvent(e, c); // (no events: refused with some other status; the loop in streamRun retries)
  return spoken;
}
const refreshQuiet = () => { const dev = S.dev; return Promise.all([api('/api/sessions').then((s) => { if (dev === S.dev) S.sessions = s; }).catch(() => {}), loadAll()]); };

function onEvent(e, c) {
  let text = '';
  if (e.seq && !promptKinds().has(e.kind)) { if (e.seq <= c.lastSeq) return ''; c.lastSeq = e.seq; }
  switch (e.kind) {
    case 'started': c.reqId = e.requestId; c.gotEvent = true; c.status = null; break;
    case 'session': c.sessionId = e.sessionId; break;
    case 'delta': { const l = c.msgs[c.msgs.length - 1]; if (l?.r === 'a' && !c.newBlock) l.t += e.text; else c.msgs.push({ r: 'a', t: e.text }); c.newBlock = false; text = e.text; break; }
    case 'tool_use': addTool(c, e.parent, { id: e.id, name: e.name, t: e.input }); break;
    case 'tool_result': setToolResult(c, e.parent, e.id, e.text, e.isError); break;
    case 'permission': if (c.pending.some((p) => p.requestId === e.requestId)) return ''; c.pending.push(e); if (S.voice.on && S.chat === c) askPermByVoice(e); break;
    case 'permission_cancelled': exts().forEach((x) => x.onCancel?.(c, e.requestId)); c.pending = c.pending.filter((p) => p.requestId !== e.requestId); c.questions = (c.questions || []).filter((p) => p.requestId !== e.requestId); break;
    case 'question': if ((c.questions ||= []).some((p) => p.requestId === e.requestId)) return ''; c.questions.push(e); break;
    case 'status': c.status = e.text; break;
    case 'compact': c.status = null; c.msgs.push({ r: 'c', t: `Conversation compacted${e.pre && e.post ? ` (${Math.round(e.pre / 1000)}k → ${Math.round(e.post / 1000)}k tokens)` : ''}` }); break;
    case 'done': c.sawDone = true; if (e.isError) c.error = e.text; else if (!c.attached && c.msgs[c.msgs.length - 1]?.r !== 'a' && e.text) c.msgs.push({ r: 'a', t: e.text }); break;
    case 'error': c.error = e.text; c.sawDone = true; break;
    default: extEvent(e.kind)?.(c, e, S.chat === c);
  }
  show(c, true); return text;
}
function stopChat() { const c = S.chat; c.stopped = true; if (c.reqId) api('/api/cancel', { requestId: c.reqId }, c.dev); c.abort?.abort(); }
// coming back to the app: drop a possibly-hung connection so the loop re-attaches immediately
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  RPC?.reconnectNow(); RPC?.check();                      // the socket may have died while the page was suspended: find out now
  if (S.chat?.running) S.chat.abort?.abort();
});
async function answerPerm(requestId, allow, remember) {
  const c = S.chat; c.pending = c.pending.filter((p) => p.requestId !== requestId); renderChat(true);
  await api('/api/permission', { chatId: c.reqId, requestId, allow, remember }, c.dev);
}

// ---------- voice (Web Speech API; needs HTTPS — see README `tailscale serve`)
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, permAsk = null;
function dictate(ta, grow) {
  if (!SR) return alert('Speech recognition is not supported in this browser (needs HTTPS and Safari/Chrome).');
  if (rec) { rec.stop(); return; }
  startRec((t, final) => { ta.value = t; grow(); }, () => {});
}
function startRec(onText, onEnd) {
  rec = new SR(); rec.interimResults = true; rec.continuous = false; rec.lang = navigator.language || 'en-US';
  S.voice.listening = true; refreshVoiceUI();
  let last = '';
  rec.onresult = (ev) => { last = [...ev.results].map((r) => r[0].transcript).join(''); onText(last, ev.results[ev.results.length - 1].isFinal); };
  rec.onerror = () => {};
  rec.onend = () => { rec = null; S.voice.listening = false; refreshVoiceUI(); onEnd(last.trim()); };
  try { rec.start(); } catch { rec = null; S.voice.listening = false; }
}
function toggleVoice() {
  if (!SR || !window.speechSynthesis) return alert('Voice mode needs speech recognition + synthesis (HTTPS required).');
  if (S.voice.on) return stopVoice();
  S.voice.on = true; refreshVoiceUI(); listen();
}
function listen() {
  if (!S.voice.on || rec) return;
  startRec((t) => S.voice.fill?.(t), (final) => {
    if (!S.voice.on) return;
    if (permAsk) return handlePermAnswer(final);
    if (final) S.voice.send?.(); else setTimeout(listen, 400);   // silence → listen again
  });
}
function askPermByVoice(p) {
  permAsk = p; rec?.stop();
  speak(`${curH().name} wants to use ${p.tool}. ${p.description || p.input}. Say allow, always allow, or deny.`, () => listen());
}
function handlePermAnswer(t) {
  const p = permAsk; t = t.toLowerCase(); if (!p) return;
  if (/\b(always)\b/.test(t) && p.canRemember) { permAsk = null; answerPerm(p.requestId, true, true); }
  else if (/\b(allow|yes|yeah|approve|go ahead|ok|okay)\b/.test(t)) { permAsk = null; answerPerm(p.requestId, true, false); }
  else if (/\b(deny|no|nope|stop|don't|cancel)\b/.test(t)) { permAsk = null; answerPerm(p.requestId, false, false); }
  else return listen();
  S.voice.fill?.('');
}
function speak(text, done) {
  const clean = (text || '').replace(/```[\s\S]*?```/g, ' code block omitted. ').replace(/`([^`]+)`/g, '$1').replace(/[*_#>]/g, '');
  if (!clean.trim() || !S.voice.on) return done?.();
  speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(clean.slice(0, 1500)); u.onend = u.onerror = () => done?.();
  speechSynthesis.speak(u);
}
function stopVoice() { S.voice.on = false; permAsk = null; speechSynthesis?.cancel(); rec?.abort?.(); rec = null; S.voice.listening = false; refreshVoiceUI(); }
function refreshVoiceUI() {
  document.getElementById('vstatus')?.replaceChildren(voiceStatus());
  document.getElementById('voice')?.classList.toggle('on', S.voice.on);
  document.getElementById('mic')?.classList.toggle('rec', S.voice.listening && !S.voice.on);
}

// ---------- boot (called by boot.mjs: setup, then the plugins load, then start)
// `host` is the service plugins get: the extension API (api, call, esc, state) plus `app`, the internals the client's own slash commands need.
export function setup(k) {
  kernel = k;
  const refreshOpts = () => { const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); };
  const newConversation = (c) => { c.sessionId = null; c.msgs = []; c.pending = []; c.error = null; c.lastSeq = 0; c.reqId = null; renderChat(); };
  kernel.on('service/chat-view', () => { if (S.chat && document.getElementById('msgs')) updateMsgs(true); }); // a chat on screen switches to / from the plugin's drawing at once
  kernel.provide('host', { api, call: extCall, esc, state: () => ({ chat: S.chat, dev: S.dev, devices: S.devices }),
    app: { S, curH, modelsOf, modelOf, modelKey, save, EFFORTS, refreshOpts, btw, newConversation } });
}
export async function start() {
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js');
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'open' && S.token) openFromLink(e.data.chat); });
  render(); if (S.token) { refresh(); setInterval(() => { if (!S.chat && !document.hidden) refresh(); }, 5000); }
  const m = location.hash.match(/^#open=(.+)$/); if (m) { history.replaceState(null, '', location.pathname + location.search); if (S.token) try { openFromLink(JSON.parse(decodeURIComponent(m[1]))); } catch {} }
}
