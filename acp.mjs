// acp.mjs: a small client for the official kiro-cli over ACP (JSON-RPC 2.0, one JSON message per line on stdio).
// Each Acp instance manages one kiro-cli process for a given account profile; each request gets a fresh session.
// Kiro's own tool permission requests are always rejected, so tools run only on the Claude Code side.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveKiroBin } from './accounts.mjs';

const NL = String.fromCharCode(10);
export const WORK_CWD = process.env.CC_ADAPT_KIRO_CWD || join(process.env.CC_ADAPT_HOME || join(homedir(), 'cc_adapt'), '.kiro-cwd');

export class Acp {
  constructor(log, opts = {}) {
    this.log = log || (() => {});
    this.id = opts.id || 'default';
    this.kiroBin = opts.kiroBin || resolveKiroBin();
    this.env = opts.env || process.env;
    this.proc = null;
    this.ready = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.buf = '';
    this.recentStderr = [];
  }

  _log(msg) {
    this.log('[' + this.id + '] ' + msg);
  }

  _pushStderr(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    this.recentStderr.push({ ts: Date.now(), text: clean.slice(0, 600) });
    if (this.recentStderr.length > 20) this.recentStderr.shift();
  }

  getStderrSince(tsMs) {
    return this.recentStderr
      .filter((e) => e.ts >= tsMs - 1000)
      .map((e) => e.text)
      .join(NL);
  }

  start() {
    if (this.ready) return this.ready;
    mkdirSync(WORK_CWD, { recursive: true });
    const proc = spawn(this.kiroBin, ['acp'], { cwd: WORK_CWD, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.onData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (s) => {
      const trimmed = String(s).trim();
      if (trimmed) {
        this._pushStderr(trimmed);
        this._log('kiro-cli stderr: ' + trimmed.slice(0, 300));
      }
    });
    const die = (why) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = null;
      for (const p of this.pending.values()) p.reject(new Error('kiro-cli acp exited: ' + why));
      this.pending.clear();
      for (const l of this.listeners.values()) l({ sessionUpdate: '_exit', why });
      this._log('kiro-cli acp exited: ' + why);
    };
    proc.on('exit', (code, sig) => die('code ' + code + ', signal ' + sig));
    proc.on('error', (e) => die(String(e)));
    this.ready = this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 30000)
      .then((r) => {
        this._log('kiro-cli acp ready');
        return r;
      })
      .catch((e) => {
        this.ready = null;
        try { proc.kill(); } catch {}
        throw e;
      });
    return this.ready;
  }

  stop() {
    const proc = this.proc;
    this.proc = null;
    this.ready = null;
    try { if (proc) proc.kill(); } catch {}
  }

  write(obj) {
    if (!this.proc) throw new Error('kiro-cli acp is not running');
    this.proc.stdin.write(JSON.stringify(obj) + NL);
  }

  request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + ' timed out after ' + timeoutMs + ' ms'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(t);
        reject(e);
      }
    });
  }

  notify(method, params) {
    try { this.write({ jsonrpc: '2.0', method, params }); } catch {}
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf(NL)) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this._log('kiro-cli: a line that is not JSON: ' + line.slice(0, 200));
        continue;
      }
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (typeof msg.method === 'string' && 'id' in msg) {
      // a request from the Kiro agent: its own tools are never allowed, other client methods are not offered
      try {
        if (msg.method === 'session/request_permission') {
          const opts = Array.isArray(msg.params && msg.params.options) ? msg.params.options : [];
          const rej = opts.find((o) => /reject|deny/i.test(String(o.kind || '')))
            || opts.find((o) => /reject|deny/i.test(String(o.optionId || '')))
            || opts[opts.length - 1];
          this.write({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: (rej && rej.optionId) || 'reject_once' } } });
          const l = this.listeners.get(msg.params && msg.params.sessionId);
          if (l) l({ sessionUpdate: '_permission_rejected', title: msg.params.toolCall && msg.params.toolCall.title });
        } else {
          this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported client method: ' + msg.method } });
        }
      } catch {}
      return;
    }
    if ('id' in msg && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/update' && msg.params) {
      const l = this.listeners.get(msg.params.sessionId);
      if (l && msg.params.update) l(msg.params.update);
    }
  }

  // one prompt turn in a fresh session; returns { text, stopReason, rejectedTools, sessionId }
  async run({ model, blocks, signal, timeoutMs }) {
    const startTs = Date.now();
    try {
      await this.start();
      const s = await this.request('session/new', { cwd: WORK_CWD, mcpServers: [] }, 30000);
      const sid = s && s.sessionId;
      if (!sid) throw new Error('session/new returned no sessionId');
      let text = '';
      const rejected = [];
      this.listeners.set(sid, (u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content.text === 'string') text += u.content.text;
        else if (u.sessionUpdate === '_permission_rejected') rejected.push(u.title || 'tool');
      });
      const onAbort = () => this.notify('session/cancel', { sessionId: sid });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (model) await this.request('session/set_config_option', { sessionId: sid, configId: 'model', value: model }, 20000);
        const r = await this.request('session/prompt', { sessionId: sid, prompt: blocks }, timeoutMs || 900000);
        return { text, stopReason: (r && r.stopReason) || 'end_turn', rejectedTools: rejected, sessionId: sid };
      } finally {
        this.listeners.delete(sid);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    } catch (e) {
      if (e && typeof e === 'object') e.recentStderr = this.getStderrSince(startTs);
      throw e;
    }
  }
}
