// convert.mjs: an Anthropic Messages request -> one prompt for kiro-cli, and Kiro's reply -> Anthropic content blocks.
import { randomBytes } from 'node:crypto';

const NL = String.fromCharCode(10);
export const OPEN = '<cc_tool_call>';
export const CLOSE = '</cc_tool_call>';

export function estimateTokens(s) {
  return Math.max(1, Math.ceil(String(s || '').length / 4));
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && b.type === 'text' ? b.text : '')).filter(Boolean).join(NL);
}

// Kiro model IDs look like claude-opus-5.5; Claude Code sends claude-opus-5-5, maybe with a date or a [1m] suffix.
// A Kiro model ID (e.g. deepseek-3.2) set in Claude Code is used as it is.
export function mapModel(name, known) {
  let m = String(name || '').trim();
  const b = m.indexOf('[');
  if (b > 0) m = m.slice(0, b);
  if (known.has(m)) return m;
  let parts = m.split('-');
  if (parts.length > 1 && /^[0-9]{8}$/.test(parts[parts.length - 1])) parts = parts.slice(0, -1);
  if (parts[0] === 'claude' && parts.length === 4 && /^[0-9]+$/.test(parts[2]) && /^[0-9]+$/.test(parts[3])) {
    const id = parts[0] + '-' + parts[1] + '-' + parts[2] + '.' + parts[3];
    if (known.has(id)) return id;
  }
  const id2 = parts.join('-');
  return known.has(id2) ? id2 : null;
}

export function buildPrompt(req) {
  const tools = (Array.isArray(req.tools) ? req.tools : []).filter((t) => t && t.name && t.input_schema);
  const names = new Map();
  const images = [];
  const out = [
    '[cc_adapt] You are the model behind Claude Code, reached through a local gateway over the official kiro-cli.',
    'Rules:',
    '- Never use your own built-in tools (files, shell, web or any other). They are switched off here, and every request to use them is rejected.',
  ];
  if (tools.length) {
    out.push('- To use one of the tools listed below, write one or more blocks exactly in this form, then end your reply:');
    out.push('  ' + OPEN + '{"name": "<tool name>", "input": {...}}' + CLOSE);
    out.push('  The JSON must be valid and match the input schema of the tool. Never write a tool result yourself; results arrive in <tool_result> blocks in the next turn.');
    out.push('- If no tool is needed, answer directly, without these tags.');
  }
  const tc = req.tool_choice || {};
  if (tc.type === 'any') out.push('- You must call at least one tool in this reply.');
  if (tc.type === 'tool' && tc.name) out.push('- You must call the tool ' + tc.name + ' in this reply.');
  if (tc.type === 'none') out.push('- Do not call any tool in this reply.');
  if (tools.length) {
    out.push('', 'Tools (JSON):');
    out.push(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description || '', input_schema: t.input_schema }))));
  }
  const sys = textOf(req.system);
  if (sys) out.push('', '=== SYSTEM PROMPT FROM CLAUDE CODE ===', sys);
  out.push('', '=== CONVERSATION ===');
  for (const msg of req.messages || []) {
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : (msg.content || []);
    const parts = [];
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'text') {
        parts.push(b.text);
      } else if (b.type === 'tool_use') {
        names.set(b.id, b.name);
        parts.push(OPEN + JSON.stringify({ name: b.name, input: b.input || {} }) + CLOSE);
      } else if (b.type === 'tool_result') {
        if (Array.isArray(b.content)) for (const c of b.content) if (c && c.type === 'image') images.push(c);
        parts.push('<tool_result tool_use_id="' + b.tool_use_id + '" name="' + (names.get(b.tool_use_id) || '') + '" is_error="'
          + (b.is_error ? 'true' : 'false') + '">' + NL + textOf(b.content) + NL + '</tool_result>');
      } else if (b.type === 'image') {
        images.push(b);
        parts.push('[image ' + images.length + ' is attached]');
      } else if (b.type === 'document') {
        parts.push('[a document was attached; this gateway does not forward documents]');
      }
      // thinking and redacted_thinking blocks are left out
    }
    out.push('<' + role + '>', parts.join(NL), '</' + role + '>');
  }
  out.push('', '=== YOUR NEXT ASSISTANT RESPONSE ===');
  const text = out.join(NL);
  const blocks = [{ type: 'text', text }];
  for (const im of images) {
    const src = im.source || {};
    if (src.type === 'base64' && src.data) blocks.push({ type: 'image', mimeType: src.media_type || 'image/png', data: src.data });
  }
  return { blocks, text };
}

function parseJsonLoose(s) {
  let t = String(s).trim();
  if (t.startsWith('```')) {
    const i = t.indexOf(NL);
    t = i >= 0 ? t.slice(i + 1).trim() : '';
    if (t.endsWith('```')) t = t.slice(0, -3);
  }
  return JSON.parse(t);
}

// text before the first tool call is kept; text between or after tool calls is dropped (the model should stop there)
export function parseReply(raw) {
  const content = [];
  let rest = String(raw || '');
  let calls = 0;
  for (;;) {
    const i = rest.indexOf(OPEN);
    if (i < 0) break;
    const before = rest.slice(0, i).trim();
    if (before && calls === 0) content.push({ type: 'text', text: before });
    const j = rest.indexOf(CLOSE, i + OPEN.length);
    const body = rest.slice(i + OPEN.length, j < 0 ? undefined : j);
    rest = j < 0 ? '' : rest.slice(j + CLOSE.length);
    try {
      const o = parseJsonLoose(body);
      content.push({ type: 'tool_use', id: 'toolu_' + randomBytes(12).toString('hex'), name: String(o.name || ''), input: o.input || o.arguments || {} });
      calls++;
    } catch {
      content.push({ type: 'text', text: OPEN + body + (j < 0 ? '' : CLOSE) });
    }
  }
  if (calls === 0 && rest.trim()) content.push({ type: 'text', text: rest.trim() });
  if (!content.length) content.push({ type: 'text', text: '(empty reply from Kiro)' });
  return { content, toolCalls: calls };
}
