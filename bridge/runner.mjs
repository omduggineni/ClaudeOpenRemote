// Per-run host for one `claude` process. Detached from the bridge so the bridge can be restarted without killing runs.
// Keep this file tiny and stable: it is the one piece that cannot be hot-reloaded (changes only affect NEW runs).
//
// usage: node runner.mjs <run-dir>     (run-dir/meta.json = { cmd, args, cwd, sock })
// Everything the child prints/receives is appended to run-dir/log.jsonl as {d:'out'|'err'|'in'|'exit', ...}.
// A bridge connects to `sock`, receives the whole log, then a {d:'live'} marker, then new entries as they happen.
// Bridge -> runner (newline-delimited JSON): {w:'<line>'} write a line to child stdin, {end:1} close stdin, {kill:'SIGINT'}.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dir = process.argv[2];
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
const logFile = path.join(dir, 'log.jsonl');
const LINGER_MS = 15 * 60 * 1000; // keep serving the finished log this long so a (re)started bridge can still collect it
fs.writeFileSync(logFile, '', { flag: 'a' });
const conns = new Set();
let exited = false;

const log = (o) => {
  const l = JSON.stringify(o) + '\n';
  fs.appendFileSync(logFile, l);
  for (const c of conns) c.write(l);
};

const child = spawn(meta.cmd, meta.args, { cwd: meta.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
const finish = (code) => {
  if (exited) return; exited = true;
  log({ d: 'exit', code });
  setTimeout(() => {
    for (const c of conns) c.destroy();
    try { fs.unlinkSync(meta.sock); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    process.exit(0);
  }, LINGER_MS);
};
child.on('error', (e) => { log({ d: 'err', t: String(e) }); finish(127); });
child.on('close', (code, sig) => finish(code ?? (sig ? 130 : 1)));
child.stdin.on('error', () => {});
child.stderr.on('data', (d) => log({ d: 'err', t: String(d) }));
let buf = '';
child.stdout.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) log({ d: 'out', l }); }
});

try { fs.unlinkSync(meta.sock); } catch {}
net.createServer((c) => {
  c.on('error', () => {});
  // replay + subscribe in one synchronous step so no entry is missed or duplicated
  c.write(fs.readFileSync(logFile, 'utf8') + JSON.stringify({ d: 'live' }) + '\n');
  conns.add(c); c.on('close', () => conns.delete(c));
  let b = '';
  c.on('data', (d) => {
    b += d; let i;
    while ((i = b.indexOf('\n')) >= 0) {
      const line = b.slice(0, i); b = b.slice(i + 1); if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (exited) continue;
      if (typeof m.w === 'string') { log({ d: 'in', l: m.w }); child.stdin.write(m.w + '\n'); }
      else if (m.end) child.stdin.end();
      else if (m.kill === 'SIGINT' || m.kill === 'SIGTERM') child.kill(m.kill);
    }
  });
}).listen(meta.sock);
