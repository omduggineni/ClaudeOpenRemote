// The control socket of a running process (device or coordinator): how bridge/plugins-cli.mjs asks it to install / enable / disable plugins.
// A Unix socket in the owner's private folder (0600, inside a 0700 folder): whoever can connect is the user the process runs as, which is
// exactly who is allowed to administer it. It is NOT an op on the coordinator link and NOT reachable from the network or the PWA: the handlers
// are only ever called from here.
//
// Protocol: one request per connection, a line of JSON { op, params } -> one line of JSON { status, body }, then the connection closes.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const MAX_REQUEST = 4 * 1024 * 1024;
const alive = (sock) => new Promise((resolve) => { const c = net.connect(sock); c.once('connect', () => { c.destroy(); resolve(true); }); c.once('error', () => resolve(false)); });

// handlers: { op: async (params) -> body }; a thrown error becomes { status: e.status || 500, body: { error } }.
export async function serveControl({ sock, handlers, log = () => {} }) {
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  if (fs.existsSync(sock)) { if (await alive(sock)) throw new Error(`another process is already serving ${sock}`); fs.rmSync(sock, { force: true }); }
  const conns = new Set();
  const server = net.createServer((c) => {
    conns.add(c); c.on('close', () => conns.delete(c));
    let buf = Buffer.alloc(0), done = false;
    const timer = setTimeout(() => c.destroy(), 30000); // (a client that connects and says nothing)
    const reply = (status, body) => { if (done) return; done = true; clearTimeout(timer); c.end(JSON.stringify({ status, body }) + '\n'); };
    c.on('error', () => clearTimeout(timer)); c.on('close', () => clearTimeout(timer));
    c.on('data', async (d) => {
      if (done) return;
      buf = Buffer.concat([buf, d]); if (buf.length > MAX_REQUEST) return c.destroy();
      const nl = buf.indexOf(10); if (nl < 0) return;
      let m; try { m = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch { return reply(400, { error: 'bad request' }); }
      if (!m || typeof m.op !== 'string' || !Object.hasOwn(handlers, m.op)) return reply(404, { error: 'unknown op' });
      try { reply(200, await handlers[m.op](m.params ?? {})); }
      catch (e) { if (!e.status) log(`plugins: control op ${m.op} failed: ${e.stack || e.message}`); reply(e.status || 500, { error: e.status ? e.message : 'internal error' }); }
    });
  });
  // The socket file is created by listen() itself, synchronously, so the umask is tightened for that one call and for nothing else: never across an
  // await. (It is process-wide: two of these starting together, as in the standalone server, would otherwise each "restore" the other's tightened
  // value and leave the whole process with umask 0177 for good, so that every directory it made afterwards had no execute bit.)
  const listening = new Promise((resolve, reject) => { server.once('error', reject); server.once('listening', () => { server.off('error', reject); resolve(); }); });
  const old = process.umask(0o177);
  try { server.listen(sock); } finally { process.umask(old); }
  await listening;
  try { fs.chmodSync(sock, 0o600); } catch {}
  server.on('error', (e) => log(`plugins: control socket error: ${e.message}`));
  return { sock, close: () => new Promise((r) => { server.close(() => { fs.rmSync(sock, { force: true }); r(); }); for (const c of conns) c.destroy(); }) };
}

// -> { status, body }. Rejects (code ENOENT / ECONNREFUSED) when no process is serving `sock`.
export function controlCall(sock, op, params = {}, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock); let buf = '';
    const t = setTimeout(() => { c.destroy(); reject(Object.assign(new Error('the process did not answer'), { code: 'ETIMEDOUT' })); }, timeoutMs);
    c.on('connect', () => c.write(JSON.stringify({ op, params }) + '\n'));
    c.on('data', (d) => { buf += d; });
    c.on('error', (e) => { clearTimeout(t); reject(e); });
    c.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(buf.split('\n')[0])); } catch { reject(new Error('no answer from the process')); } });
  });
}
