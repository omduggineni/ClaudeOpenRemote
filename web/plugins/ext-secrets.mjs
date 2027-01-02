import { loadExtension } from '/plugins/extensions.mjs';
export default (ctx) => loadExtension(ctx, '/ext/secrets.mjs', 'secrets');
