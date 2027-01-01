// Pinwheel plugin kernel, shared by the device, the coordinator and the PWA (plain ES module: no imports, runs in Node and in the browser).
// A small Cordis-style core: everything else is a plugin that hangs its features on a Context and gives them back when it is disposed.
//
//   const root = new Context();
//   const p = root.plugin((ctx, config) => { ctx.provide('greeter', {...}); ctx.on('run/line', fn); ... });  // p.dispose() undoes all of it
//
// Context = a scope. Plugins get a child scope of the one that loaded them. Everything a plugin registers through its ctx (services, event
// listeners, registry entries, timers via ctx.effect) is undone when that scope is disposed, so a plugin can be unloaded, reloaded or
// switched off at run time without a restart.
//
//   provide(name, value) / inject(name) / require(name) / when(names, fn)   services (dependency injection)
//   on(event, fn) and emit / notify / waterfall / bail / collect / parallel   events
//   effect(fn)                    run fn() now; the dispose function it returns runs when this scope is disposed
//   plugin(fn | { name, inject, apply }, config)   load a plugin into a child scope
//   extend(name)                  a child scope (for a plugin's sub-parts, e.g. one per chat)
//   dispose()                     undo everything, children first
//   registry(name)                a keyed table plugins add entries to (ops, commands, UI slots, renderers ...): see createRegistry
//
// Events run their listeners in registration order (= plugin load order). How failures behave depends on what the event is for:
//   emit       strict: a throwing listener throws to the caller (the listeners before it have run). For steps the caller depends on.
//   notify     observers: a throwing listener (or an async one that rejects) is logged, the others still run.
//   waterfall  fn(value, ...args) -> new value (undefined = unchanged). Strict. For filters and rewriters.
//   bail       the first listener result that is not undefined / null wins. Strict. For vetoes.
//   collect    every listener result that is not undefined, as an array. Strict.
//   parallel   async notify: awaits every listener, logs failures.

const idOf = (() => { let n = 0; return () => ++n; })();

export class Context {
  constructor(parent = null, name = 'root', shared = null) {
    this.parent = parent; this.name = name; this.id = idOf();
    this.disposed = false;
    this._down = []; // cleanups, run in reverse order
    this._kids = new Set();
    this._s = shared || parent?._s || { services: new Map(), listeners: new Map(), watchers: new Set(), registries: new Map(), log: (...a) => console.error(...a) };
    if (parent) parent._kids.add(this);
  }

  // ---- scopes
  extend(name = 'scope') { if (this.disposed) throw new Error(`${this.name}: context is disposed`); return new Context(this, `${this.name}/${name}`); }
  // Run fn() now; its return value (a function) is called when this scope is disposed. On a disposed scope the cleanup runs at once: a plugin
  // that keeps registering after an `await` (its scope was disposed meanwhile) leaves nothing behind.
  effect(fn) {
    const down = fn();
    if (typeof down !== 'function') return () => {};
    if (this.disposed) { down(); return () => {}; }
    let done = false; const once = () => { if (done) return; done = true; const i = this._down.indexOf(once); if (i >= 0) this._down.splice(i, 1); down(); };
    this._down.push(once);
    return once;
  }
  dispose() {
    if (this.disposed) return; this.disposed = true;
    for (const k of [...this._kids].reverse()) k.dispose();
    for (const f of this._down.splice(0).reverse()) { try { f(); } catch (e) { this._s.log(`${this.name}: cleanup failed:`, e?.message || e); } }
    this.parent?._kids.delete(this);
  }

  // ---- services
  // One provider per name (a second one throws, unless { replace: true }, which takes over until this scope is disposed and then gives the
  // old one back). Watchers (`when`) are re-checked on every change.
  provide(name, value, { replace = false } = {}) {
    const s = this._s.services, prev = s.get(name);
    if (prev && !replace) throw new Error(`service "${name}" is already provided by ${prev.owner.name}`);
    const entry = { value, owner: this }; s.set(name, entry); this._changed(name);
    return this.effect(() => () => { if (s.get(name) === entry) { if (prev && !prev.owner.disposed) s.set(name, prev); else s.delete(name); this._changed(name); } });
  }
  inject(name) { return this._s.services.get(name)?.value; }
  require(name) { const e = this._s.services.get(name); if (!e) throw new Error(`service "${name}" is not available`); return e.value; }
  has(name) { return this._s.services.has(name); }
  // Run fn(...services) while ALL the named services exist, in its own scope (fn's listeners, providers ... go away when one of them
  // disappears or this scope is disposed). Called again when they come back. fn may return a cleanup.
  when(names, fn) {
    names = [].concat(names); let cur = null, vals = null;
    const stop = () => { if (cur) { const c = cur; cur = null; vals = null; c.dispose(); } };
    const check = () => {
      const now = names.map((n) => this._s.services.get(n)), ok = now.every(Boolean);
      if (cur && (!ok || now.some((e, i) => e.value !== vals[i]))) stop();
      if (!cur && ok && !this.disposed) {
        vals = now.map((e) => e.value); const c = cur = this.extend('when'); // (set `cur` first: fn may provide services that trigger check())
        try { const down = fn.call(c, c, ...vals); if (typeof down === 'function') c.effect(() => down); } catch (e) { this._s.log(`${this.name}: ${names.join('+')}:`, e?.stack || e); stop(); }
      }
    };
    const w = { check }; this._s.watchers.add(w);
    const off = this.effect(() => () => { this._s.watchers.delete(w); stop(); });
    check();
    return off;
  }
  _changed(name) { this._notifyListeners(`service/${name}`); for (const w of [...this._s.watchers]) if (this._s.watchers.has(w)) w.check(); }

  // ---- events
  on(event, fn, { prepend = false } = {}) {
    const l = this._s.listeners, entry = { fn, owner: this };
    const list = l.get(event) || (l.set(event, []), l.get(event));
    prepend ? list.unshift(entry) : list.push(entry);
    return this.effect(() => () => { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); });
  }
  once(event, fn) { const off = this.on(event, (...a) => { off(); return fn(...a); }); return off; }
  _list(event) { return [...(this._s.listeners.get(event) || [])]; } // (a snapshot: listeners may come and go while it runs)
  _notifyListeners(event, ...a) {
    for (const { fn, owner } of this._list(event)) {
      const fail = (e) => this._s.log(`${owner.name}: ${event} failed:`, e?.message || e);
      try { const r = fn.call(owner, ...a); if (r && typeof r.catch === 'function') r.catch(fail); } catch (e) { fail(e); } // (an async listener's rejection too: nothing awaits it)
    }
  }
  emit(event, ...a) { for (const { fn, owner } of this._list(event)) fn.call(owner, ...a); }
  notify(event, ...a) { this._notifyListeners(event, ...a); }
  waterfall(event, value, ...a) { for (const { fn, owner } of this._list(event)) { const r = fn.call(owner, value, ...a); if (r !== undefined) value = r; } return value; }
  bail(event, ...a) { for (const { fn, owner } of this._list(event)) { const r = fn.call(owner, ...a); if (r !== undefined && r !== null) return r; } return undefined; }
  collect(event, ...a) { const out = []; for (const { fn, owner } of this._list(event)) { const r = fn.call(owner, ...a); if (r !== undefined) out.push(r); } return out; }
  async parallel(event, ...a) { await Promise.all(this._list(event).map(async ({ fn, owner }) => { try { await fn.call(owner, ...a); } catch (e) { this._s.log(`${owner.name}: ${event} failed:`, e?.message || e); } })); }
  hasListeners(event) { return (this._s.listeners.get(event)?.length || 0) > 0; }

  // ---- plugins
  // `def` is a function (ctx, config) or { name, inject: [services], apply(ctx, config) }. With `inject` the plugin only runs while all those
  // services exist (and again when they come back). Returns { ctx, name, dispose, ready }: ready resolves when an async apply() finished
  // (and rejects with its error, after the scope has been disposed). A synchronous error in apply() is thrown to the caller, with nothing left behind.
  plugin(def, config) {
    const apply = typeof def === 'function' ? def : def?.apply, name = (typeof def === 'function' ? def.pluginName || def.name : def?.name) || 'plugin';
    if (typeof apply !== 'function') throw new Error('plugin: needs a function or { apply }');
    const scope = this.extend(name), handle = { ctx: scope, name, dispose: () => scope.dispose(), ready: Promise.resolve() };
    const run = (c) => {
      const r = apply.call(c, c, config);
      if (r && typeof r.then === 'function') return r.then((down) => { if (typeof down === 'function') c.effect(() => down); }, (e) => { c.dispose(); throw e; });
      if (typeof r === 'function') c.effect(() => r);
    };
    try {
      if (def.inject?.length) scope.when(def.inject, (c) => { run(c)?.catch?.((e) => scope._s.log(`${name}:`, e?.stack || e)); }); // (errors are logged: nobody awaits a plugin that waits for services)
      else handle.ready = Promise.resolve(run(scope));
    } catch (e) { scope.dispose(); throw e; }
    handle.ready.catch(() => {}); // (the caller decides whether to look: no unhandled rejection either way)
    return handle;
  }

  // ---- registries
  registry(name) { const r = this._s.registries; if (!r.has(name)) r.set(name, createRegistry(name)); return r.get(name); }
  // Convenience for the common shape: add an entry that lives as long as this scope.
  add(registryName, key, value) { return this.effect(() => this.registry(registryName).add(key, value, this)); }
}

// A keyed table with change notifications. Entries are added with an owner scope (see Context.add) and disappear with it.
//   add(key, value) -> remove()      throws on a taken key (two plugins must not fight over one op / command name)
//   get(key), has(key), keys(), entries()  (insertion order)   subscribe(fn) -> off   fn() runs after every change
export function createRegistry(name = 'registry') {
  const map = new Map(), subs = new Set();
  const poke = () => { for (const f of [...subs]) { try { f(); } catch (e) { console.error(`${name}: subscriber failed:`, e?.message || e); } } };
  return {
    name,
    add(key, value) {
      if (map.has(key)) throw new Error(`${name}: "${key}" is already registered`);
      const entry = { value }; map.set(key, entry); poke();
      return () => { if (map.get(key) === entry) { map.delete(key); poke(); } };
    },
    get: (key) => map.get(key)?.value,
    has: (key) => map.has(key),
    keys: () => [...map.keys()],
    entries: () => [...map.entries()].map(([k, e]) => [k, e.value]),
    get size() { return map.size; },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}
