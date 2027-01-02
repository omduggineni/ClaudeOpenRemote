// Voice: dictation (mic) and hands-free voice mode (listen -> send on silence -> read the reply -> listen; permission prompts can be answered aloud).
export default function voice(ctx) {
  const host = ctx.require('host');
  const { ICON, S, answerPerm, curH } = host.app;

  const voiceStatus = () => (S.voice.on ? (S.voice.listening ? '🎙 Listening…' : S.chat?.running ? '💭 Thinking…' : '🔊 Voice mode on') : '');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, permAsk = null;
  function dictate(ta, grow) {
    if (!SR) return alert('Speech recognition is not supported in this browser (needs HTTPS and Safari/Chrome).');
    if (rec) { rec.stop(); return; }
    startRec((t, final) => { ta.value = t; grow(); }, () => {});
  }
  function startRec(onText, onEnd) {
    rec = new SR(); rec.interimResults = true; rec.continuous = false; rec.lang = navigator.language || 'en-US';
    S.voice.listening = true; refreshVoiceUI();
    let last = '';
    rec.onresult = (ev) => { last = [...ev.results].map((r) => r[0].transcript).join(''); onText(last, ev.results[ev.results.length - 1].isFinal); };
    rec.onerror = () => {};
    rec.onend = () => { rec = null; S.voice.listening = false; refreshVoiceUI(); onEnd(last.trim()); };
    try { rec.start(); } catch { rec = null; S.voice.listening = false; }
  }
  function toggleVoice() {
    if (!SR || !window.speechSynthesis) return alert('Voice mode needs speech recognition + synthesis (HTTPS required).');
    if (S.voice.on) return stopVoice();
    S.voice.on = true; refreshVoiceUI(); listen();
  }
  function listen() {
    if (!S.voice.on || rec) return;
    startRec((t) => S.voice.fill?.(t), (final) => {
      if (!S.voice.on) return;
      if (permAsk) return handlePermAnswer(final);
      if (final) S.voice.send?.(); else setTimeout(listen, 400);   // silence → listen again
    });
  }
  function askPermByVoice(p) {
    permAsk = p; rec?.stop();
    speak(`${curH().name} wants to use ${p.tool}. ${p.description || p.input}. Say allow, always allow, or deny.`, () => listen());
  }
  function handlePermAnswer(t) {
    const p = permAsk; t = t.toLowerCase(); if (!p) return;
    if (/\b(always)\b/.test(t) && p.canRemember) { permAsk = null; answerPerm(p.requestId, true, true); }
    else if (/\b(allow|yes|yeah|approve|go ahead|ok|okay)\b/.test(t)) { permAsk = null; answerPerm(p.requestId, true, false); }
    else if (/\b(deny|no|nope|stop|don't|cancel)\b/.test(t)) { permAsk = null; answerPerm(p.requestId, false, false); }
    else return listen();
    S.voice.fill?.('');
  }
  function speak(text, done) {
    const clean = (text || '').replace(/```[\s\S]*?```/g, ' code block omitted. ').replace(/`([^`]+)`/g, '$1').replace(/[*_#>]/g, '');
    if (!clean.trim() || !S.voice.on) return done?.();
    speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(clean.slice(0, 1500)); u.onend = u.onerror = () => done?.();
    speechSynthesis.speak(u);
  }
  function stopVoice() { S.voice.on = false; permAsk = null; speechSynthesis?.cancel(); rec?.abort?.(); rec = null; S.voice.listening = false; refreshVoiceUI(); }
  function refreshVoiceUI() {
    document.getElementById('vstatus')?.replaceChildren(voiceStatus());
    document.getElementById('voice')?.classList.toggle('on', S.voice.on);
    document.getElementById('mic')?.classList.toggle('rec', S.voice.listening && !S.voice.on);
  }
  ctx.add('slot:composer-actions', 'voice', { order: 0, mount(el, { ta, grow, send, onSend }) {
    el.innerHTML = `<button class="btn ${S.voice.listening && !S.voice.on ? 'rec' : ''}" id="mic" title="Dictate">${ICON.mic}</button><button class="btn voice ${S.voice.on ? 'on' : ''}" id="voice" title="Voice mode">${ICON.wave}</button>`;
    el.querySelector('#mic').onclick = () => dictate(ta, grow);
    el.querySelector('#voice').onclick = () => toggleVoice(onSend);
    S.voice.fill = (t) => { ta.value = t; grow(); };
    S.voice.send = send;
    const vs = document.getElementById('vstatus'); if (vs) vs.innerHTML = voiceStatus();
    return () => { el.innerHTML = ''; const v = document.getElementById('vstatus'); if (v) v.innerHTML = ''; };
  } });
  ctx.on('voice/stop', stopVoice);
  ctx.on('run/permission', (c, e) => { if (S.voice.on && S.chat === c) askPermByVoice(e); });
  ctx.on('run/finished', (c, spoken) => { if (S.voice.on && !c.error && S.chat === c) { const last = c.msgs.findLast((m) => m.r === 'a'); speak(last?.t || spoken, () => listen()); } });
  ctx.effect(() => () => stopVoice());
}
