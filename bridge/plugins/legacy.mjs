// Runs a hook-object device plugin (the API documented in index.mjs: create(ctx) -> { name, onRun, filterEvent, ops ... }) on the kernel
// (web/kernel.mjs): every hook becomes a listener of a kernel event, every registration is undone when the plugin's scope is disposed.
// The call order is the load order, exactly as when the core looped over a plugin array.
//
// Kernel events the device core raises (a native plugin listens to these with ctx.on; see index.mjs):
//   start                            ()                       once, before live runs are adopted                          (emit)
//   run/created                      (run)                    a run was created or adopted                                 (emit)
//   run/line                         (run, line)              each parsed stream-json line of a run                        (emit)
//   run/filter                       (run, event)             change an event in place before it is buffered / sent        (emit: a throw drops the event)
//   run/event                        (run, event)             observe the final event after it was sent                    (notify)
//   run/config                       (active, { id, caps, sessionId, harness, features })  -> { settings?, mcpServers?, systemPrompt? }  (collect)
//   permission/review                (run, tool, input)       -> string: veto a permission prompt                          (bail)
//   page/filter                      (body, sessionId)        -> body: rewrite a transcript page                           (waterfall)
//   session/version                  (sessionId)              -> string appended to a session's cache version              (collect)
//   tool/input                       (input, tool)            -> input shown on the approval card                          (waterfall)
//   info                             ()                       -> fields added to the `info` op's reply                     (collect)
// Kernel registries: `ops` (device op name -> async (params, { signal }) -> { status, body }; the core's own ops are registered first, so a plugin
// cannot take their names), `commands` (name -> { run?(params, { signal }) -> { status, body } }: listed by the `commands` op, run by the `command` op),
// `activation` (plugin name -> { clientUI, legacyCaps }).
// A plugin object may also have stop(): called when its scope is disposed (a store plugin being switched off), to undo what start() began.
// Kernel services: `promptKinds` (Set of event kinds that are prompts answered by the user), `file-server` ((query) -> { status, body | headers, stream? }: what the
// core's `file` interface serves; provided by a plugin's serveFile).

// late: the device has already started (a plugin switched on while it runs): its start() is called at once, since the `start` event is past.
export function loadLegacyPlugin(root, factory, legacyCtx, { late = false } = {}) {
  return root.plugin((ctx) => {
    const p = factory(legacyCtx);
    if (!p || typeof p.name !== 'string' || !p.name) throw new Error('plugin: needs a name');
    ctx.name = `plugin ${p.name}`;
    const { name } = p;
    ctx.add('activation', name, { clientUI: p.clientUI, legacyCaps: p.legacyCaps || [] });
    const set = ctx.inject('promptKinds');
    if (set) for (const k of p.promptKinds || []) { if (!set.has(k)) ctx.effect(() => { set.add(k); return () => set.delete(k); }); }
    for (const [op, fn] of Object.entries(p.ops || {})) {
      if (ctx.registry('ops').has(op)) throw new Error(`plugin ${name}: op "${op}" is already taken`);
      ctx.add('ops', op, fn);
    }
    for (const [cmd, c] of Object.entries(p.commands || {})) ctx.add('commands', cmd, c);
    if (p.start) ctx.on('start', () => p.start());
    if (late && p.start) Promise.resolve().then(() => p.start()).catch((e) => ctx._s.log(`plugin ${name}: start failed: ${e?.message || e}`));
    if (p.stop) ctx.effect(() => () => p.stop()); // (optional: undo what start() began, when the plugin is switched off)
    if (p.onRun) ctx.on('run/created', (run) => p.onRun(run));
    if (p.onLine) ctx.on('run/line', (run, line) => p.onLine(run, line));
    if (p.filterEvent) ctx.on('run/filter', (run, o) => { p.filterEvent(run, o); });
    if (p.onEvent) ctx.on('run/event', (run, o) => p.onEvent(run, o));
    if (p.runConfig) ctx.on('run/config', (active, params) => (active.has(name) ? p.runConfig(params) || undefined : undefined));
    if (p.reviewPermission) ctx.on('permission/review', (run, tool, input) => (run.plugins.has(name) ? p.reviewPermission(run, tool, input) || undefined : undefined));
    if (p.filterPage) ctx.on('page/filter', (body, id) => p.filterPage(id, body));
    if (p.versionTag) ctx.on('session/version', (id) => p.versionTag(id) || '');
    if (p.displayInput) ctx.on('tool/input', (input, tool) => p.displayInput(tool, input));
    if (p.info) ctx.on('info', () => p.info() || {});
    if (p.serveFile) ctx.provide('file-server', (q) => p.serveFile(q)); // the core's `file` (signed /api/file links) is answered by this
    ctx.legacy = p;
  });
}
