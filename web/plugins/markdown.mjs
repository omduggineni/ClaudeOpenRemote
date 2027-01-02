// Markdown for messages: paragraphs, lists, tables, inline code, and line blocks and fences other plugins register (`md-blocks`: attachment cards; `md-fences`: code blocks). Provides the `markdown` service.
export default function markdown(ctx) {
  const host = ctx.require('host');
  const { esc } = host.app;
  const fenceHTML = (code, lang) => { const f = ctx.registry('md-fences').entries()[0]?.[1]; return f ? f.html(code, lang) : `<pre><code>${esc(code)}</code></pre>`; };

  function md(t) {
    const blocks = [], hold = (h) => (blocks.push(h), `\u0000${blocks.length - 1}\u0000`);
    const src = String(t ?? '').split('\n'), kept = [];
    for (let k = 0; k < src.length; k++) {
      const f = src[k].match(/^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/);
      if (!f) { kept.push(src[k]); continue; }
      const [, ind, fence, lang] = f, body = [];
      const close = new RegExp(`^\\s*${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
      for (k++; k < src.length && !close.test(src[k]); k++) body.push(ind ? src[k].replace(new RegExp(`^ {0,${ind.length}}`), '') : src[k]);
      kept.push(ind + hold(fenceHTML(body.join('\n'), lang.replace(/^\{?\.?|\}$/g, '')))); // fence content is never parsed as markdown/attachments
    }
    t = kept.join('\n');
    for (const [, b] of ctx.registry('md-blocks').entries()) t = t.replace(b.re, (...m) => hold(b.html(...m))); // plugins' own line blocks (e.g. an attachment marker); not parsed inside fences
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
  ctx.provide('markdown', { md });
  // switched on / off while a chat is open: draw it again (after the service has come / gone)
  queueMicrotask(() => ctx.emit('view/chat', true)); ctx.effect(() => () => queueMicrotask(() => ctx.emit('view/chat', true)));
}
