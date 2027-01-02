// Plugin packages ("bundles"): what the coordinator's store serves and a device installs. A package is a small set of files, one of which is
// `plugin.json` (the manifest); it travels as JSON `{ files: { "<path>": "<base64>" }, signer?, sig? }`.
//
//   plugin.json   { "id": "hello", "version": "1.0.0", "api": 1, "description": "...", "device": "device.mjs", "coordinator": "coordinator.mjs" }
//                 `device` / `coordinator`: the module that is the plugin's half on that side (at least one). `api` must be 1.
//   hash          sha256 over every file name and content (sorted), so it covers the manifest, the id, the version and all code: this is what a
//                 device pins when its owner approves an install, and what it re-checks before every load.
//   signature     optional ed25519 over the hash. A device trusts signers one by one (by fingerprint) through its own CLI.
//
// Deliberately narrow, so a package can be read and reviewed: at most 64 files, 512 KB each, 1 MB in all; file names of letters, digits and
// `._-`, in folders, ending in .mjs .json .md or .txt (no dotfiles, no `..`, no names that differ only by case: a Mac's disk would merge them).
// A plugin's modules can import `node:` built-ins and each other, nothing else (there is no node_modules next to them).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LIMITS = { files: 64, fileBytes: 512 * 1024, totalBytes: 1024 * 1024 };
export const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,20})?$/;
const PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const EXT_RE = /\.(mjs|json|md|txt)$/;
// Names the bridge itself uses: a package must not pretend to be one of them.
export const RESERVED = new Set(['attachments', 'secrets', 'push', 'push-key', 'vault', 'store', 'index', 'plugins', 'core']);

const bad = (m) => Object.assign(new Error(`package: ${m}`), { code: 'BAD_PACKAGE' });
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// files: { path: Buffer } -> hex
export function hashOf(files) {
  const h = crypto.createHash('sha256'); h.update('crplugin-bundle-v1\n');
  for (const p of Object.keys(files).sort()) h.update(`${p}\0${sha256(files[p])}\n`);
  return h.digest('hex');
}

export function readManifest(files) {
  const raw = files['plugin.json']; if (!raw) throw bad('plugin.json is missing');
  let m; try { m = JSON.parse(raw.toString('utf8')); } catch { throw bad('plugin.json is not valid JSON'); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('plugin.json must be an object');
  if (m.api !== 1) throw bad('plugin.json: "api" must be 1');
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) throw bad('plugin.json: "id" must be lowercase letters, digits and dashes (start with a letter, at most 32)');
  if (RESERVED.has(m.id)) throw bad(`plugin.json: "${m.id}" is a name the bridge uses itself`);
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) throw bad('plugin.json: "version" must look like 1.2.3');
  const parts = {};
  for (const role of ['device', 'coordinator']) {
    if (m[role] == null) continue;
    if (typeof m[role] !== 'string' || !m[role].endsWith('.mjs') || !Object.hasOwn(files, m[role])) throw bad(`plugin.json: "${role}" must name a .mjs file in the package`);
    parts[role] = m[role];
  }
  if (!Object.keys(parts).length) throw bad('plugin.json: needs "device" and/or "coordinator"');
  return { id: m.id, version: m.version, description: typeof m.description === 'string' ? m.description.slice(0, 300) : '', parts, api: 1 };
}

// The wire form -> { files: { path: Buffer }, manifest, hash, size } (throws a BAD_PACKAGE error on anything off).
export function decodeBundle(wire) {
  if (!wire || typeof wire !== 'object' || !wire.files || typeof wire.files !== 'object' || Array.isArray(wire.files)) throw bad('"files" is missing');
  const names = Object.keys(wire.files);
  if (!names.length) throw bad('no files');
  if (names.length > LIMITS.files) throw bad(`more than ${LIMITS.files} files`);
  const files = Object.create(null), seen = new Set(); let size = 0;
  for (const n of names) {
    if (n.length > 100 || !PATH_RE.test(n) || !EXT_RE.test(n)) throw bad(`file name "${n.slice(0, 60)}" is not allowed (letters, digits, . _ - ; ending in .mjs .json .md .txt)`);
    if (seen.has(n.toLowerCase())) throw bad(`"${n}" differs from another file only by case`);
    seen.add(n.toLowerCase());
    const b64 = wire.files[n]; if (typeof b64 !== 'string') throw bad(`"${n}": content must be a base64 string`);
    const buf = Buffer.from(b64, 'base64');
    if (buf.toString('base64') !== b64) throw bad(`"${n}": not canonical base64`);
    if (buf.length > LIMITS.fileBytes) throw bad(`"${n}" is larger than ${LIMITS.fileBytes / 1024} KB`);
    size += buf.length; if (size > LIMITS.totalBytes) throw bad(`more than ${LIMITS.totalBytes / 1024} KB in all`);
    files[n] = buf;
  }
  // a file may not also be a folder (a/b and a/b/c)
  for (const n of names) for (let i = n.indexOf('/'); i > 0; i = n.indexOf('/', i + 1)) if (Object.hasOwn(files, n.slice(0, i))) throw bad(`"${n.slice(0, i)}" is both a file and a folder`);
  return { files, manifest: readManifest(files), hash: hashOf(files), size };
}
export const encodeFiles = (files) => Object.fromEntries(Object.keys(files).sort().map((n) => [n, Buffer.from(files[n]).toString('base64')]));

// What a person is shown before approving: the manifest, the hash, every file with its size and its own hash.
export function summarize(decoded) {
  return { ...decoded.manifest, sha256: decoded.hash, size: decoded.size,
    files: Object.keys(decoded.files).sort().map((p) => ({ path: p, size: decoded.files[p].length, sha256: sha256(decoded.files[p]) })) };
}
// old -> new: which files were added, removed or changed (by their own hashes)
export function diffSummary(oldFiles, newFiles) {
  const o = new Map(oldFiles.map((f) => [f.path, f.sha256])), n = new Map(newFiles.map((f) => [f.path, f.sha256]));
  return { added: [...n.keys()].filter((p) => !o.has(p)), removed: [...o.keys()].filter((p) => !n.has(p)), changed: [...n.keys()].filter((p) => o.has(p) && o.get(p) !== n.get(p)) };
}

// ---- reading a folder into a package, writing one out, and checking a written folder still is what was approved
export function packDir(dir) {
  const files = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files[p] = fs.readFileSync(path.join(dir, p));
      else throw bad(`"${p}" is not a plain file (symlinks are not packed)`);
    }
  };
  walk('');
  const wire = { files: encodeFiles(files) }; decodeBundle(wire); // (validated here so the error names the problem before anything is sent)
  return wire;
}
export function extractTo(dir, files) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const n of Object.keys(files)) {
    const f = path.join(dir, n); if (!f.startsWith(dir + path.sep)) throw bad(`"${n}" escapes the folder`);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, files[n], { mode: 0o600 });
  }
}
// Reads every file under `dir` and checks they hash to `expected` (and that nothing extra or missing is there). -> { files, manifest }
export function verifyDir(dir, expected) {
  const files = Object.create(null);
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files[p] = fs.readFileSync(path.join(dir, p));
      else throw bad(`"${p}" is not a plain file`);
    }
  };
  walk('');
  const d = decodeBundle({ files: encodeFiles(files) });
  if (d.hash !== expected) throw bad(`the files in ${dir} do not match the approved hash`);
  return d;
}

// ---- signatures (ed25519 over the hash)
const SIG_TAG = 'crplugin-sig-v1\n';
export function generateKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }), signer: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
export const fingerprintOf = (signer) => crypto.createHash('sha256').update(Buffer.from(signer, 'base64')).digest('hex');
export function signHash(hash, privatePem) {
  const priv = crypto.createPrivateKey(privatePem), pub = crypto.createPublicKey(priv);
  return { signer: pub.export({ type: 'spki', format: 'der' }).toString('base64'), sig: crypto.sign(null, Buffer.from(SIG_TAG + hash), priv).toString('base64') };
}
export function verifySignature(hash, env) {
  try {
    if (!env || typeof env.signer !== 'string' || typeof env.sig !== 'string' || env.signer.length > 200 || env.sig.length > 200) return false;
    const pub = crypto.createPublicKey({ key: Buffer.from(env.signer, 'base64'), format: 'der', type: 'spki' });
    return pub.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(SIG_TAG + hash), pub, Buffer.from(env.sig, 'base64'));
  } catch { return false; }
}
// 'none' (unsigned) | 'invalid' (a signature that does not verify) | 'valid' (verifies; whether it is trusted is the device's decision)
export const signatureState = (hash, env) => (env?.signer || env?.sig ? (verifySignature(hash, env) ? 'valid' : 'invalid') : 'none');

// 1.2.3 > 1.2.3-rc1 ; numeric parts compare as numbers
export function cmpVersion(a, b) {
  const [pa, ra = ''] = a.split(/-(.*)/s), [pb, rb = ''] = b.split(/-(.*)/s);
  const na = pa.split('.').map(Number), nb = pb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] - nb[i];
  if (ra === rb) return 0; if (!ra) return 1; if (!rb) return -1; return ra < rb ? -1 : 1;
}
