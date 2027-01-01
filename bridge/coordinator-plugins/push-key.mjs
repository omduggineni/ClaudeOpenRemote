// Coordinator plugin: owns the ONE VAPID key all the account's computers push with (a browser subscription is bound to a single key) and
// hands it to every device when it connects (op `link.pushKey`, handled by the device's push plugin). Created on first use, so a standalone
// bridge (which never has a device link) makes none. CR_PUSH_VAPID_FILE=off: devices keep their own keys; another value: the key file.
import path from 'node:path';
import { loadOrCreateVapid } from '../webpush.mjs';

export default function createPushKeyPlugin({ dataDir, log }) {
  const file = process.env.CR_PUSH_VAPID_FILE || path.join(dataDir, 'push-vapid.json');
  let key = null, failed = false;
  const get = () => {
    if (key || failed || process.env.CR_PUSH_VAPID_FILE === 'off') return key;
    try { const k = loadOrCreateVapid(file); key = { publicKey: k.publicKey, privateKey: k.privateKey }; if (k.created) log(`push: created the VAPID key pair in ${file}`); }
    catch (e) { failed = true; log(`push: ${e.message}; devices keep their own keys`); }
    return key;
  };
  return {
    name: 'push-key',
    async onDeviceLink({ device, call }) {
      const k = get(); if (!k) return;
      try { const r = await call('link.pushKey', k); if (r?.status !== 200 && r?.status !== 404) log(`device ${device}: push key refused (${r?.status} ${r?.body?.error || ''})`); } catch {}
    },
  };
}
