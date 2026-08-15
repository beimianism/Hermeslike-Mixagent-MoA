// hermeslike-moa · reference
// Hermes-faithful advisory view for reference (advisor) models:
//   - drops the acting agent's system prompt
//   - flattens assistant turns; renders tool_calls as "[called tool: name(args)]"
//   - folds each tool result (head+tail preview) into the preceding assistant turn
//   - emits ZERO tool-role messages / tool_calls arrays (strict-provider safe)
//   - appends a synthetic user judgement instruction so the view ends on user
//   - redacts secrets + PII (centralized shapes + email/phone with safe regexes)
//   - trims oldest frames to fit the reference model's context window

import { REFERENCE_SYSTEM_PROMPT, ADVISORY_INSTRUCTION } from './prompts.js';

export const TOOL_RESULT_BUDGET = 4000;
export const DEFAULT_OUTPUT_RESERVE = 8192;
export const TRIM_SAFETY_FRACTION = 0.1;

// ── PII redaction (Hermes moa_loop.py _redact_reference_text) ────────────
// Safe patterns: email + delimited-formatted phone numbers only. Bare digit
// runs, dates, times, hex ids, dotted quads never match.
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<![\w.+-])(?:\+?1[ .-])?(?:\(\d{3}\)[ .-]?|\d{3}[.-])\d{3}[.-]\d{4}(?![\w-])/g;

// Centralized secret shapes (Hermes agent.redact.redact_sensitive_text).
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]'],
  [/-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/(?:postgres|mysql|redis|mongodb)(?:\+srv)?:\/\/[^\s"']+/gi, '[REDACTED_DB_URL]'],
];

export function redactReferenceText(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  out = out.replace(EMAIL_RE, '[redacted email]');
  out = out.replace(PHONE_RE, '[redacted phone]');
  return out;
}

// ── Tool result head+tail preview (Hermes _truncate_tool_result) ─────────
export function truncateToolResult(text, budget = TOOL_RESULT_BUDGET) {
  if (!text || typeof text !== 'string' || text.length <= budget) return text;
  const half = Math.floor(budget / 2);
  const omitted = text.length - 2 * half;
  return `${text.slice(0, half)}\n[... ${omitted} chars omitted ...]\n${text.slice(-half)}`;
}

// ── Render tool calls as readable lines (Hermes _render_tool_calls) ──────
export function renderToolCalls(toolCalls) {
  const lines = [];
  for (const tc of toolCalls || []) {
    let name = tc?.name || '';
    let argsText = '';
    const fn = tc?.function;
    if (fn) {
      name = fn.name || name;
      const args = fn.arguments;
      if (typeof args === 'string') argsText = args;
      else if (args != null) {
        try { argsText = JSON.stringify(args); } catch { argsText = String(args); }
      }
    }
    lines.push(argsText ? `[called tool: ${name}(${argsText})]` : `[called tool: ${name}]`);
  }
  return lines.join('\n');
}

// ── Flatten structured content to visible text ──────────────────────────
function flattenText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

// ── Advisory view (Hermes _reference_messages) ──────────────────────────
export function buildReferenceMessages(messages) {
  const rendered = [];
  for (const msg of messages || []) {
    const role = msg?.role;
    const content = msg?.content;
    const text = flattenText(content);
    if (role === 'system') continue;

    if (role === 'user') {
      let t = text;
      if (!t.trim() && Array.isArray(content) && content.length) {
        t = '[user sent non-text content (e.g. an image attachment)]';
      }
      if (!t.trim()) continue;
      rendered.push({ role: 'user', content: t });
    } else if (role === 'assistant') {
      const parts = [];
      if (text.trim()) parts.push(text.trim());
      const calls = renderToolCalls(msg?.tool_calls);
      if (calls) parts.push(calls);
      if (!parts.length) continue;
      rendered.push({ role: 'assistant', content: parts.join('\n') });
    } else if (role === 'tool') {
      // Fold into the preceding assistant turn as "[tool result: ...]".
      const prev = rendered[rendered.length - 1];
      const t = truncateToolResult(flattenText(content));
      if (prev && prev.role === 'assistant') {
        prev.content += `\n[tool result: ${t}]`;
      } else {
        // No assistant turn to attach to (e.g. a leading tool result) — keep
        // the result as advisory context on its own assistant-role line
        // (Hermes _reference_messages behavior) instead of dropping it.
        rendered.push({ role: 'assistant', content: `[tool result: ${t}]` });
      }
    }
  }
  // End on a user turn — Hermes only appends the synthetic judgement request
  // when the view ends on an assistant turn. A view that already ends on a
  // user turn (fresh prompt, no agent action yet) is left as-is: the
  // reference answers that prompt directly, and appending would produce two
  // consecutive user messages (rejected by strict providers).
  if (rendered.length && rendered[rendered.length - 1].role === 'assistant') {
    rendered.push({ role: 'user', content: ADVISORY_INSTRUCTION });
  }
  if (!rendered.length) {
    // Degenerate case: nothing rendered. Fall back to the latest user turn.
    const lastUser = lastUserTextLocal(messages);
    if (lastUser) {
      return [{ role: 'system', content: REFERENCE_SYSTEM_PROMPT }, { role: 'user', content: lastUser }];
    }
  }
  return [{ role: 'system', content: REFERENCE_SYSTEM_PROMPT }, ...rendered];
}

// Local copy of router.js's lastUserText — kept here so reference.js stays
// dependency-light (no dsh-llm import, per AGENTS.md standalone-test note).
function lastUserTextLocal(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') {
      const c = m.content;
      if (typeof c === 'string' && c.trim()) return c;
      if (Array.isArray(c)) {
        const text = c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
        if (text.trim()) return text;
      }
    }
  }
  return null;
}

// ── Rough token estimate (chars/4) ───────────────────────────────────────
function estimateTokens(messages) {
  let n = 0;
  for (const m of messages || []) {
    n += 4; // role overhead
    if (typeof m?.content === 'string') n += m.content.length / 4;
    else if (Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (b?.type === 'text' && typeof b.text === 'string') n += b.text.length / 4;
      }
    }
  }
  return Math.ceil(n);
}

// ── Trim oldest frames to fit a reference context window ────────────────
// (Hermes _trim_messages_for_reference): keep system prompt, keep the
// trailing user turn + one preceding turn, preserve user-first invariant.
export function trimMessagesForReference(messages, contextWindow, reserveOutputTokens) {
  if (!messages || !messages.length) return messages;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return messages;
  const reserve =
    Number.isInteger(reserveOutputTokens) && reserveOutputTokens > 0
      ? reserveOutputTokens
      : DEFAULT_OUTPUT_RESERVE;
  const budget = Math.floor(contextWindow * (1 - TRIM_SAFETY_FRACTION)) - reserve;
  if (budget <= 0) return messages;
  if (estimateTokens(messages) <= budget) return messages;

  const hasSystem = messages[0]?.role === 'system';
  const head = hasSystem ? [messages[0]] : [];
  const body = hasSystem ? messages.slice(1) : [...messages];

  while (body.length > 2 && estimateTokens([...head, ...body]) > budget) {
    body.shift();
    while (body.length > 2 && body[0]?.role === 'assistant') body.shift();
  }
  while (body.length > 1 && body[0]?.role === 'assistant') body.shift();

  return [...head, ...body];
}
