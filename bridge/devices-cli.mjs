#!/usr/bin/env node
// Manage the coordinator's per-device credentials (CR_DEVICES_FILE, default bridge/devices.json; the running coordinator re-reads it).
//   node devices-cli.mjs add <id> [display name]   create a device and print the token to give that computer
//   node devices-cli.mjs list                      ids, names (tokens are never printed again)
//   node devices-cli.mjs remove <id>               revoke: a connected device is dropped within seconds
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ID_RE, readDevicesFile } from './devices.mjs';

const FILE = process.env.CR_DEVICES_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), 'devices.json');
const [cmd, id, ...rest] = process.argv.slice(2);
const read = () => (fs.existsSync(FILE) ? readDevicesFile(FILE) : {});
const write = (d) => { const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, FILE); };
const die = (m) => { console.error(m); process.exit(1); };

try {
  if (cmd === 'add') {
    if (!id || !ID_RE.test(id)) die('usage: devices-cli.mjs add <id> [display name]   (id: lowercase letters, digits, . _ - ; at most 32)');
    const d = read(); if (d[id]) die(`device "${id}" already exists (remove it first to issue a new token)`);
    const token = crypto.randomBytes(24).toString('hex'), name = rest.join(' ').trim();
    d[id] = name ? { token, name } : { token }; write(d);
    console.log(`Device "${id}" added to ${FILE}.\nOn that computer set:\n  CR_DEVICE_TOKEN=${token}\n  CR_COORDINATOR=wss://<coordinator host>/device`);
  } else if (cmd === 'list') {
    for (const [k, v] of Object.entries(read())) console.log(`${k}${v.name ? `  (${v.name})` : ''}`);
  } else if (cmd === 'remove') {
    const d = read(); if (!d[id]) die(`no device "${id}"`); delete d[id]; write(d); console.log(`Device "${id}" removed.`);
  } else die('usage: devices-cli.mjs add <id> [name] | list | remove <id>');
} catch (e) { die(e.message); }
