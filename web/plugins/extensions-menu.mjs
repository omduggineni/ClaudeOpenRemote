// The 🧩 button in the chat header and its menu: every item an extension offers (`extensions` registry, each extension's menu(chat)).
// Fills the `chat-actions` slot. Shows an empty spacer when no extension has anything for this computer, so the header keeps its layout.
import { createSignal, Show, For, onCleanup } from 'solid-js';
import { Portal } from 'solid-js/web';
import html from 'solid-js/html';

export default function extensionsMenu(ctx) {
  const { fromRegistry } = ctx.require('ui');
  function ExtensionsMenu(p) { // p: { chat, info() }
    const exts = fromRegistry(ctx.registry('extensions'));
    // (a plain function, not a memo: menu(chat) and info() are not reactive, so they are read afresh each time the menu opens, as before)
    const [tick, bump] = createSignal(0); // the computer's `info` (what `available` looks at) can arrive after the header is built (a chat opened from a notification link)
    onCleanup(ctx.on('app/info', () => bump((t) => t + 1)));
    const items = () => (tick(), exts()).map(([, x]) => x).filter((x) => x.available?.(p.info())).flatMap((x) => (x.menu?.(p.chat) || []).map((it) => ({ ...it, ext: x.name })));
    const [open, setOpen] = createSignal(null); // null | { top, right }
    let off = null;
    const close = () => { setOpen(null); document.removeEventListener('click', close, true); off = null; };
    onCleanup(() => document.removeEventListener('click', close, true));
    const toggle = (ev) => {
      ev.stopPropagation(); if (open()) return close();
      if (!items().length) return;
      const r = ev.currentTarget.getBoundingClientRect(); setOpen({ top: `${r.bottom + 6}px`, right: `${Math.max(8, innerWidth - r.right)}px` });
      setTimeout(() => { if (open()) document.addEventListener('click', close, true); }); // any other tap closes it
    };
    return html`<${Show} when=${() => items().length} fallback=${html`<span class="sm-sp"></span>`}>
      <button class="circle sm" id="exts" aria-label="Extensions" aria-haspopup="menu" title="Extensions" onClick=${toggle}>🧩</button>
      <${Show} when=${open}><${Portal}>
        <div class="xmenu" role="menu" style=${() => open()}>
          <${For} each=${items}>${(it) => html`<button role="menuitem" title=${it.ext} onClick=${(ev) => { ev.stopPropagation(); close(); it.run(); }}><span class="xi">${it.icon || '•'}</span>${it.label}</button>`}<//>
        </div>
      <//><//>
    <//>`;
  }
  ctx.add('slot:chat-actions', 'extensions-menu', { component: ExtensionsMenu });
}
