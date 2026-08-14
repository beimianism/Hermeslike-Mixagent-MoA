// hermeslike-moa · adapter
// MoaAdapter: a dsh-llm LlmAdapter owning two MoA pipelines (official
// pay-as-you-go + OpenCode Go subscription). Go is preferred; after 3
// consecutive pipeline failures the adapter switches to official for the
// whole set. Implements the full adapter surface: providerInfo, listModels,
// resolveModel, stream.

import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { MoaPipeline } from './pipeline.js';
import { FLASH_ID, PRO_ID, MODEL_NAMES } from './prices.js';

export class MoaAdapter extends LlmAdapter {
  constructor(official, go, opts) {
    super();
    this.pipelines = [
      go ? new MoaPipeline(go, opts) : null,
      new MoaPipeline(official, opts),
    ].filter(Boolean);
    this.goIndex = this.pipelines.findIndex((p) => p.provider.name === 'go');
  }

  providerInfo(provider) {
    return {
      id: provider,
      name: provider === 'go' ? 'OpenCode Go (MoA)' : 'DeepSeek (MoA)',
    };
  }

  activePipeline() {
    if (this.goIndex >= 0) {
      const go = this.pipelines[this.goIndex];
      if (go.failures < 3) return go;
    }
    return this.pipelines[this.pipelines.length - 1]; // official
  }

  async resolveModel(provider, model, _signal) {
    const isPro = model === PRO_ID;
    return {
      provider,
      id: model,
      name: MODEL_NAMES[model] ?? model,
      context: { contextWindow: 1024 * 1024 },
    };
  }

  async *stream(options) {
    const go = this.goIndex >= 0 ? this.pipelines[this.goIndex] : null;
    const official = this.pipelines[this.pipelines.length - 1];
    const pipeline = this.activePipeline();
    try {
      yield* pipeline.stream(options);
    } catch (error) {
      if (pipeline === go) {
        go.failures++;
        yield* official.stream(options);
      } else {
        throw error;
      }
    }
  }

  listModels(_provider) {
    return [
      { provider: _provider, id: PRO_ID, name: MODEL_NAMES[PRO_ID], description: '旗舰模型：硬任务聚合（DeepSWE/DSBench/NL2Repo）' },
      { provider: _provider, id: FLASH_ID, name: MODEL_NAMES[FLASH_ID], description: '轻量模型：MoA 参考 + 软任务聚合' },
    ];
  }
}
