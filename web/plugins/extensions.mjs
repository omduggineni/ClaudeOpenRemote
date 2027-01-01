// Loads the UI halves of the bridge plugins (web/ext/index.mjs: secrets, push ...) as kernel plugins: each one is a scope of its own, registers
// itself in the `extensions` registry (which the app shell reads for events, prompt kinds and the announced ids) and is undone when disposed.
// The extension API itself (factory(host) -> { id, name, available, events, promptKinds, menu, onCancel, onLeave }) is documented in app.js.
export default async function extensions(ctx) {
  const host = ctx.require('host');
  let mods = {}; try { mods = await import('/ext/index.mjs'); } catch (e) { console.error('extensions failed to load', e); }
  for (const [key, factory] of Object.entries(mods)) {
    try {
      ctx.plugin((c) => {
        const x = factory({ api: host.api, call: host.call, esc: host.esc, state: host.state });
        if (!x) return;
        c.add('extensions', x.id || key, x);
        if (x.dispose) c.effect(() => () => x.dispose());
      });
    } catch (e) { console.error('extension failed to start', e); } // a broken extension is skipped; the app runs without it
  }
}
