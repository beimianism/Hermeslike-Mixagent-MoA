# Hermes Agent 的 mix 模型方法（MoA）学习笔记

> 来源：本机 Hermes 源码 `%LOCALAPPDATA%\hermes\hermes-agent\`，核心文件
> `agent/moa_loop.py`（2384 行）、`hermes_cli/moa_config.py`、`agent/moa_trace.py`、
> `hermes_cli/moa_cmd.py`。本次研读以 moa_loop.py 为准（行号可核对）。

Hermes 的 "mix 模型" = **Mixture-of-Agents (MoA)**：多个**参考模型（reference / advisor）**
并行对同一任务状态给出独立分析，再由一个**聚合模型（aggregator）**综合这些分析产出
最终结果。它把 MoA 论文方法做了生产级落地：并发扇出、剪裁视图、失败降级、
提示缓存友好、按模型独立计费、事件驱动 UI。

---

## 一、两种接入方式（整体架构）

| 模式 | 机制 | 用途 |
|---|---|---|
| **acting-aggregator**（持久） | 主模型设为虚拟 `provider: moa`，`MoAChatCompletions` facade 拦截正常 agent 循环的每次 `create()`（每 tool 迭代），在发给聚合器的消息**末尾**附加当轮 reference 指导块；聚合器就是**执行 agent**（保留完整 transcript、可调工具、走正常循环） | 日常对话全程 MoA |
| **one-shot `/moa <prompt>`** | `aggregate_moa_context()` 一次性扇出 + 合成，输出 "Mixture of Agents context" 私有指导块注入主循环（"You may call tools, continue reasoning, or finish normally"） | 单次命令 |

关键认知：**Hermes 的聚合产物是"指导"，不是"答案"**——真正行动的是主 agent 循环。

## 二、配置模型（config.yaml `moa:` 段）

```yaml
moa:
  enabled: true
  reference_models:            # 扁平默认组
    - provider: deepseek
      model: deepseek-v4-flash
      enabled: true
      # 可选: max_tokens, reasoning_effort, temperature
  aggregator:                  # 汇总/执行模型
    provider: deepseek
    model: deepseek-v4-pro
  degraded_reference_policy: loud   # loud | silent: 参考全挂时是否明示
  max_tokens: 4096             # 聚合器输出上限(注意与 reference_max_tokens 区分)
  fanout: user_turn            # user_turn | per_iteration | every_n:<N>
  presets:                     # 命名预设, 可多组, 结构同上
    default:
      reference_models: [...]
      aggregator: {...}
      enabled: true
```

可选项（源码中见到）：`reference_temperature`、`aggregator_temperature`、
`reference_max_tokens`（只限参考扇出，聚合器永不设上限——曾截断长合成 #53580）、
`reference_timeout`（继承 `auxiliary.moa_reference.timeout` 默认 900s）、
`privacy_filter`（`'' | display | full`）、`save_traces`。

CLI：`hermes moa list|configure|delete` 管理模型槽位。

## 三、参考模型扇出（fan-out，`_run_references_parallel`）

- `ThreadPoolExecutor`，**最多 8 并发**（`_MAX_REFERENCE_WORKERS`），所有参考**同时**发出，
  **全部完成后**才交给聚合器（无 first-completed 提前路径）；输出按配置顺序排
  （`Reference {idx} — {label}` 标签稳定）。
- 每个参考 = `_REFERENCE_SYSTEM_PROMPT`（角色重定义，见 §五） + 剪裁视图（§四）。
- **可中断**：以 5s 轮询 `agent._interrupt_requested`；中断时——未发出的 `cancel()`（真没计费），
  已完成的保留真实结果，**飞行中的无法强杀**（call_llm 是阻塞 HTTP），置占位 + 经
  `late_accounting_sink` 回调把最终真实计费收回。
- **递归防护**：`provider: moa` 的参考槽直接跳过（MoA 不许引用 MoA）。
- 每个参考按**自己的上下文窗口**裁剪（`_trim_messages_for_reference`，
  8192 输出预留 + 10% 安全系数；不同模型窗口不同，不剪会 HTTP 400 #60345）。

## 四、剪裁视图（advisory view，`_reference_messages`）

参考模型是"分析师"，只给 informed judgement，因此视图要让它看到 agent 做了什么、
收到什么，但用纯文本承载：

- **丢弃 system prompt**（8K Hermes 样板，非咨询信号）。
- **assistant 轮**保留文本，`tool_calls` 渲染成 `[called tool: name(args)]` 文本行
  （`_render_tool_calls`，兼容 dict 与 SimpleNamespace 两种形状）。
- **tool 结果不丢**：head+tail 预览（`_truncate_tool_result`，4000 字符预算，
  中间 `[... N chars omitted ...]`）折叠进**前一个** assistant 轮作 `[tool result: ...]` 块。
- **零 `tool`-role 消息、零 `tool_calls` 数组** —— 严格提供商（Mistral/Fireworks）
  会拒绝孤儿 tool 消息 / 未产生的 tool_calls。
- **必须以 user 轮结尾**：若以 assistant 结尾，追加合成 user 指令 `_ADVISORY_INSTRUCTION`
  （"[The conversation above is the current state of the task. Give your most intelligent
  judgement: ...]"）—— 满足 Anthropic 不许尾随 assistant prefill 的规则。
- 空内容处理：纯图轮 → 占位文本；空 user 轮 → 丢弃；`flatten_message_text` 保证
  cache_control 装饰前后字节一致 → 咨询前缀跨迭代稳定 → 可复用提示缓存。

## 五、参考系统提示（`_REFERENCE_SYSTEM_PROMPT`）

核心是**角色重定义，防幻觉执行**："You are a reference advisor in a Mixture of Agents
(MoA) process. You are NOT the acting agent and you do NOT execute anything… 绝不能声称
执行过命令/下载过文件/访问过 URL"；给好/坏例子对照；"假设引用的文件、URL、系统都存在，
基于给定上下文推理，不要索要访问权限"；"你的回答是交给聚合器的私有指导，不是给用户的答案"。

## 六、聚合器合成（`aggregate_moa_context`）

one-shot 路径的聚合提示词：

```
You are the aggregator in a Mixture of Agents process. Synthesize the
reference responses into concise, actionable guidance for the main Hermes agent.
Focus on next steps, tool-use strategy, risks, and any disagreements.
Do not answer the user directly unless that is all that is needed; produce
context the main agent should use in its normal loop.

Original user prompt:
<user_prompt>

Reference responses:
Reference 1 — deepseek:deepseek-v4-flash:
<text>
Reference 2 — ...:
<text>
```

- 失败参考过滤（`[failed: …]` / `[skipped: …]` 哨兵）；`degraded_reference_policy: loud`
  时附 `[Reference models unavailable: <labels>]`。
- **全部参考失败 → 跳过聚合调用**（避免空合成空耗 6 分钟超时），直接返回降级说明，
  主循环以单模型模式继续。
- **聚合器调用失败 → 用 joined 原始参考文本兜底**（synthesis = joined）。
- 聚合器 `max_tokens` 永不设置；温度默认 None（让提供商默认）。
- `privacy_filter: full` 时，成功参考文本在进聚合器前先脱敏。

## 七、acting-aggregator 的 guidance 附加/剥离（缓存关键，`_attach_reference_guidance`）

- 每轮变化的 reference 块**附加在消息末尾**，而不是合并进顶部 user 任务消息 →
  保持 `[system][task][tool-history]` 前缀稳定 → 服务端 KV 缓存可复用，每轮只
  re-prefill 新块。曾踩坑：合并进任务消息导致每 tool 迭代全量重 prefill。
- 兼容三种形状：末尾 string user 轮（追加文本）、list-of-parts（追加新 text part，
  且放在 cache_control 标记 part 之后保持缓存前缀字节稳定）、单独 user 消息
  （严格提供商拒绝两个连续 user 轮，故不采用）。
- `peel_reference_guidance`：failover 重装饰时精确剥离（三种形状的逆操作），
  避免缓存断点落在变化块上（bug #72626 修复类）。

## 八、fanout 节奏（成本控制，`create()` 内）

| 节奏 | 语义 | 实现 |
|---|---|---|
| `user_turn`（默认，最便宜 #67199） | 每用户轮只扇出一次，后续 tool 迭代复用 | 取**到最后一个真实 user 消息为止**的前缀做 SHA-256 缓存 key（排除 `_ADVISORY_INSTRUCTION` 合成标记）；迭代 2+ 命中缓存，聚合器每轮仍有指导但不重复调用 |
| `per_iteration` | 每次 tool 迭代重跑（advisor 看最新状态） | 视图随 tool 结果增长 → 签名变化 → 缓存 MISS |
| `every_n:<N>`（折中 #63393） | 第 1 次跑，之后每 N 次迭代跑一次，中间复用上次 | 每轮作用域的迭代计数器，`(n-1) % N == 0` 为 on-cadence；状态未前进的重复 create() 不消耗槽位 |

迭代计数按用户轮作用域、新轮重置 → 每轮第一次总是 fresh advice。

## 九、计费 / 追踪 / 事件（工程细节）

- **每个参考按自己的模型+提供商计价**（`_RefAccounting`：usage + cost_usd +
  cost_status + cost_source）：不能把 advisor token 折进聚合器费率，否则异构
  advisor 全被错价。`CanonicalUsage` 归一化各自 wire 形状。
- 中断的飞行中参考的延迟计费：done-callback → `late_accounting_sink` → 下次
  `consume_reference_usage()` 拾取，防双计/漏计（thread-safe lock）。
- `moa_trace.py`：`save_traces` 开启时落全轮 trace（参考输入/输出 + 聚合器输入/输出，
  流式路径用 fallback 补聚合器文本）。
- 事件面：`moa.reference`（每参考块）、`moa.progress`（`MOA: 2/3 refs done`）、
  `moa.phase`、`moa.aggregating` → CLI/TUI/桌面端渲染每个参考的答案块 + 进度条。
- 提示缓存：固定参考系统提示无 session 前缀 → 用 legacy system-and-3 fallback 装饰
  cache_control（Claude 路由曾 0/1227 缓存读、1150 万 token 重计费）；OpenAI 族自动缓存。

---

## 十、hermeslike-moa 差距对照（落地清单）

hermeslike-moa 已经忠实移植了：advisory view（§四）、reference 角色提示（§五）、
tool-result 4000 预算、8192 输出预留、合成 user 指令、PII 脱敏（恒等于 full）、
V4F 路由器、V4P 三重门预算闸、go→官方 failover、reference 窗口裁剪。

主要差距与可借鉴点：

1. **聚合器角色定位**（最重要）：Hermes 的聚合产物是"私有指导"，由主 agent 循环执行；
   hermeslike 作为 dsh-llm adapter 只能把聚合输出当最终回答。这是 dsh 适配器形态的
   正确映射，**不要盲目照搬**——但 Hermes 提示词中的"next steps / tool-use strategy /
   risks / disagreements"四焦点 + "除非必要不要直接回答用户"值得吸收进
   `buildAggregatePrompt`（当前中文版缺"分歧处理/风险"明确指令，且无 label 标识）。
2. **fanout 节奏**：hermeslike 单请求固定跑 N 参考（无循环时语义 ≈ user_turn）。
   若未来支持 tool 循环/多轮，需引入 Hermes 的 user_turn / every_n:N 前缀哈希缓存。
3. **guidance 附尾 + peel**：hermeslike 单请求无缓存需求；若聚合器未来走循环，
   必须把参考块附在末尾而非重排消息（KV 缓存复用），并支持 failover 剥离。
4. **异构 reference 计费**：目前 reference 全用 FLASH_ID，统一费率正确；一旦引入
   异构参考模型（如 deepseek-v4-flash + go/pro），必须按各自模型费率计价（Hermes
   `_RefAccounting` 模式），否则成本失真。
5. **失败降级**：hermeslike 全参考失败 → 直接 fallback FLASH 流（已对齐 Hermes 的
   "跳过聚合"）。**聚合器失败兜底缺失**：Hermes 用 joined 参考文本兜底；hermeslike
   目前聚合器异常会向上抛——可加"聚合失败 → 用首个参考输出流式返回"。
6. **per-slot 配置**：Hermes 每个参考槽独立 `enabled / max_tokens / reasoning_effort /
   temperature`；hermeslike 是统一 refTemps 数组。若要"异构参考"（parked 方向），
   按 slot 建模 + 各自计费是必经之路。
7. **递归/循环防护**：参考固定 FLASH，无此问题；未来若允许参考用 mix 需加防护。
8. **事件/UI**：Hermes 有完整事件流驱动 UI 展示每参考块与进度；hermeslike 无 UI，
   暂不需要，但 adapter 层留好 progress 回调位可低成本扩展。
