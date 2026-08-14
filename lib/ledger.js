// hermeslike-moa · ledger
// Rolling-window spend ledger with disjoint token accounting (new dsh-llm
// TokenUsage contract: inputTokens is UNCACHED input; cache reads/writes are
// separate), plus the V4P triple-gate (budget multiple / window cap / min
// interval) and a look-ahead budget pool.

import { PRICES, FLASH_ID, PRO_ID } from './prices.js';

export class SpendLedger {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.rows = new Map();   // model -> {tokens:{input,output,cacheRead,cacheWrite}, windowStart}
    this.proCalls = [];      // timestamps of V4P interventions
  }

  _row(model, now) {
    let r = this.rows.get(model);
    if (!r || now - r.windowStart > this.windowMs) {
      r = {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        windowStart: now,
      };
      this.rows.set(model, r);
    }
    return r;
  }

  // Track one call's usage under the new disjoint TokenUsage contract.
  track(model, usage, now = Date.now()) {
    if (!usage || !PRICES[model]) return;
    const r = this._row(model, now);
    r.tokens.input += usage.inputTokens ?? 0;
    r.tokens.output += usage.outputTokens ?? 0;
    r.tokens.cacheRead += usage.cacheReadTokens ?? 0;
    r.tokens.cacheWrite += usage.cacheWriteTokens ?? 0;
  }

  cost(model, now = Date.now()) {
    const r = this.rows.get(model);
    if (!r || now - r.windowStart > this.windowMs) return 0;
    const p = PRICES[model];
    const { input, output, cacheRead, cacheWrite } = r.tokens;
    // Billed input = uncached input + cache writes at input price, cache
    // reads at the discounted cache price.
    return (
      ((input + cacheWrite) * p.input + cacheRead * p.cacheHit + output * p.output) / 1e6
    );
  }

  // Look-ahead budget pool: P remaining spend = F spend × ratio − P spend.
  proBudget(ratio, now = Date.now()) {
    return this.cost(FLASH_ID, now) * ratio - this.cost(PRO_ID, now);
  }

  proInterventionsInWindow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    return this.proCalls.filter((t) => t > cutoff).length;
  }

  recordProIntervention(now = Date.now()) {
    this.proCalls.push(now);
  }
}

// V4P triple gate: budget multiple + window cap + min interval.
export function makeProGate(ledger, opts) {
  return {
    minBudgetMultiple: opts.minBudgetMultiple,
    maxProPerWindow: opts.maxProPerWindow,
    minProIntervalMs: opts.minProIntervalMs,
    lastProAt: 0,

    allow(estCost, now = Date.now()) {
      if (ledger.proBudget(opts.ratio, now) < estCost * this.minBudgetMultiple) return false;
      if (ledger.proInterventionsInWindow(now) >= this.maxProPerWindow) return false;
      if (now - this.lastProAt < this.minProIntervalMs) return false;
      return true;
    },

    record(now = Date.now()) {
      ledger.recordProIntervention(now);
      this.lastProAt = now;
    },
  };
}

export { FLASH_ID, PRO_ID };
