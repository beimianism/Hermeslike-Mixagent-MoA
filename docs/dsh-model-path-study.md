# DSH 模型路径学习笔记

> 来源：`@deepseek-ai/dsh@0.1.0-rc.6` monorepo（本机 pnpm closure），核心包：
> `dsh-llm`（适配器注册表 + 流式调用 API）、`dsh-llm-deepseek`（官方适配器）、
> `dsh-llm-retry`（重试）、`dsh-agent-loop`（消费端）、`dsh-agent-default-model`（默认选择）、
> `dsh-settings`（配置层）。行号可核对 lib/index.js。

## 一、模型路径全图（一次对话的完整链路）

```
agent 预设/会话选择 (AgentOptions.provider/model, agentDefaultModel)
   │
   ▼ agent/request waterfall ──► 可拦截改 provider/model（模型选择仲裁点）
llm.prepareCall(config, signal)     ──► resolveModel(provider, model)
   │  capability: contextWindow / defaultMaxTokens / reasoning.efforts
   ▼
step(): preparedCall.stream(request) ?? llm.stream(request)
   │
   ▼ llm/stream waterfall ──► 可包装 chunk 流（中间件位）
adapterStream (最终边界: 选择/分派/迭代错误 → terminal finish chunk)
   │
   ▼ adapter.stream(options) ──► provider wire (fetch SSE) ──► 上游
   │
   ▼ StreamChunk 流 (block-start/text-delta/…/usage/finish)
BlockAssembler 组装 → assistant/message (provider/model/replayState + usage)
   │
   ├─ finish error/aborted ──► agent/request-error waterfall ──► llm-retry（重试/放弃）
   └─ tool-call 块 ──► 工具执行循环（tool 结果回填 → 下一轮 step）
```

## 二、注册层：`llm` 服务（dsh-llm LlmRuntime）

- **`registerAdapter(providers, adapter)`**：all-or-nothing；任一 provider 已被占则抛
  `DUPLICATE_ADAPTER`；随 fiber 生命周期 dispose；返回 handle 带 **`handle.replace(next)`**
  原子替换路由（HMR / 配置变更热更的官方通道）。注册时即捕获 `adapter.providerRetryPolicy(provider)`。
- **`registerConfigurableProviders(entries)`**：声明目录项 `{provider, displayName, settingsNs,
  settingsPath}` —— 让「设置 → Models」页认识你的 provider；`handle.replace` 同理原子换。
- **`registerModelDiscovery(settingsNs, discover)`**：探测某 endpoint 广告的模型（候选元数据，
  供 UI 采纳；不读写配置）。
- **`listProviders()` / `listConfigurableProviders()` / `listModels(provider)`**：advisory 目录，
  不改变路由。
- 事件：`llm/adapters-updated`（注册/替换/卸载时发布）。

## 三、解析层：prepareCall（capability 绑定）

`llm.prepareCall(config, signal)` 一次调用完成：

1. `registration(provider)` 查适配器（无则 `NO_ADAPTER`）。
2. `resolveModel(provider, model)` 拿 exact 能力：`context.contextWindow`、
   `defaultMaxTokens`、`reasoning.efforts[] / defaultEffort`、`inputModalities`。
3. 物化默认（config.maxTokens 未给且模型有 defaultMaxTokens → 补上；reasoningEffort 未给
   且模型有 default → 用 default，显式不支持则 `UNSUPPORTED_REASONING_EFFORT`）。
4. `deepFreeze` config + context，返回一次性 handle：`{config, retryPolicy, adapterDefaults,
   context, stream(options)}` —— **只能 dispatch 一次**，config 在分派前被冻结比对
   （`callConfigEquals`），防止请求头漂移。
5. agent-loop 捕获 `NO_ADAPTER` 降级直接用 proposedConfig（未注册 provider 时仍能走
   `llm/stream` waterfall 被别的中间件接管）。

compaction gate 等用 `context.contextWindow` 决定压缩；`defaultMaxTokens` 决定输出默认上限。

## 四、分派层：llm.stream 与 llm/stream waterfall

`stream(options)` → `streamWithRegistration` → **`ctx.waterfall(this, "llm/stream", options,
() => adapterStream(...))`**。`adapterStream` 是"最终边界"：适配器选择、dispatch、
迭代异常**全部归一为 terminal `finish` chunk**（`{kind: 'error'|'aborted', failure}`），
不向调用者抛；middleware/消费者错误保持抛出。`forAdapter()` 在跨适配器替换时剥离不属于
目标适配器的 replayState（历史消息路由归属校验）。

## 五、组装层：BlockAssembler + 消息落库

- chunk 协议（adapter 必须产出）：
  - `block-start {index, blockType: text|reasoning|tool-call}`
  - `text-delta / reasoning-delta {index, text}`
  - `tool-call-delta {index, id, name, argumentsDelta}`
  - `block-end {index, block}`
  - `usage {usage: TokenUsage}`（**disjoint**：inputTokens / outputTokens / cacheReadTokens /
    cacheWriteTokens）
  - `finish {reason: {kind: stop|max-tokens|error|aborted, failure?}}`
- 容忍 delta-only 协议（无 start/end）；max-tokens 截断时丢弃无法安全执行的 tool-call 块。
- agent-loop 每 chunk 落 `assistant/chunk`（seq 可重放），终了落 `assistant/message`。

## 六、恢复层：agent/request-error + dsh-llm-retry

- agent-loop 在 finish error/aborted 时走 `agent/request-error` waterfall：
  `{turn, step, provider, failure, retryPolicy, signal}`；`decision.kind === "retry"` 则
  continue 重跑本步，否则抛 `LlmError(failure.message, failure.code)`。
- `llm-retry` 插件（可选）实现重试：按 provider 注册时捕获的策略执行；**每次调度先落
  `llm/retry` 会话事件（durable）再可取消等待**（signal + 插件生命周期 abort）；指数退避
  + jitter + 尊重 `failure.providerRetryAfterMs`（超 maxDelayMs 时 normal 策略放弃）；
  以 `(turn, step, provider, policyKey)` 计数重试次数防无限。
- 默认策略：`normal`，`maxRetries: 2`，**retryableCodes = [EMPTY_RESPONSE, RATE_LIMIT,
  SERVER, TIMEOUT, TRANSPORT]**，backoff 500ms→10s，jitter 0.1；或 `always`（无限，仅退避）。

## 七、错误分类学（HarnessError / LlmError code）

`AUTH`（401/403）、`RATE_LIMIT`（429）、`SERVER`（5xx）、`TIMEOUT`、`TRANSPORT`、
`INVALID_REQUEST`、`INVALID_CREDENTIAL`、`EMPTY_RESPONSE`、`CONTEXT_WINDOW_EXCEEDED`、
`QUOTA`、`ABORTED`、`NO_ADAPTER`、`DUPLICATE_ADAPTER`、`INVALID_ADAPTER`、
`UNSUPPORTED_REASONING_EFFORT`、`INVALID_PREPARED_CALL`、`HTTP_<status>`、`UNKNOWN`。

- 载荷：`{message, code, status?, providerRetryAfterMs?, requestId?}`（LlmError.failure 冻结）。
- **路由只按 code，绝不解析 message**；文本只用于展示。重试只认 retryableCodes 集合内 code
  —— 自定义 code（如 `PROVIDER_HTTP_ERROR`）默认**不会**被重试（见 §十）。

## 八、配置层：settings + 凭据

- `installSettingsSection(ctx, NS, Schema, entry, {setSource, onChange})` 把 schema 挂到
  settings 命名空间；`settings.yaml` 持久化；web Models 页渲染（`dsh-client-ui-settings-models`）。
- 凭据走 credentials seam（`role('secret')` 写入口 + 环境变量回退），适配器经
  `resolveApiKey(connection)` 读取，绝不进日志。
- 官方 deepseek 适配器：`NS=llm-deepseek`，默认 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`
  环境变量，provider 名 `deepseek-official`，默认 1M context / 256K maxTokens，
  300s 流空闲看门狗（`LLM_STREAM_IDLE_TIMEOUT` → TIMEOUT）。

## 九、官方 deepseek 适配器解剖（写 adapter 的模板）

`dsh-llm-deepseek`：`class DeepSeekAdapter extends LlmAdapter` ——

- `providerInfo` → `{id: provider, name: "DeepSeek"}`（id 必须等于注册名）。
- `providerRetryPolicy` → 来自 config（`config.options().retryPolicy`）。
- `listModels` → 配置的模型目录（advisory）。
- `resolveModel` → exact：contextWindow / defaultMaxTokens / reasoning（thinking 关时只给
  off effort）。**未知模型也返回**（不拒绝）。
- `stream(options)` → 组装请求头（`authorization`、`content-type`、`accept: text/event-stream`、
  **`attributionHeaders()`**、`x-deepseek-harness-user-id`、可选 session-id / compact 标记）→
  fetch `${baseURL}/chat/completions` → 非 2xx 按 `httpErrorCode(status, error)` 归一
  （401/403→AUTH，429→RATE_LIMIT，400 上下文→CONTEXT_WINDOW_EXCEEDED，5xx→SERVER）→
  SSE `parseSse` → `translate` 产出 chunk 词汇。Abort→ABORTED；空闲看门狗→TIMEOUT；
  fetch/传输失败→TRANSPORT。
- 请求头必需 `attributionHeaders()`（user-agent: `product/version (+url)`）。

## 十、hermeslike-moa 挂接点与契约差距

挂接方式（index.js）：provider 名 **`deepseek-moa` / `go-moa`**（独立名，不与官方
`deepseek-official`、pi-ai 冲突）→ `registerConfigurableProviders` 声明目录 →
`registerAdapter(providers, adapter)` + `handle.replace`（enabled/凭据变更时热更）。
settings 段配置模型混合（refCount/refTemps/ratio/预算闸/aggregatorModel/privacyFilter）。

对照 dsh-llm 契约的差距与建议（**2026-08-15 修复状态**：1/3/5 已修复并回归，见
`code-level-diff-analysis.md` §修复状态；2/4 保留）：

1. **错误 code 不在重试集**（✅ 已修复）：wire.js 曾统一抛 `PROVIDER_HTTP_ERROR`，不在
   默认可重试集 → 429/5xx 不重试。现仿官方 `httpErrorCode`：429→RATE_LIMIT、5xx→SERVER、
   400→INVALID_REQUEST / CONTEXT_WINDOW_EXCEEDED、401/403→AUTH，并带
   providerRetryAfterMs/requestId。
2. **resolveModel 缺 defaultMaxTokens / reasoning**（❌ 未修）：prepareCall 不物化默认；
   1M contextWindow 硬编码（现在由 `FLASH_CONTEXT_WINDOW` 常量显式给出，用于 advisory
   trim，不再自循环）。
3. **go→official 故障切换 + official 失败**（✅ 已修复）：official 聚合失败不再直接抛，
   回退 joined 参考文本兜底；go 降级改为 5 分钟冷却窗口衰减（不再永久弃用）。
4. `listModels` 只给 3 个虚拟模型（mix/pro/flash），名字合理；`providerInfo` 名带 "(MoA)"
   便于 UI 区分。（未改）
5. 文档过时（✅ 已修）：AGENTS.md 现写 `deepseek-moa`/`go-moa`。

**2026-08-15 晚追加（实测驱动）**：
- go 端点 = pi-ai catalog 的 `https://opencode.ai/zen/go/v1/chat/completions`（旧默认 404）；
  凭据引用 `goApiKeyEnv` 对齐 seam 实际 ref `OPENCODE_GO_API_KEY`。
- 聚合兜底只在 official（最后通道）生效；go 失败上抛 → adapter 切官方（修掉"404 被
  静默吞掉"）。
- 第三方 provider 的 Models 页编辑卡被官方 `layoutOf` 禁用 → 新增 client 半
  `settings.section` 设置页（`/hermeslike` RPC：getConfig 脱敏 / setConfig 合并写）。

## 十一、对「MoA 接入」的启示

- **适配器形态正确**：MoA 作为 LlmAdapter 注册，agent-loop 完全无感——chunk 流、usage、
  finish 都符合协议即可；聚合器产出的最终文本就是 assistant 消息，工具循环由 agent-loop 在
  其上运行（与 Hermes 的 acting-aggregator 语义一致，只是把"指导"换成"回答"）。
- **`llm/stream` waterfall 是另一条路**：不想做独立 provider 时，可监听 waterfall 包装
  已有 provider 的 chunk 流（但无法改上游模型选择；adapter 仍是正解）。
- **`agent/request` waterfall 是模型路由仲裁点**：未来的"按任务自动选模型"（V4F 路由到
  mix/flash/pro）除了在 adapter 内部做，也可以在 agent/request 层做（改 provider/model）——
  两条路线可共存。
