// hermeslike-moa · entry
// Hermes-style Mixture-of-Agents request aggregator for DSH.
// Registers a dsh-llm LlmAdapter (provider route "deepseek", plus "go" when
// an OpenCode Go key is present). Every model request routed to those
// providers runs the MoA pipeline: V4F router → N parallel reference
// advisors (Hermes-faithful advisory view, redacted) → aggregator stream
// (V4P gated by triple-gate cost guard), with go→official failover.
//
// Config (row config in cordis.patch.yml):
//   apiKey / goApiKey (or env DEEPSEEK_API_KEY / OPENCODE_API_KEY)
//   endpoint / goEndpoint
//   ratio, windowMs, refCount, refTemps, fallbackToFlash,
//   minBudgetMultiple, maxProPerWindow, minProIntervalMs

import { MoaAdapter } from './lib/adapter.js';

export const name = 'hermeslike-moa';
export const inject = ['llm'];

export function apply(ctx, config) {
  const cfg = {
    apiKey: config?.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '',
    endpoint: config?.endpoint ?? 'https://api.deepseek.com/chat/completions',
    goApiKey: config?.goApiKey ?? process.env.OPENCODE_API_KEY ?? '',
    goEndpoint: config?.goEndpoint ?? 'https://opencode.ai/api/v1/chat/completions',
    ratio: config?.ratio ?? 0.5,
    windowMs: config?.windowMs ?? 3600000,
    refCount: config?.refCount ?? 3,
    refTemps: config?.refTemps ?? [0.5, 0.8, 1.1],
    fallbackToFlash: config?.fallbackToFlash ?? true,
    minBudgetMultiple: config?.minBudgetMultiple ?? 3,
    maxProPerWindow: config?.maxProPerWindow ?? 3,
    minProIntervalMs: config?.minProIntervalMs ?? 15 * 60 * 1000,
  };

  if (!cfg.apiKey && !cfg.goApiKey) {
    ctx.logger?.warn?.(
      'hermeslike-moa: 未检测到 DEEPSEEK_API_KEY / OPENCODE_API_KEY——插件跳过（配置 key 后重启启用）',
    );
    return;
  }

  const official = { name: 'official', endpoint: cfg.endpoint, apiKey: cfg.apiKey };
  const go = cfg.goApiKey ? { name: 'go', endpoint: cfg.goEndpoint, apiKey: cfg.goApiKey } : null;
  const adapter = new MoaAdapter(official, go, cfg);
  const providers = ['deepseek', ...(go ? ['go'] : [])];
  ctx.llm.registerAdapter(providers, adapter);
}
