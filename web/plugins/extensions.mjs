// The app side of the computers' plugins (web/ext/*: secrets, push ...). Each one is a plugin of its own (`secrets`, `push`: ext-secrets.mjs, ext-push.mjs),
// so it can be switched off on its own from Settings; this module is what they stand on, and holds the helper they share.
// An extension module default-exports a factory (host) -> extension ({ id, name, available, events, promptKinds, menu, onCancel, onLeave }), see app.js.
// It registers itself in the kernel's `extensions` registry (which the app shell reads for events, prompt kinds and the announced ids), and is undone when disposed.
export async function loadExtension(ctx, path, key) {
  const host = ctx.require('host');
  let mod; try { mod = await import(path); } catch (e) { console.error(`extension ${key} failed to load`, e); return; }
  try {
    ctx.plugin((c) => {
      const x = mod.default({ api: host.api, call: host.call, esc: host.esc, state: host.state });
      if (!x) return;
      c.add('extensions', x.id || key, x);
      if (x.dispose) c.effect(() => () => x.dispose());
    });
  } catch (e) { console.error(`extension ${key} failed to start`, e); } // a broken extension is skipped; the app runs without it
}
export default function extensions() {}
