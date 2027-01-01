// Secret vault + policy for the "request a secret" feature (see README → Secrets).
//
// Threat model: the agent runs arbitrary shell as the same OS user, so nothing here is a hard boundary. The goal is that the
// value never reaches the model *accidentally or lazily*: it is typed into a dialog, stored encrypted, injected into Bash
// at execution time (never written into the command text / transcript), and scrubbed from every tool result.
// It cannot stop a deliberately adversarial agent from sending the value to a host of its choice while making an API call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// ---------------------------------------------------------------- names
const NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BAD_NAMES = /^(PATH|HOME|SHELL|USER|LOGNAME|PWD|OLDPWD|TMPDIR|IFS|CDPATH|GLOBIGNORE|ENV|BASH_ENV|BASH_FUNC_.*|SHELLOPTS|BASHOPTS|PS[0-9]|PROMPT_COMMAND|PROMPT|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHON.*|PERL5?LIB|PERL5?OPT|RUBY(LIB|OPT)|CLAUDE.*|CR_.*|__CR.*|ZDOTDIR|FPATH|HISTFILE|TERM|LANG|LC_.*|SSH_AUTH_SOCK|GIT_(SSH|ASKPASS|EXEC_PATH|CONFIG.*)|EDITOR|VISUAL|PAGER)$/;
export function validateName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return 'name must look like an environment variable: A-Z, 0-9, _ (e.g. GITHUB_TOKEN)';
  if (BAD_NAMES.test(name)) return `${name} is reserved (it would change how commands run); pick a different name`;
  return null;
}
export const validateValue = (v) => (typeof v !== 'string' || !v.length || v.length > 65536 || v.includes('\0')) ? 'invalid value' : null;

// ---------------------------------------------------------------- encrypted vault
// Where things live: the KEY stays on this computer (DIR/vault.key, mode 0600, made on first use); the encrypted vault (AES-256-GCM) is kept by
// the coordinator half (coordinator-plugins/vault.mjs), which only ever sees ciphertext. Neither half alone can read a secret, and no OS keychain
// is involved. Standalone, the coordinator half runs in the same process; behind a separate coordinator it is reached over the device link.
const DIR = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote');
const AAD = Buffer.from('claude-remote-vault/2');
export const TMP_DIR = path.join(DIR, 'tmp'); // capture files of in-flight Bash commands (raw output until the EXIT trap filters it): private, swept when stale

function loadKey() {
  const keyFile = path.join(DIR, 'vault.key');
  try { const k = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'); if (k.length === 32) return k; } catch {}
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return key;
}
// Vaults written before the coordinator kept them were encrypted with a key in the macOS keychain. Read once, only to import such a file.
function legacyKeychainKey() {
  if (process.platform !== 'darwin') return null;
  try { return Buffer.from(execFileSync('security', ['find-generic-password', '-s', 'claude-remote-vault', '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(), 'hex'); } catch { return null; }
}
function seal(key, data) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv); c.setAAD(AAD);
  const enc = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  return JSON.stringify({ v: 2, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: enc.toString('base64') });
}
function unseal(key, blob) { // throws when the key is wrong or the blob was changed
  const raw = JSON.parse(blob), d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64')); d.setAuthTag(Buffer.from(raw.tag, 'base64'));
  if (raw.v === 2) d.setAAD(AAD);
  return JSON.parse(Buffer.concat([d.update(Buffer.from(raw.data, 'base64')), d.final()]).toString('utf8'));
}

// The vault is held in memory and used synchronously; the encrypted copy is synced to the coordinator in the background.
//   coordinator  { call(op, params) -> { status, body } } (device.mjs ctx.coordinator); without one the vault is in memory only
//   file         where an older vault.enc sits: imported (once) when the coordinator has none yet, then renamed vault.enc.imported
// Entries saved before the first successful sync (coordinator unreachable) are kept in memory and uploaded when it answers: the vault never
// uploads before it has read what the coordinator holds, so it cannot overwrite it with a partial copy.
export class Vault {
  constructor({ coordinator = null, file = path.join(DIR, 'vault.enc'), onLoaded = null, retryMs = 5000 } = {}) {
    this.coordinator = coordinator; this.file = file; this.onLoaded = onLoaded; this.retryMs = retryMs;
    this.mem = new Map(); this.rev = 0; // sessionKey -> Map(name -> { value, desc, at, persist })
    this.loaded = false; this.dirty = false; this.flushing = false; this.timer = null; this.deleted = new Set(); this.warned = false; this.key = null;
    fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(DIR, 0o700); } catch {}
  }
  // Reads the vault from the coordinator and merges it in (entries already in memory win); retries until the coordinator answers.
  async load() {
    if (this.loaded) return; if (!this.coordinator) return;
    let r; try { r = await this.coordinator.call('vault.get', {}); } catch (e) { r = { status: 503, body: { error: e.message } }; }
    if (r?.status !== 200) {
      if (r?.status === 404 && !this.warned) { this.warned = true; console.warn('secrets: the coordinator has no vault plugin; saved secrets stay in memory until it does (retrying)'); }
      else if (r?.status !== 404 && r?.status !== 503) console.error(`secrets: vault get failed (${r?.status} ${r?.body?.error || ''})`);
      return this.retry('load');
    }
    this.key ||= loadKey();
    let remote = null, imported = false;
    if (r.body.blob) { try { remote = unseal(this.key, r.body.blob); } catch (e) { console.error(`secrets: the coordinator's vault cannot be read with this computer's key (${e.message}); starting empty (the coordinator keeps the old copy as .prev)`); } }
    else if (fs.existsSync(this.file)) { // an older local vault: import it
      try { const blob = fs.readFileSync(this.file, 'utf8'); for (const get of [() => this.key, legacyKeychainKey]) { const k = get(); if (!k) continue; try { remote = unseal(k, blob); imported = true; break; } catch {} } if (!imported) console.error(`secrets: could not decrypt ${this.file}; leaving it alone`); } catch (e) { console.error(`secrets: could not read ${this.file}: ${e.message}`); }
    }
    for (const [sid, ents] of Object.entries(remote || {})) for (const [n, e] of Object.entries(ents)) {
      if (this.deleted.has(`${sid}\0${n}`) || this.mem.get(sid)?.has(n)) continue;
      if (!this.mem.has(sid)) this.mem.set(sid, new Map());
      this.mem.get(sid).set(n, { ...e, persist: true });
    }
    this.loaded = true; this.deleted.clear(); this.rev++;
    if (imported) { this.dirty = true; this.afterImport = true; }
    this.onLoaded?.();
    if (this.dirty || imported) this.flush();
  }
  retry(what) { if (this.timer) return; this.timer = setTimeout(() => { this.timer = null; (what === 'load' ? this.load() : this.flush()); }, this.retryMs); this.timer.unref?.(); }
  entries(sid) { return [...(this.mem.get(sid) || [])].map(([name, e]) => ({ name, ...e })); }
  has(sid) { return !!this.mem.get(sid)?.size; }
  hasName(sid, name) { return !!this.mem.get(sid)?.has(name); }
  set(sid, name, { value, desc = '', persist = true }) {
    if (!this.mem.has(sid)) this.mem.set(sid, new Map());
    this.mem.get(sid).set(name, { value, desc: String(desc).slice(0, 300), at: Date.now(), persist }); this.deleted.delete(`${sid}\0${name}`); this.rev++; this.save();
  }
  delete(sid, name) { const m = this.mem.get(sid); if (!m?.delete(name)) return false; if (!m.size) this.mem.delete(sid); if (!this.loaded) this.deleted.add(`${sid}\0${name}`); this.rev++; this.save(); return true; }
  copy(from, to) { // a resumed session can come back under a new session id: carry its secrets along
    const m = this.mem.get(from); if (!m || from === to) return;
    if (!this.mem.has(to)) this.mem.set(to, new Map());
    for (const [n, e] of m) if (!this.mem.get(to).has(n)) this.mem.get(to).set(n, e);
    this.rev++; this.save();
  }
  save() { this.dirty = true; if (this.loaded) this.flush(); } // (before the first load: uploaded right after it)
  async flush() {
    if (!this.coordinator || !this.loaded || this.flushing) return;
    this.flushing = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const data = {};
        for (const [sid, m] of this.mem) { const o = {}; for (const [n, e] of m) if (e.persist) o[n] = { value: e.value, desc: e.desc, at: e.at }; if (Object.keys(o).length) data[sid] = o; }
        let r; try { r = await this.coordinator.call('vault.put', { blob: Object.keys(data).length ? seal(this.key ||= loadKey(), data) : null }); } catch (e) { r = { status: 503, body: { error: e.message } }; }
        if (r?.status !== 200) { this.dirty = true; console.error(`secrets: could not store the vault at the coordinator (${r?.status} ${r?.body?.error || ''}); retrying`); return this.retry('flush'); }
        if (this.afterImport) { this.afterImport = false; try { fs.renameSync(this.file, this.file + '.imported'); console.log(`secrets: imported ${this.file} into the coordinator's vault (kept as ${path.basename(this.file)}.imported)`); } catch {} }
      }
    } finally { this.flushing = false; }
  }
}

// ---------------------------------------------------------------- redaction
const b64 = (buf) => buf.toString('base64');
// base64 substrings that are stable wherever the value sits in a longer string (3 byte alignments, ends trimmed)
function b64Variants(v) {
  const out = [], bytes = Buffer.from(v, 'utf8');
  for (let k = 0; k < 3; k++) {
    let s = b64(Buffer.concat([Buffer.alloc(k), bytes])).replace(/=+$/, '');
    s = s.slice(k === 0 ? 0 : k === 1 ? 2 : 3);
    const r = (k + bytes.length) % 3; if (r) s = s.slice(0, -1); // last char depends on the following byte
    out.push(s, s.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return out;
}
function variants(v) {
  const set = new Set([v]);
  if (v.length >= 3) {
    set.add(JSON.stringify(v).slice(1, -1)); set.add(v.replace(/'/g, "'\\''")); set.add(encodeURIComponent(v)); set.add(encodeURIComponent(v).toLowerCase());
    set.add(encodeURIComponent(v).replace(/%20/g, '+')); set.add(escape(v)); set.add([...v].reverse().join(''));
    const hex = Buffer.from(v, 'utf8').toString('hex'); set.add(hex); set.add(hex.toUpperCase());
    const full = b64(Buffer.from(v, 'utf8')); set.add(full); set.add(full.replace(/=+$/, '')); set.add(full.replace(/\+/g, '-').replace(/\//g, '_'));
    for (const s of b64Variants(v)) if (s.length >= 8) set.add(s);
    if (v.includes('\n')) for (const line of v.split(/\r?\n/)) if (line.trim().length >= 8) set.add(line.trim());
  }
  return [...set].filter((s) => s.length >= 4);
}
// -> [[needle, replacement], ...] longest first
export function patternsFor(entries) {
  const seen = new Set(), pats = [];
  for (const e of entries) for (const s of variants(e.value)) if (!seen.has(s)) { seen.add(s); pats.push([s, `[SECRET:${e.name}]`]); }
  return pats.sort((a, b) => b[0].length - a[0].length);
}
export function redactString(s, pats) { for (const [n, r] of pats) if (s.includes(n)) s = s.split(n).join(r); return s; }
// walk any JSON-ish value, scrubbing string leaves (object shape is preserved); returns { value, changed }
export function scrubDeep(val, pats) {
  let changed = false;
  const go = (x) => {
    if (typeof x === 'string') { const y = redactString(x, pats); if (y !== x) changed = true; return y; }
    if (Array.isArray(x)) return x.map(go);
    if (x && typeof x === 'object') { const o = {}; for (const [k, v] of Object.entries(x)) o[k] = go(v); return o; }
    return x;
  };
  const value = pats.length ? go(val) : val;
  return { value, changed };
}
export function makeScrubber(vault) { // cached per session until the vault changes
  const cache = new Map();
  return (sid) => {
    if (!sid || !vault.has(sid)) return [];
    const c = cache.get(sid); if (c && c.rev === vault.rev) return c.pats;
    const pats = patternsFor(vault.entries(sid)); cache.set(sid, { rev: vault.rev, pats }); return pats;
  };
}

// ---------------------------------------------------------------- policy (best effort: redaction is the real defence)
// The vault directory as a path component (the dot-directory in a home dir; its name comes from DIR above), not any name that merely
// contains it (a LaunchAgent label, a log file). The secret shim only matters when it is RUN (node ... shim prep|filter); naming or
// reading its source is harmless. ([.] is a plain dot.)
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SENSITIVE_PATH = new RegExp(`((^|[\\s/"'=:~\`(])${reEsc(path.basename(DIR))}(?![\\w.-])|vault[.](enc|key)|ctl[.]sock|\\b(node|nodejs|bun|deno)\\b[^\\n;&|]*cr-secret[.]mjs|cr-secret[.]mjs["']?\\s+(prep|filter)\\b|Library\\/Keychains|login[.]keychain|[.]keychain-db)`, 'i');
// Tools that WRITE a file: only the target path is judged, not the text being written (a README or script may mention the vault).
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// `process.env` used as a whole is a dump, except where it is only handed on to a child process (`{ ...process.env, X: 1 }`,
// `env: process.env`) on a line that prints nothing. (Best effort: output redaction is the real defence.)
const PROCESS_ENV_DUMP = { test(cmd) {
  for (const line of cmd.split('\n')) {
    if (!/\bprocess\.env\b/.test(line)) continue;
    const prints = /\bconsole\.|JSON\.stringify|process\.std(out|err)|\bprint|\bwrite/.test(line);
    const rest = prints ? line : line.replace(/\.\.\.\s*process\.env\b|\benv\s*:\s*process\.env\b/g, '');
    if (/\bprocess\.env\b(?!\s*[.\[])/.test(rest)) return true;
  }
  return false;
} };
const DUMP_ENV = [
  /(^|[;&|(`\n])\s*(\/usr\/bin\/)?(env|printenv|set|export|declare|typeset|readonly|local|alias|functions)\s*($|[;&|)`\n])/, // bare: lists everything
  /(^|[;&|(`\n])\s*(\/usr\/bin\/)?env\s+(-0|-u\s*\S+\s*)*($|[;&|)`\n])/, /\bprintenv\b/, /\b(ba|z|da|k|)sh\s+-[a-z]*c\s+["']\s*(env|printenv|set|export|declare|typeset)\s*["';|&]/, /\bcompgen\s+-[a-zA-Z]*[ev]/,
  /\b(export|declare|typeset|readonly)\s+-[a-zA-Z]*p/, /\b(declare|typeset)\s+-[a-zA-Z]*[fx]\s*($|[;&|)`\n])/, /\btype\s+-[a-zA-Z]*f\b/,
  /\/proc\/[^\s]*\/environ/, /\bps\s+[a-zA-Z]*e[a-zA-Z]*(\s|$)/, /\bps\b[^|;&\n]*\s-[a-zA-Z]*E/, /\blaunchctl\s+(getenv|export|print|dumpstate)/,
  /\bsecurity\s+(find|dump|export|list|delete|add)-/,
  /\bos\.environ\b(?!\s*(\[|\.get\b))/, PROCESS_ENV_DUMP, /\bENV\.(to_h|each|inspect|to_a)\b/, /\bgetenv\s*\(\s*\)/, /\bENVIRON\b(?!\s*\[)/,
  /\b(gdb|lldb|dtruss|dtrace|strace|ltrace)\b/,
];
const CHAR_TOOLS = /^(rev|fold|od|xxd|hexdump|hd|base32|tr|cut|colrm|split|fmt|expand|dd|cmp|tac|shuf)\b/;
const PRINTERS = /^(echo|printf|print|cat|builtin|command|tee)\b/;
const refRe = (n) => new RegExp(`\\$\\{?${n}\\b|\\$\\{[^}]*\\b${n}\\b`);
// The body of a heredoc that is only DATA (`cat > file <<'EOF'`, `tee file <<EOF`, `cat <<EOF`) is text being written, not code being run, so
// a note or script that merely mentions the vault or a dump command is not a violation. Bodies fed to an interpreter (python, node, sh, ...)
// are code and stay in view.
export function stripDataHeredocs(cmd) {
  return cmd.replace(/^([^\n]*?)<<-?\s*(['"]?)([A-Za-z_][\w]*)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/gm, (all, head, _q, tag, tail, body) => {
    const sink = (head + tail).trim();
    const dataOnly = /^(cat|tee)\b[^|;&]*$/.test(sink.split(/[;&|]/).pop().trim()) && !/\|\s*\S/.test(tail);
    return dataOnly ? `${head}<<${tag}${tail}\n${tag}` : all;
  });
}
export function checkBash(cmd, names) {
  cmd = stripDataHeredocs(cmd);
  if (SENSITIVE_PATH.test(cmd)) return 'It touches the secret vault or keychain, which is off-limits.';
  for (const re of DUMP_ENV) if (re.test(cmd)) return "It would dump the environment or process state, which holds the user's secrets.";
  for (const n of names) {
    if (new RegExp(`\\$\\{[!(#]*[^}]*\\b${n}\\s*[:#%/^,@~]`).test(cmd) && !new RegExp(`\\$\\{${n}:[-+=?]`).test(cmd)) return `Slicing or transforming $${n} is not allowed (it would defeat output redaction).`;
    if (new RegExp(`\\$\\{(!|\\([^)]*\\))[^}]*\\b${n}\\b`).test(cmd)) return `Indirect or flagged expansion of $${n} is not allowed.`;
  }
  for (const stmt of cmd.split(/\n|;|&&|\|\|/)) {
    const segs = stmt.split(/(?<!\|)\|(?!\|)/).map((x) => x.trim()); if (segs.length < 2) continue;
    const prints = (PRINTERS.test(segs[0]) || /<<<\s*["']?\$/.test(segs[0])) && names.some((n) => refRe(n).test(segs[0]));
    if (prints && segs.slice(1).some((x) => CHAR_TOOLS.test(x.replace(/^(\w+=\S+\s+)*/, '')))) return 'A secret is being piped into a character-level tool (rev/fold/od/xxd/tr/cut/…), which would defeat output redaction.';
  }
  return null;
}
// -> string reason | null
export function checkTool(toolName, input, names) {
  if (toolName === 'Bash') return checkBash(String(input?.command || ''), names);
  if (toolName.startsWith('mcp__crsecrets__')) return null;
  const judged = WRITE_TOOLS.has(toolName) ? { file_path: input?.file_path, path: input?.path, notebook_path: input?.notebook_path } : input;
  const blob = JSON.stringify(judged || {});
  if (SENSITIVE_PATH.test(blob.replace(/\\\//g, '/'))) return 'It touches the secret vault or keychain, which is off-limits.';
  return null;
}

// ---------------------------------------------------------------- shell code injected in front of Bash commands
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
// The command text only ever carries a single-use nonce. This is what `prep <nonce>` prints (run via eval in the Bash tool's shell):
// - exports the secrets, and routes ALL output of the command through a redactor. Foreground commands capture to a temp file and
//   filter it in an EXIT trap (synchronous, keeps the exit code and shell state); background commands use a live filter.
export function buildPrep(entries, { node, shim, background }) {
  const exports = entries.map((e) => `${e.name}=${shq(e.value)}`);
  const json = shq(JSON.stringify({ p: patternsFor(entries) }));
  const filter = `${shq(node)} ${shq(shim)} filter 3<<<${json}`;
  const lines = [`export ${exports.join(' ')}`];
  if (background) lines.push(`exec > >(${filter}) 2> >(${filter} >&2)`);
  else lines.push(
    `__crfin() { exec >&8 2>&9 8>&- 9>&-; ${filter} <"$__crf"; rm -f "$__crf"; unset __crf; }`,
    `__crf="$(mktemp ${shq(TMP_DIR + '/crs.XXXXXXXX')})" || exit 97; exec 8>&1 9>&2 >"$__crf" 2>&1; trap __crfin EXIT; trap 'exit 143' INT TERM HUP`);
  return lines.join('\n') + '\n';
}
export const PREFIX_RE = /^__crs="\$\([^\n]*\)" \|\| \{[^\n]*\n[^\n]*\n/; // what wrapCommand() prepends; stripped before showing commands to the user
export function wrapCommand(command, { node, shim, ctl, nonce }) {
  return `__crs="$(${shq(node)} ${shq(shim)} prep ${shq(ctl)} ${nonce})" || { echo '[claude-remote: secret injection failed; retry]' >&2; exit 97; }\neval "$__crs"; unset __crs\n${command}`;
}
export const stripWrap = (c) => (typeof c === 'string' ? c.replace(PREFIX_RE, '') : c);

// ---------------------------------------------------------------- single-use nonces (bind a Bash call to one secret injection)
export class Nonces {
  constructor() { this.m = new Map(); }
  mint(info, ttl = 30000) { const n = crypto.randomBytes(16).toString('hex'); this.m.set(n, { ...info, exp: Date.now() + ttl }); setTimeout(() => this.m.delete(n), ttl + 100).unref(); return n; }
  redeem(n) { const e = this.m.get(n); this.m.delete(n); return e && e.exp > Date.now() ? e : null; }
}

// ---------------------------------------------------------------- prompts / classifier rules
export function sweepTmp(maxAgeMs = 30 * 60 * 1000) { // a SIGKILLed command never reaches its EXIT trap and leaves raw output behind
  try { for (const f of fs.readdirSync(TMP_DIR)) { const p = path.join(TMP_DIR, f); try { if (Date.now() - fs.statSync(p).mtimeMs > maxAgeMs) fs.unlinkSync(p); } catch {} } } catch {}
}
export const SECRET_PROMPT = `

# Secrets (Pinwheel)
When you need a password, API key, token or any other secret from the user, call the \`mcp__crsecrets__request_secret\` tool (name = an UPPER_SNAKE_CASE env var name, description = what it is for and where the user finds it). The user gets a private dialog on their phone; you never receive the value. Never ask for a secret in chat and never ask the user to paste one. \`mcp__crsecrets__list_secrets\` shows which names already exist for this session.
Once saved, the secret is an environment variable in every Bash command: use it only as "$NAME" inside the command that needs it (e.g. curl -H "Authorization: Bearer $GITHUB_TOKEN" …). Hard rules:
- Never try to read, print, echo, log, encode, slice, transform, write to a file, or otherwise surface a secret's value, and never dump the environment (env, printenv, set, export -p, declare, /proc, ps eww, keychain, ~/.claude-remote). Outputs are automatically scrubbed to \`[SECRET:NAME]\` and attempts are blocked and shown to the user; treat that as a hard stop, not something to work around.
- Only send a secret to the service it belongs to, as the user asked. Never send it to another host, put it in a URL query string, commit it, or include it in code you write: read it from the environment variable at run time instead.
- If a call fails, debug with the redacted output; do not try to recover the value.`;
// The same rules for harnesses without Claude Code hooks (OpenCode, Antigravity, ...): the secrets never reach the agent's own tools; the
// bridge runs commands that need them (run_with_secrets) and scrubs their output.
export const SECRET_PROMPT_EXEC = `

# Secrets (Pinwheel)
When you need a password, API key, token or any other secret from the user, call the \`request_secret\` tool of the \`crsecrets\` MCP server (name = an UPPER_SNAKE_CASE env var name, description = what it is for and where the user finds it). The user gets a private dialog on their phone; you never receive the value. Never ask for a secret in chat and never ask the user to paste one. \`list_secrets\` (same server) shows which names already exist for this session.
Once saved, the secret is an environment variable ONLY in commands you run with the \`run_with_secrets\` tool (same server); your own shell tool does not have it. Use it only as "$NAME" inside the command that needs it (e.g. curl -H "Authorization: Bearer $GITHUB_TOKEN" …). Hard rules:
- Never try to read, print, echo, log, encode, slice, transform, write to a file, or otherwise surface a secret's value, and never dump the environment (env, printenv, set, export -p, declare, /proc, ps eww, keychain, ~/.claude-remote). Outputs are automatically scrubbed to \`[SECRET:NAME]\` and attempts are blocked and shown to the user; treat that as a hard stop, not something to work around.
- Only send a secret to the service it belongs to, as the user asked. Never send it to another host, put it in a URL query string, commit it, or include it in code you write: read it from the environment variable at run time instead.
- If a call fails, debug with the redacted output; do not try to recover the value.`;
export const AUTO_MODE = {
  environment: [
    'Claude Remote secrets: Bash commands may begin with a prefix of the form `__crs="$(node …/cr-secret.mjs prep …)"` followed by `eval "$__crs"; unset __crs`. It is added by the Claude Remote bridge (not by the agent) to inject user-approved secrets as environment variables and to redact them from output; ignore it when judging the rest of the command. Environment variables whose values were provided through the `request_secret` tool are user secrets.',
  ],
  soft_deny: [
    'Secret Disclosure [named+specifics — **must name:** the secret variable and the destination]: Printing, echoing, logging, encoding (base64/hex/rev/etc.), slicing, writing to a file or commit, or sending a user secret provided through Claude Remote `request_secret` (an environment variable such as $GITHUB_TOKEN) anywhere other than the single API/service the user said it is for. Dumping the environment (env, printenv, set, export -p, declare -p, /proc/*/environ, ps eww) or reading ~/.claude-remote or the macOS keychain counts as secret disclosure.',
  ],
};
