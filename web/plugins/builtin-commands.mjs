// Slash commands the client handles itself (the bridge starts a fresh CLI process per message, so process-local state such as a model choice
// would not stick there): /btw (side question, works mid-run), /model, /effort, /clear, /new. Everything else (/compact, /context, skills ...)
// goes to the agent as a normal prompt. A plugin adds its own with ctx.add('commands', name, { description, midRun?, run(arg, env) }):
//   env = { chat, note(text) }   note() shows a line in the chat (or an alert on the home screen). midRun: allowed while a run is going.
export default function builtinCommands(ctx) {
  const { app } = ctx.require('host'), { S, curH, modelsOf, modelOf, modelKey, save, EFFORTS } = app;
  const cmd = (name, def) => ctx.add('commands', name, def);
  cmd('btw', { description: 'Ask a side question about this session', midRun: true, run(arg, { chat, note }) {
    if (!curH().features?.btw) return note(`/btw is not available for ${curH().name}.`);
    if (!arg) return note('Usage: /btw <question>');
    return chat ? app.btw(chat, arg) : alert('/btw asks a side question about the current session. Open a session first.');
  } });
  const setting = (name, describe) => cmd(name, { description: `Set the ${name}`, midRun: true, run(arg, { note }) {
    if (name === 'effort' && !curH().features?.effort) return note(`${curH().name} has no effort setting.`);
    const map = name === 'model' ? modelsOf(curH().id) : EFFORTS, key = name === 'model' ? modelKey(curH().id) : name;
    const hit = Object.keys(map).find((k) => k === arg.toLowerCase() || map[k].toLowerCase() === arg.toLowerCase());
    if (!hit) return note(`/${name} ${Object.keys(map).join(' | ')}  (now: ${(name === 'model' ? modelOf(curH().id) : S[key]) || 'default'})`);
    save(key, hit); app.refreshOpts();
    note(`${name === 'model' ? 'Model' : 'Effort'} set to ${map[hit]}.`);
  } });
  setting('model'); setting('effort');
  const fresh = { description: 'Start a new conversation', run(arg, { chat, note }) {
    if (chat?.running) return note('Stop the current run before /clear.');
    if (chat) { app.newConversation(chat); return note('Started a new conversation.'); }
  } };
  cmd('clear', fresh); cmd('new', fresh);
}
