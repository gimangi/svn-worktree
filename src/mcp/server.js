#!/usr/bin/env node
'use strict';
/**
 * svnwt MCP server (stdio, newline-delimited JSON-RPC 2.0). No external dependencies.
 * Run:  node server.js            (MCP mode)
 *       node server.js cli <tool> '{"json":"args"}'   (manual / scripting)
 */
const path = require('path');
const { Service } = require('../core/service');
const { TOOLS, PROMPTS } = require('./tools');
const { AGENT_INSTRUCTIONS } = require('./instructions');
const { VS_WORKFLOW, CLIENT: VS_CLIENT } = require('./vsTools');

const VERSION = (() => { try { return require('../../package.json').version; } catch (_) { return '0.0.0'; } })();
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * The program on the other end: SVNWT_CLIENT (set by whoever registered this server: the VS Code extension, the
 * Visual Studio entry in %USERPROFILE%\.mcp.json), else the name the MCP client gives itself.
 */
function clientOf(info) {
  const env = String(process.env.SVNWT_CLIENT || '').trim().toLowerCase();
  // Visual Studio 지원은 일단 뺌 (2026-12-16): 이미 등록된 Visual Studio 도 일반 MCP 클라이언트로 봄 (VS 전용 도구·워크플로 없음)
  if (env && env !== 'visualstudio') return env;
  const n = String((info && info.name) || '').trim().toLowerCase();
  if (!n) return null;
  // if (/visual\s*studio(?!\s*code)/.test(n) || n === 'visualstudio') return 'visualstudio';
  if (/vs\s*code|vscode|visual\s*studio\s*code/.test(n)) return 'vscode';
  return n.replace(/[^a-z0-9._-]+/g, '-').slice(0, 40);
}

const svc = new Service();
const ctx = {
  workspaceFolders: (process.env.SVNWT_WORKSPACE || process.cwd()).split(';').filter(Boolean).map((p) => path.resolve(p)),
  client: clientOf(null),
};

function log(...a) { process.stderr.write('[svnwt] ' + a.join(' ') + '\n'); }

async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
  return tool.handler(svc, args || {}, ctx);
}

/**
 * Server instructions with the user's rules as they are when the client connects: a client that does not load the
 * user-level instruction files (a Copilot session) has them from the start. Later changes come with the tool results.
 */
function instructions() {
  let rules = [];
  try { rules = svc.listRules(); } catch (_) { /* no rules file */ }
  const workflow = ctx.client === VS_CLIENT ? AGENT_INSTRUCTIONS + VS_WORKFLOW : AGENT_INSTRUCTIONS;
  if (!rules.length) return workflow;
  return `${workflow}
## The user's lasting rules (follow every one in every task)
As they were when this server started; \`svnwt_status\`, \`svnwt_task_create\` and \`svnwt_task_info\` return the current list.
${rules.map((r) => `- ${r.text}`).join('\n')}
`;
}

// compact: pretty-printing made every result a third bigger, and Copilot keeps all results in its chat
function toText(v) { return typeof v === 'string' ? v : JSON.stringify(v); }

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const requested = params && params.protocolVersion;
      ctx.client = clientOf(params && params.clientInfo);
      return {
        protocolVersion: SUPPORTED.includes(requested) ? requested : SUPPORTED[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: 'svnwt', title: 'SVN Worktree', version: VERSION },
        instructions: instructions(),
      };
    }
    case 'ping': return {};
    case 'tools/list':
      // a tool with `clients` is only for those programs (the Visual Studio tools open things in Visual Studio)
      return { tools: TOOLS.filter((t) => !t.clients || t.clients.includes(ctx.client)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      try {
        const res = await callTool(params.name, params.arguments);
        return { content: [{ type: 'text', text: toText(res) }], isError: false };
      } catch (e) {
        if (e.rpc) throw e;
        log('tool error', params && params.name, e && e.stack);
        return { content: [{ type: 'text', text: `ERROR: ${e.message}` }], isError: true };
      }
    }
    case 'prompts/list':
      return { prompts: PROMPTS.map(({ name, description, arguments: args }) => ({ name, description, arguments: args })) };
    case 'prompts/get': {
      const p = PROMPTS.find((x) => x.name === params.name);
      if (!p) throw Object.assign(new Error(`Unknown prompt: ${params.name}`), { rpc: -32602 });
      return { description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text(params.arguments || {}) } }] };
    }
    case 'resources/list': return { resources: [] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error(`Method not found: ${method}`), { rpc: -32601 });
  }
}

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

function serve() {
  let buf = '';
  let pending = 0;
  let ended = false;
  const maybeExit = () => { if (ended && pending === 0) setImmediate(() => process.exit(0)); };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      const msgs = Array.isArray(msg) ? msg : [msg];
      for (const m of msgs) {
        pending++;
        Promise.resolve().then(() => handle(m)).finally(() => { pending--; maybeExit(); }).then((result) => {
          if (m.id === undefined || m.id === null || result === undefined) return;
          send({ jsonrpc: '2.0', id: m.id, result });
        }, (e) => {
          if (m.id === undefined || m.id === null) return;
          send({ jsonrpc: '2.0', id: m.id, error: { code: e.rpc || -32603, message: e.message } });
        });
      }
    }
  });
  process.stdin.on('end', () => { ended = true; maybeExit(); });
  log(`MCP server ${VERSION} ready (workspace: ${ctx.workspaceFolders.join(', ')})`);
}

async function cli(argv) {
  const [name, json] = argv;
  if (!name || name === 'help') {
    process.stdout.write('usage: server.js cli <tool> [jsonArgs]\n\n' + TOOLS.map((t) => `  ${t.name}\n      ${t.description}`).join('\n') + '\n');
    return;
  }
  const toolName = name.startsWith('svnwt_') ? name : 'svnwt_' + name;
  try {
    const res = await callTool(toolName, json ? JSON.parse(json) : {});
    process.stdout.write(toText(res) + '\n');
  } catch (e) {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  if (process.argv[2] === 'cli') cli(process.argv.slice(3));
  else serve();
}

module.exports = { handle, callTool };
