// Shared by acp-shim.mjs (live runs) and acp-store.mjs (history): how an ACP tool call is shown, in Claude Code's terms, so clients
// and plugins see one shape whatever the harness (a shell command is `Bash` with `command`, a file tool has `file_path`, ...).
export const KIND_NAME = { read: 'Read', edit: 'Edit', delete: 'Edit', move: 'Edit', search: 'Grep', fetch: 'WebFetch', think: 'Think' };
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
export function norm(t) {
  const ri = obj(t.rawInput), a = obj(t.args);
  const command = ri.command ?? ri.CommandLine ?? a.CommandLine ?? ri.cmd;
  const file = ri.file_path ?? ri.filePath ?? ri.path ?? ri.Path ?? ri.AbsolutePath ?? ri.TargetFile ?? t.locations?.[0]?.path;
  const pattern = ri.pattern ?? ri.query ?? ri.Query, url = ri.url ?? ri.Url;
  const name = typeof command === 'string' ? 'Bash' : KIND_NAME[t.kind] || t.title || t.name || 'Tool';
  const input = { ...(typeof command === 'string' ? { command } : {}), ...(typeof file === 'string' && typeof command !== 'string' ? { file_path: file } : {}),
    ...(typeof pattern === 'string' ? { pattern } : {}), ...(typeof url === 'string' ? { url } : {}), ...(typeof ri.code === 'string' ? { description: ri.code.replace(/\s+/g, ' ').trim().slice(0, 300) } : ri.Arguments && typeof ri.Arguments === 'object' ? { description: `${ri.ToolName || t.title}: ${JSON.stringify(ri.Arguments).slice(0, 300)}` } : t.title && t.title !== command && t.title !== file ? { description: t.title } : {}), ...(Object.keys(ri).length ? { raw: ri } : {}) };
  return { name, input };
}
export const detailed = (t) => t.status && t.status !== 'pending' || Object.keys(obj(t.rawInput)).some((k) => k !== 'cwd');
export function resultText(t) {
  const parts = [];
  for (const c of t.content || []) {
    if (c.type === 'content' && c.content?.type === 'text') parts.push(c.content.text);
    else if (c.type === 'diff') parts.push(`Edited ${c.path}`);
    else if (c.type === 'terminal') parts.push('(terminal output)');
  }
  if (parts.length) return parts.join('\n');
  const r = t.rawOutput; if (typeof r === 'string') return r;
  if (r && typeof r.output === 'string') return r.output;
  return t.status === 'failed' ? 'failed' : '';
}
