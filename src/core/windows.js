'use strict';
/**
 * VS Code windows of this PC handing one another what goes into a chat's input.
 *
 * Each window has its own extension host (another process), but all of them use the same svnwt home. A window that
 * takes requests (the Agents window) keeps a file about itself in <home>/windows, and a window that wants its text and
 * attachments to go there leaves them in the same folder:
 *   <pid>.json            { pid, kind, folders, focused, activeAt }   the window, written by its extension host
 *   req.<pid>.<id>.json   { id, from, at, … }                         a request for that window, written by the sender
 *   ack.<id>.json         { ok, error? }                              written by the receiver once it has handled it
 * The sender waits for the answer; a request nobody took in time is taken back, and the sender handles it itself.
 * No `vscode` here (test/window-relay.js).
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');

/** A request older than this is not delivered any more: its sender gave up long ago. */
const MAX_AGE_MS = 60 * 1000;

function dir() { return path.join(store.appHome(), 'windows'); }
function names() { try { return fs.readdirSync(dir()); } catch (_) { return []; } }
function rm(file) { try { fs.rmSync(file, { force: true }); } catch (_) { /* in use: swept later */ } }
/** Written under another name first: a reader never sees half a file. */
function put(file, data) {
  store.ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** This window, for the others. `info`: { kind, folders, focused, activeAt }. */
function announce(info) {
  try { put(path.join(dir(), `${process.pid}.json`), { ...info, pid: process.pid, at: Date.now() }); } catch (_) { /* best effort */ }
}

function withdraw(pid = process.pid) { rm(path.join(dir(), `${pid}.json`)); }

/** The windows that announced themselves and still run (files of ended ones are removed). */
function list() {
  const out = [];
  for (const n of names()) {
    if (!/^\d+\.json$/.test(n)) continue;
    const pid = Number(n.slice(0, -5));
    const file = path.join(dir(), n);
    if (pid !== process.pid && !store.pidAlive(pid)) { rm(file); continue; }
    const j = store.readJson(file, null);
    if (j && j.pid === pid) out.push(j);
  }
  return out;
}

let seq = 0;
/** Leave a request for the window `toPid`. @returns {string} its id, for waitAck */
function post(toPid, body) {
  const id = `${Date.now().toString(36)}-${process.pid.toString(36)}-${(seq++).toString(36)}`;
  put(path.join(dir(), `req.${toPid}.${id}.json`), { ...body, id, from: process.pid, at: Date.now() });
  return id;
}

/**
 * The requests left for this window, each handed out once (two calls never return the same one), oldest first.
 * Also removes what ended windows and given-up senders left behind.
 */
function take(pid = process.pid, now = Date.now()) {
  const out = [];
  for (const n of names()) {
    const file = path.join(dir(), n);
    const m = /^req\.(\d+)\.(.+)\.json$/.exec(n);
    if (!m) {
      // leftovers: an answer nobody read, a request whose handling was cut off, a half-written file
      if (/^(ack|run)\..+\.json$|\.tmp$/.test(n)) { try { if (now - fs.statSync(file).mtimeMs > 5 * MAX_AGE_MS) rm(file); } catch (_) { /* gone */ } }
      continue;
    }
    if (Number(m[1]) !== pid) { if (!store.pidAlive(Number(m[1]))) rm(file); continue; }
    const mine = path.join(dir(), `run.${m[2]}.json`);
    try { fs.renameSync(file, mine); } catch (_) { continue; } // taken back by its sender, or taken by another call
    const body = store.readJson(mine, null);
    rm(mine);
    if (body && body.id === m[2] && now - (body.at || 0) <= MAX_AGE_MS) out.push(body);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The receiver's answer to request `id`. */
function ack(id, result) {
  try { put(path.join(dir(), `ack.${id}.json`), { ...result, at: Date.now() }); } catch (_) { /* the sender times out */ }
}

/**
 * Wait for the answer to a request.
 * @returns {Promise<{ok:boolean, error?:string}|null>} null: the window did not take it within `takeMs` (the request
 *   is taken back: it will not be handled later). A window that took it but did not answer within `runMs` counts as
 *   done: the request may be on its way, and sending it a second time elsewhere would be worse.
 */
async function waitAck(toPid, id, { takeMs = 4000, runMs = 20000, stepMs = 80 } = {}) {
  const req = path.join(dir(), `req.${toPid}.${id}.json`);
  const answer = path.join(dir(), `ack.${id}.json`);
  const start = Date.now();
  let taken = false;
  for (;;) {
    const a = store.readJson(answer, null);
    if (a) { rm(answer); return a; }
    const waited = Date.now() - start;
    if (!taken && (waited > takeMs || !store.pidAlive(toPid))) {
      try { fs.unlinkSync(req); return null; } catch (e) { if (e.code !== 'ENOENT') return null; taken = true; }
    }
    if (waited > runMs) return taken ? { ok: true, late: true } : null;
    await store.sleep(stepMs);
  }
}

module.exports = { MAX_AGE_MS, dir, announce, withdraw, list, post, take, ack, waitAck };
