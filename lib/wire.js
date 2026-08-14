// hermeslike-moa · wire
// Provider HTTP wire: one-shot (router/reference) calls and streaming calls.
// Uses the dsh-llm attribution contract; normalizes usage into the disjoint
// TokenUsage vocabulary.

import { LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm';

export function normalizeUsage(usage) {
  if (!usage) return null;
  const promptTokens = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_cache_hit_tokens ?? 0;
  // Disjoint contract: inputTokens = uncached input only.
  return {
    inputTokens: Math.max(0, promptTokens - cached),
    outputTokens: usage.completion_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: usage.prompt_cache_miss_tokens ?? 0,
  };
}

async function wireFetch(provider, body, signal) {
  const response = await fetch(provider.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${provider.apiKey}`,
      ...attributionHeaders(),
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new LlmError(
      `DeepSeek API error ${response.status}: ${text.slice(0, 200)}`,
      'PROVIDER_HTTP_ERROR',
      { status: response.status },
    );
  }
  return response;
}

// One-shot non-streaming call (router / references).
export async function callOnce(provider, model, messages, { temperature = 0.7, signal } = {}) {
  const response = await wireFetch(
    provider,
    { model, messages, stream: false, temperature },
    signal,
  );
  const json = await response.json();
  return {
    text: json.choices?.[0]?.message?.content ?? '',
    usage: normalizeUsage(json.usage),
  };
}

// Streaming call → yields dsh-llm StreamChunk vocabulary.
export async function* streamRaw(provider, model, messages, { temperature, maxTokens, stop, signal } = {}) {
  const body = {
    model,
    messages,
    stream: true,
    ...(temperature !== void 0 ? { temperature } : {}),
    ...(maxTokens !== void 0 ? { max_tokens: maxTokens } : {}),
    ...(stop !== void 0 ? { stop } : {}),
  };
  const response = await wireFetch(provider, body, signal);
  if (!response.body) throw new LlmError('DeepSeek API returned no body', 'PROVIDER_HTTP_ERROR');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let textIndex = 0;
  let usage = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      if (json.choices?.length) {
        const delta = json.choices[0].delta;
        const text = delta?.content ?? '';
        if (text) {
          if (textIndex === 0) yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text };
          textIndex++;
        }
      }
      if (json.usage) usage = json.usage;
    }
  }
  if (textIndex > 0) {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '' } };
  }
  if (usage) {
    yield { type: 'usage', usage: normalizeUsage(usage) };
  }
  yield { type: 'finish', reason: { kind: 'stop' } };
}
