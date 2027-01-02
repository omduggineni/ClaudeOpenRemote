// Pinwheel PWA — talks to the bridge on the same origin (Tailscale-only). Drives Claude Code, OpenCode, Antigravity, ... ("harnesses").
const $app = document.getElementById('app');
// The plugin kernel (kernel.mjs), given to setup() by boot.mjs. Everything optional (slash bar, extension menu, extensions, the client's own
// slash commands) is a plugin of it; this file is the classic shell they hang on. `viewScope` lives as long as the current screen: slot
// components mounted into it are disposed when the screen is rebuilt.
let kernel = null, viewScope = null;
const setView = (h) => { viewScope?.dispose(); viewScope = kernel?.extend('view') ?? null; $app.innerHTML = h; };
// `composer-extras` (a plugin's service): { has() -> bool, take() -> { params, msg } }: things attached to the message being written (the attachments plugin's images)
const extras = () => kernel?.inject('composer-extras');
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
  try { const [i, s] = await Promise.all([api('/api/info'), api('/api/sessions')]); if (dev !== S.dev) return; S.info = i; S.sessions = s; kernel?.notify('app/info'); view('opts'); /* (harnesses are known now) */ S.online = !S.devices.length || devOn(dev); // (the user may have switched computers meanwhile; a coordinator that caches history answers for an offline computer too: shown as offline)
    if (!S.folder || !i.folders.includes(S.folder)) save('folder', i.folders[0] || ''); }
  catch { if (dev === S.dev) S.online = false; }
  await all;
  if (!S.chat && S.token) view('home');
}

// ---------- code blocks: fenced ``` / ~~~ (any length >= 3, may be indented e.g. inside list items); an unclosed fence (mid-stream) runs to the end





// ---------- tiny markdown (escaped first)



// ---------- views
// The app shell draws nothing itself: the screen is whichever plugin in the `screens` registry ({ order, match(S), show() }) matches first. With no
// screen plugin the page stays empty. Views are told about changes through `view/<name>` events (chat, home, opts).
function render() {
  const screens = (kernel?.registry('screens').entries() ?? []).map(([, s]) => s).sort((a, b) => (a.order || 0) - (b.order || 0));
  const s = screens.find((x) => x.match(S)); setView(''); s?.show();
}
const view = (name, ...a) => {
  kernel?.emit('view/' + name, ...a);
  if (name === 'chat' && S.chat && kernel && !kernel.registry('screens').entries().some(([, x]) => x.match(S))) render(); // no screen plugin for this state: the page is empty
};
// leave the chat on screen for the home screen
function closeChat() { kernel?.emit('voice/stop'); extLeave(); S.chat = null; refresh(); view('home', true); }



const devOn = (id) => !!S.devices.find((d) => d.id === id)?.connected;



const ICON = {
  mic: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  wave: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/></svg>',
  up: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  chev: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
};



// bottom sheet for model / effort / permissions




// ---------- slash commands
// Handled in the client: /btw (side question, works mid-run), /model, /effort, /clear (the bridge starts a fresh CLI process per
// message, so process-local state would not stick). Everything else (/compact, /context, skills, …) goes to the CLI as a normal prompt.


async function btw(c, question) {
  const b = { r: 'b', q: question, a: null, loading: true }; c.msgs.push(b); view('chat');
  try {
    const r = await api('/api/btw', { question, sessionId: c.sessionId, cwd: c.cwd, model: S.model }, c.dev);
    b.a = r.answer; b.err = r.isError;
  } catch (e) { b.a = e.message; b.err = true; }
  b.loading = false; if (S.chat === c) view('chat', true);
}
async function loadCommands() {
  const dev = S.chat ? S.chat.dev : S.dev, key = (dev || '') + '\0' + (S.chat?.cwd || S.folder) + '\0' + curH().id; if (S.cmdsFor === key) return false; S.cmdsFor = key;
  try { S.cmds = await api('/api/commands?cwd=' + encodeURIComponent(S.chat?.cwd || S.folder || '') + (curH().id !== 'claude' ? '&harness=' + encodeURIComponent(curH().id) : '') + '&detail=1', undefined, dev); if (!Array.isArray(S.cmds)) { S.pluginCmds = new Set(S.cmds?.plugin || []); S.cmds = S.cmds?.names || []; } else S.pluginCmds = new Set(); /* (an older computer answers a plain list) */ kernel?.inject('deviceCommands')?.set(S.cmds || []); return true; } catch { S.cmdsFor = null; return false; }
}













// the two pills at the bottom filter the list too


// Only the parts that changed are updated, so the composer (text, focus, keyboard) is never torn down by background refreshes.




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
    view('chat', true);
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
  view('chat');
  if (sessionId) {
    try {
      await loadTranscript(c);
      // a run may still be going on the Mac (e.g. started earlier, screen was locked): re-attach to it
      const run = (await api('/api/runs', undefined, c.dev)).find((r) => r.sessionId === sessionId);
      if (run && S.chat === c && !c.running) { c.reqId = run.chatId; c.lastSeq = run.seq; c.attached = true; c.newBlock = true; view('chat', true); return streamRun(attachOpener(c)); }
    } catch (e) { c.error = e.message; }
    view('chat', true);
  }
  if (initial) sendChat(initial);
}


// Plugins can draw a message themselves: ctx.add('renderers', 'tool:<ToolName>' | 'msg:<u|a|c|s|b>', (m, { esc, md, open, chat }) => html string | undefined).
// Returning undefined (or throwing) falls back to the built-in rendering. The string is inserted as HTML: escape everything with esc().

// The message list in three parts: the "load earlier" button, one HTML string per message, and what follows (approval cards, questions, spinner, error).
// Classic rendering joins them into #msgs; a `chat-view` plugin (plugins/chat-messages.mjs) instead redraws only the parts whose string changed.




// Build the chat screen once; afterwards only the message list is updated so the input box keeps its text, focus and keyboard.





// ---------- AskUserQuestion: option cards (single/multi select, "Other" free text)


async function answerQuestion(requestId, answers) {
  const c = S.chat; c.questions = c.questions.filter((x) => x.requestId !== requestId); view('chat', true);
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
  if (S.chat) { kernel?.emit('voice/stop'); extLeave(); S.chat = null; }
  if (t.sessionId) openChat(t.sessionId, t.cwd || S.folder, undefined, t.dev || undefined); else { refresh(); view('home', true); }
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
  const ex = extras()?.take() ?? {}; // what plugins attach to this message: { params (for the chat op), msg (for the message on screen) }
  // client-chosen run id: if the POST response is lost, retrying with the same id re-attaches instead of starting a second run
  const id = newId();
  const h = chatHarness(c); c.harness = h;
  c.msgs.push({ r: 'u', t: prompt, ...ex.msg }); c.error = null; c.lastSeq = 0; c.reqId = id; c.gotEvent = false; c.attached = false; c.offlineTries = 0;
  await streamRun(streamOpener('chat', { id, prompt, ...ex.params, cwd: c.cwd, sessionId: c.sessionId, model: modelOf(h) || undefined, effort: S.effort, permissionMode: S.perm, ...(h !== 'claude' ? { harness: h } : {}), caps: ['question'], extensions: extIds() }, c.dev));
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
  kernel?.emit('run/finished', c, spoken); // (the voice plugin reads the reply out)
}

// A run keeps streaming into its own chat object even after the user navigates to another chat; only render if it's the visible one.
const show = (c, keep) => { if (S.chat === c) view('chat', keep); };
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
    case 'permission': if (c.pending.some((p) => p.requestId === e.requestId)) return ''; c.pending.push(e); kernel?.emit('run/permission', c, e); break;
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
  const c = S.chat; c.pending = c.pending.filter((p) => p.requestId !== requestId); view('chat', true);
  await api('/api/permission', { chatId: c.reqId, requestId, allow, remember }, c.dev);
}

// ---------- voice (Web Speech API; needs HTTPS — see README `tailscale serve`)












// ---------- boot (called by boot.mjs: setup, then the plugins load, then start)
// `host` is the service plugins get: the extension API (api, call, esc, state) plus `app`, the internals the client's own slash commands need.
export function setup(k) {
  kernel = k;
  const newConversation = (c) => { c.sessionId = null; c.msgs = []; c.pending = []; c.error = null; c.lastSeq = 0; c.reqId = null; view('chat'); };
  kernel.on('service/chat-view', () => { if (S.chat) view('chat', true); }); // a chat on screen switches to / from the plugin's drawing at once
  // a screen or the composer came or went while the app is up: draw the screen again
  const again = () => { if (started) render(); };
  kernel.registry('screens').subscribe(again); kernel.on('service/composer', again);
  // What the screens (plugins) build on. The shell itself draws nothing.
  const app = { S, kernel, LS, ICON, esc, base, opts, api, setView, mountSlot, extras, render, refresh, selectDevice, save, devName, devOn, hDot, hOf, multiH, harnesses,
    sidHarness, chatHarness, curH, modelKey, modelOf, modelsOf, MODELS, EFFORTS, PERMS, openChat, loadOlder, sendChat, stopChat, answerPerm, answerQuestion, extCall,
    extLeave, loadCommands, closeChat, btw, newConversation, viewScope: () => viewScope, refreshOpts: () => view('opts'), renderChat: (keep) => view('chat', keep) };
  kernel.provide('host', { api, call: extCall, esc, state: () => ({ chat: S.chat, dev: S.dev, devices: S.devices }), app });
}
let started = false;
export async function start() {
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js');
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'open' && S.token) openFromLink(e.data.chat); });
  started = true; render(); if (S.token) { refresh(); setInterval(() => { if (!S.chat && !document.hidden) refresh(); }, 5000); }
  const m = location.hash.match(/^#open=(.+)$/); if (m) { history.replaceState(null, '', location.pathname + location.search); if (S.token) try { openFromLink(JSON.parse(decodeURIComponent(m[1]))); } catch {} }
}
