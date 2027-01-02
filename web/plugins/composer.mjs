// The message box: the text area, the Send / Stop button, slash-command routing (/model, /effort ... and plugin commands) and the slots other plugins fill (tools on the left: attach, options; actions on the right: voice; thumbnails; the command bar). Provides the `composer` service the home and chat screens use.
export default function composer(ctx) {
  const host = ctx.require('host');
  const { ICON, S, devOn, extCall, extras, kernel, loadCommands, mountSlot, refresh, save, selectDevice, stopChat } = host.app;

  function composerHTML(id, placeholder, o = {}) { // o.above: HTML between the command bar and the box (the home screen's pills)
    return `<div class="composer">
      <div class="vstatus" id="vstatus"></div>
      <div class="slashbar" id="slashbar" hidden></div>
      ${o.above || ''}
      <div class="box"><div class="thumbs" id="thumbs" hidden></div><textarea id="${id}" rows="1" placeholder="${placeholder}"></textarea>
        <div class="row">
          <span id="composer-tools" style="display:contents"></span>
          <span class="sp"></span>
          <span id="composer-actions" style="display:contents"></span>
          <button class="btn send" id="send" title="Send">${ICON.up}</button>
        </div></div></div>`;
  }
  function wireComposer(id, onSend) {
    const ta = document.getElementById(id);
    const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; };
    ta.oninput = grow; // (the slash bar plugin listens to the same input events)
    const go = () => { const t = ta.value.trim(); if (t || extras()?.has()) { ta.value = ''; grow(); ta.dispatchEvent(new Event('input')); routeSend(t, onSend); } };
    mountSlot('composer-thumbs', document.getElementById('thumbs'), {});
    mountSlot('composer-tools', document.getElementById('composer-tools'), { ta });
    mountSlot('composer-slash', document.getElementById('slashbar'), { ta, grow, load: loadCommands });
    mountSlot('composer-actions', document.getElementById('composer-actions'), { ta, grow, send: go, onSend });
    // while a run is going the button is Stop, unless a /btw side question is typed
    document.getElementById('send').onclick = () => (id === 'reply' && S.chat?.running && !clientCmd(ta.value.trim())?.def.midRun ? stopChat() : go());
  }
  const clientCmd = (t) => { const m = t.match(/^\/(\w[\w:-]*)\s*([\s\S]*)$/); const name = m?.[1].toLowerCase(); return m && kernel?.registry('commands').has(name) ? { name, arg: m[2].trim(), def: kernel.registry('commands').get(name) } : null; };
  function routeSend(t, onSend) {
    const hit = clientCmd(t);
    const pm = !hit && t.match(/^\/(\w[\w:-]*)\s*([\s\S]*)$/);
    if (pm && S.pluginCmds?.has(pm[1].toLowerCase()) && !extras()?.has()) { // a command a plugin on the computer runs itself (op `command`)
      const c = S.chat, note = (x) => { if (c) { c.msgs.push({ r: 's', t: x }); kernel.emit('view/chat', true); } else alert(x); };
      return extCall('command', { name: pm[1].toLowerCase(), params: { arg: pm[2].trim(), sessionId: c?.sessionId || null, cwd: c?.cwd || S.folder } }, c ? c.dev : S.dev)
        .then((r) => note(r.body?.text ?? r.body?.error ?? `/${pm[1]}: done`), (e) => note(e.message));
    }
    if (!hit) return onSend(t);
    if (extras()?.has()) return alert('Attachments can only be sent with a regular message, not a /' + hit.name + ' command.');
    const c = S.chat, note = (x) => { if (c) { c.msgs.push({ r: 's', t: x }); kernel.emit('view/chat', true); } else alert(x); };
    hit.def.run(hit.arg, { chat: c, note });
  }
  ctx.provide('composer', { html: composerHTML, wire: wireComposer });
}
