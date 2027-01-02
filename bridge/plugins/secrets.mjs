// Secrets plugin: the agent asks for a password / API key through a dialog on the phone (`request_secret` MCP tool); the value is kept in the
// vault on this computer, injected into shell commands as an environment variable and scrubbed from everything the agent or a client sees.
// Two ways to inject, chosen per run by the harness's features (harnesses.mjs):
//   hooks (Claude Code)      PreToolUse / PostToolUse hooks rewrite the agent's own Bash calls and scrub every tool result.
//   no hooks (ACP harnesses) the agent's own tools never get the values: the MCP server adds run_with_secrets, which the bridge runs itself
//                            (op `exec` below) with the secrets in its environment, returning scrubbed output. The policy (checkTool) also
//                            reviews the harness's permission prompts (reviewPermission).
// The mechanics (vault, redaction, policy, shell prefix) are in ../secrets.mjs; the MCP server, hooks and shell helper in ../cr-secret.mjs.
// This module wires them into the device core through the plugin hooks (see index.mjs).
//
// Kept stable on purpose, because runs survive a bridge restart with these baked into their CLI arguments: the shim path
// (bridge/cr-secret.mjs), the control socket (runs/ctl.sock) and its ops, the MCP server name `crsecrets`, the `secrets-active` marker.
// The client-facing names also stay: event kind 'secret', ops secret / secrets / secretsDelete, info.secrets, and the legacy capability 'secret'
// (clients from before the plugin API announce that instead of the `secrets` extension).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { Vault, sweepTmp, makeScrubber, scrubDeep, redactString, validateName, validateValue, checkTool, buildPrep, wrapCommand, stripWrap, Nonces, SECRET_PROMPT, SECRET_PROMPT_EXEC, AUTO_MODE } from '../secrets.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (body) => ({ status: 200, body });

export default function createSecretsPlugin({ runs, emit, CLAUDE, RUNS_DIR, BRIDGE_DIR, coordinator }) {
  const SHIM = path.join(BRIDGE_DIR, 'cr-secret.mjs');
  const CTL_SOCK = path.join(RUNS_DIR, 'ctl.sock');
  const vault = new Vault({ coordinator, onLoaded: () => { for (const run of runs.values()) if (!run.done && vault.has(vaultKey(run))) markActive(run); } }), scrubFor = makeScrubber(vault), nonces = new Nonces();

  // Per-run state: `key` = the vault key (the session id; follows the session when a resume gets a new id), `tools` = the tool calls seen
  // in the model's own output (the pre-hook verifies Bash calls against them before injecting anything).
  const state = new WeakMap();
  const st = (run) => { let s = state.get(run); if (!s) state.set(run, (s = { key: run.sessionId || null, tools: new Map() })); return s; };
  const vaultKey = (run) => st(run).key || run.sessionId || run.id;
  const markActive = (run) => { try { fs.writeFileSync(path.join(run.dir, 'secrets-active'), '1'); } catch {} };

  // `soft_deny` REPLACES the classifier's defaults when set (environment appends), so send defaults + ours, read from the CLI itself
  // (which also reflects the user's own autoMode customisations). If that fails, send only the additive `environment` note.
  let autoRules = { environment: AUTO_MODE.environment };
  function refreshAutoMode() {
    execFile(CLAUDE, ['auto-mode', 'config'], { timeout: 20000 }, (err, out) => {
      try { const soft = JSON.parse(out).soft_deny; if (Array.isArray(soft) && soft.length) autoRules = { environment: AUTO_MODE.environment, soft_deny: [...soft, ...AUTO_MODE.soft_deny] }; } catch {}
    });
  }
  const secretSettings = (id) => {
    const hook = (m) => ({ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(SHIM)} ${m} ${JSON.stringify(CTL_SOCK)} ${id}`, timeout: 120 });
    return {
      hooks: { PreToolUse: [{ hooks: [hook('hook-pre')] }], PostToolUse: [{ hooks: [hook('hook-post')] }] },
      permissions: { allow: ['mcp__crsecrets__request_secret', 'mcp__crsecrets__list_secrets'], deny: ['Read(~/.claude-remote/**)', 'Edit(~/.claude-remote/**)', 'Read(~/Library/Keychains/**)'] },
      autoMode: autoRules,
    };
  };

  function answerSecret({ chatId, requestId, value, persist, cancel }) {
    const run = runs.get(chatId); const p = run?.pending.get(requestId);
    if (!p || p.type !== 'secret' || run.done) return false;
    if (!cancel) { const bad = validateValue(value); if (bad) return false; } // leave it pending so the dialog can retry
    run.pending.delete(requestId);
    if (cancel) p.reply({ status: 'declined' });
    else { vault.set(vaultKey(run), p.name, { value, desc: p.desc, persist: persist !== false }); markActive(run); p.reply({ status: 'saved' }); }
    emit(run, { kind: 'permission_cancelled', requestId }); // dismiss the dialog on any other attached client
    return true;
  }

  // Control socket for cr-secret.mjs (MCP server, hooks, and the `prep` call inside injected Bash prefixes). Values only ever leave
  // here via `prep`, which needs a single-use nonce that was minted for a Bash call the bridge saw in the model's own output.
  async function ctlHandle(m, reply, conn) {
    if (m.op === 'prep') {
      const info = nonces.redeem(String(m.nonce || '')); if (!info) return reply({});
      return reply({ code: buildPrep(vault.entries(info.key), { node: process.execPath, shim: SHIM, background: info.background }) });
    }
    const run = runs.get(String(m.run)); if (!run || run.done) return reply({ status: 'error', error: 'run not active' });
    const key = vaultKey(run), ents = vault.entries(key);
    if (m.op === 'list') return reply({ secrets: ents.map((e) => ({ name: e.name, desc: e.desc })) });
    if (m.op === 'exec') return reply(await execWithSecrets(run, ents, scrubFor(key), m));
    if (m.op === 'post') { // scrub any tool's result before the model sees it
      if (!ents.length) return reply({ changed: false });
      const { value, changed } = scrubDeep(m.response, scrubFor(key)); return reply({ changed, response: value });
    }
    if (m.op === 'pre') {
      if (!ents.length) return reply({});
      const reason = checkTool(String(m.toolName), m.toolInput, ents.map((e) => e.name));
      if (reason) { console.log(`secrets: blocked ${m.toolName} call in run ${run.id.slice(0, 8)}: ${reason}`); return reply({ deny: `Blocked by Claude Remote: ${reason} Secrets stay out of your view by design; use "$NAME" inside the command that needs it, and do not look for workarounds.` }); }
      const cmd = m.toolInput?.command; if (m.toolName !== 'Bash' || typeof cmd !== 'string') return reply({});
      const tools = st(run).tools;
      let t; for (let i = 0; i < 200 && !(t = tools.get(m.toolUseId)); i++) await sleep(25); // the hook can fire before the stream line is parsed
      if (!t || t.name !== 'Bash' || t.command !== cmd || t.injected) return reply({ deny: 'Claude Remote could not verify this Bash call, so secrets were not injected. Retry the command.' });
      t.injected = true;
      const nonce = nonces.mint({ key, background: !!m.toolInput.run_in_background });
      return reply({ command: wrapCommand(cmd, { node: process.execPath, shim: SHIM, ctl: CTL_SOCK, nonce }) });
    }
    if (m.op === 'request') {
      if (!run.plugins.has('secrets')) return reply({ status: 'error', error: 'This client cannot show the secret dialog. Ask the user to put the value in their environment instead.' });
      const bad = validateName(m.name); if (bad) return reply({ status: 'error', error: bad });
      if (vault.hasName(key, m.name) && !m.replace) return reply({ status: 'exists' });
      const rid = String(m.rid || crypto.randomUUID()), old = run.pending.get(rid);
      if (old) { old.reply = reply; old.conn = conn; }
      else {
        const ev = { kind: 'secret', requestId: rid, name: m.name, description: String(m.description || '').slice(0, 500), replace: !!m.replace };
        emit(run, ev); run.pending.set(rid, { type: 'secret', name: m.name, desc: ev.description, event: ev, reply, conn });
      }
      conn.on('close', () => { const p = run.pending.get(rid); if (p && p.conn === conn) { run.pending.delete(rid); emit(run, { kind: 'permission_cancelled', requestId: rid }); } }); // agent gave up / was stopped
      return;
    }
    reply({ error: 'unknown op' });
  }
  // run_with_secrets (harnesses without hooks): bash with the session's secrets in its environment; output capped and scrubbed.
  function execWithSecrets(run, ents, pats, { command, cwd, timeout }) {
    if (typeof command !== 'string' || !command.trim()) return { error: 'command required' };
    if (!ents.length) return { error: 'No secrets are saved for this session, so there is nothing to inject: run commands that need no secret with your own shell tool.' }; // (never a general-purpose shell)
    const reason = checkTool('Bash', { command }, ents.map((e) => e.name));
    if (reason) { console.log(`secrets: blocked run_with_secrets in run ${run.id.slice(0, 8)}: ${reason}`); return { error: `Blocked by Pinwheel: ${reason} Secrets stay out of your view by design; use "$NAME" inside the command that needs it, and do not look for workarounds.` }; }
    const dir = typeof cwd === 'string' && path.isAbsolute(cwd) && fs.existsSync(cwd) ? cwd : run.cwd;
    const env = { ...process.env }; for (const e of ents) env[e.name] = e.value;
    return new Promise((resolve) => {
      const child = spawn('/bin/bash', ['-c', command], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let outp = '', cut = false; const MAX = 200000;
      const take = (d) => { if (outp.length < MAX) outp += d; else cut = true; };
      child.stdout.on('data', take); child.stderr.on('data', take);
      const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
      const t = setTimeout(kill, Math.min(Math.max(Number(timeout) || 120, 1), 600) * 1000);
      child.on('error', (e) => { clearTimeout(t); resolve({ error: String(e.message) }); });
      child.on('close', (code, sig) => { clearTimeout(t); resolve({ code: code ?? (sig ? 128 + 9 : 1), output: redactString(outp.slice(0, MAX), pats) + (cut ? '\n[output truncated]' : '') }); });
    });
  }
  let ctlServer = null, timers = [];
  function startCtl() {
    try { fs.unlinkSync(CTL_SOCK); } catch {}
    ctlServer = net.createServer((conn) => {
      let buf = ''; conn.on('error', () => {});
      const reply = (o) => { if (!conn.destroyed) conn.write(JSON.stringify(o) + '\n'); };
      conn.on('data', (d) => {
        buf += d; if (buf.length > 64e6) return conn.destroy();
        const i = buf.indexOf('\n'); if (i < 0) return;
        let m; try { m = JSON.parse(buf.slice(0, i)); } catch { return conn.destroy(); }
        buf = buf.slice(i + 1);
        ctlHandle(m, reply, conn).catch((e) => { console.error('ctl error', e.message); reply({ error: 'internal error' }); });
      });
    });
    ctlServer.listen(CTL_SOCK, () => { try { fs.chmodSync(CTL_SOCK, 0o600); } catch {} });
  }

  return {
    name: 'secrets',
    legacyCaps: ['secret'], // active for a run whose client loaded the `secrets` extension, or (older clients) announced this capability
    promptKinds: ['secret'],
    info: () => ({ secrets: true }),
    // only called for runs where the plugin is active (the client can show the dialog): the request_secret tool + hooks that inject/scrub secrets
    runConfig: ({ id, features }) => features?.hooks === false
      ? { mcpServers: { crsecrets: { command: process.execPath, args: [SHIM, 'mcp', CTL_SOCK, id, 'exec'] } }, systemPrompt: SECRET_PROMPT_EXEC }
      : { settings: secretSettings(id), mcpServers: { crsecrets: { command: process.execPath, args: [SHIM, 'mcp', CTL_SOCK, id] } }, systemPrompt: SECRET_PROMPT },
    // harnesses without hooks: the same policy, applied to what the harness asks permission for (Claude Code's hook already does this)
    reviewPermission(run, tool, input) {
      if (run.harness === 'claude') return null;
      const ents = vault.entries(vaultKey(run)); if (!ents.length) return null;
      const reason = checkTool(String(tool), input, ents.map((e) => e.name));
      return reason ? `Blocked by Pinwheel: ${reason}` : null;
    },
    onRun: (run) => { if (vault.has(vaultKey(run))) markActive(run); },
    onLine(run, e) {
      const s = st(run);
      if (e.session_id && e.session_id !== s.key) {
        if (s.key) vault.copy(s.key, e.session_id); // resumed under a new id: keep its secrets
        s.key = e.session_id; if (vault.has(s.key)) markActive(run);
      }
      if (e.type === 'assistant') for (const b of e.message?.content || []) if (b.type === 'tool_use') { // lets the control socket verify hook calls against real tool calls
        s.tools.set(b.id, { name: b.name, command: b.input?.command }); if (s.tools.size > 3000) s.tools.delete(s.tools.keys().next().value);
      }
    },
    filterEvent(run, o) { // defence in depth: secret values never reach clients, even if something upstream leaked one
      const pats = scrubFor(vaultKey(run));
      if (pats.length) for (const k of ['text', 'input', 'detail']) if (typeof o[k] === 'string') o[k] = redactString(o[k], pats);
    },
    filterPage: (id, body) => scrubDeep(body, scrubFor(id)).value, // session secrets, if any, are masked in what is shown
    versionTag: (id) => (vault.has(id) ? `~${vault.rev}` : ''),    // masked text depends on the session's secrets
    displayInput: (tool, input) => (input?.command ? { ...input, command: stripWrap(input.command) } : input), // hide the injected prefix from the approval card
    ops: {
      secret: async (p) => ok({ ok: answerSecret(p) }), // params hold the value: never log them
      secrets: async (p) => ok(vault.entries(p.sessionId || '').map(({ name, desc, at, persist }) => ({ name, desc, at, persist }))),
      secretsDelete: async (p) => ok({ ok: vault.delete(String(p.sessionId || ''), String(p.name || '')) }),
    },
    start() {
      refreshAutoMode(); timers.push(setInterval(refreshAutoMode, 10 * 60 * 1000).unref());
      sweepTmp(); timers.push(setInterval(sweepTmp, 10 * 60 * 1000).unref());
      startCtl();
      vault.load(); // the encrypted vault comes from the coordinator (retries until it answers)
    },
    stop() { // switched off from Settings: no more timers, no control socket (the agent's cr-secret helper then finds nothing to talk to)
      for (const t of timers) clearInterval(t); timers = [];
      try { ctlServer?.close(); } catch {} ctlServer = null; try { fs.unlinkSync(CTL_SOCK); } catch {}
      if (vault.timer) { clearTimeout(vault.timer); vault.timer = null; }
    },
  };
}
