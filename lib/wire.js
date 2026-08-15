// hermeslike-moa · wire
// Provider HTTP wire: one-shot (router/reference) calls and streaming calls.
// Uses the dsh-llm attribution contract; normalizes usage into the disjoint
// TokenUsage vocabulary.
//
// Streaming follows dsh-llm-deepseek's translate contract exactly:
//   - reasoning / text / tool-call are SEPARATE indexed blocks;
//   - block-end carries the COMPLETE assembled block (a bare {text:''} here
//     would make dsh's BlockAssembler discard every accumulated text-delta —
//     the silent-empty-answer bug this rewrite fixes);
//   - block-end / usage / finish are deferred until [DONE];
//   - a stop finish with zero opened blocks maps to EMPTY_RESPONSE.

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  attributionHeaders,
  isContextWindowExceededError,
  isQuotaExceededError,
} from '@deepseek-ai/dsh-llm';

// Stream idle watchdog: a gap longer than this between chunks aborts as
// TIMEOUT (mirrors dsh-llm-deepseek's streamIdleTimeoutMs = 300s).
const STREAM_IDLE_TIMEOUT_MS = 300000;

export function normalizeUsage(usage) {
  if (!usage) return null;
  const promptTokens = usage.prompt_tokens ?? 0;
  // DeepSeek reports cache hits in two shapes: legacy `prompt_cache_hit_tokens`
  // and the newer `prompt_tokens_details.cached_tokens` (mirrors
  // dsh-llm-deepseek mapUsage). Either way the disjoint contract holds:
  // inputTokens = uncached input only.
  const cached =
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
  return {
    inputTokens: Math.max(0, promptTokens - cached),
    outputTokens: usage.completion_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: usage.prompt_cache_miss_tokens ?? 0,
  };
}

// Parse a `Retry-After` header (seconds or HTTP-date) into ms.
function providerRetryAfterMs(value) {
  if (value === null || value === undefined) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isFinite(delay) && delay > 0 ? delay : undefined;
  }
  const delay = Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

function requestId(headers) {
  const value = headers.get('x-request-id') ?? headers.get('x-deepseek-request-id');
  return value === null || value.length === 0 ? undefined : value;
}

// Map an HTTP status + provider error text to a stable LlmError code
// (mirrors dsh-llm-deepseek httpErrorCode so llm-retry can route on it:
// 429→RATE_LIMIT and 5xx→SERVER are in the default retryable set, while a
// custom code like "PROVIDER_HTTP_ERROR" would never be retried).
function httpErrorCode(status, detail) {
  if (status === 401 || status === 403) return 'AUTH';
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE;
  if (status === 429) return 'RATE_LIMIT';
  if (status === 400) {
    if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE;
    return 'INVALID_REQUEST';
  }
  if (status >= 500) return 'SERVER';
  return `HTTP_${status}`;
}

// Map the wire finish_reason to the harness FinishReason; unknown reasons
// become an error finish (mirrors dsh-llm-deepseek mapFinishReason).
function mapFinishReason(reason) {
  switch (reason) {
    case 'stop': return { kind: 'stop' };
    case 'tool_calls': return { kind: 'tool-calls' };
    case 'length': return { kind: 'max-tokens' };
    default: return {
      kind: 'error',
      failure: { message: `model stopped: ${reason}`, code: String(reason || 'UNKNOWN').toUpperCase() },
    };
  }
}

async function wireFetch(provider, body, signal, extraHeaders = {}) {
  let response;
  try {
    response = await fetch(provider.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${provider.apiKey}`,
        accept: 'text/event-stream',
        ...attributionHeaders(),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new LlmError(`DeepSeek API request to ${provider.endpoint} failed`, 'TRANSPORT', { cause: error });
  }
  if (!response.ok) {
    let providerError;
    let text = '';
    try {
      text = await response.text();
      try { providerError = JSON.parse(text).error; } catch { providerError = undefined; }
    } catch { /* keep text */ }
    const detail = [providerError?.code, providerError?.type, providerError?.message, text]
      .filter(Boolean)
      .join(' ');
    const retryAfter = providerRetryAfterMs(response.headers.get('retry-after'));
    const rid = requestId(response.headers);
    // 上游错误 message 可能回显 key（如 "Your api key: sk-xxx is invalid"）——
    // 脱敏后再进 LlmError/日志/UI，避免明文 key 落入任何持久化表面。
    const safeMessage = redactApiKeyText(providerError?.message || `DeepSeek API error (HTTP ${response.status})`);
    throw new LlmError(
      safeMessage,
      httpErrorCode(response.status, detail),
      {
        status: response.status,
        ...(retryAfter !== undefined ? { providerRetryAfterMs: retryAfter } : {}),
        ...(rid !== undefined ? { requestId: rid } : {}),
      },
    );
  }
  return response;
}

// 把形如 sk-<长串> 的 key 文本替换为 sk-***（用于错误信息/诊断文本）。
function redactApiKeyText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(/sk-[A-Za-z0-9_\-]{8,}/g, 'sk-***');
}

// One-shot non-streaming call (router / references).
// When `ledger` is given, the call's usage is tracked against it (cost
// accounting for router/reference calls that the pipeline does not track).
export async function callOnce(provider, model, messages, { temperature = 0.7, signal, ledger, reasoningEffort } = {}) {
  const response = await wireFetch(
    provider,
    {
      model,
      messages,
      stream: false,
      temperature,
      ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    },
    signal,
  );
  let json;
  try {
    json = await response.json();
  } catch {
    // 非 JSON 2xx 响应（异常网关/代理返回 HTML 等）——视为空结果而非崩调用链。
    return { text: '', usage: null };
  }
  const usage = normalizeUsage(json.usage);
  if (ledger) ledger.track(model, usage);
  return {
    text: json.choices?.[0]?.message?.content ?? '',
    usage,
  };
}

// Streaming call → yields dsh-llm StreamChunk vocabulary.
// When `ledger` is given, the final usage chunk is also tracked (aggregator
// spend must count toward the budget pool).
export async function* streamRaw(
  provider,
  model,
  messages,
  { temperature, maxTokens, stop, signal, ledger, sessionId, purpose, reasoningEffort } = {},
) {
  const body = {
    model,
    messages,
    stream: true,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
  };
  // Harness attribution headers: user/session/compact markers let the
  // provider dashboard attribute spend the same way dsh-llm-deepseek does.
  const fused = new AbortController();
  const effectiveSignal = signal ? AbortSignal.any([signal, fused.signal]) : fused.signal;
  // Idle watchdog armed BEFORE the fetch so it also covers time-to-first-byte;
  // reset after every successful read; a stale stream aborts the fused
  // controller so the in-flight fetch/read rejects (like the official
  // adapter's idleWatchdog).
  let idleTimer = null;
  const pulse = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      fused.abort(new LlmError(`DeepSeek stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS}ms`, 'TIMEOUT'));
    }, STREAM_IDLE_TIMEOUT_MS);
  };

  let usage = null;
  let pendingFinish;
  let nextIndex = 0;
  let textBlock = null;
  let reasoningBlock = null;
  const toolBlocks = new Map();
  const order = [];

  function open(kind) {
    const block = { index: nextIndex++, kind, text: '' };
    order.push(block);
    return block;
  }
  function closeBlock(block) {
    switch (block.kind) {
      case 'text': return { type: 'text', text: block.text };
      case 'reasoning': return { type: 'reasoning', text: block.text };
      case 'tool-call': return { type: 'tool-call', id: block.callId ?? '', name: block.name ?? '', arguments: block.text };
    }
  }

  try {
    pulse();
    const response = await wireFetch(provider, body, effectiveSignal, {
      ...(sessionId !== undefined ? { 'x-deepseek-harness-session-id': String(sessionId) } : {}),
      ...(purpose === 'compaction' ? { 'x-deepseek-harness-compact': '1' } : {}),
    });
    if (!response.body) throw new LlmError('DeepSeek API returned no response body', 'EMPTY_RESPONSE');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      pulse();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      let sawDone = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') {
          sawDone = true;
          pendingFinish = pendingFinish ?? { kind: 'stop' };
          break;
        }
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (!json || typeof json !== 'object') continue; // tolerate null/primitive payloads
        for (const choice of json.choices ?? []) {
          const delta = choice.delta;
          const reasoning = delta?.reasoning_content;
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            if (!reasoningBlock) {
              reasoningBlock = open('reasoning');
              yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' };
            }
            reasoningBlock.text += reasoning;
            yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning };
          }
          const content = delta?.content;
          if (typeof content === 'string' && content.length > 0) {
            if (!textBlock) {
              textBlock = open('text');
              yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
            }
            textBlock.text += content;
            yield { type: 'text-delta', index: textBlock.index, text: content };
          }
          for (const call of delta?.tool_calls ?? []) {
            let block = toolBlocks.get(call.index);
            if (!block) {
              block = open('tool-call');
              toolBlocks.set(call.index, block);
              yield { type: 'block-start', index: block.index, blockType: 'tool-call' };
            }
            if (call.id !== undefined) block.callId = call.id;
            if (call.function?.name !== undefined) block.name = call.function.name;
            const fragment = call.function?.arguments ?? '';
            block.text += fragment;
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: block.callId ?? '',
              ...(block.name !== undefined ? { name: block.name } : {}),
              argumentsDelta: fragment,
            };
          }
          if (typeof choice.finish_reason === 'string') pendingFinish = mapFinishReason(choice.finish_reason);
        }
        if (json.usage) usage = json.usage;
      }
      if (sawDone) break;
    }
  } catch (error) {
    if (fused.signal.aborted && !(signal?.aborted)) {
      throw new LlmError(`DeepSeek stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS}ms`, 'TIMEOUT', { cause: error });
    }
    if (signal?.aborted) throw new LlmError('DeepSeek request aborted by caller', 'ABORTED', { cause: error });
    if (error instanceof LlmError) throw error;
    throw new LlmError(`DeepSeek API stream from ${provider.endpoint} failed`, 'TRANSPORT', { cause: error });
  } finally {
    clearTimeout(idleTimer);
    if (!fused.signal.aborted) fused.abort();
  }

  // Deferred block-end / usage / finish (official translate contract).
  for (const block of order) {
    yield { type: 'block-end', index: block.index, block: closeBlock(block) };
  }
  if (usage) {
    const u = normalizeUsage(usage);
    if (ledger) ledger.track(model, u);
    yield { type: 'usage', usage: u };
  }
  const reason = pendingFinish ?? { kind: 'stop' };
  yield {
    type: 'finish',
    reason: reason.kind === 'stop' && order.length === 0
      ? { kind: 'error', failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE } }
      : reason,
  };
}
