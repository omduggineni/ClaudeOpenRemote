#!/usr/bin/env node
// A stand-in for `open` in the tests: instead of starting a browser it records what it was asked to open (the path, its permissions, its contents).
import fs from 'node:fs';
import path from 'node:path';
const f = process.argv[2], out = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.work', 'ui-opened.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ path: f, mode: fs.statSync(f).mode & 0o777, html: fs.readFileSync(f, 'utf8'), argv: process.argv.slice(2) }));
