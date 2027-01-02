// Standalone bridge over TLS with the fake claude and fixtures, for driving the real PWA in a browser: node test/browser-server.mjs
// KEEP=1 restarts without wiping the fixtures / runs. The bridge is a child process; killing this script alone leaves it running.
import path from 'node:path';
import { fixtures, server, CERT, KEY, WORK } from './lib.mjs';
const fx = process.env.KEEP ? { home: path.join(WORK, 'home'), files: path.join(WORK, 'files') } : fixtures();
const s = server('server.mjs', 'b-sa', 7996, fx, { CR_TLS_CERT: CERT, CR_TLS_KEY: KEY, CR_PLUGINS: process.env.CR_PLUGINS ?? `attachments,secrets,push,${path.join(path.dirname(new URL(import.meta.url).pathname), 'plugins', 'hello-cmd.mjs')}` });
await s.start(); console.log('READY', s.base, 'token=test'); setInterval(() => {}, 1e6);
