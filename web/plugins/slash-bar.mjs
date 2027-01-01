// The suggestion bar above the composer: the client's own commands (`commands` registry) plus the agent's (from the bridge), filtered by what is
// typed after a leading "/". Fills the `composer-slash` slot; its container is the shell's #slashbar element (hidden when there is nothing to show).
import { createSignal, createMemo, createEffect, For, onCleanup } from 'solid-js';
import html from 'solid-js/html';

export default function slashBar(ctx) {
  const commands = ctx.registry('commands'), { get: device } = ctx.require('deviceCommands');
  function SlashBar(p) { // p: { ta, grow, load, container }
    const [value, setValue] = createSignal(p.ta.value), sync = () => setValue(p.ta.value);
    p.ta.addEventListener('input', sync); onCleanup(() => p.ta.removeEventListener('input', sync));
    const [cmds, setCmds] = createSignal(commands.keys());
    onCleanup(commands.subscribe(() => setCmds(commands.keys())));
    const typed = createMemo(() => value().match(/^\/([\w:-]*)$/));
    createEffect(() => { if (typed()) p.load?.().then((fresh) => fresh && p.ta.value.startsWith('/') && sync()); }); // the agent's list is fetched on demand
    const hits = createMemo(() => {
      const m = typed(); if (!m) return [];
      const q = m[1].toLowerCase(), all = [...new Set([...cmds(), ...device()])];
      return all.filter((n) => n.toLowerCase().startsWith(q)).concat(all.filter((n) => !n.toLowerCase().startsWith(q) && n.toLowerCase().includes(q))).slice(0, 12);
    });
    createEffect(() => { p.container.hidden = !hits().length; });
    const pick = (n) => { p.ta.value = `/${n} `; p.grow(); p.ta.dispatchEvent(new Event('input')); p.ta.focus(); };
    return html`<${For} each=${hits}>${(n) => html`<button type="button" onClick=${() => pick(n)}>/${n}</button>`}<//>`;
  }
  ctx.add('slot:composer-slash', 'slash-bar', { component: SlashBar });
}
