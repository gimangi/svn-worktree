'use strict';
/**
 * Proposed VS Code API for an extension installed from a VSIX: VS Code allows it only for extension ids listed in
 * argv.json ("enable-proposed-api"), read when VS Code starts. Without it the extension runs as before and VS Code
 * leaves out what needs the proposal (here: the chat sessions list, the menus of the Agents window).
 *
 * No `vscode` here (test/agents-window.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** %USERPROFILE%\.vscode\argv.json (the file "Preferences: Configure Runtime Arguments" opens). */
const argvFile = () => path.join(os.homedir(), '.vscode', 'argv.json');

/** argv.json is JSON with comments: the id is added as text, the rest of the file stays as it is. */
function withProposedApi(text, id) {
  if (text.includes(`"${id}"`)) return text;
  const m = /"enable-proposed-api"\s*:\s*\[/.exec(text);
  if (m) {
    const at = m.index + m[0].length;
    const empty = /^\s*\]/.test(text.slice(at));
    return text.slice(0, at) + `"${id}"` + (empty ? '' : ', ') + text.slice(at);
  }
  const end = text.lastIndexOf('}');
  if (end < 0) throw new Error('argv.json 형식을 알 수 없습니다.');
  const body = text.slice(0, end).replace(/\s+$/, '');
  const needsComma = /[^{,\s]$/.test(body.replace(/\/\/[^\n]*$/gm, '').replace(/\s+$/, ''));
  return `${body}${needsComma ? ',' : ''}\n\t"enable-proposed-api": ["${id}"]\n}\n`;
}

/** true: argv.json lists the id (VS Code uses it from its next start). */
function listedInArgv(id, file = argvFile()) {
  try { return fs.readFileSync(file, 'utf8').includes(`"${id}"`); } catch (_) { return false; }
}

/**
 * List the id in argv.json; the file as it was is kept as argv.json.svnwt-backup.
 * @returns {{file:string, changed:boolean}}
 */
function allowInArgv(id, file = argvFile()) {
  const had = fs.existsSync(file);
  const text = had ? fs.readFileSync(file, 'utf8') : '{\n}\n';
  const next = withProposedApi(text, id);
  if (next === text) return { file, changed: false };
  if (had) fs.copyFileSync(file, file + '.svnwt-backup');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next, 'utf8');
  return { file, changed: true };
}

module.exports = { argvFile, withProposedApi, listedInArgv, allowInArgv };
