#!/usr/bin/env node
// gateway.mjs: a local Anthropic Messages API for Claude Code, answered by the official kiro-cli over ACP.
// Stateless: every request is a fresh Kiro session and Claude Code keeps the conversation. Listens on 127.0.0.1 only.
// Supports multi-account automatic failover (accounts.json): when one Kiro account hits credit/usage/rate limits,
// transparently retries the same request on the next configured account (e.g. a secondary KIRO_API_KEY).
import http from 'node:http';
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Acp, WORK_CWD } from './acp.mjs';
import {
  AccountPool,
  buildAccountEnv,
  classifyAccountError,
  loadAccountConfigs,
  resolveKiroBin,
} from './accounts.mjs';
import { buildPrompt, estimateTokens, mapModel, parseReply } from './convert.mjs';

const NL = String.fromCharCode(10);
const PORT = Number(process.env.CC_ADAPT_PORT || 8787);
const HOST = '127.0.0.1';
const LOGDIR = join(process.env.CC_ADAPT_HOME || join(homedir(), 'cc_adapt'), 'logs');
const DEBUG = process.env.CC_ADAPT_DEBUG === '1';
const TOKEN = process.env.CC_ADAPT_TOKEN || '';
mkdirSync(LOGDIR, { recursive: true });

function log(s) {
  const line = new Date().toISOString() + ' ' + s;
  try { appendFileSync(join(LOGDIR, 'gateway.log'), line + NL); } catch {}
  console.log(line);
}

let pool = new AccountPool(loadAccountConfigs(log), log);
const clients = new Map();
let known = new Set();
let inFlight = 0;

function getClient(account) {
  let c = clients.get(account.id);
  if (!c) {
    c = new Acp(log, {
      id: account.id,
      kiroBin: resolveKiroBin(),
      env: buildAccountEnv(account, log),
    });
    clients.set(account.id, c);
  }
  return c;
}

function stopClient(accountId) {
  const c = clients.get(accountId);
  if (c) {
    c.stop();
    clients.delete(accountId);
  }
}

function stopAllClients() {
  for (const c of clients.values()) c.stop();
  clients.clear();
}

function reloadAccounts() {
  const prevActive = pool.activeId;
  const fresh = loadAccountConfigs(log);
  const freshIds = new Set(fresh.map((a) => a.id));
  for (const id of [...clients.keys()]) {
    if (!freshIds.has(id)) stopClient(id);
  }
  pool = new AccountPool(fresh, log);
  if (prevActive && pool.getById(prevActive)) pool.activeId = prevActive;
  log('reloaded accounts (' + fresh.map((a) => a.id).join(', ') + ') | active=' + pool.activeId);
  return pool.summary();
}

function listModelsForAccount(account) {
  return new Promise((resolve) => {
    const env = buildAccountEnv(account, log);
    execFile(resolveKiroBin(), ['chat', '--list-models'], { timeout: 60000, env }, (err, stdout, stderr) => {
      const ids = new Set();
      for (const line of String(stdout || '').split(NL)) {
        if (!line.includes('credits')) continue;
        let t = line.trim();
        if (t.startsWith('*')) t = t.slice(1).trim();
        const id = t.split(' ')[0];
        if (id) ids.add(id);
      }
      if (err && !ids.size) {
        log('[' + account.id + '] kiro-cli chat --list-models failed: ' + (err.message || String(stderr || '').trim()));
      }
      resolve(ids);
    });
  });
}

async function loadModels() {
  const candidates = pool.candidates();
  if (!candidates.length) return new Set();
  // Probe accounts in parallel so a failing primary never stalls gateway startup.
  return new Promise((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    for (const acct of candidates) {
      listModelsForAccount(acct).then((ids) => {
        remaining -= 1;
        if (!settled && ids.size) {
          settled = true;
          log('[' + acct.id + '] loaded ' + ids.size + ' Kiro models');
          resolve(ids);
          return;
        }
        if (!settled && remaining === 0) resolve(new Set());
      });
    }
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function apiError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

function sse(res, event, data) {
  res.write('event: ' + event + NL + 'data: ' + JSON.stringify(data) + NL + NL);
}

async function messages(res, body) {
  const t0 = Date.now();
  const rid = 'msg_' + randomBytes(12).toString('hex');
  const model = mapModel(body.model, known);
  if (!model) {
    return apiError(res, 400, 'invalid_request_error', 'model ' + body.model + ' is not available in Kiro; available: ' + [...known].join(', '));
  }
  const { blocks, text } = buildPrompt(body);
  const inTok = estimateTokens(text);
  const stream = body.stream === true;
  const ctl = new AbortController();
  let done = false;
  res.on('close', () => { if (!done) ctl.abort(); });
  let ping = null;
  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    sse(res, 'message_start', { type: 'message_start', message: { id: rid, type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: inTok, output_tokens: 1 } } });
    ping = setInterval(() => sse(res, 'ping', { type: 'ping' }), 10000);
  }
  inFlight += 1;
  try {
    const candidates = pool.candidates();
    let r = null;
    let usedAccount = null;
    let lastErr = null;
    const tried = [];

    for (let idx = 0; idx < candidates.length; idx++) {
      const acct = candidates[idx];
      if (ctl.signal.aborted) {
        lastErr = new Error('client disconnected');
        break;
      }
      tried.push(acct.id);
      const client = getClient(acct);
      try {
        r = await client.run({ model, blocks, signal: ctl.signal });
        usedAccount = acct;
        pool.markSuccess(acct.id);
        break;
      } catch (e) {
        lastErr = e;
        if (ctl.signal.aborted) break;
        const cls = classifyAccountError(e.message, e.recentStderr || '');
        log('error ' + rid + ' [' + acct.id + '] (' + model + ', ' + cls.category + '): ' + e.message);
        if (cls.failover) {
          pool.markCooldown(acct.id, cls.category, cls.cooldownMs, e.message);
          if (cls.stopProc) stopClient(acct.id);
          const next = candidates[idx + 1];
          if (next) {
            const mins = Math.round(cls.cooldownMs / 60000);
            log('[failover] ' + rid + ' ' + acct.id + ' -> ' + next.id + ' (' + cls.category + ', cooldown=' + mins + 'm)');
            continue;
          }
        }
        break;
      }
    }

    if (!r) {
      throw lastErr || new Error('all Kiro accounts failed (' + tried.join(', ') + ')');
    }

    const { content, toolCalls } = parseReply(r.text);
    const stop = toolCalls > 0 ? 'tool_use' : r.stopReason === 'max_tokens' ? 'max_tokens' : r.stopReason === 'refusal' ? 'refusal' : 'end_turn';
    const outTok = estimateTokens(r.text);
    done = true;
    if (ping) clearInterval(ping);
    const used = content.filter((b) => b.type === 'tool_use').map((b) => b.name);
    log(rid + ' [' + usedAccount.id + '] ' + body.model + ' -> ' + model + ' | ' + (body.messages || []).length + ' messages, ' + (body.tools || []).length
      + ' tools, ~' + inTok + ' tokens in, ~' + outTok + ' out | ' + (Date.now() - t0) + ' ms | ' + stop
      + (used.length ? ' ' + used.join(',') : '') + (r.rejectedTools.length ? ' | Kiro tool requests rejected: ' + r.rejectedTools.length : ''));
    if (DEBUG) writeFileSync(join(LOGDIR, rid + '.json'), JSON.stringify({ account: usedAccount.id, request: body, prompt: text, reply: r.text, content }, null, 1));
    if (!stream) {
      return sendJson(res, 200, { id: rid, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stop,
        stop_sequence: null, usage: { input_tokens: inTok, output_tokens: outTok } });
    }
    content.forEach((b, i) => {
      if (b.type === 'text') {
        sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
        sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
      } else {
        sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
        sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
      }
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
    });
    sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outTok } });
    sse(res, 'message_stop', { type: 'message_stop' });
    res.end();
  } catch (e) {
    done = true;
    if (ping) clearInterval(ping);
    if (!stream) return apiError(res, 500, 'api_error', 'kiro-cli: ' + e.message);
    sse(res, 'error', { type: 'error', error: { type: 'api_error', message: 'kiro-cli: ' + e.message } });
    res.end();
  } finally {
    inFlight -= 1;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const path = (req.url || '/').split('?')[0];
    if (TOKEN) {
      const auth = String(req.headers['authorization'] || '').replace('Bearer ', '') || String(req.headers['x-api-key'] || '');
      if (auth !== TOKEN) return apiError(res, 401, 'authentication_error', 'wrong token');
    }
    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      return sendJson(res, 200, {
        ok: true,
        activeAccount: pool.activeId,
        inFlight,
        accounts: pool.summary(),
        models: [...known],
      });
    }
    if (req.method === 'GET' && path === '/v1/models') {
      return sendJson(res, 200, { data: [...known].map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })),
        has_more: false, first_id: null, last_id: null });
    }
    if (req.method !== 'POST') return apiError(res, 404, 'not_found_error', 'no route ' + req.method + ' ' + path);
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return apiError(res, 400, 'invalid_request_error', 'the body is not JSON');
    }
    if (path === '/admin/switch') {
      const target = String(body.account || '').trim();
      if (!pool.switchTo(target)) {
        return apiError(res, 404, 'invalid_request_error', 'unknown account: ' + target);
      }
      log('[admin] switched active account to ' + target);
      return sendJson(res, 200, { ok: true, activeAccount: pool.activeId, accounts: pool.summary() });
    }
    if (path === '/admin/reset') {
      pool.resetAll();
      log('[admin] reset all account cooldowns; active=' + pool.activeId);
      return sendJson(res, 200, { ok: true, activeAccount: pool.activeId, accounts: pool.summary() });
    }
    if (path === '/admin/reload-accounts') {
      const summary = reloadAccounts();
      return sendJson(res, 200, { ok: true, activeAccount: pool.activeId, accounts: summary });
    }
    if (path === '/v1/messages/count_tokens') return sendJson(res, 200, { input_tokens: estimateTokens(buildPrompt(body).text) });
    if (path === '/v1/messages') return await messages(res, body);
    return apiError(res, 404, 'not_found_error', 'no route POST ' + path);
  } catch (e) {
    log('handler error: ' + e.message);
    try { apiError(res, 500, 'api_error', e.message); } catch {}
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopAllClients();
    process.exit(0);
  });
}

known = await loadModels();
if (!known.size) {
  log('could not read the Kiro model list (kiro-cli chat --list-models) from any configured account; check login or accounts.json');
  process.exit(1);
}
server.listen(PORT, HOST, () => {
  log(
    'cc_adapt gateway on http://' + HOST + ':' + PORT
    + ' | ' + known.size + ' Kiro models'
    + ' | accounts=[' + pool.accounts.map((a) => a.id).join(', ') + ']'
    + ' | active=' + pool.activeId
    + ' | kiro-cli cwd ' + WORK_CWD,
  );
});
