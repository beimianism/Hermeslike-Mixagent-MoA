// hermeslike-moa · adapter
// MoaAdapter: a dsh-llm LlmAdapter owning two MoA pipelines (official
// pay-as-you-go + OpenCode Go subscription). Go is preferred; after 3
// consecutive pipeline failures the adapter switches to official for the
// whole set. Implements the full adapter surface: providerInfo, listModels,
// resolveModel, stream.
//
// Config is resolved lazily per request through a `getConnection` thunk
// (provided by index.js), so live settings edits apply without restart.
// Pipelines are rebuilt only when the resolved config fingerprint changes;
// otherwise the existing instance keeps its spend ledger.

import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { MoaPipeline } from './pipeline.js';
import { FLASH_ID, PRO_ID, MIX_ID, MODEL_NAMES } from './prices.js';

function fingerprint(conn) {
  const s = conn.settings;
  return JSON.stringify([
    s.refCount, s.refTemps, s.ratio, s.windowMs, s.fallbackToFlash,
    s.minBudgetMultiple, s.maxProPerWindow, s.minProIntervalMs,
    s.aggregatorModel, s.privacyFilter,
    conn.official && conn.official.endpoint,
    conn.official && conn.official.apiKey,
    conn.go && conn.go.endpoint,
    conn.go && conn.go.apiKey,
    conn.go ? 1 : 0,
  ]);
}

// Go failures decay after this cooldown — a temporary outage demotes go for
// a few minutes, then the pipeline is tried again (previously the cumulative
// count never reset, demoting go forever).
const GO_COOLDOWN_MS = 5 * 60 * 1000;

export class MoaAdapter extends LlmAdapter {
  constructor(getConnection, hooks = {}) {
    super();
    this.getConnection = getConnection;
    // 可选钩子：logger（进度日志）、onProgress（每参考完成回调）。
    this.logger = hooks.logger || null;
    this.fp = null;
    this.pipelines = [];
    this.goIndex = -1;
  }

  _sync(conn) {
    const fp = fingerprint(conn);
    if (fp === this.fp && this.pipelines.length) return;
    this.fp = fp;
    const opts = {
      ratio: conn.settings.ratio,
      windowMs: conn.settings.windowMs,
      refCount: conn.settings.refCount,
      refTemps: conn.settings.refTemps,
      fallbackToFlash: conn.settings.fallbackToFlash,
      minBudgetMultiple: conn.settings.minBudgetMultiple,
      maxProPerWindow: conn.settings.maxProPerWindow,
      minProIntervalMs: conn.settings.minProIntervalMs,
      privacyFilter: conn.settings.privacyFilter,
      fanout: conn.settings.fanout,
      showProgress: conn.settings.showProgress,
      onProgress: this.logger
        ? (done, total) => { try { this.logger.info('MoA: %d/%d refs done', done, total); } catch { /* best-effort */ } }
        : null,
    };
    this.pipelines = [
      conn.go ? new MoaPipeline(conn.go, opts) : null,
      new MoaPipeline(conn.official, opts),
    ].filter(Boolean);
    this.goIndex = this.pipelines.findIndex((p) => p.provider.name === 'go');
  }

  providerInfo(provider) {
    return {
      id: provider,
      name: provider === 'go-moa' ? 'OpenCode Go (MoA)' : 'DeepSeek (MoA)',
    };
  }

  activePipeline() {
    if (this.goIndex >= 0) {
      const go = this.pipelines[this.goIndex];
      const cooldownElapsed = Date.now() - (go.lastFailureAt || 0) > GO_COOLDOWN_MS;
      if (go.failures < 3 || cooldownElapsed) {
        if (cooldownElapsed && go.failures >= 3) {
          go.failures = 0; // cooldown passed → give go another chance
        }
        return go;
      }
    }
    return this.pipelines[this.pipelines.length - 1]; // official
  }

  async resolveModel(provider, model, _signal) {
    // 思考强度：与官方 deepseek 适配器一致的三档（off/high/max）。
    // agent loop 请求若带 reasoningEffort（如 agent-default-model 的 high），
    // prepareCall 会按此声明校验并透传到 adapter.stream → 上游 reasoning_effort。
    return {
      provider,
      id: model,
      name: MODEL_NAMES[model] ?? model,
      context: { contextWindow: 1024 * 1024 },
      // 默认输出上限：prepareCall 在会话未显式设 maxTokens 时物化此值并透传
      //（对齐官方适配器 DEFAULT_MAX_TOKENS；不设则 DSH 不物化默认）。
      defaultMaxTokens: 256000,
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off', description: '关闭思考' },
          { id: 'high', name: 'High', description: '高思考强度' },
          { id: 'max', name: 'Max', description: '最高思考强度' },
        ],
        defaultEffort: 'high',
      },
    };
  }

  async *stream(options) {
    const conn = await this.getConnection();
    this._sync(conn);
    const go = this.goIndex >= 0 ? this.pipelines[this.goIndex] : null;
    const official = this.pipelines[this.pipelines.length - 1];
    const pipeline = this.activePipeline();
    try {
      yield* pipeline.stream(options, conn);
    } catch (error) {
      if (pipeline === go) {
        go.noteFailure();
        yield* official.stream(options, conn);
      } else {
        throw error;
      }
    }
  }

  listModels(_provider) {
    return [
      { provider: _provider, id: MIX_ID, name: MODEL_NAMES[MIX_ID], description: '完整 MoA 流水线：路由器→参考顾问×N→聚合（pro/flash，受 V4P 闸门约束）→流式' },
      { provider: _provider, id: PRO_ID, name: MODEL_NAMES[PRO_ID], description: '旗舰模型直连（无 MoA 开销；仍受 V4P 闸门约束，超预算自动降级 flash 或报错）' },
      { provider: _provider, id: FLASH_ID, name: MODEL_NAMES[FLASH_ID], description: '轻量模型直连（无 MoA 开销；不受闸门约束，最便宜最快）' },
    ];
  }
}
