// hermeslike-moa · pipeline
// One MoA pipeline for one provider route: V4F router → N parallel reference
// advisors → aggregator (V4P or V4F) → streaming passthrough.
// Hermes-faithful advisory view + V4P triple-gate + spend ledger.

import { SpendLedger, makeProGate, FLASH_ID, PRO_ID } from './ledger.js';
import { PRICES, MIX_ID } from './prices.js';
import { routeTask, lastUserText } from './router.js';
import { callOnce, streamRaw } from './wire.js';
import { LlmError } from '@deepseek-ai/dsh-llm';
import {
  buildReferenceMessages,
  trimMessagesForReference,
  redactReferenceText,
} from './reference.js';
import { buildAggregatePrompt } from './prompts.js';

export class MoaPipeline {
  constructor(provider, opts) {
    this.provider = provider;             // {name, endpoint, apiKey}
    this.ledger = new SpendLedger(opts.windowMs);
    this.ratio = opts.ratio;
    this.refCount = opts.refCount;
    this.refTemps = opts.refTemps ?? [0.5, 0.8, 1.1];
    this.fallbackToFlash = opts.fallbackToFlash;
    this.gate = makeProGate(this.ledger, opts);
    this.failures = 0;
    this.lastFailureAt = 0;
    // Optional reference-model context windows (provider/model → tokens).
    this.contextCache = new Map();
  }

  // Record one pipeline failure (used by the adapter's go-cooldown logic:
  // failures decay after a cooldown window instead of demoting forever).
  noteFailure() {
    this.failures++;
    this.lastFailureAt = Date.now();
  }

  // One reference call; never throws — failed references become notes.
  // Reference context is trimmed to the FLASH model's window (conn carries
  // `referenceWindow` = FLASH_CONTEXT_WINDOW from index.js).
  async _runReference(refMessages, temperature, signal, conn, reasoningEffort) {
    try {
      const window =
        conn && typeof conn.referenceWindow === 'number'
          ? conn.referenceWindow
          : this.contextCache.get(FLASH_ID);
      const msgs =
        typeof window === 'number'
          ? trimMessagesForReference(refMessages, window)
          : refMessages;
      const r = await callOnce(this.provider, FLASH_ID, msgs, { temperature, signal, ledger: this.ledger, reasoningEffort });
      if (!r.text) return null;
      return r.text;
    } catch (e) {
      return `[failed: ${e && e.message ? e.message : String(e)}]`;
    }
  }

  // Full MoA stream for one request. `conn` is the per-request resolved
  // connection (settings + credentials) provided by the adapter.
  //
  // Model semantics:
  //   - MIX_ID ("mix")  → full MoA: router → reference advisors ×N →
  //     aggregator. The aggregator model follows settings choice, else the
  //     router decision (V4P-gated).
  //   - FLASH_ID/PRO_ID → direct single-model stream (no MoA overhead); the
  //     chosen model is streamed as-is. PRO is still V4P-gated (anti-footgun);
  //     FLASH is not.
  //   - any other model id → treated as FLASH direct (advisory catalog; a
  //     stray/unknown id must never silently trigger the expensive MoA path).
  async *stream(options, conn) {
    const settingsChoice = conn && conn.aggregatorModel;

    if (options.model === MIX_ID) {
      yield* this._streamMix(options, conn, settingsChoice);
      return;
    }
    // Direct single-model path: pro/flash (and any unknown id → flash).
    const directModel = options.model === PRO_ID ? PRO_ID : FLASH_ID;
    if (directModel === PRO_ID) {
      // 直连 pro 同样过 V4P 三重闸门（防呆）：预算不足时按 fallbackToFlash
      // 降级 flash 直连或直接报错——与 mix 内部聚合 pro 的语义一致。
      const estInput = Math.ceil(options.messages.reduce((n, m) => n + messageChars(m), 0) / 4) + 1000;
      const estProCost = (estInput * PRICES[PRO_ID].input + 512 * PRICES[PRO_ID].output) / 1e6;
      if (!this.gate.allow(estProCost)) {
        if (this.fallbackToFlash) {
          yield* streamRaw(this.provider, FLASH_ID, options.messages, { ...options, ledger: this.ledger });
          return;
        }
        throw new LlmError(
          `V4 Pro gate blocked (${this.provider.name}): budget ${this.ledger.proBudget(this.ratio).toFixed(4)}$ < ${estProCost.toFixed(4)}$×${this.gate.minBudgetMultiple}`,
          'BUDGET_RATIO_EXCEEDED',
        );
      }
      this.gate.record();
    }
    yield* streamRaw(this.provider, directModel, options.messages, { ...options, ledger: this.ledger });
  }

  async *_streamMix(options, conn, settingsChoice) {
    // mix path — full MoA.
    const task = lastUserText(options.messages);
    if (!task) {
      yield* streamRaw(this.provider, FLASH_ID, options.messages, { ...options, ledger: this.ledger });
      return;
    }

    // 思考强度（每槽独立）：设置里 referenceReasoningEffort 作用于参考模型，
    // aggregatorReasoningEffort 作用于聚合器；值为 off/high/max 时固定透传，
    // auto 时跟随 agent 会话的 options.reasoningEffort（可能 undefined）。
    const sessionEffort = options.reasoningEffort;
    const refEffort = resolveEffort(conn.settings.referenceReasoningEffort, sessionEffort);
    const aggEffort = resolveEffort(conn.settings.aggregatorReasoningEffort, sessionEffort);

    // Step 0: V4F router (does this task warrant V4P aggregation?).
    const routeDecision = await routeTask(this.provider, options.messages, options.signal, this.ledger, refEffort);

    // Step 1: N parallel reference advisors (Hermes-style advisory view).
    const refMessages = buildReferenceMessages(options.messages);
    const temps = this.refTemps.slice(0, this.refCount);
    const results = await Promise.allSettled(
      temps.map((t) => this._runReference(refMessages, t, options.signal, conn, refEffort)),
    );
    const refs = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) refs.push(r.value);
    }
    if (refs.length === 0) {
      this.noteFailure();
      yield* streamRaw(this.provider, FLASH_ID, options.messages, { ...options, ledger: this.ledger });
      return;
    }
    this.failures = 0;
    this.lastFailureAt = 0;

    // Step 2: aggregator model — settings choice → router decision → gate.
    let aggModel;
    if (settingsChoice === PRO_ID) aggModel = PRO_ID;
    else if (settingsChoice === FLASH_ID) aggModel = FLASH_ID;
    else aggModel = routeDecision.needsPro ? PRO_ID : FLASH_ID;

    if (aggModel === PRO_ID) {
      // Estimate the FULL aggregator input: task + joined references + the
      // history frames actually sent in finalMessages (history was previously
      // omitted, under-estimating real V4P cost by the transcript size).
      const historyChars = options.messages
        .slice(0, -1)
        .reduce((n, m) => n + messageChars(m), 0);
      const estInput = Math.ceil((task.length + refs.join('').length + historyChars) / 4) + 1000;
      const estProCost = (estInput * PRICES[PRO_ID].input + 512 * PRICES[PRO_ID].output) / 1e6;
      if (!this.gate.allow(estProCost)) {
        if (this.fallbackToFlash) aggModel = FLASH_ID;
        else {
          throw new LlmError(
            `V4 Pro gate blocked (${this.provider.name}): budget ${this.ledger.proBudget(this.ratio).toFixed(4)}$ < ${estProCost.toFixed(4)}$×${this.gate.minBudgetMultiple}`,
            'BUDGET_RATIO_EXCEEDED',
          );
        }
      } else {
        this.gate.record();
      }
    }

    // Step 3: aggregate — task + reference outputs; stream to caller.
    // privacyFilter: 'full' redacts reference text before it enters the
    // aggregate prompt; 'display' leaves the aggregate input intact (this
    // adapter has no user-visible reference surface, so 'display' simply
    // means "aggregator input unredacted", matching Hermes semantics).
    const refTexts = conn.settings.privacyFilter === 'full' ? refs.map(redactReferenceText) : refs;
    const finalMessages = [
      ...options.messages.slice(0, -1),
      { role: 'user', content: [buildAggregatePrompt(task, refTexts)] },
    ];
    try {
      yield* streamRaw(
        this.provider,
        aggModel,
        finalMessages,
        { ...options, temperature: options.temperature, maxTokens: options.maxTokens, ledger: this.ledger, reasoningEffort: aggEffort },
      );
    } catch (error) {
      // Aggregator failed. Go-channel failures MUST propagate so the adapter
      // can switch to the official channel — previously the joined-reference
      // fallback swallowed HTTP errors (e.g. go's wrong endpoint → 404) and
      // silently returned a reference collage instead of failing over. Only
      // the LAST channel (official) falls back to joined reference advice
      // (Hermes aggregate_moa_context semantics). Aborts still propagate.
      if (options.signal?.aborted) throw error;
      if (this.provider.name !== 'official') throw error;
      const fallback = refTexts.join('\n\n');
      // Dedicated high block index: the aggregator may have already emitted a
      // block-start before failing, and reusing index 0 would merge the
      // fallback into that partial (or into a reasoning block). A distinct
      // index keeps the fallback a clean separate text block.
      yield { type: 'block-start', index: 9000, blockType: 'text' };
      yield { type: 'text-delta', index: 9000, text: fallback };
      yield { type: 'block-end', index: 9000, block: { type: 'text', text: fallback } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
}

// Rough character count of one message's text content (for cost estimation).
function messageChars(m) {
  const c = m?.content;
  if (typeof c === 'string') return c.length;
  if (Array.isArray(c)) {
    return c.reduce((n, b) => n + (b?.text ? b.text.length : 0), 0);
  }
  return 0;
}

// 解析某槽位的思考强度：设置字段为 off/high/max 时固定采用（含 'off' 需透传，
// 不能是 undefined 否则 wire 不发送）；为 'auto' 时跟随会话的 sessionEffort
//（可能 undefined = 让上游默认）。
function resolveEffort(slotSetting, sessionEffort) {
  if (slotSetting === 'off' || slotSetting === 'high' || slotSetting === 'max') {
    return slotSetting;
  }
  return sessionEffort; // 'auto'（或未设）→ 跟随会话
}
