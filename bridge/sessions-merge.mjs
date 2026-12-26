// Merging and filtering the session rows of several devices into the one list the PWA shows (op `sessionsAll`). Pure functions, no storage:
// the coordinator's history cache (history.mjs, OIDC mode) and the plain pass-through (token mode, standalone) both use it.
//   rows: [{ device, deviceName, offline?, id, title, cwd, updatedAt, running?, waiting? }]
//   params: only = one device id, cwd = one working directory, status = running | waiting | idle, q = text in the title or directory
export const ALL_MAX = 500; // rows returned at most (the matching total is reported separately)

export function mergeRows(rows, { only, cwd, status, q, max = ALL_MAX } = {}) {
  let out = rows;
  if (only) out = out.filter((r) => r.device === only);
  if (cwd) out = out.filter((r) => r.cwd === cwd);
  if (status === 'running') out = out.filter((r) => r.running);
  else if (status === 'waiting') out = out.filter((r) => r.waiting);
  else if (status === 'idle') out = out.filter((r) => !r.running);
  if (q) { const t = String(q).toLowerCase(); out = out.filter((r) => String(r.title).toLowerCase().includes(t) || String(r.cwd || '').toLowerCase().includes(t)); }
  out = [...out].sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt);
  return { total: out.length, sessions: out.slice(0, Math.min(Math.max(Number(max) || ALL_MAX, 1), ALL_MAX)) };
}

// Without a cache: ask every connected device for its own list (a device that is offline has nothing to offer).
export async function allFromDevices(R, params, opts) {
  const rows = [];
  await Promise.all(R.list().filter((d) => d.connected).map(async (d) => {
    const r = await R.resolve(d.id).call('sessions', {}, opts).catch(() => null);
    if (r?.status === 200 && Array.isArray(r.body)) for (const s of r.body) rows.push({ device: d.id, deviceName: d.name, ...s });
  }));
  return { status: 200, body: { ...mergeRows(rows, params), indexing: null } };
}
