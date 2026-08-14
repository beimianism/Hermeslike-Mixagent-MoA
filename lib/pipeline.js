// hermeslike-moa · pipeline
// One MoA pipeline for one provider route: V4F router → N parallel reference
// advisors → aggregator (V4P or V4F) → streaming passthrough.
// Hermes-faithful advisory view + V4P triple-gate + spend ledger.

import { SpendLedger, makeProGate, FLASH_ID, PRO_ID } from './ledger.js';
import { routeTask, lastUserText } from './router.js';
import { callOnce, streamRaw } from './wire.js';
import {
  buildReferenceMessages,
  trimMessagesForReference,
  redactReferenceText,
} from './reference.js';
import { buildAggregatePrompt } from './prompts.js';
import { PRICES } from './prices.js';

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
    // Optional reference-model context windows (provider/model → tokens).
    this.contextCache = new Map();
  }

  // One reference call; never throws — failed references become notes.
  async _runReference(refMessages, temperature, signal) {
    try {
      // Trim to the reference model's window (fall back to no trim when unknown).
      const window = this.contextCache.get(FLASH_ID);
      const msgs =
        typeof window === 'number'
          ? trimMessagesForReference(refMessages, window)
          : refMessages;
      const r = await callOnce(this.provider, FLASH_ID, msgs, { temperature, signal });
      if (!r.text) return null;
      this.ledger.track(FLASH_ID, r.usage);
      return r.text;
    } catch (e) {
      return `[failed: ${e && e.message ? e.message : String(e)}]`;
    }
  }

  // Full MoA stream for one request.
  async *stream(options) {
    const task = lastUserText(options.messages);
    if (!task) {
      yield* streamRaw(this.provider, options.model === PRO_ID ? PRO_ID : FLASH_ID, options.messages, options);
      return;
    }

    // Step 0: V4F router (does this task warrant V4P aggregation?).
    const routeDecision = await routeTask(this.provider, options.messages, options.signal);

    // Step 1: N parallel reference advisors (Hermes-style advisory view).
    const refMessages = buildReferenceMessages(options.messages);
    const temps = this.refTemps.slice(0, this.refCount);
    const results = await Promise.allSettled(
      temps.map((t) => this._runReference(refMessages, t, options.signal)),
    );
    const refs = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) refs.push(r.value);
    }
    if (refs.length === 0) {
      this.failures++;
      yield* streamRaw(this.provider, FLASH_ID, options.messages, options);
      return;
    }
    this.failures = 0;

    // Step 2: aggregator model — user choice first → router → gate fallback.
    let aggModel;
    if (options.model === PRO_ID) aggModel = PRO_ID;
    else if (options.model === FLASH_ID) aggModel = FLASH_ID;
    else aggModel = routeDecision.needsPro ? PRO_ID : FLASH_ID;

    if (aggModel === PRO_ID) {
      const estInput = Math.ceil((task.length + refs.join('').length) / 4) + 1000;
      const estProCost = (estInput * PRICES[PRO_ID].input + 512 * PRICES[PRO_ID].output) / 1e6;
      if (!this.gate.allow(estProCost)) {
        if (this.fallbackToFlash) aggModel = FLASH_ID;
        else {
          const LlmError = (await import('@deepseek-ai/dsh-llm')).LlmError;
          throw new LlmError(
            `V4 Pro gate blocked (${this.provider.name}): budget ${this.ledger.proBudget(this.ratio).toFixed(4)}$ < ${estProCost.toFixed(4)}$×${this.gate.minBudgetMultiple}`,
            'BUDGET_RATIO_EXCEEDED',
          );
        }
      } else {
        this.gate.record();
      }
    }

    // Step 3: aggregate — task + redacted reference outputs; stream to caller.
    const finalMessages = [
      ...options.messages.slice(0, -1),
      { role: 'user', content: [buildAggregatePrompt(task, refs.map(redactReferenceText))] },
    ];
    yield* streamRaw(
      this.provider,
      aggModel,
      finalMessages,
      { ...options, temperature: options.temperature, maxTokens: options.maxTokens },
    );
  }
}
