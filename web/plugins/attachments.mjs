// Attachments, the phone's half (the computer's half is bridge/plugins/attachments.mjs). Two directions:
//
//   agent -> you   a line `[[attachment:/path|caption]]` in a reply becomes a card: the image itself, or an icon + name + size that opens a
//                  full-screen viewer (video, audio, PDF, text) and a download button for everything. The paths are resolved by the computer
//                  (op `attachments`: relative ones against the chat's folder) into signed links, once per path, and the list is redrawn.
//   you -> agent   the 📎 button in the message box: pick photos (downscaled to <= 1600 px JPEG so they stay small over Tailscale), see them
//                  as thumbnails, and they go with the next message as `images` (the computer validates and hands them to the agent). The
//                  message you sent shows them; an old transcript only says "N images".
//
// What it hangs on in the app shell (app.js):
//   `md-blocks` registry    { re (global, multiline), html(...matchArgs) }: line blocks of the markdown renderer (outside code fences)
//   `chat/rendered` event   (chat, #msgs): the message list was drawn -> wire the cards, resolve markers not yet known
//   `renderers` registry    `msg:u`: the message you sent, with its images
//   `composer-tools` / `composer-thumbs` slots, and the `composer-extras` service ({ has(), take() -> { params, msg } }) the shell asks on send
// Off (Settings): markers show as plain text, the 📎 button and thumbnails are gone. On a computer without the plugin (`info.attachments`
// missing) the cards say so instead of asking it again and again.
import { createSignal, createEffect, onCleanup, For } from 'solid-js';
import html from 'solid-js/html';

const CLIP = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12l-8.5 8.5a5 5 0 0 1-7-7L14 5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 8"/></svg>';
const MARKER = /^[ \t]*\[\[attachment:([^\]|\n]+?)(?:\|([^\]\n]*))?\]\][ \t]*$/gm;
const ICON = { video: '🎬', audio: '🎵', pdf: '📄', text: '📝', file: '📎', image: '🖼' };
const MAX_IMAGES = 10, RETRY_MS = 30000;
const base = (p) => (p || '').split('/').filter(Boolean).pop() || '/';
const fmtSize = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';

export default function attachments(ctx) {
  const host = ctx.require('host'), { esc } = host;
  const redraw = () => { const { S, renderChat } = host.app; if (S.chat && document.getElementById('msgs')) renderChat(true); };

  // ---- agent -> you
  // "device/cwd/path" (each part URL-encoded) -> info | 'loading' | { failed: time }; the same path is a different file on another computer
  const ATT = new Map(), key = (dev, cwd, p) => [dev || '', cwd, p].map(encodeURIComponent).join('/'); // (it goes through an HTML attribute: no NUL characters)
  function card(_, p, cap) {
    p = p.trim(); cap = (cap || '').trim();
    const c = host.state().chat, k = key(c?.dev, c?.cwd || '', p), i = ATT.get(k), label = esc(cap || (i && i.name) || base(p)), data = `data-p="${esc(p)}"`;
    if (host.app.S.info && !host.app.S.info.attachments) return `<div class="att missing" ${data}><span class="ai">⚠️</span><span class="an">${label}<small>This computer cannot send files (no attachments plugin)</small></span></div>`;
    if (!i || i === 'loading') return `<div class="att" ${data}><span class="ai">⏳</span><span class="an">${label}</span></div>`;
    if (i.failed) return `<div class="att missing" ${data}><span class="ai">⚠️</span><span class="an">${label}<small>Could not load this file</small></span></div>`;
    if (i.missing) return `<div class="att missing" ${data}><span class="ai">⚠️</span><span class="an">${label}<small>File not found: ${esc(p)}</small></span></div>`;
    const dl = `<a class="adl" href="${esc(i.url)}&download=1" download="${esc(i.name)}" aria-label="Download">⬇</a>`, open = `data-open="${esc(k)}"`;
    if (i.kind === 'image') return `<div class="att img" ${data}><img src="${esc(i.url)}" alt="${label}" loading="lazy" ${open}><div class="arow"><span class="an">${label}<small>${fmtSize(i.size)}</small></span>${dl}</div></div>`;
    return `<div class="att" ${data}><button class="abtn" ${open}><span class="ai">${ICON[i.kind] || '📎'}</span><span class="an">${label}<small>${esc(i.name)} · ${fmtSize(i.size)}</small></span></button>${dl}</div>`;
  }
  // Resolve the markers not yet known, then redraw once. A computer that cannot answer (no plugin, offline) is not asked again for RETRY_MS:
  // redrawing resolves again, so forgetting the failure would loop.
  function resolve(c) {
    const need = new Set(), cwd = c.cwd || '', dev = c.dev;
    if (host.app.S.info && !host.app.S.info.attachments) return;
    for (const m of c.msgs) if (m.r === 'a' && m.t) for (const x of m.t.matchAll(MARKER)) {
      const p = x[1].trim(), have = ATT.get(key(dev, cwd, p));
      if (!have || (have.failed && Date.now() - have.failed > RETRY_MS)) need.add(p);
    }
    if (!need.size) return;
    for (const p of need) ATT.set(key(dev, cwd, p), 'loading');
    host.api('/api/attachments', { paths: [...need], cwd }, dev)
      .then((items) => { if (!Array.isArray(items)) throw new Error('no list'); for (const it of items) ATT.set(key(dev, cwd, it.path), it); for (const p of need) if (ATT.get(key(dev, cwd, p)) === 'loading') ATT.set(key(dev, cwd, p), { failed: Date.now() }); })
      .catch(() => { for (const p of need) ATT.set(key(dev, cwd, p), { failed: Date.now() }); })
      .then(() => { const s = host.state(); if (s.chat && s.chat.cwd === cwd && s.chat.dev === dev) redraw(); });
  }
  function openViewer(k) {
    const i = ATT.get(k); if (!i || typeof i !== 'object' || i.missing || i.failed) return;
    const body = i.kind === 'image' ? `<img src="${esc(i.url)}" alt="">` : i.kind === 'video' ? `<video src="${esc(i.url)}" controls autoplay playsinline></video>`
      : i.kind === 'audio' ? `<audio src="${esc(i.url)}" controls autoplay></audio>` : `<iframe src="${esc(i.url)}" title="${esc(i.name)}"></iframe>`;
    const v = document.createElement('div'); v.className = 'viewer';
    v.innerHTML = `<div class="vbar"><b>${esc(i.name)}</b><a href="${esc(i.url)}&download=1" download="${esc(i.name)}">Download</a><button aria-label="Close">✕</button></div><div class="vbody">${body}</div>`;
    const close = () => { v.querySelector('video,audio')?.pause(); v.remove(); };
    v.querySelector('button').onclick = close; v.querySelector('.vbody').onclick = (e) => { if (e.target.classList.contains('vbody')) close(); };
    document.body.appendChild(v);
  }
  // One delegated click handler per message list (its cards are redrawn all the time); dropped with the plugin.
  const wired = new Map();
  ctx.on('chat/rendered', (c, m) => {
    for (const [el, fn] of wired) if (!el.isConnected) wired.delete(el);
    if (!wired.has(m)) { const fn = (e) => { const b = e.target.closest?.('[data-open]'); if (b) openViewer(b.dataset.open); }; m.addEventListener('click', fn); wired.set(m, fn); }
    resolve(c);
  });
  ctx.effect(() => () => { for (const [el, fn] of wired) el.removeEventListener('click', fn); wired.clear(); });
  ctx.add('md-blocks', 'attachment', { re: MARKER, html: card });
  ctx.add('renderers', 'msg:u', (m, { esc }) => {
    if (m.imgs?.length) return `<div class="u"><div class="uimgs">${m.imgs.map((u) => `<img src="${esc(u)}" alt="">`).join('')}</div>${esc(m.t)}</div>`;
    if (m.nimg) return `<div class="u"><div class="note">🖼 ${m.nimg} image${m.nimg > 1 ? 's' : ''}</div>${esc(m.t)}</div>`;
    return undefined; // the shell's own plain message
  });

  // ---- you -> agent
  const [images, setImages] = createSignal([]); // [{ mediaType, data (base64), url (data: URL for the thumbnail / the message on screen) }]
  async function shrink(file) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(bmp, 0, 0, cv.width, cv.height);
    const url = cv.toDataURL('image/jpeg', 0.85);
    return { mediaType: 'image/jpeg', data: url.split(',')[1], url };
  }
  function AttachButton() {
    let input;
    const onChange = async () => {
      for (const f of [...input.files].slice(0, MAX_IMAGES - images().length)) {
        try { const im = await shrink(f); setImages((l) => (l.length < MAX_IMAGES ? [...l, im] : l)); } catch { alert('Could not read ' + f.name); }
      }
      input.value = '';
    };
    return html`<button class="btn" id="attach" type="button" title="Attach image" innerHTML=${CLIP} onClick=${() => input.click()}></button><input type="file" id="file" accept="image/*" multiple hidden ref=${(el) => (input = el)} onChange=${onChange}/>`;
  }
  function Thumbs(p) { // p.container: the shell's #thumbs strip (hidden while empty)
    createEffect(() => { p.container.hidden = !images().length; });
    onCleanup(() => { p.container.hidden = true; });
    return html`<${For} each=${images}>${(im) => html`<div class="th"><img src=${im.url} alt=""/><button type="button" aria-label="Remove" onClick=${() => setImages((l) => l.filter((x) => x !== im))}>✕</button></div>`}<//>`;
  }
  ctx.add('slot:composer-tools', 'attach-image', { component: AttachButton, order: -10 });
  ctx.add('slot:composer-thumbs', 'image-thumbs', { component: Thumbs });
  ctx.provide('composer-extras', {
    has: () => images().length > 0,
    take() { const l = images(); setImages([]); return { params: { images: l.map(({ mediaType, data }) => ({ mediaType, data })) }, msg: { imgs: l.map((i) => i.url) } }; },
  });

  // Switched on or off while a chat is open: the markers in it change at once
  queueMicrotask(redraw);
  ctx.effect(() => () => queueMicrotask(redraw));
}
