// Device plugins: optional features that hook into the device core (device.mjs) without the core knowing what they are.
//
// A plugin is an ES module running in the bridge process (no sandbox: it is trusted like the bridge itself). Its default export is a
// factory: create(ctx) -> plugin object. Which plugins load: CR_PLUGINS, comma-separated, default "attachments,secrets,push" minus whatever the owner switched off
// with `plugins-cli.mjs disable <id>` (plugin-state.mjs); empty = none. Each entry is either a name (this folder's `<name>.mjs`) or an absolute path
// to a module elsewhere. Loaded once per process, at import time. (Plugins installed from the coordinator's store are not listed here: the manager,
// plugin-manager.mjs, starts them, live, from their verified files, only after the owner installed and enabled them on this machine.)
//
// ctx (what the core gives a plugin):
//   runs        Map chatId -> run (read it; a run has id, harness, sessionId, cwd, dir, caps (Set), pending (Map), done, write(obj))
//   harness(id) the harness table entry (harnesses.mjs): name, kind, features { hooks, btw, ... }
// Plugins are harness-agnostic by construction: every run's lines look like Claude Code stream-json (ACP harnesses are translated by
// acp-shim.mjs), events and prompts are the same for all, and runConfig's MCP servers and system prompt reach every harness. Only
// `settings` (Claude Code settings: hooks, permissions, autoMode) is limited to harnesses with features.hooks; check `features` in runConfig
// to offer an alternative elsewhere (the secrets plugin does).
//   emit(run, event)   send an event to the run's clients (buffered for replay; goes through every plugin's filterEvent first)
//   CLAUDE, RUNS_DIR, BRIDGE_DIR   the Claude Code binary, the runs folder, the bridge folder
//
// plugin object (every member optional except `name`):
//   name                      short id, e.g. 'secrets'. Also the id of its PWA extension (web/ext/): see clientUI.
//   clientUI                  default true: the plugin is active for a run only if the client that started it loaded the PWA extension
//                             with the same id (the client can show its UI). false: active for every run.
//   legacyCaps: [cap]         old client capabilities that also activate it (clients from before extensions were announced)
//   promptKinds: [kind]       event kinds that are prompts answered by the user (like 'permission'): a replay skips them once answered.
//                             A plugin keeps such a prompt in run.pending with a `type` (typed entries are never treated as permissions).
//   info() -> {}              fields added to the `info` op's reply (how a client finds out the feature is there)
//   runConfig({ id, caps, sessionId, harness, features }) -> { settings?, mcpServers?, systemPrompt? } | null
//                             extra configuration for a new run where the plugin is active (run.plugins = Set of active names). The core merges every
//                             plugin's into one settings object (objects merged, arrays concatenated; Claude Code only), one set of MCP servers
//                             ({ name: { command, args, env } }, given to every harness) and one system prompt addition (after the bridge's own prompt).
//   onRun(run)                a run was created or adopted after a restart
//   onLine(run, line)         each parsed stream-json line of the run (after the core has tracked the session id)
//   reviewPermission(run, toolName, input) -> string | null   veto a permission prompt before the user sees it (the string = why; the agent
//                             is told no). Only asked for runs where the plugin is active.
//   filterEvent(run, event)   may change an event in place before it is buffered or sent (e.g. redaction)
//   onEvent(run, event)       observe an event after every filterEvent ran and it was sent (e.g. push notifications). Also called while
//                             an adopted run is rebuilt after a restart (run.replaying is true then). Must not throw or block.
//   filterPage(sessionId, body) -> body   may rewrite a transcript page before it leaves the device
//   versionTag(sessionId) -> string       appended to a session's cache version (change it when filterPage's output would change)
//   displayInput(toolName, input) -> input   what the approval card shows for a tool call
//   serveFile(query) -> { status, body } | { status, headers, stream? }   answers the core's `file` (signed /api/file links); one plugin only
//   ops: { name: async (params, { signal }) -> { status, body } }   extra device ops (no core op can be overridden)
//   commands: { name: { run(params, { signal }) -> { status, body } } }   commands the PWA's slash bar lists (op `commands`) and runs (op `command`, params { name, params })
//   start()                   background work (sockets, timers); called once, before live runs are adopted
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as PS from '../plugin-state.mjs';
// (which built-ins run: CR_PLUGINS when it is set, else the defaults minus those the owner switched off with `plugins-cli.mjs disable <name>`, see plugin-state.mjs)
const off = (() => { try { return new Set(PS.readState(PS.deviceDir()).disabledBuiltins); } catch { return new Set(); } })();
const NAMES = (process.env.CR_PLUGINS ?? PS.BUILTINS.filter((n) => !off.has(n)).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const factories = [];
for (const n of NAMES) {
  let spec;
  if (path.isAbsolute(n)) spec = pathToFileURL(n).href;
  else if (/^[a-z][a-z0-9-]*$/.test(n) && n !== 'index') spec = `./${n}.mjs`;
  else throw new Error(`CR_PLUGINS: "${n}" is neither a plugin name nor an absolute path`);
  const f = (await import(spec)).default;
  if (typeof f !== 'function') throw new Error(`CR_PLUGINS: ${n} has no default-exported factory`);
  factories.push(f);
}
export const pluginFactories = factories;

// Deep merge for CLI settings contributed by several plugins: objects merge, arrays concatenate, anything else: last wins.
export function mergeSettings(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out = { ...a }; for (const [k, v] of Object.entries(b)) out[k] = Object.hasOwn(out, k) ? mergeSettings(out[k], v) : v; return out;
  }
  return b === undefined ? a : b;
}
