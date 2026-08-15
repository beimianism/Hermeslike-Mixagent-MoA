# hermeslike-moa × Hermes MoA 代码级差异分析

> 三方对照：hermeslike-moa（`lib/*.js` + `index.js`）、Hermes MoA（`moa_loop.py` +
> `moa_config.py`）、DSH 契约（`dsh-llm` / `dsh-llm-deepseek`）。
> 行号可核对。严重度：🔴 功能性缺陷 ｜ 🟠 行为偏差 ｜ 🟡 健壮性/一致性。

## 0. 结论速览

| # | 位置 | 差异 | 严重度 |
|---|---|---|---|
| 1 | `wire.js:108` | **`block-end` 携带空文本** → DSH `BlockAssembler` 丢弃全部 text-deltas → **每次回答都为空** | 🔴 |
| 2 | `wire.js:34-38` | 非 2xx 一律 `PROVIDER_HTTP_ERROR`，**不在默认可重试集** → 官方 429/5xx 永不重试 | 🔴 |
| 3 | `reference.js:114` | 无条件追加 `ADVISORY_INSTRUCTION` → 新 user 轮变成**连续两个 user 消息**（Hermes 仅在以 assistant 结尾时追加） | 🟠 |
| 4 | `reference.js:104-111` | tool 结果无前置 assistant 轮时**静默丢弃**（Hermes 保留为独立 assistant 行） | 🟠 |
| 5 | `index.js:85` / `adapter.js:82` | `referenceWindow` 来自**自己的适配器硬编码 1M**（自循环）→ trim 形同虚设（Hermes 按 per-slot 真实窗口） | 🟠 |
| 6 | `pipeline.js:105` | V4P 成本估计只算 task+refs，**漏算送入聚合器的完整历史** → 预算闸低估 | 🟠 |
| 7 | `pipeline.js` / `adapter.js:99` | 聚合器失败**直接抛**（Hermes 回退 joined 参考文本兜底） | 🟠 |
| 8 | `wire.js:95-103` | `delta.reasoning_content` 未映射 `reasoning-delta`（思考过程丢失） | 🟡 |
| 9 | `wire.js` | 无流空闲看门狗（官方 300s → `TIMEOUT`） | 🟡 |
| 10 | `wire.js:21-31` | 缺 `x-deepseek-harness-user-id/-session-id/-compact` 归因头 | 🟡 |
| 11 | `settings.js:108-111` + `pipeline.js:128` | `privacyFilter` 是**装饰性**设置：display/full 行为相同（恒 full） | 🟡 |
| 12 | `adapter.js:69-75` | go 通道累计 3 次失败后**永久降级**（无冷却/窗口恢复） | 🟡 |
| 13 | `wire.js` | 无 `EMPTY_RESPONSE` 检测（空内容静默完成） | 🟡 |

## 修复状态（2026-08-15）

以上 13 项已全部修复并回归（`scripts/smoke.mjs` 7 组全过，mock 服务器验证）：

- **#1** `wire.js` 重写为官方 translate 状态机：reasoning/text/tool-call 独立索引块，
  `block-end` 携带**完整组装文本**并推迟到 `[DONE]`。★关键修复——修复前每次回答为空。
- **#2** `wire.js` 错误映射仿官方 `httpErrorCode`：429→`RATE_LIMIT`、5xx→`SERVER`、
  401/403→`AUTH`、400 上下文→`CONTEXT_WINDOW_EXCEEDED`、`HTTP_<status>`，带
  `providerRetryAfterMs`（retry-after 解析）/`requestId`；均落入 llm-retry 默认可重试集。
- **#3** `reference.js` 仅当末尾为 assistant 才追加 `ADVISORY_INSTRUCTION`（消除双 user 轮）；
  空渲染回退最新 user 文本。
- **#4** `reference.js` tool 结果无前置 assistant 时保留为独立 assistant 行（不再丢弃）。
- **#5** `index.js` 改用真实 FLASH 窗口常量 `FLASH_CONTEXT_WINDOW`（`prices.js`），
  去掉 `resolveModelInfo` 自循环。
- **#6** `pipeline.js` V4P 成本预估计入 `finalMessages` 全量历史（`messageChars`）。
- **#7** `pipeline.js` 聚合器失败 → joined 参考文本兜底流式返回（中止仍向上抛）。
- **#8** `wire.js` `delta.reasoning_content` → `reasoning-delta`（独立块）。
- **#9** `wire.js` 300s 流空闲看门狗（fused AbortController → `TIMEOUT`）。
- **#10** `wire.js` 补 `x-deepseek-harness-session-id` / `-compact` 归因头。
- **#11** `pipeline.js` privacyFilter 语义生效：`display`=聚合输入原文，`full`=先脱敏。
- **#12** `adapter.js` go 冷却降级：失败计数 5 分钟窗口衰减，超窗自动恢复 go（`noteFailure`）。
- **#13** `wire.js` zero-block stop → `finish {kind:'error', code:EMPTY_RESPONSE}`；
  另补 `finish_reason` 映射（length→max-tokens）、非对象 SSE 载荷防御、
  tool-call 块支持（直连 flash/pro 时工具调用可透传）。

附：`router.js` 输入改用 `lastUserText`（不再只取最后一条消息）；`AGENTS.md` provider
名修正为 `deepseek-moa`/`go-moa`；`settings.js` privacyFilter 描述对齐新语义。

## 修复记录 2（2026-08-15 晚）—— go 通道 + 设置 UI

实测暴露并修复的链路问题：

- **go 端点错误**：默认 `https://opencode.ai/api/v1/chat/completions` 是 404 网页。pi-ai
  catalog（`@earendil-works/pi-ai` 的 `opencode-go.json`）显示 opencode-go 的
  OpenAI-completions 协议 baseUrl = `https://opencode.ai/zen/go/v1` → 已改为
  `DEFAULT_GO_ENDPOINT = 'https://opencode.ai/zen/go/v1/chat/completions'`（实测 HTTP 200）。
- **go 失败被静默吞掉**：pipeline 的聚合兜底对任何错误都回退 joined refs，导致 go 通道
  端点 404 时返回参考拼接、永不切官方。现改为：**非 official 通道的聚合失败一律上抛**
  （adapter 据此切换通道），仅最后一个通道（official）保留 Hermes 的 joined 兜底。
- **go key 引用名**：默认 `goApiKeyEnv` 从 `OPENCODE_API_KEY` 改为 `OPENCODE_GO_API_KEY`
  （用户 credentials seam 里实际存在的 ref；旧名解析为空 → go 通道静默禁用）。
- **凭据链路**：官方 key 走 seam `DEEPSEEK_API_KEY`（实测官方端点 HTTP 200）；无需 UI 填
  也能用。用户实验时认证失败是"坏的 go 端点 + 无效 key"叠加所致。
- **设置 UI（client 半新增）**：`package.json` 加 `dsh.client`/`exports["./client"]`；
  `client/index.js` 注册 `settings.section`（id `hermeslike-moa`）完整表单——双通道
  key（写保护）、参考数量/温度权重（refTemps 逗号分隔）、聚合模型、V4P 闸门全参数、
  privacyFilter。host 侧新增 `/hermeslike` RPC（`getConfig` 脱敏 / `setConfig` 合并写）。
  背景：官方 Models 页 `layoutOf()` 只认 `llm-deepseek`/`llm-pi-ai`，第三方 provider
  编辑卡 `submitDisabled` 恒真（client.js:1653）——第三方 provider 只能自带设置面。

### 排查记录（"key 传不到 / 截断 / 编码"）
用户报 go 全局 `[failed: Authentication Fails, api key: xxxxect]`。逐项验证：
- **本地无 `ect` 结尾的 key**（seam 仅 `9d80` 官方 / `AC0c` go，都不含 `ect`）→ 排除
  key 存储被截断/编码；`ect` 是 opencode 服务端对**某个其实不是这两把 key** 的请求的回显。
- 端到端用 seam go key 走新 pipeline **实测正常**（返回真实回答）→ 代码/端点/有效 key 全对。
- 结论：`xxxxect` 几乎必然来自**旧进程（修复前 go 端点 404 + 旧 resolveKey 用了某坏 key）**
  的残留报错；或用户在官方 Models 页填的 key（该页对第三方 provider `submitDisabled`
  恒真，根本不会生效）。新进程 + 新配置无此问题。
- 加固：`index.js` 增加 `okKey()` 合法性硬校验（sk- 前缀、≥32 字符、仅 [A-Za-z0-9_-]），
  `computeKeyHealth()` 实时算出 `{goOk, officialOk, notes}`，`getConfig` 返回 `keyHealth`
  供设置页/排障；坏 key 通道打 `disabled` 标记。根因若是用户填错 key，`keyHealth.notes`
  会直接说明"格式异常/空"。

> 2026-08-15 深夜 清理 + 老代码重写：清 46 个 dsh-spill 临时目录/临时脚本；移除
> `index.js` 冗余的 `connViable` 中间变量（getConfig/getConnection 共用 `computeKeyHealth`）；
> client 设置页读取并展示 `keyHealth` 健康诊断（每把 key 下显示"✓ 有效 / ✗ 格式异常原因"，
> 排障 `ect` 类问题可直接在 UI 看到根本原因）。

> 2026-08-16 思考强度（每槽独立，Hermes `_slot_reasoning_config` + `aggregator.reasoning_effort`）：
> - `settings.js` + `resolveConfig` 新增 `referenceReasoningEffort` / `aggregatorReasoningEffort`
>   （`off | high | max | auto`）；经 `NON_SECRET_FIELDS` 进入 getConfig/setConfig RPC 与设置页 select。
> - `pipeline.js` 用 `resolveEffort()` 解析两槽强度：参考/路由器传 `refEffort`，聚合器传
>   `aggEffort`；`off` 固定透传（非 undefined，否则 wire 不发），`auto` 跟随会话 `options.reasoningEffort`。
> - `adapter.resolveModel` 声明思考三档（off/high/max，默认 high），`prepareCall` 按此校验
>   → 会话级 effort 可透传，设置页可独立覆盖参考/聚合。
> - `wire.js` callOnce/streamRaw 透传 `reasoning_effort`（DeepSeek wire 字段）。

> 2026-08-17 fanout cadence + 进度可见性（补齐与 Hermes 的最大差距）：
> - `fanout: user_turn`（默认）——路由+参考只在每用户轮第一次跑，agent 工具步骤（无新
>   user 消息）命中轮首缓存（`_turnKey` = sessionId + 到最后一个真实 user 为止的消息
>   前缀 SHA-256），复用 refs 与路由决策；聚合器每步照跑（当步消息 + 轮首指导，Hermes
>   user_turn 语义）。`per_iteration` = 每步重跑（原行为）。辅助调用（compaction/title，
>   options.purpose 非空）不碰缓存。
> - 进度可见性：参考逐个 await 并 yield `reasoning-delta`（专用 index 7000，合法 chunk，
>   UI 思考区显示"🔄 MoA: 参考 k/N 完成…"、"聚合中…"）；`showProgress` 可关；另经
>   `ctx.logger` 记录 `MoA: k/N refs done` 日志。兜底块 index 9000 不冲突。
> - 设置页新增 `fanout` select 与 `showProgress` toggle（带 hint）；smoke 测试 9 验证
>   轮首 2 参考/工具步骤零重跑/新轮重跑 + 进度块断言。

---

## 1. wire.js × dsh-llm-deepseek（传输层）—— 🔴 致命 bug 所在

### 1.1 `block-end` 空文本（#1，🔴）

DSH `BlockAssembler.push`（`dsh-llm/lib/index.js:710-715`）对 `block-end` 执行
`partial.block = chunk.block`，而 `assemble`（:739-745）**一旦有 `partial.block` 就直接返回它、
不再合并已累积的 deltas**。因此协议要求 **`block-end` 必须携带该块的完整内容**：

- 官方适配器 `closeBlock`（`dsh-llm-deepseek/lib/index.js:201-206`）返回
  `{type:'text', text: block.text}` —— 完整文本。
- hermeslike `wire.js:107-109` 返回 `{type:'block-end', index:0, block:{type:'text', text:''}}`
  —— **空文本**。

后果：`text-delta` 累积的全部文本被空块覆盖 → `assistant/message` 内容为
`[{type:'text', text:''}]` → 无 tool-call → 回合"正常完成"但**用户什么都看不到**。
mix/flash/pro 三条路径都走 `streamRaw`，全部中招。这是"静默全空"级缺陷（当前
`hermeslike-moa` 已停用很可能与此有关，或从未被全链路真实跑通）。

修复：block-end 前累计文本，`block: {type:'text', text: accumulated}`；或完全仿照官方
"所有 `block-end`/`usage`/`finish` 推迟到 `[DONE]`" 的写法。

### 1.2 错误归一（#2，🔴）

- 官方：`httpErrorCode(status, error)`（`dsh-llm-deepseek:464-479`）—— 401/403→`AUTH`、
  429→`RATE_LIMIT`、400 上下文→`CONTEXT_WINDOW_EXCEEDED`、5xx→`SERVER`，并提取
  `retry-after` → `providerRetryAfterMs`、`x-request-id` → `requestId`。
- hermeslike `wire.js:32-38`：一律 `LlmError(..., 'PROVIDER_HTTP_ERROR', {status})`。

`llm-retry` 默认可重试集 = `[EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]`
（`dsh-llm/lib/index.js:360-366`）。`PROVIDER_HTTP_ERROR` 不在其中 → **官方通道的 429/5xx
直接结束回合，永不重试**（即便装了 llm-retry）。官方 `resolveModel` 返回 `reasoning` 供
`prepareCall` 校验——hermeslike 无 `reasoning`/`defaultMaxTokens`（`adapter.js:77-84`），
`prepareCall` 不会物化默认输出上限（见 `dsh-model-path-study.md` §十.2）。

### 1.3 其它传输差异（🟡）

- **reasoning 丢失（#8）**：DeepSeek 思考模型在 `delta.reasoning_content` 输出推理；
  hermeslike 只读 `delta.content`。官方 translate 映射为 `reasoning-delta`（DSH chunk 词汇
  支持）。修复：`delta.reasoning_content` → `{type:'reasoning-delta', index:…}`。
- **无空闲看门狗（#9）**：官方 300s 流空闲 → `TIMEOUT`（`:538`）。hermeslike 无 → 上游
  卡死时挂到调用方超时。
- **缺归因头（#10）**：官方带 `x-deepseek-harness-user-id` / `-session-id` / `-compact`
  （`:578-580`）；hermeslike 只有 `attributionHeaders()`。
- **无 EMPTY_RESPONSE（#13）**：官方对"stop 但零块"产出 `finish {kind:'error',
  code:EMPTY_RESPONSE}`（`:258-264`）；hermeslike 直接 `finish {kind:'stop'}` → 空消息
  静默完成。
- **usage 一致**：`prompt_tokens - cache_hit = inputTokens` 的 disjoint 换算两边相同 ✓。
  官方还带 `reasoningTokens`，hermeslike 不带（TokenUsage 允许扩展字段，非必需）。

## 2. reference.js × `_reference_messages`（剪裁视图）

常量全部对标 ✓：`TOOL_RESULT_BUDGET=4000`、`DEFAULT_OUTPUT_RESERVE=8192`、
`TRIM_SAFETY_FRACTION=0.10`、chars/4 估算、user-first 不变量、系统提示逐字、
`ADVISORY_INSTRUCTION` 逐字。

### 2.1 结尾 user 轮（#3，🟠）

- Hermes（`moa_loop.py:1113-1118`）：**仅当**末尾是 assistant 才追加合成指令；末尾已是
  user（新提示词、尚无 agent 动作）则**原样保留**——reference 直接回答该提示。
- hermeslike `reference.js:113-115`：**无条件** `rendered.push({role:'user',
  content: ADVISORY_INSTRUCTION})`。

后果：新 user 轮时 advisory view = `[system][user 任务][user 合成指令]` —— 连续两个
user 消息。语义上 reference 被要求"对状态做判断"而不是直接回答任务（首次回合的参考
质量偏差）；同时与模块自己声明的 "strict-provider safe" 矛盾（连续 user 轮正是严格
提供商（Kimi/ZAI 等）会 400 的形状——虽然当前参考固定 DeepSeek 容忍）。Hermes 的
"空渲染 → 回退到最新 user 文本"（`:1120-1128`）hermeslike 也没有（空输入时只剩
`[system][user 指令]`）。

修复：与 Hermes 对齐——仅当 `rendered[last].role === 'assistant'` 才追加。

### 2.2 tool 结果折叠（#4，🟠）

- Hermes（`:1096-1107`）：有前置 assistant → 折叠进它；**没有**（如首个消息即 tool 结果）
  → 追加为独立 `assistant` 行保留信息。
- hermeslike（`:104-111`）：`if (prev && prev.role === 'assistant')` —— **else 分支缺失，
  直接丢弃**。tool 结果位于首位（对话被截断/从 tool 结果开始）时信息丢失。

### 2.3 tool_calls 渲染（🟡）

Hermes `_render_tool_calls` 兼容 dict 与 `SimpleNamespace` 两种 SDK 形状
（`:968-979`）；hermeslike 只按 dict 形状写（`tc?.function`）。SimpleNamespace 形状下
`fn.name` 会是 JS 函数名、`arguments` 是对象——偶发错渲染，DeepSeek 路径大概率遇不到。

### 2.4 trim 窗口来源（#5，🟠）

- Hermes `_trim_messages_for_reference`（`:642-765`）：`get_model_context_length(model,
  base_url, api_key, provider)` **解析每个 slot 的真实窗口**（per-turn 缓存失败也缓存），
  窗口解析失败才原样返回。
- hermeslike：`index.js:84-87` 用 `llm.resolveModelInfo('deepseek-moa', FLASH_ID)` 取
  `referenceWindow` —— 该方法路由回 **MoaAdapter 自己的 `resolveModel`**（`adapter.js:82`
  硬编码 `contextWindow: 1024*1024`）→ **自循环恒得 1M** → `budget ≈ 935K tokens` 估算 →
  现实对话永不触发 trim。剪裁在 hermeslike 中实际是死代码。

## 3. pipeline.js × `aggregate_moa_context` / `MoAChatCompletions`

### 3.1 路由器（hermeslike 独有）

Hermes 无任务路由器（固定 reference_models 配置）；hermeslike 的 V4F router（`router.js`）
是**自己的设计**：一次 FLASH 调用判定"本任务是否值得 V4P 聚合"，失败回退关键词表。
语义上等价于"用最便宜的模型决定要不要花最贵的模型"。注意 `router.js:68-71` 只送
`messages.slice(-1)`（最后一条）—— 任务描述足够，但多模态/多段任务只取最后一段文本。

### 3.2 聚合器上下文构造（🟠 但偏优）

- Hermes one-shot：聚合输入 = **仅合成提示**（系统提示都省了，`[{"role":"user",
  content: synth_prompt}]`，`:1336-1338`）。
- hermeslike：`finalMessages = 全历史[:-1] + {user, [聚合提示]}`（`pipeline.js:126-129`）
  —— 聚合器看到完整 system + 工具历史 + 任务 + 参考。对"回答型"聚合更有利（有据可依），
  成本更高、且触发 #6 低估问题。

### 3.3 聚合失败兜底（#7，🟠）

- Hermes（`:1346-1352`）：聚合器调用失败 → `synthesis = joined`（原始参考文本兜底）；
  全部参考失败 → 跳过聚合并返回降级说明（`:1287-1298`）。
- hermeslike：参考全失败 → 直连 FLASH 流（`:91-95`，等价于 Hermes"跳过聚合"）✓；
  **聚合器失败 → 直接抛**（go 通道先切官方，官方也失败就抛）。无"用参考文本兜底"路径。

### 3.4 maxTokens / 温度

- Hermes：聚合器**永不设上限**（#53580 回归教训）；参考按 `reference_max_tokens` 或
  per-slot；温度默认 None → 提供商默认。
- hermeslike：聚合器透传 agent loop 的 `options.maxTokens`（未物化默认时通常 undefined，
  行为接近；但会话显式设了 maxTokens 就会截断聚合——按 dsh 语义这是合理的）。参考固定
  `refTemps` 数组（0.5/0.8/1.1）—— 比 Hermes 的单值预设更细（同模型多温度 = 多样性）。

### 3.5 预算闸（#6，🟠）

`ledger.js` V4P 三重门是 hermeslike 独有（Hermes 只有成本追踪无预算门）。但
`pipeline.js:105` 的预估输入只算 `task + refs.join('')`，而真实聚合请求还带**完整历史**
（§3.2）—— 低估 1~2 个数量级可能，闸门保护比设计意图弱。修复：预估改为
`finalMessages` 全量。

### 3.6 fanout 节奏 / guidance 附尾 / 递归防护（N/A）

Hermes 的 `user_turn|per_iteration|every_n:N`、`_attach_reference_guidance`/`peel`（KV
缓存）、"MoA 不能引用 MoA"递归防护，均针对**多轮 tool 循环**设计。hermeslike 聚合只产
纯文本（无 tool-call 块）→ agent loop 单步完成、无循环 → 这些机制**按形态不适用**，不是
缺陷。若未来聚合器输出 tool-call 块，需补齐 cadence + 附尾（见 `hermes-moa-study.md` §八）。

## 4. adapter.js / index.js × dsh-llm 契约

- **provider 名**：`deepseek-moa` / `go-moa` 独立命名避免与 `deepseek-official` /
  pi-ai 目录冲突（`index.js:94-109`）✓；但 `AGENTS.md` 仍写 "providers `deepseek`"，过时。
- **`registerAdapter` + `handle.replace`**（`index.js:115-134`）：enabled/凭据变化时原子换
  路由 ✓，完全符合 `LlmRuntime` 契约（`dsh-llm:956-975`）。
- **`resolveModel`**：只给 `context.contextWindow`（硬编码 1M），无 `defaultMaxTokens` /
  `reasoning` → `prepareCall` 不物化默认、推理档位不可选（`dsh-llm:1232-1260`）。
- **`providerRetryPolicy`**：未覆盖 → 用 normal 默认（配合 #2 等于"几乎不重试"）。
- **go→official 故障切换**（`adapter.js:86-102`）：go 抛 → `go.failures++` → official。
  但 `activePipeline`（`:69-75`）累计 3 次后**永久弃用 go**，无窗口/冷却恢复（#12）。
- **settings/credential**：`installSettingsSection` + 凭据三阶回退（明文 key → credentials
  seam → 环境变量）✓ 符合 dsh-settings/credentials 模式；`resolveConfig` 全量默认 ✓。
- **`privacyFilter` 装饰性（#11）**：`settings.js:108-111` 描述 display=仅展示层脱敏，
  full=聚合提示也脱敏；但 `pipeline.js:128` **无条件** `refs.map(redactReferenceText)` ——
  两种模式行为相同（恒 full）。无 UI 展示路径时这是安全的一侧，但设置语义是假的。

## 5. 完全对标的移植（无差异）

- `REFERENCE_SYSTEM_PROMPT` 逐字复制（`prompts.js:17-45` ↔ `moa_loop.py:253-282`）✓
- `ADVISORY_INSTRUCTION` 逐字 ✓
- 剪裁常量（4000 / 8192 / 0.10）、head+tail 省略标记格式 ✓
- chars/4 估算 + 每消息 role 开销（hermeslike +4/消息，Hermes 的 rough 估算同为启发式）✓
- trim 算法本体（pop 最旧、user-first 不变量、保尾两帧）✓ —— 差异只在窗口来源（#5）
- disjoint usage 换算 ✓（`wire.js:8-19` ↔ `dsh-llm-deepseek:190-199`）
- tool 结果预览 "head+tail with omitted marker" ✓

## 6. 修复优先级建议

1. **`wire.js` block-end 携带完整文本**（#1）—— 不修则全空，一切免谈。
2. **`wire.js` 错误映射**（#2）—— 抄官方 `httpErrorCode` + `providerRetryAfterMs`/`requestId`。
3. **`reference.js` 结尾 user 轮对齐 Hermes**（#3）+ tool 结果保留（#4）。
4. `index.js` 的 `referenceWindow` 改为真实 FLASH 窗口常量或 settings 可配（#5）；预算预估
   计入全量历史（#6）；聚合失败回退参考文本（#7）。
5. 传输健壮性：#8 reasoning-delta、#9 看门狗、#10 归因头、#13 EMPTY_RESPONSE。
6. 一致性：#11 privacyFilter 语义、#12 go 冷却降级、AGENTS.md provider 名。
