// The PWA's plugin list. The app shell (app.js) draws nothing by itself: the screens (screen-*), the message box, markdown ... are all plugins, so with none loaded the page is empty.
// The PWA's plugin list, loaded by boot.mjs in this order (a plugin's `deps` must come before it). Each entry:
//   name, title, description   shown on the Settings page
//   load()                     dynamic import of the module
//   deps: [names]              plugins it needs: turning one off turns its dependents off, turning one on turns its deps on
//   essential                  also loads in safe mode (?safe=1, or automatically after 3 boots that never reached the first screen);
//                              everything else is off there, so a broken plugin can never make the app unusable
//   locked                     cannot be switched off from Settings (the page itself and what it stands on, and the client's own commands)
// Which plugins the user switched off is kept in localStorage (`plugins.off`, see boot.mjs); the Settings page changes it and applies it live.
// A plugin's name here is also its id in the coordinator's list: a computer plugin with the same id (attachments, secrets, push) and this one are ONE row in Settings
// and one switch turns both off. Plugins installed on the coordinator that have a web part are added at run time (boot.mjs syncRemote); their names are reserved (plugin-bundle.mjs).
// A plugin module default-exports a function (ctx, host) or { name, apply(ctx) }, ctx being its scope of the kernel (web/kernel.mjs):
//   ctx.require('host')     the app shell's services: api, call, esc, state, app (internals for commands) -- see app.js setup()
//   ctx.require('plugins-manager')   list / enable / disable / reset / subscribe (boot.mjs)
//   ctx.registry(name)      'commands' (slash commands the client handles itself), 'extensions' (the bridge-plugin UIs of web/ext), 'renderers'
//                           (draw a message / tool card), 'md-blocks' (line blocks of the markdown renderer: { re, html(...match) }), and the 'slot:<name>' registries: 'slot:composer-slash' (the bar above the composer), 'slot:composer-tools' (buttons in the message box's row, left), 'slot:composer-actions' (right, next to Send), 'screens' (the screens: { order, match(S), show() }), 'md-fences' (code block renderer), 'slot:composer-thumbs' (the strip above the text),
//                           'slot:chat-actions' (chat header), 'slot:home-actions' (home header)
//   ctx.add(registry, key, value), ctx.on(event, fn), ctx.provide(service, value)   all undone when the plugin is disposed
// To add a plugin: put the module here and add an entry below (and its path to SHELL in sw.js so it works offline).
export const PLUGINS = [
  { name: 'solid-ui', title: 'Solid UI layer', description: 'Draws the other plugins\u2019 screens (slots). Vendored Solid, no build step.', locked: true, load: () => import('/plugins/solid-ui.mjs') },
  { name: 'markdown', title: 'Markdown', description: 'Formats the agent\u2019s replies: paragraphs, lists, tables, inline code. Off: messages show as plain text.', essential: true, load: () => import('/plugins/markdown.mjs') },
  { name: 'code-blocks', title: 'Code blocks', description: 'Code in replies as cards with a language label, a Copy button and syntax colours.', deps: ['markdown'], load: () => import('/plugins/code-blocks.mjs') },
  { name: 'composer', title: 'Message box', description: 'The text box, Send / Stop and the bar for / commands. Off: chats have no way to write a message.', essential: true, load: () => import('/plugins/composer.mjs') },
  { name: 'options', title: 'Model & permissions', description: 'The button in the message box for the agent, model, effort and permission mode.', deps: ['solid-ui', 'composer'], load: () => import('/plugins/options.mjs') },
  { name: 'voice', title: 'Voice', description: 'Dictation and hands-free voice mode (the mic and waveform buttons).', deps: ['solid-ui', 'composer'], load: () => import('/plugins/voice.mjs') },
  { name: 'screen-setup', title: 'Sign-in screen', description: 'The first screen: the bridge token, or sign-in with Tailscale.', essential: true, locked: true, load: () => import('/plugins/screen-setup.mjs') },
  { name: 'screen-home', title: 'Home screen', description: 'The list of sessions, search, the computer and folder pills and the new-chat box.', essential: true, locked: true, load: () => import('/plugins/screen-home.mjs') },
  { name: 'screen-chat', title: 'Chat screen', description: 'A conversation: messages, tool cards, approvals and questions, loading earlier messages.', essential: true, locked: true, load: () => import('/plugins/screen-chat.mjs') },
  { name: 'builtin-commands', title: 'Built-in commands', description: '/btw, /model, /effort, /clear and /new, handled by the app itself.', essential: true, locked: true, load: () => import('/plugins/builtin-commands.mjs') },
  { name: 'extensions', title: 'Computer plugin screens', description: 'What the computer plugins\u2019 app sides (secrets, notifications) stand on. Off: they go too.', load: () => import('/plugins/extensions.mjs') },
  { name: 'secrets', title: 'Secrets', description: 'The app side of the computer\u2019s secrets plugin: the dialog where you give the agent a secret, and the list of saved ones.', deps: ['extensions'], load: () => import('/plugins/ext-secrets.mjs') },
  { name: 'push', title: 'Notifications', description: 'The app side of the computer\u2019s notifications plugin: the \ud83d\udd14 dialog that turns Web Push on for this phone.', deps: ['extensions'], load: () => import('/plugins/ext-push.mjs') },
  { name: 'slash-bar', title: 'Command suggestions', description: 'The bar of matching commands above the message box when you type a /.', deps: ['solid-ui'], load: () => import('/plugins/slash-bar.mjs') },
  { name: 'extensions-menu', title: '\ud83e\udde9 menu', description: 'The puzzle-piece button in a chat with the computer plugins\u2019 actions (secrets, notifications).', deps: ['solid-ui', 'extensions'], load: () => import('/plugins/extensions-menu.mjs') },
  { name: 'attachments', title: 'Attachments', description: 'Files the agent sends you (cards, a viewer, downloads) and the \ud83d\udcce button to send it photos.', deps: ['solid-ui', 'composer'], load: () => import('/plugins/attachments.mjs') },
  { name: 'chat-messages', title: 'Incremental chat view', description: 'Draws a chat\u2019s messages with Solid and only redraws the ones that changed (keeps your scroll, selection and open tool cards).', deps: ['solid-ui'], load: () => import('/plugins/chat-messages.mjs') },
  { name: 'settings', title: 'Settings page', description: 'This page.', locked: true, deps: ['solid-ui'], load: () => import('/plugins/settings.mjs') },
];
