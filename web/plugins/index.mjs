// The PWA's plugin list, loaded by boot.mjs in this order. `essential` ones also load in safe mode (?safe=1, or automatically after 3 boots
// that never reached the first screen): everything else is switched off there, so a broken plugin can never leave the app unusable.
// A plugin module default-exports a function (ctx, host) or { name, apply(ctx) }, ctx being its scope of the kernel (web/kernel.mjs):
//   ctx.require('host')     the app shell's services: api, call, esc, state, app (internals for commands) -- see app.js setup()
//   ctx.registry(name)      'commands' (slash commands the client handles itself), 'extensions' (the bridge-plugin UIs of web/ext), and the
//                           'slot:<name>' registries: 'slot:composer-slash' (the bar above the composer), 'slot:chat-actions' (chat header)
//   ctx.add(registry, key, value), ctx.on(event, fn), ctx.provide(service, value)   all undone when the plugin is disposed
// To add a plugin: put the module here and add a line below (and its path to SHELL in sw.js so it works offline).
export const PLUGINS = [
  { name: 'solid-ui', essential: false, load: () => import('/plugins/solid-ui.mjs') },           // Solid + slot mounting (vendored in /vendor, import map in index.html)
  { name: 'builtin-commands', essential: true, load: () => import('/plugins/builtin-commands.mjs') }, // /btw /model /effort /clear /new
  { name: 'extensions', essential: false, load: () => import('/plugins/extensions.mjs') },       // web/ext/*: the UI halves of the bridge plugins (secrets, push)
  { name: 'slash-bar', essential: false, load: () => import('/plugins/slash-bar.mjs') },         // command suggestions above the composer
  { name: 'extensions-menu', essential: false, load: () => import('/plugins/extensions-menu.mjs') }, // the 🧩 menu in the chat header
];
