#!/usr/bin/env node
// The plugin kernel (web/kernel.mjs): scopes, services, events, plugins, registries.   node test/kernel.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context, createRegistry } from '../web/kernel.mjs';
import { loadLegacyPlugin } from '../bridge/plugins/legacy.mjs';

const quiet = () => { const root = new Context(); const logs = []; root._s.log = (...a) => logs.push(a.join(' ')); root.logs = logs; return root; };

test('disposing a plugin undoes its listeners, services and registry entries', () => {
  const root = quiet(), seen = [];
  const p = root.plugin((ctx) => { ctx.provide('svc', 1); ctx.on('e', () => seen.push('p')); ctx.add('ops', 'a', () => 1); });
  root.emit('e'); assert.deepEqual(seen, ['p']); assert.equal(root.inject('svc'), 1); assert.ok(root.registry('ops').has('a'));
  p.dispose();
  root.emit('e'); assert.deepEqual(seen, ['p']); assert.equal(root.inject('svc'), undefined); assert.ok(!root.registry('ops').has('a'));
});

test('children are disposed with their parent, cleanups run in reverse order, each once', () => {
  const root = quiet(), order = [];
  const a = root.extend('a'); a.effect(() => () => order.push('a1')); a.effect(() => () => order.push('a2'));
  const b = a.extend('b'); b.effect(() => () => order.push('b'));
  a.dispose(); a.dispose();
  assert.deepEqual(order, ['b', 'a2', 'a1']); assert.ok(b.disposed);
});

test('services: one provider per name, replace restores the old one, duplicates throw', () => {
  const root = quiet(), a = root.extend('a'), b = root.extend('b');
  a.provide('x', 'A'); assert.throws(() => b.provide('x', 'B'), /already provided/);
  b.provide('x', 'B', { replace: true }); assert.equal(root.inject('x'), 'B');
  b.dispose(); assert.equal(root.inject('x'), 'A');
  a.dispose(); assert.equal(root.inject('x'), undefined); assert.throws(() => root.require('x'), /not available/);
});

test('when(): runs once every service exists, re-runs when they come back, cleans up when one goes away', () => {
  const root = quiet(), trace = [];
  root.when(['a', 'b'], (ctx, a, b) => { trace.push(`up ${a}${b}`); ctx.on('e', () => trace.push('e')); return () => trace.push('down'); });
  assert.deepEqual(trace, []);
  const pa = root.extend('pa'); pa.provide('a', 1);
  const pb = root.extend('pb'); pb.provide('b', 2);
  assert.deepEqual(trace, ['up 12']); root.emit('e'); assert.deepEqual(trace, ['up 12', 'e']);
  pb.dispose(); assert.deepEqual(trace, ['up 12', 'e', 'down']); root.emit('e'); assert.equal(trace.length, 3); // its listener is gone too
  const pb2 = root.extend('pb2'); pb2.provide('b', 3); assert.deepEqual(trace.slice(3), ['up 13']);
  root.provide('z', 0, { replace: true }); assert.equal(trace.length, 4); // unrelated services do not restart it
  pa.provide('zz', 1); assert.equal(trace.length, 4);
});

test('when(): replacing a dependency restarts the consumer with the new value', () => {
  const root = quiet(), trace = [];
  root.provide('x', 1); root.when('x', (c, x) => { trace.push('up' + x); return () => trace.push('down' + x); });
  const r = root.extend('r'); r.provide('x', 2, { replace: true });
  assert.deepEqual(trace, ['up1', 'down1', 'up2']);
});

test('plugin with inject waits for its services', () => {
  const root = quiet(), trace = [];
  const p = root.plugin({ name: 'needs-db', inject: ['db'], apply(ctx) { trace.push('apply ' + ctx.inject('db')); } });
  assert.deepEqual(trace, []);
  root.provide('db', 'D'); assert.deepEqual(trace, ['apply D']);
  p.dispose(); assert.ok(p.ctx.disposed);
});

test('events: emit is strict and ordered, notify isolates failures', () => {
  const root = quiet(), seen = [];
  root.on('e', () => seen.push(1)); root.on('e', () => { throw new Error('boom'); }); root.on('e', () => seen.push(3));
  assert.throws(() => root.emit('e'), /boom/); assert.deepEqual(seen, [1]);
  seen.length = 0; root.notify('e'); assert.deepEqual(seen, [1, 3]); assert.match(root.logs[0], /boom/);
});

test('notify also logs a rejected promise of an async listener (no unhandled rejection)', async () => {
  const root = quiet(); let late = false;
  root.on('e', async () => { await null; throw new Error('async boom'); }); root.on('e', () => { late = true; });
  root.notify('e'); await new Promise((r) => setTimeout(r, 10)); assert.ok(late); assert.match(root.logs[0], /async boom/);
});

test('prepend puts a listener first', () => {
  const root = quiet(), seen = []; root.on('e', () => seen.push('b')); root.on('e', () => seen.push('a'), { prepend: true }); root.emit('e'); assert.deepEqual(seen, ['a', 'b']);
});

test('waterfall threads the value (undefined = unchanged), bail takes the first answer, collect gathers', () => {
  const root = quiet();
  root.on('w', (v, k) => v + k); root.on('w', () => undefined); root.on('w', (v) => v * 2);
  assert.equal(root.waterfall('w', 1, 2), 6);
  root.on('b', () => undefined); root.on('b', () => null); root.on('b', () => 'no'); root.on('b', () => 'later');
  assert.equal(root.bail('b'), 'no'); assert.equal(root.bail('nothing'), undefined);
  root.on('c', () => 1); root.on('c', () => undefined); root.on('c', () => ''); assert.deepEqual(root.collect('c'), [1, '']);
});

test('a listener may remove itself or others while an event runs', () => {
  const root = quiet(), seen = []; let off;
  off = root.on('e', () => { seen.push('once'); off(); }); root.on('e', () => seen.push('other'));
  root.emit('e'); root.emit('e'); assert.deepEqual(seen, ['once', 'other', 'other']);
});

test('parallel awaits async listeners and logs failures', async () => {
  const root = quiet(), seen = [];
  root.on('p', async () => { await null; seen.push('a'); }); root.on('p', async () => { throw new Error('bad'); });
  await root.parallel('p'); assert.deepEqual(seen, ['a']); assert.match(root.logs[0], /bad/);
});

test('registering on a disposed scope (e.g. after an await) leaves nothing behind', async () => {
  const root = quiet(), seen = [];
  const p = root.plugin(async (ctx) => { await new Promise((r) => setTimeout(r, 20)); ctx.on('e', () => seen.push('x')); ctx.add('ops', 'late', 1); ctx.provide('late', 1); });
  p.dispose(); await p.ready; root.emit('e');
  assert.deepEqual(seen, []); assert.ok(!root.registry('ops').has('late')); assert.ok(!root.has('late'));
});

test('a plugin that throws while loading leaves nothing behind; an async one rejects .ready', async () => {
  const root = quiet(), seen = [];
  assert.throws(() => root.plugin((ctx) => { ctx.on('e', () => seen.push(1)); ctx.provide('s', 1); throw new Error('bad config'); }), /bad config/);
  root.emit('e'); assert.deepEqual(seen, []); assert.ok(!root.has('s'));
  const p = root.plugin(async (ctx) => { ctx.on('e', () => seen.push(2)); throw new Error('later'); });
  await assert.rejects(p.ready, /later/); root.emit('e'); assert.deepEqual(seen, []);
});

test('registry: unique keys, change notifications, owner removal', () => {
  const r = createRegistry('cmds'), ticks = [];
  const off = r.subscribe(() => ticks.push(r.keys().join()));
  const rm = r.add('a', 1); r.add('b', 2);
  assert.throws(() => r.add('a', 3), /already registered/);
  rm(); rm(); assert.deepEqual(r.entries(), [['b', 2]]); assert.deepEqual(ticks, ['a', 'a,b', 'b']);
  off(); r.add('c', 3); assert.equal(ticks.length, 3);
});

test('a plugin given an object without apply() is refused', () => {
  assert.throws(() => quiet().plugin({ name: 'x' }), /needs a function/);
});

test('legacy plugin loader: a plugin cannot take an op that is already registered, and leaves nothing behind when refused', () => {
  const root = quiet(); root.add('ops', 'info', () => 1);
  assert.throws(() => loadLegacyPlugin(root, () => ({ name: 'greedy', ops: { mine: () => 2, info: () => 3 }, filterEvent() {} }), {}), /op "info" is already taken/);
  assert.ok(!root.registry('ops').has('mine'), 'its other op was undone'); assert.ok(!root.hasListeners('run/filter')); assert.ok(!root.registry('activation').has('greedy'));
  assert.throws(() => loadLegacyPlugin(root, () => ({}), {}), /needs a name/);
});

test('legacy plugin loader: disposing unloads every hook, op, command and prompt kind', () => {
  const root = quiet(), kinds = new Set(['permission']); root.provide('promptKinds', kinds);
  const h = loadLegacyPlugin(root, () => ({ name: 'p', promptKinds: ['x', 'permission'], ops: { a: 1 }, commands: { c: {} }, onRun() {}, reviewPermission() {}, info: () => ({}) }), {});
  assert.ok(kinds.has('x') && root.hasListeners('run/created') && root.registry('commands').has('c') && root.registry('ops').has('a'));
  h.dispose();
  assert.deepEqual([...kinds], ['permission'], 'a kind the core already had is not removed'); assert.ok(!root.hasListeners('run/created') && !root.hasListeners('permission/review') && !root.hasListeners('info'));
  assert.ok(!root.registry('commands').has('c') && !root.registry('ops').has('a') && !root.registry('activation').has('p'));
});
