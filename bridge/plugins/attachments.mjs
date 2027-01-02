// Attachments plugin: files the agent hands to the user. The agent writes a marker on its own line,
//     [[attachment:/absolute/path/file.mp4|Optional caption]]
// and the phone shows a card for it (image inline; video / audio / PDF / text in a viewer; a download button for everything).
//
// This half (on the computer):
//   - the system-prompt text that tells the agent about the marker (runConfig; active for EVERY run: clientUI false, so clients that
//     predate extensions, plain HTTP clients and the ACP harnesses get it exactly as before the feature was a plugin)
//   - op `attachments`: resolves marker paths (relative ones against the session's folder, ~/ against the home folder) into 24 h
//     HMAC-signed `/api/file` links + name, size and kind. The coordinator appends `&d=<device>` to these links (it keys on the op name).
//   - the `file-server` service the core's `file` interface delegates to: validates a link's signature and serves the file, with Range
//     (video seeking), an inline-safe type list (anything else is always a download), `nosniff` and a sandboxing CSP.
//   - info.attachments, so a client knows the computer can do this.
// The PWA half is web/plugins/attachments.mjs (it draws the cards and the viewer, and adds the image picker to the message box).
//
// Links are signed with the device's file key (a kernel value the core reads lazily: it is set after plugins load). Standalone that is the
// bridge token, so links handed out before a restart stay valid; behind a coordinator it is a key only this device knows.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const ATTACHMENT_PROMPT = `
To show or hand over a file (video, image, audio, PDF, archive, document, log, any other file) put an attachment marker on its own line in your reply:
[[attachment:/absolute/path/to/file|Optional caption]]
Rules: the path must be absolute (or start with ~/) and the file must already exist when you write the marker; the caption is optional (omit the "|"). The client renders it as a card: images are previewed, videos/audio/PDFs can be played or viewed in-app, and every attachment can be downloaded. Do not paste file contents or a bare path when the user wants the file itself. Do not put markers inside code blocks. Use one marker per file. If you generate a file for the user (screenshot, recording, export, render), attach it.`;

const FILE_TYPES = { // inline-safe types; anything else is always served as a download
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.aac': 'audio/aac',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.json': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
};
const FILE_TTL_MS = 24 * 3600 * 1000;
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ok = (body) => ({ status: 200, body });

export default function createAttachmentsPlugin({ fileKey }) {
  const fileSig = (p, exp) => crypto.createHmac('sha256', fileKey()).update('file\0' + p + '\0' + exp).digest('hex');
  function resolveFile(p, cwd) {
    if (typeof p !== 'string' || !p || p.includes('\0')) return null;
    if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
    else if (!path.isAbsolute(p)) p = path.resolve(cwd && fs.existsSync(cwd) ? cwd : os.homedir(), p);
    try { const real = fs.realpathSync(p); return fs.statSync(real).isFile() ? real : null; } catch { return null; }
  }
  function describeFile(real) {
    const ext = path.extname(real).toLowerCase(), mime = FILE_TYPES[ext];
    const kind = !mime ? 'file' : mime.startsWith('image/') && ext !== '.heic' ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : ext === '.pdf' ? 'pdf' : ext === '.heic' ? 'file' : 'text';
    const exp = Date.now() + FILE_TTL_MS;
    return { name: path.basename(real), size: fs.statSync(real).size, kind, url: `/api/file?p=${encodeURIComponent(real)}&exp=${exp}&sig=${fileSig(real, exp)}` };
  }
  // Signed-link file serving. Returns a plain description of the response: { status, body } (JSON error) or { status, headers, stream? }.
  function serveFile({ method, p, exp, sig, download, range }) {
    if (!(Number(exp) > Date.now()) || !safeEq(sig, fileSig(p, exp))) return { status: 401, body: { error: 'bad or expired link' } };
    let st; try { st = fs.statSync(p); if (!st.isFile()) throw 0; } catch { return { status: 404, body: { error: 'file not found' } }; }
    const ext = path.extname(p).toLowerCase(), type = FILE_TYPES[ext];
    const dl = download === true || !type;
    const headers = { 'content-type': type || 'application/octet-stream', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
      'content-disposition': `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(p))}`, 'cache-control': 'private, max-age=3600' };
    if (ext !== '.pdf') headers['content-security-policy'] = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'"; // PDF viewers break under sandbox
    let start = 0, end = st.size - 1, code = 200;
    const m = (range || '').match(/^bytes=(\d*)-(\d*)$/);
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else { start = Math.max(0, st.size - Number(m[2])); }
      if (start > end || start >= st.size) return { status: 416, headers: { 'content-range': `bytes */${st.size}` } };
      code = 206; headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['content-length'] = st.size ? end - start + 1 : 0;
    if (method === 'HEAD' || !st.size) return { status: code, headers };
    return { status: code, headers, stream: fs.createReadStream(p, { start, end }) };
  }

  return {
    name: 'attachments',
    clientUI: false,
    serveFile,
    info: () => ({ attachments: true }),
    runConfig: () => ({ systemPrompt: ATTACHMENT_PROMPT }),
    ops: {
      async attachments(p = {}) { // resolve marker paths -> signed URLs + metadata
        const items = (Array.isArray(p.paths) ? p.paths : []).slice(0, 50).map((x) => { const real = resolveFile(x, p.cwd); return { path: x, ...(real ? describeFile(real) : { missing: true }) }; });
        return ok(items);
      },
    },
  };
}
