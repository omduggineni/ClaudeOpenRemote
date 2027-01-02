// Solid (vendored in /vendor, mapped by the import map in index.html) as the PWA's UI layer for plugins, and the slot mechanism.
// A slot is a named place in the app shell (a DOM element it owns) that plugins fill: `ctx.add('slot:<name>', key, entry)` where entry is
//   { component(props) }     a Solid component (return html`...`), or
//   { mount(el, props) -> dispose }   plain DOM (any framework), given a container element
//   order?                   lower first (default 0)
// The shell mounts a slot with host.mountSlot(name, el, props) (see app.js); entries that arrive or go later appear and disappear live.
// Provides: `ui` { mountSlot(name, el, props, scope) -> dispose, fromRegistry(reg) -> accessor (call inside a component) },
//           `deviceCommands` { get(), set(list) }: the agent's slash command names for the chat on screen (a Solid signal the shell fills).
import { createSignal, createRoot, For, onCleanup } from 'solid-js';
import { render, Dynamic } from 'solid-js/web';
import html from 'solid-js/html';

export default function solidUI(ctx) {
  const fromRegistry = (reg) => {
    const [v, set] = createSignal(reg.entries(), { equals: false });
    onCleanup(reg.subscribe(() => set(reg.entries())));
    return v;
  };
  const Mounted = (p) => { // a non-Solid entry: give it a container
    const d = document.createElement('span'); d.style.display = 'contents';
    const off = p.entry.mount(d, p.props); onCleanup(() => { try { off?.(); } catch (e) { console.error('slot entry cleanup failed', e); } });
    return d;
  };
  // (solid-js/html calls a zero-argument function given as a prop, as a reactive accessor, so a `() => html...` component would reach Dynamic as its result and draw nothing: wrap it in a function that takes props)
  const Entry = (p) => (p.entry.component ? html`<${Dynamic} component=${(props) => p.entry.component(props)} ...${p.props}/>` : html`<${Mounted} entry=${p.entry} props=${p.props}/>`);
  function mountSlot(name, el, props = {}, scope = ctx) {
    if (!el) return () => {};
    const reg = ctx.registry(`slot:${name}`);
    const dispose = render(() => {
      const entries = fromRegistry(reg);
      const sorted = () => entries().map(([, e]) => e).sort((a, b) => (a.order || 0) - (b.order || 0));
      return html`<${For} each=${sorted}>${(e) => html`<${Entry} entry=${e} props=${{ ...props, container: el }}/>`}<//>`;
    }, el);
    return scope.effect(() => dispose);
  }
  const [get, set] = createSignal([]);
  ctx.provide('ui', { mountSlot, fromRegistry });
  ctx.provide('deviceCommands', { get, set });
}
