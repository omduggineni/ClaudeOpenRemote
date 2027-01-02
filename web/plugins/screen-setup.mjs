// The sign-in screen: asks for the bridge token (or sends you to Tailscale sign-in when the coordinator uses it).
export default function screenSetup(ctx) {
  const host = ctx.require('host');
  const { LS, S, api, esc, refresh, render, setView } = host.app;

  async function renderSetup() {
    setView(`<div class="setup"><h1>Pinwheel</h1></div>`);
    let cfg = null; try { cfg = await (await fetch('/auth/config')).json(); } catch {}
    if (S.token) return; // signed in while we were asking
    if (cfg?.mode === 'oidc') { // this coordinator signs people in with tsidp (a Tailscale account); there is no token to type
      setView(`<div class="setup"><h1>Pinwheel</h1>
        <p>Sign in with your Tailscale account to reach your computers.</p>
        <a class="go" id="go" href="/auth/login">Sign in with Tailscale</a><p id="err"></p></div>`);
      return;
    }
    setView(`<div class="setup"><h1>Pinwheel</h1>
      <p>Connected to <b>${esc(location.host)}</b>. Enter the bridge token printed by <code>run-bridge.sh</code> on your Mac.</p>
      <input id="tok" type="password" placeholder="Bridge token" autocapitalize="off" autocorrect="off">
      <button class="go" id="go">Connect</button><p id="err"></p></div>`);
    document.getElementById('go').onclick = async () => {
      S.token = document.getElementById('tok').value.trim(); LS.token = S.token;
      try { await api('/api/info'); await refresh(); render(); } catch { document.getElementById('err').textContent = 'Could not connect — check the token.'; }
    };
  }
  ctx.add('screens', 'setup', { order: 0, match: (S) => !S.token, show: renderSetup });
}
