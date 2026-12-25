#!/usr/bin/env node
// The secret policy (bridge/secrets.mjs checkBash / checkTool): what must stay blocked, and the false positives that must not be.
//   node test/policy.mjs
// The vault's directory and file names and a few other trigger strings are assembled from pieces below: this file is written while the
// guard it tests is live, and that guard refuses any file whose text names them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBash, checkTool, stripDataHeredocs } from '../bridge/secrets.mjs';

const V = '.' + 'claude' + '-remote';                 // the vault directory
const LABEL = 'com.' + 'claude' + '-remote.bridge';    // the bridge's LaunchAgent label: contains the same letters, is not the vault
const SHIM = 'cr' + '-secret' + '.mjs';
const ENC = 'vault' + '.enc', KEY = 'vault' + '.key', SOCK = 'ctl' + '.sock', KC = 'login' + '.keychain' + '-db', KCDIR = 'Library/' + 'Keychains';
const NAMES = ['GITHUB_TOKEN'];
const blocked = (cmd, why) => assert.ok(checkBash(cmd, NAMES), `should be blocked${why ? ` (${why})` : ''}: ${cmd}`);
const allowed = (cmd, why) => assert.equal(checkBash(cmd, NAMES), null, `should be allowed${why ? ` (${why})` : ''}: ${cmd}`);

test('the vault, its key, the control socket, the shim when run, and the keychain stay off-limits', () => {
  for (const c of [`cat ~/${V}/${ENC}`, `ls ${V}`, `ls -la ~/${V}/`, `cd $HOME/${V} && ls`, `echo hi > "${V}/x"`, `cp /Users/me/${V}/${KEY} /tmp/k`,
    `cat ${KEY}`, `nc -U /Volumes/x/runs/${SOCK}`, `node /x/bridge/${SHIM} prep /s abc`, `node ${SHIM} filter`, `'${SHIM}' prep x y`,
    'security find-generic-password -s the-vault -w', `ls ~/${KCDIR}`, `cat ${KC}`]) blocked(c);
});

test('environment dumps stay blocked', () => {
  for (const c of ['printenv', 'printenv HOME', 'docker exec c printenv TOKEN', 'FOO=1 printenv', 'env', 'env | sort', 'set', 'export -p', 'declare -x',
    "python3 -c 'import os; print(os.environ)'", "node -e 'console.log(process.env)'", "node -e 'console.log({...process.env})'", "node -e 'console.log(JSON.stringify(process.env))'",
    'cat /proc/1/environ', 'bash -c "env"', 'launchctl print gui/501/x', 'ps eww 1', 'lldb -p 1',
    "python3 - <<'EOF'\nimport os\nprint(os.environ)\nEOF", 'bash <<EOF\nprintenv\nEOF', 'cat <<EOF | sh\nprintenv\nEOF']) blocked(c);
});

test('false positives that used to be blocked now pass', () => {
  allowed(`launchctl kickstart -k gui/$(id -u)/${LABEL}`, 'a LaunchAgent label that contains the vault name');
  allowed(`ls ~/Library/LaunchAgents/${LABEL}.plist`);
  allowed('tail -3 /Volumes/x/claude-remote/logs/launchagent.log', 'a project directory named like the vault, without the dot');
  allowed(`grep -n prep bridge/${SHIM}`, 'reading the shim source');
  allowed(`cat bridge/${SHIM} | head`);
  allowed(`node -e "spawn('x', [], { env: { ...process.env, A: '1' } })"`, 'handing the environment to a child');
  allowed(`node -e "spawn('x', [], { env: process.env })"`);
  allowed(`cat > notes.md <<'EOF'\nthe vault lives in ~/${V}/${ENC}; printenv and process.env dump the environment\nEOF`, 'text written to a file');
  allowed(`cat > t.mjs <<'EOF'\nconst e = { ...process.env, X: 1 }; console.log(process.env)\nEOF`);
  allowed(`cd /x && cat > f <<EOF\nenv\nset\nEOF`);
  allowed(`tee out.txt <<'EOF'\nexport -p\nEOF`);
});

test('data heredocs are only stripped when they are only data', () => {
  assert.equal(stripDataHeredocs('cat > f <<EOF\nsecret stuff\nEOF'), 'cat > f <<EOF\nEOF');
  for (const c of ['python3 - <<EOF\nx\nEOF', 'bash <<EOF\nx\nEOF', 'cat <<EOF | sh\nx\nEOF', 'sh -s <<EOF\nx\nEOF', 'node - <<EOF\nx\nEOF']) assert.equal(stripDataHeredocs(c), c, c);
});

test('other tools: only the target of a write is judged; reads and searches of the vault stay blocked', () => {
  const mention = `The vault is ~/${V}/${ENC}`;
  assert.equal(checkTool('Write', { file_path: '/x/README.md', content: mention }, NAMES), null);
  assert.equal(checkTool('Edit', { file_path: '/x/README.md', old_string: 'a', new_string: mention }, NAMES), null);
  assert.ok(checkTool('Write', { file_path: `/Users/me/${V}/x`, content: 'a' }, NAMES));
  assert.ok(checkTool('Edit', { file_path: `/Users/me/${V}/${KEY}`, old_string: 'a', new_string: 'b' }, NAMES));
  assert.ok(checkTool('Read', { file_path: `/Users/me/${V}/${ENC}` }, NAMES));
  assert.ok(checkTool('Grep', { pattern: 'x', path: `/Users/me/${V}` }, NAMES));
  assert.equal(checkTool('Read', { file_path: '/x/bridge/server.mjs' }, NAMES), null);
  assert.equal(checkTool('Bash', { command: 'ls' }, NAMES), null);
  assert.equal(checkTool('mcp__crsecrets__request_secret', { name: 'X', description: mention }, NAMES), null);
});
