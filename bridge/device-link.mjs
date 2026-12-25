// The coordinator's view of a remote device: a device-interface object (call / stream / file) that forwards over whichever device
// socket is currently attached. No device attached (or it drops mid-request) answers 503; a stream that was open when the device
// dropped simply ends, and the PWA's existing "re-attach from the last seq" logic resumes it once the device is back.
// One device at a time for now: a newer connection replaces the older one.
export function createDeviceLink({ token, log = console.log }) {
  let cur = null;
  const none = { status: 503, body: { error: 'no device connected' } }, lost = { status: 503, body: { error: 'device disconnected' } };
  const via = (m) => async (...a) => { const peer = cur; if (!peer) return none; try { return await peer.remote[m](...a); } catch { return lost; } };
  return {
    token,
    device: { call: via('call'), stream: via('stream'), file: via('file'), start() {} },
    get connected() { return !!cur; },
    attach(peer) {
      if (cur) cur.close(4000, 'replaced by a newer connection');
      cur = peer; log('device connected');
      peer.onclose = () => { if (cur === peer) { cur = null; log('device disconnected'); } };
    },
  };
}
