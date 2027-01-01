// A device plugin for the browser tests: one command the PWA can run on the computer (op `command`). Loaded by test/browser-server.mjs.
export default () => ({ name: 'hellocmd', clientUI: false,
  commands: { hello: { run: async (p) => ({ status: 200, body: { text: `hello ${p.arg || 'there'} from the computer` } }) }, listonly: {} } });
