// PWA extensions: in-page ES modules, imported by app.js before the first render. Each default-exports a factory (host) -> extension
// (see "extensions" in app.js for the host API and the extension object). To add one: put it in this folder, add a line below,
// and add its path to SHELL in sw.js. Device-side plugins live in bridge/plugins/.
export { default as secrets } from './secrets.mjs';
export { default as push } from './push.mjs';
