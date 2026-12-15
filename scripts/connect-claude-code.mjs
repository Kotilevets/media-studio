#!/usr/bin/env node
// Registers the studio MCP server in Claude Code at user scope, so that every
// Claude Code session of this user (the CLI and the Code tab of the desktop app)
// gets the studio tools as mcp__media-studio__*.
//
//   node scripts/connect-claude-code.mjs            register or refresh
//   node scripts/connect-claude-code.mjs --check    show what is registered and probe it
//   node scripts/connect-claude-code.mjs --remove   unregister
//   Options: --cli <path to claude>   --url <MCP address>
//
// Run it with the Node of the machine where Claude Code runs. With the studio in
// WSL and Claude Code on Windows that is the Windows Node:
//   node \\wsl.localhost\<distro>\<path>\media-studio\scripts\connect-claude-code.mjs
//
// The bearer token is read from the studio's .env and passed to
// `claude mcp add-json` on stdin. It is never printed and never appears on a
// command line. Claude Code stores it in its user configuration file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NAME = 'media-studio';
const DEFAULT_URL = 'http://127.0.0.1:8090/mcp';
// The studio answers a tool call with a single JSON response when the work is
// done. Claude Code waits 60 seconds for the first byte from an HTTP server
// unless the entry sets its own timeout, so longer renders would be cut off.
// One hour equals the request limit of the studio server itself.
const TOOL_TIMEOUT_MS = 3_600_000;
// The entry also tells the studio where this checkout lives on the computer that
// runs Claude Code (a UNC path when the studio is in WSL and Claude Code is on
// Windows). The server repeats it in its instructions, so a session that has
// only the MCP tools can find AGENTS.md, the brand files and its own results.
const HOST_DIR_HEADER = 'X-Studio-Host-Dir';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const fail = message => { console.error(`connect-claude-code: ${message}`); process.exit(1); };

function readToken() {
  const envFile = path.join(root, '.env');
  let text;
  try { text = fs.readFileSync(envFile, 'utf8'); }
  catch { fail(`cannot read ${envFile}; run bootstrap.sh first`); }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*STUDIO_MCP_TOKEN\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[1].replace(/^(['"])(.*)\1$/, '$2');
    if (!/^[\x21-\x7E]+$/.test(value)) fail('STUDIO_MCP_TOKEN in .env is empty or has spaces');
    return value;
  }
  fail('STUDIO_MCP_TOKEN is not set in .env');
}

function walkForCli(dir, depth, found) {
  if (depth < 0) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkForCli(full, depth - 1, found);
    else if (/^claude(\.exe)?$/i.test(entry.name) && /[\\/]claude-code[\\/]/i.test(full)) found.push(full);
  }
}

function findCli() {
  const explicit = option('--cli') || process.env.CLAUDE_CLI;
  if (explicit) {
    if (!fs.existsSync(explicit)) fail(`Claude Code not found at ${explicit}`);
    return explicit;
  }
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  // The desktop app ships its own copy of the engine and does not put it on PATH.
  const roots = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Claude-Data'),
       process.env.APPDATA && path.join(process.env.APPDATA, 'Claude')]
    : [path.join(os.homedir(), 'Library', 'Application Support', 'Claude')];
  const found = [];
  for (const dir of roots.filter(Boolean)) walkForCli(dir, 5, found);
  if (!found.length) fail('Claude Code was not found on PATH or in the desktop app data; pass --cli <path to claude>');
  return found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function configFile() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

function storedEntry() {
  try { return JSON.parse(fs.readFileSync(configFile(), 'utf8')).mcpServers?.[NAME]; }
  catch { return undefined; }
}

function childEnv() {
  const env = { ...process.env, DISABLE_AUTOUPDATER: '1' };
  // Started from inside a Claude Code session, the child must behave like a plain
  // terminal call and not like a part of that session.
  if (env.CLAUDECODE) {
    for (const key of Object.keys(env)) {
      if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PREVIEW_)/.test(key)) delete env[key];
    }
  }
  return env;
}

function runCli(cli, cliArgs, { input, token } = {}) {
  const mask = text => {
    let out = String(text ?? '');
    if (token) out = out.split(token).join('***');
    return out.replace(/(Bearer\s+)\S+/gi, '$1***').trim();
  };
  const viaShell = /\.cmd$/i.test(cli);
  try {
    const stdout = execFileSync(viaShell ? `"${cli}"` : cli, cliArgs, {
      input: input ?? '', encoding: 'utf8', env: childEnv(), shell: viaShell,
      timeout: 180_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, text: mask(stdout) };
  } catch (error) {
    return { ok: false, text: mask(`${error.stdout ?? ''}\n${error.stderr ?? ''}`) || mask(error.message) };
  }
}

function report(token) {
  const entry = storedEntry();
  if (!entry) { console.log(`"${NAME}" is not registered in ${configFile()}`); return false; }
  const stored = String(entry.headers?.Authorization ?? '');
  console.log(`registered in ${configFile()}:`);
  console.log(`  type ${entry.type}, url ${entry.url}`);
  console.log(`  timeout ${entry.timeout ?? 'not stored'} ms`);
  console.log(`  bearer token ${stored === `Bearer ${token}` ? 'matches' : 'DIFFERS from'} the studio .env`);
  let folder = entry.headers?.[HOST_DIR_HEADER];
  try { folder = folder && decodeURIComponent(folder); } catch { /* shown as stored */ }
  console.log(`  studio folder sent to the server: ${folder ?? 'not stored'}`);
  if (folder !== root) console.log(`  NOTE: this checkout is ${root}; run the script without --check to refresh the entry`);
  return true;
}

function firstBackup(config) {
  const prefix = `${path.basename(config)}.bak_`;
  try { return fs.readdirSync(path.dirname(config)).filter(name => name.startsWith(prefix) && name.endsWith(`_${NAME}`)).sort()[0]; }
  catch { return undefined; }
}

const cli = findCli();
const token = readToken();
console.log(`Claude Code: ${cli}`);

if (flag('--remove')) {
  if (!storedEntry()) { console.log(`"${NAME}" is not registered; nothing to remove`); process.exit(0); }
  const removed = runCli(cli, ['mcp', 'remove', '--scope', 'user', NAME], { token });
  console.log(removed.text);
  process.exit(removed.ok ? 0 : 1);
}

if (!flag('--check')) {
  const config = configFile();
  // The copy is taken before the first registration only: a refresh replaces
  // nothing but this entry, and a later copy would just repeat the token.
  const earlier = storedEntry() && firstBackup(config);
  if (earlier) console.log(`backup from before the first registration kept: ${path.join(path.dirname(config), earlier)}`);
  else if (fs.existsSync(config)) {
    const backup = `${config}.bak_${new Date().toISOString().slice(0, 10)}_${NAME}`;
    try { fs.copyFileSync(config, backup, fs.constants.COPYFILE_EXCL); console.log(`backup: ${backup}`); }
    catch (error) { if (error.code !== 'EEXIST') throw error; console.log(`backup of today kept: ${backup}`); }
  }
  if (storedEntry()) {
    const removed = runCli(cli, ['mcp', 'remove', '--scope', 'user', NAME], { token });
    if (!removed.ok) fail(`could not replace the existing entry:\n${removed.text}`);
  }
  const entry = {
    type: 'http',
    url: option('--url') || DEFAULT_URL,
    headers: { Authorization: `Bearer ${token}`, [HOST_DIR_HEADER]: encodeURIComponent(root) },
    timeout: TOOL_TIMEOUT_MS,
  };
  const addArgs = ['mcp', 'add-json', '--scope', 'user', NAME, '-'];
  let added = runCli(cli, addArgs, { input: JSON.stringify(entry), token });
  if (!added.ok) {
    // An older Claude Code may not know the per-server timeout field.
    console.log(`first attempt was refused:\n${added.text}\nretrying without the timeout field`);
    delete entry.timeout;
    added = runCli(cli, addArgs, { input: JSON.stringify(entry), token });
    if (!added.ok) fail(`Claude Code refused the entry:\n${added.text}`);
  }
  console.log(added.text);
}

if (!report(token)) process.exit(1);
const entry = storedEntry();
if (!entry.timeout) {
  console.log('  WARNING: no per-server timeout is stored. Tool calls longer than 60 seconds will be cut off');
  console.log('  unless MCP_TOOL_TIMEOUT (milliseconds) is set in the environment of Claude Code.');
}
const probe = runCli(cli, ['mcp', 'get', NAME], { token });
console.log(`probe by Claude Code itself (claude mcp get ${NAME}):`);
console.log(probe.text.split(/\r?\n/).map(line => `  ${line}`).join('\n'));
console.log('The tools appear in Claude Code sessions started after this point.');
process.exit(probe.ok ? 0 : 1);
