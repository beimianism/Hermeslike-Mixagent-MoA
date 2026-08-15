// hermeslike-moa · settings
// Settings namespace schema + resolution for the MoA model-mix, following the
// dsh-llm-deepseek pattern: `installSettingsSection` wires the namespace into
// the web settings UI (schema → auto-rendered form), the cordis.yml entry
// acts as the composition `base` layer, and the user document overrides.
// API keys are credential-REFs (never literal secrets).

import z from '@deepseek-ai/schemastery';
import {
  installSettingsSection,
  settingsNamespace,
} from '@deepseek-ai/dsh-settings';

export const NS = settingsNamespace('hermeslike-moa');

export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
export const DEFAULT_GO_API_KEY_ENV = 'OPENCODE_GO_API_KEY';
export const DEFAULT_ENDPOINT = 'https://api.deepseek.com/chat/completions';
// OpenCode Go 的 OpenAI-completions 协议端点（pi-ai catalog: opencode-go
// openai-completions baseUrl = https://opencode.ai/zen/go/v1）。旧值
// opencode.ai/api/v1/chat/completions 返回 404。
export const DEFAULT_GO_ENDPOINT = 'https://opencode.ai/zen/go/v1/chat/completions';

// ── Config schema (rendered by the web settings UI) ──────────────────────
export const Config = z.object({
  enabled: z
    .boolean()
    .description('启用 MoA 聚合（关闭则此插件不注册适配器）')
    .default(true),

  // Provider credentials — 两种方式：
  //   1) apiKey / goApiKey：直接在设置表单填写（role('secret')，只写输入框，
  //      值存在本地 settings 文档，host 同进程读取）——优先使用；
  //   2) apiKeyEnv / goApiKeyEnv：环境变量/credentials 引用（未填写明文时回退）。
  apiKey: z
    .string()
    .role('secret')
    .description('DeepSeek 官方 API key（在设置里直接填写；留空则回退 apiKeyEnv）'),
  apiKeyEnv: z
    .string()
    .role('credential-ref')
    .description('DeepSeek 官方 API key 的环境变量引用（未填写上方 key 时使用）')
    .default(DEFAULT_API_KEY_ENV),
  endpoint: z
    .string()
    .description('DeepSeek 官方端点')
    .default(DEFAULT_ENDPOINT),
  goApiKey: z
    .string()
    .role('secret')
    .description('OpenCode Go API key（在设置里直接填写；留空则回退 goApiKeyEnv）'),
  goApiKeyEnv: z
    .string()
    .role('credential-ref')
    .description('OpenCode Go API key 的环境变量引用（未填写上方 key 时使用；都为空则禁用 Go 通道）')
    .default(DEFAULT_GO_API_KEY_ENV),
  goEndpoint: z
    .string()
    .description('OpenCode Go 端点')
    .default(DEFAULT_GO_ENDPOINT),

  // ── 模型混合（Hermes-style model mix）──────────────────────────────────
  refCount: z
    .natural()
    .min(1)
    .max(8)
    .description('参考顾问模型数量（并行）')
    .default(3),
  refTemps: z
    .array(z.number())
    .description('各参考顾问的采样温度（按顺序对应）')
    .default([0.5, 0.8, 1.1]),
  aggregatorModel: z
    .union(['auto', 'deepseek-v4-flash', 'deepseek-v4-pro'])
    .description(
      '聚合（执行）模型：auto=路由器判定；flash=轻量；pro=旗舰（受 V4P 闸门约束）',
    )
    .default('auto'),
  // ── 思考强度（每槽独立，Hermes _slot_reasoning_config 语义）──────────
  referenceReasoningEffort: z
    .union(['auto', 'off', 'high', 'max'])
    .description('参考顾问模型的思考强度（auto=跟随会话/默认；off/high/max 逐个固定）')
    .default('auto'),
  aggregatorReasoningEffort: z
    .union(['auto', 'off', 'high', 'max'])
    .description('聚合（执行）模型的思考强度（auto=跟随会话/默认）')
    .default('auto'),
  preferGo: z
    .boolean()
    .description('优先走 OpenCode Go 订阅额度（连续 3 次失败自动切官方）')
    .default(true),
  // ── fan-out 节奏（Hermes fanout 语义）──────────────────────────────────
  fanout: z
    .union(['user_turn', 'per_iteration'])
    .description(
      '参考扇出节奏：user_turn=每用户轮只跑一次参考，后续工具步骤复用（省成本，Hermes 默认）；' +
      'per_iteration=每个工具步骤都重跑参考（参考最新状态，贵）',
    )
    .default('user_turn'),
  showProgress: z
    .boolean()
    .description('在流式输出的"思考"区显示 MoA 进度（参考 k/N 完成、聚合中）')
    .default(true),

  // ── V4P 三重闸门 ───────────────────────────────────────────────────────
  ratio: z
    .number()
    .description('V4P 前瞻预算池比例（Flash 已花 × ratio − Pro 已花）')
    .default(0.5),
  windowMs: z
    .natural()
    .description('记账滚动窗口（毫秒）')
    .default(3600000),
  fallbackToFlash: z
    .boolean()
    .description('闸门拦截 V4P 时降级到 Flash（false 则报错）')
    .default(true),
  minBudgetMultiple: z
    .number()
    .description('闸门：预算需达到本次预估花费的倍数')
    .default(3),
  maxProPerWindow: z
    .natural()
    .description('闸门：窗口内 V4P 介入次数上限')
    .default(3),
  minProIntervalMs: z
    .natural()
    .description('闸门：两次 V4P 介入的最小间隔（毫秒）')
    .default(15 * 60 * 1000),

  // ── 隐私 ───────────────────────────────────────────────────────────────
  privacyFilter: z
    .union(['display', 'full'])
    .description('参考输出脱敏：display=聚合输入保持参考原文；full=聚合提示词前先脱敏参考输出')
    .default('display'),
});

// (JS: resolved config shape mirrors the schema fields above.)

// ── Resolve settings to runtime config ───────────────────────────────────
// `source` is the thunk provided by installSettingsSection (resolved scope or
// composition entry). Always returns a fully-defaulted object.
export function resolveConfig(source) {
  const raw = (typeof source === 'function' ? source() : source) || {};
  return {
    enabled: raw.enabled !== false,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    apiKeyEnv: raw.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
    endpoint: raw.endpoint ?? DEFAULT_ENDPOINT,
    goApiKey: typeof raw.goApiKey === 'string' ? raw.goApiKey : '',
    goApiKeyEnv: raw.goApiKeyEnv ?? DEFAULT_GO_API_KEY_ENV,
    goEndpoint: raw.goEndpoint ?? DEFAULT_GO_ENDPOINT,
    refCount: Math.max(1, Math.min(8, raw.refCount ?? 3)),
    refTemps: Array.isArray(raw.refTemps) && raw.refTemps.length
      ? raw.refTemps
      : [0.5, 0.8, 1.1],
    aggregatorModel: raw.aggregatorModel ?? 'auto',
    referenceReasoningEffort: ['off', 'high', 'max'].includes(raw.referenceReasoningEffort)
      ? raw.referenceReasoningEffort
      : 'auto',
    aggregatorReasoningEffort: ['off', 'high', 'max'].includes(raw.aggregatorReasoningEffort)
      ? raw.aggregatorReasoningEffort
      : 'auto',
    preferGo: raw.preferGo !== false,
    fanout: raw.fanout === 'per_iteration' ? 'per_iteration' : 'user_turn',
    showProgress: raw.showProgress !== false,
    ratio: raw.ratio ?? 0.5,
    windowMs: raw.windowMs ?? 3600000,
    fallbackToFlash: raw.fallbackToFlash !== false,
    minBudgetMultiple: raw.minBudgetMultiple ?? 3,
    maxProPerWindow: raw.maxProPerWindow ?? 3,
    minProIntervalMs: raw.minProIntervalMs ?? 15 * 60 * 1000,
    privacyFilter: raw.privacyFilter === 'full' ? 'full' : 'display',
  };
}

// Map aggregatorModel choice → the model id passed to the pipeline (undefined
// = auto/router decision).
export function aggregatorModelId(choice) {
  if (choice === 'deepseek-v4-flash') return 'deepseek-v4-flash';
  if (choice === 'deepseek-v4-pro') return 'deepseek-v4-pro';
  return undefined;
}

export { installSettingsSection };
