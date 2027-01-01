// Harnesses: the agent CLIs Pinwheel can drive on this computer. Everything harness-specific lives in this table; the rest of the
// device core (device.mjs) and every plugin see one shape:
//   - a run's process speaks Claude Code's stream-json on stdout/stdin. Claude Code does so natively; every other harness is driven over the
//     Agent Client Protocol (ACP, JSON-RPC on stdio) through bridge/acp-shim.mjs, which translates both ways. So the runner, the run view,
//     permission prompts, replay after a bridge restart and the plugin hooks (onLine, filterEvent, onEvent...) need no per-harness code.
//   - session ids: Claude Code's are bare UUIDs (unchanged, so existing links and caches keep working); any other harness's are prefixed
//     with its id, e.g. `opencode:ses_abc…`, `antigravity:9e86…` (Antigravity also uses UUIDs, so the prefix is what tells them apart).
//   - history: Claude Code's transcripts are read from ~/.claude/projects (device.mjs); ACP harnesses are asked (session/list, session/load)
//     by acp-store.mjs.
//
// An ACP harness entry:
//   bin, args          how to start its ACP server
//   env(o)             extra environment for the agent process (o = { permissionMode, promptFile, mcpNames: the plugins' MCP server names })
//   newMeta(o)         `_meta` sent with session/new | load | resume (o = { systemPrompt })
//   promptViaFile      true: the system prompt is handed over as a file (see env); false: via newMeta
//   mode(permissionMode) -> { setMode?: modeId, configMode?: value }   how a Pinwheel permission mode maps onto the harness's own modes
//   models()           -> [{ id, name }] (from its CLI; cached)
// CR_HARNESSES (comma list, default: every known one) limits which are offered; a harness whose binary is missing is left out.
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const CLAUDE = process.env.CLAUDE_BIN || '/opt/homebrew/bin/claude';

// Pinwheel permission modes (Claude Code's names) -> OpenCode permission rules. OpenCode runs everything without asking by default, so the
// rules are always sent: "default" must really ask.
const OPENCODE_PERMS = {
  default: { edit: 'ask', bash: 'ask', webfetch: 'ask' },
  acceptEdits: { edit: 'allow', bash: 'ask', webfetch: 'ask' },
  plan: { edit: 'ask', bash: 'ask', webfetch: 'ask' },
  auto: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
  bypassPermissions: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
};

function listModels(bin, args, parse) {
  return new Promise((resolve) => execFile(bin, args, { timeout: 30000, env: process.env }, (e, out) => resolve(e ? [] : parse(String(out)))));
}

export const HARNESSES = {
  claude: {
    id: 'claude', name: 'Claude Code', color: '#D97757', kind: 'claude', bin: CLAUDE,
    features: { btw: true, effort: true, questions: true, hooks: true },
    // the model picker's choices (aliases the CLI accepts)
    models: async () => [{ id: 'sonnet', name: 'Sonnet 5.5' }, { id: 'opus', name: 'Opus 5.5' }, { id: 'haiku', name: 'Haiku 5.5' }],
  },
  opencode: {
    id: 'opencode', name: 'OpenCode', color: '#E8E6E3', kind: 'acp', bin: process.env.OPENCODE_BIN || '/opt/homebrew/bin/opencode', args: ['acp'],
    features: { btw: false, effort: false, questions: false, hooks: false },
    promptViaFile: true,
    // MCP tools (called from OpenCode's `execute` code tool) are only gated by `<server>_*` rules: plugin tools ask unless the mode is auto
    env: ({ permissionMode, promptFile, mcpNames = [] }) => {
      const base = OPENCODE_PERMS[permissionMode] || OPENCODE_PERMS.acceptEdits, free = base.bash === 'allow';
      const mcp = Object.fromEntries(mcpNames.filter((n) => /^[\w-]+$/.test(n)).map((n) => [`${n}_*`, free ? 'allow' : 'ask']));
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { ...base, ...mcp }, ...(promptFile ? { instructions: [promptFile] } : {}) }) };
    },
    newMeta: () => undefined,
    mode: (m) => ({ configMode: m === 'plan' ? 'plan' : 'build' }),
    models: () => listModels(process.env.OPENCODE_BIN || '/opt/homebrew/bin/opencode', ['models'],
      (out) => out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l)).map((id) => ({ id, name: id.split('/').slice(1).join('/') }))),
  },
  antigravity: {
    id: 'antigravity', name: 'Antigravity', color: '#4285F4', kind: 'acp', bin: process.env.AGY_BIN || '/opt/homebrew/bin/agy', args: ['acp'],
    features: { btw: false, effort: false, questions: false, hooks: false },
    promptViaFile: false,
    env: () => ({}),
    newMeta: ({ systemPrompt }) => (systemPrompt ? { antigravity: { systemPrompt: { append: systemPrompt } } } : undefined),
    mode: (m) => ({ setMode: { default: 'default', acceptEdits: 'accept-edits', auto: 'auto', plan: 'plan', bypassPermissions: 'auto' }[m] || 'accept-edits' }),
    models: () => listModels(process.env.AGY_BIN || '/opt/homebrew/bin/agy', ['models'],
      (out) => out.split('\n').map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0])).map(([id, name]) => ({ id, name: name.trim() }))),
  },
};

const WANT = (process.env.CR_HARNESSES ?? Object.keys(HARNESSES).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
export const enabled = () => WANT.filter((id) => HARNESSES[id] && fs.existsSync(HARNESSES[id].bin)).map((id) => HARNESSES[id]);
export const harness = (id) => (WANT.includes(id) ? HARNESSES[id] : null);

// ---- session ids
const UUID = /^[0-9a-f-]{36}$/i, RAW = /^[\w.-]{1,128}$/;
// -> { h: harness id, raw: the harness's own id } | null (bare UUID = Claude Code)
export function parseSid(id) {
  if (typeof id !== 'string') return null;
  if (UUID.test(id)) return { h: 'claude', raw: id };
  const i = id.indexOf(':'); if (i < 1) return null;
  const h = id.slice(0, i), raw = id.slice(i + 1);
  return HARNESSES[h] && h !== 'claude' && RAW.test(raw) ? { h, raw } : null;
}
export const makeSid = (h, raw) => (h === 'claude' ? raw : `${h}:${raw}`);

// ---- what the `info` op tells clients (models cached; refreshed in the background)
const modelCache = new Map();
export async function refreshModels() {
  for (const h of enabled()) { try { const m = await h.models(); if (m.length) modelCache.set(h.id, m); } catch {} }
}
export const describe = () => enabled().map((h) => ({ id: h.id, name: h.name, color: h.color, models: modelCache.get(h.id) || [], features: h.features }));
