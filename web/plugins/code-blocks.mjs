// Code blocks: the card with a language label, a Copy button and light syntax highlighting (keywords, strings, numbers, comments; diff +/- lines).
export default function codeBlocks(ctx) {
  const host = ctx.require('host');
  const { esc } = host.app;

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
  async function copyText(s) {
    try { await navigator.clipboard.writeText(s); return true; } catch {}
    const ta = Object.assign(document.createElement('textarea'), { value: s }); ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, s.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch {} ta.remove(); return ok;
  }
  ctx.add('md-fences', 'code', { html: codeHTML });
  const wired = new Map(); // one delegated click handler per message list
  ctx.on('chat/rendered', (c, m) => {
    for (const [el] of wired) if (!el.isConnected) wired.delete(el);
    if (wired.has(m)) return;
    const fn = async (e) => { const b = e.target.closest?.('.cpy'); if (!b) return;
      const ok = await copyText(b.closest('.cb').querySelector('code').textContent); b.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(() => { if (b.isConnected) b.textContent = 'Copy'; }, 1500); };
    m.addEventListener('click', fn); wired.set(m, fn);
  });
  ctx.effect(() => () => { for (const [el, fn] of wired) el.removeEventListener('click', fn); wired.clear(); });
  queueMicrotask(() => ctx.emit('view/chat', true)); ctx.effect(() => () => queueMicrotask(() => ctx.emit('view/chat', true)));
}
