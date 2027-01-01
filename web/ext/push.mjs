// Push extension (PWA side of bridge/plugins/push.mjs): turns on Web Push for this browser and registers the subscription with the
// computers, so they can notify the phone when Claude needs an answer or has finished, even with the app closed. sw.js shows the
// notifications and opens the chat when one is tapped. While the app is visible it tells the computers which chat is on screen
// (pushPresence), so that chat is not notified. Listed in web/ext/index.mjs; see app.js ("extensions") for the host API.
//
// A browser has one subscription, bound to one VAPID key. Behind a coordinator every computer gets the coordinator's key when it connects,
// so one subscription serves them all; whenever the app opens (and every few minutes while it is visible) it registers the subscription
// with any computer that has the same key but does not know it yet (e.g. a computer added later). The dialog shows what each one does.
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
const LS_DEVS = 'push:devs'; // the computers this browser registered with (presence goes to them)

export default function pushExtension({ call, esc, state }) {
  const regDevs = () => { try { return JSON.parse(localStorage[LS_DEVS] || '[]'); } catch { return []; } };
  const setRegDevs = (l) => (localStorage[LS_DEVS] = JSON.stringify([...new Set(l)]));
  const subscription = async () => (supported() ? (await navigator.serviceWorker.ready).pushManager.getSubscription() : null);
  const subKey = (s) => (s?.options?.applicationServerKey ? b64u(s.options.applicationServerKey) : null);
  // The computers to show: the coordinator's list, or the one standalone computer (id '').
  const devices = () => { const { devices: d } = state(); return d?.length ? d.map((x) => ({ id: x.id, name: x.name || x.id, on: x.connected !== false })) : [{ id: '', name: 'This computer', on: true }]; };
  const op = async (name, params, dev) => { try { const r = await call(name, params, dev); return r.status === 200 ? r.body : { error: r.body?.error || `error ${r.status}` }; } catch (e) { return { error: e.message }; } };

  // ---- presence: which chat is on screen (the computers skip notifying it)
  // The endpoint is cached so that "hidden" goes out synchronously: iOS may suspend the page right after visibilitychange / pagehide,
  // and a lost "hidden" would keep the chat muted until the computer's presence timeout.
  let lastSent = '', lastAt = 0, endpoint = null;
  const refreshEndpoint = () => subscription().then((s) => (endpoint = s?.endpoint || null), () => {});
  function presence(force, hidden = document.visibilityState !== 'visible') {
    if (!endpoint || !regDevs().length) return;
    const visible = !hidden, chatId = state().chat?.reqId || null, key = `${visible}:${chatId}`;
    if (!force && key === lastSent && (!visible || Date.now() - lastAt < 20000)) return;
    lastSent = key; lastAt = Date.now();
    for (const d of regDevs()) op('pushPresence', { endpoint, visible, chatId }, d);
  }
  if (supported()) refreshEndpoint();
  setInterval(() => presence(false), 2000);
  document.addEventListener('visibilitychange', () => presence(true));
  addEventListener('pagehide', () => presence(true, true));

  // ---- keep every computer registered (no user gesture needed: the subscription already exists and permission is granted)
  const label = () => `${/iPhone|iPad/.test(navigator.userAgent) ? 'iOS' : /Android/.test(navigator.userAgent) ? 'Android' : 'Browser'} ${new Date().toISOString().slice(0, 10)}`;
  let syncing = false, syncedAt = 0;
  async function sync() {
    if (syncing || !supported() || Notification.permission !== 'granted') return;
    syncing = true;
    try {
      const s = await subscription(); if (!s) return;
      const mine = subKey(s), reg = new Set(regDevs()); endpoint = s.endpoint;
      for (const x of devices()) {
        if (!x.on) continue;
        const st = await op('pushStatus', { endpoint: s.endpoint }, x.id);
        if (st.error) continue;                                        // offline / no push plugin: leave its entry as it was
        if (!st.key || (mine && st.key !== mine)) { reg.delete(x.id); continue; }
        if (st.subscribed) { reg.add(x.id); continue; }
        if ((await op('pushSubscribe', { subscription: s.toJSON(), key: st.key, dev: x.id, label: label() }, x.id)).ok) reg.add(x.id);
      }
      setRegDevs([...reg]); syncedAt = Date.now(); presence(true);
    } catch {} finally { syncing = false; }
  }
  setTimeout(sync, 3000);                                              // (after the first refresh has loaded the computer list)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - syncedAt > 5 * 60000) sync(); });

  // ---- the dialog
  async function show(c) {
    const d = document.createElement('div'); d.className = 'sdlg'; document.body.appendChild(d);
    const home = c?.dev ?? state().dev ?? '';
    const frame = (inner, acts) => { d.innerHTML = `<div class="sbox"><h3>🔔 Notifications</h3>${inner}<div class="acts">${acts}<button data-close>Close</button></div></div>`; d.querySelector('[data-close]').onclick = () => d.remove(); };
    if (!supported()) {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      return frame(`<div class="sdesc">${ios ? 'On iPhone and iPad, notifications only work in the installed app: tap Share, then <b>Add to Home Screen</b>, and open Claude Remote from there.' : 'This browser does not support Web Push here (it needs a secure page and a service worker).'}</div>`, '');
    }
    async function draw(note = '') {
      frame('<div class="sdesc">Checking…</div>', '');
      const s = await subscription().catch(() => null), mine = subKey(s);
      const rows = await Promise.all(devices().map(async (x) => ({ ...x, st: x.on ? await op('pushStatus', { endpoint: s?.endpoint || '' }, x.id) : { error: 'offline' } })));
      const primary = rows.find((r) => r.id === home) || rows[0];
      const line = (r) => {
        const st = r.st || {}; let what;
        if (st.error) what = /unknown op|not found/i.test(st.error) ? 'no push support (update it)' : esc(st.error);
        else if (!st.key) what = 'push is off on this computer';
        else if (st.subscribed && (!mine || st.key === mine)) what = '✓ notifies this phone';
        else if (mine && st.key !== mine) what = 'uses a different key (restart it so it gets the coordinator\'s key, then tap Turn on)';
        else what = 'not notifying';
        return `<div class="srow2"><div><b>${esc(r.name)}</b><small>${what}</small></div></div>`;
      };
      const perm = Notification.permission, on = !!s && rows.some((r) => r.st?.subscribed);
      frame(`${rows.map(line).join('')}${perm === 'denied' ? '<div class="sdesc">Notifications are blocked for this app in the system settings.</div>' : ''}${note ? `<div class="sdesc">${esc(note)}</div>` : ''}
        <div class="snote">You get a notification when Claude asks for permission, a question or a secret, and when it finishes, except for the chat you have open.</div>`,
        `${on ? '<button class="allow" data-test>Send test</button><button class="deny" data-off>Turn off</button>' : `<button class="allow" data-on ${perm === 'denied' ? 'disabled' : ''}>Turn on</button>`}`);
      d.querySelector('[data-on]')?.addEventListener('click', () => turnOn(rows, primary).then(draw, (e) => draw(e.message)));
      d.querySelector('[data-off]')?.addEventListener('click', () => turnOff(rows).then(() => draw(), (e) => draw(e.message)));
      d.querySelector('[data-test]')?.addEventListener('click', async () => {
        const s2 = await subscription(); const res = await Promise.all(rows.filter((r) => r.st?.subscribed).map(async (r) => `${r.name}: ${((x) => (x.ok ? 'sent' : `failed (${x.status || ''} ${x.reason || x.error || ''})`.replace(' )', ')')))(await op('pushTest', { endpoint: s2.endpoint }, r.id))}`));
        draw(res.join(' · '));
      });
    }
    draw();
  }

  async function turnOn(rows, primary) {
    const perm = await Notification.requestPermission(); // first await of the tap: iOS only allows the prompt from a user gesture
    if (perm !== 'granted') throw new Error('Notifications were not allowed.');
    const key = primary?.st?.key || rows.find((r) => r.st?.key)?.st.key;
    if (!key) throw new Error('No computer here has push turned on.');
    const reg = await navigator.serviceWorker.ready;
    let s = await reg.pushManager.getSubscription();
    if (s && subKey(s) !== key) { await s.unsubscribe(); s = null; } // bound to another computer's key: start over with this one
    if (!s) s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(key) });
    const done = [], fails = [];
    for (const r of rows) {
      if (r.st?.key !== key) continue;
      const res = await op('pushSubscribe', { subscription: s.toJSON(), key, dev: r.id, label: label() }, r.id);
      (res.ok ? done : fails).push(res.ok ? r.id : `${r.name}: ${res.error}`);
    }
    setRegDevs(done); endpoint = s.endpoint; presence(true);
    if (fails.length) throw new Error(fails.join('; '));
    return '';
  }

  async function turnOff(rows) {
    const s = await subscription();
    if (s) { for (const r of rows) if (r.on) await op('pushUnsubscribe', { endpoint: s.endpoint }, r.id); await s.unsubscribe(); }
    setRegDevs([]); endpoint = null;
  }

  return {
    id: 'push', name: 'Notifications',
    available: (info) => !!info?.push,               // the computer has the push plugin
    menu: (c) => [{ icon: '🔔', label: 'Notifications', run: () => show(c) }],
  };
}
