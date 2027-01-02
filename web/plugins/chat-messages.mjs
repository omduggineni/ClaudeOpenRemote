// The chat's message list, drawn by Solid instead of rebuilding #msgs on every event. The shell (app.js updateMsgs) hands it the list as parts:
//   { older, items: [one HTML string per message], rest }
// and this plugin keeps one node per part and only redraws the ones whose string changed, so a streaming reply touches only its own message and
// the rest keeps its DOM (scroll position, text selection, open tool cards, playing media). The markup is exactly the classic one (same classes and
// data attributes, wrapped in display:contents spans, so layout and the shell's event handling are unchanged). Switch it off in Settings and the
// classic full redraw takes over again, live.
// Provides the `chat-view` service: update(container, parts, scope) -- the shell calls it instead of setting container.innerHTML.
import { createSignal, Index } from 'solid-js';
import { render } from 'solid-js/web';
import html from 'solid-js/html';

export default function chatMessages(ctx) {
  const roots = new WeakMap(), live = new Set(); // container -> { set }; the disposers of the roots that exist
  const Part = (p) => html`<span class="part" style="display:contents" innerHTML=${() => p.h}></span>`;
  function update(container, parts, scope = ctx) {
    let r = roots.get(container);
    if (!r) {
      const [get, set] = createSignal(parts, { equals: false });
      container.textContent = ''; // the classic content that was there
      const dispose = render(() => html`<${Part} h=${() => get().older}/><${Index} each=${() => get().items}>${(h) => html`<${Part} h=${h}/>`}<//><${Part} h=${() => get().rest}/>`, container);
      const off = () => { live.delete(off); roots.delete(container); dispose(); };
      live.add(off); scope.effect(() => off); // gone with the screen (a rebuilt chat has a new #msgs) or with this plugin
      r = { set }; roots.set(container, r);
    } else r.set(parts);
  }
  ctx.provide('chat-view', { update }); // first: its removal (which makes the shell redraw classically) must come after the roots are gone
  ctx.effect(() => () => { for (const off of [...live]) off(); });
}
