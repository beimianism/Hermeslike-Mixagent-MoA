<div align="center">

**中文** · [English](README.en.md)

# hermeslike-MoA

**Hermes 风格的 Mixture-of-Agents(MoA)请求聚合器——为 DSH 的 LLM 调用注入「路由器 → 多路参考顾问 → 聚合器流式输出」流水线,并带双通道故障切换与 V4P 三重闸门费用防护。**

</div>

---

`hermeslike-moa` 是一个 DSH 插件(`dsh.bundle`)。它注册一个 dsh-llm `LlmAdapter`(provider 路由 `deepseek`,配置了 OpenCode Go key 时追加 `go`),所有路由到这些 provider 的模型请求都会经过 MoA 流水线:

```
用户请求
  → V4F 路由器(单次调用 JSON 判定:任务是否值得 V4P 介入)
  → 参考顾问 ×N 并行(V4F;Hermes 风格顾问角色 system prompt;工具调用/结果折叠为纯文本;
     工具结果 head+tail 裁剪;参考输出脱敏;末尾追加合成 user 判断指令)
  → 聚合器(模型选择:用户显式选择优先 → 路由器辅助 → V4P 三重闸门兜底)
  → 流式透传(标准 dsh-llm StreamChunk)
```

## 核心特性

- **Hermes 忠实参考语义**:`lib/reference.js` 复刻 Hermes `moa_loop.py` 的顾问视图——丢弃主 system prompt、把 `tool_calls` 渲染为 `[called tool: name(args)]`、把工具结果 head+tail 裁剪(4000 字符预算)折叠进前一条 assistant 消息、**不发出任何 tool-role 消息**(兼容严格 provider)、末尾追加合成 user 判断指令保证 user 结尾。
- **脱敏**:集中式密钥形状(sk-/Bearer/JWT/私钥/数据库连接串)+ 安全的 email/电话正则(带边界条件,不误伤 SHA/ID/日期)。
- **上下文裁剪**:估算 token 预算,从最旧帧丢弃,保持 user-first 不变式,保留尾部合成指令。
- **双通道**:official(DeepSeek 官方按量)+ go(OpenCode Go 订阅额度);**Go 优先整套流水线,连续 3 次失败自动切官方整套**。
- **V4P 三重闸门**:预算倍数(前瞻预算池 = F 已花×ratio − P 已花)+ 窗口内次数上限 + 最小间隔。
- **新契约记账**:dsh-llm 分离式 `TokenUsage`(`inputTokens` 为未缓存输入,cache 读写单独计),滚动窗口成本核算。

## 安装

```bash
# bundle:进入 profile layer stack(重启 web 生效)
dsh plugin --profile web add github:beimianism/hermeslike-moa

# 或 本地路径
dsh plugin --profile web add /path/to/hermeslike-moa
```

> 公开 `@deepseek-ai/*` 与 `cordis` 依赖刻意不声明(由 profile 的 pnpm closure 注入)。

## 配置

在 profile 的 `cordis.patch.yml` 插件行 `config:` 或环境变量中提供:

| 配置 | 默认 | 说明 |
|---|---|---|
| `apiKey` / `DEEPSEEK_API_KEY` | — | DeepSeek 官方 key(必配其一) |
| `goApiKey` / `OPENCODE_API_KEY` | — | OpenCode Go key(可选,配了启用双通道) |
| `endpoint` | `https://api.deepseek.com/chat/completions` | 官方端点 |
| `goEndpoint` | `https://opencode.ai/api/v1/chat/completions` | Go 端点 |
| `ratio` | `0.5` | V4P 前瞻预算池比例(F×ratio−P) |
| `windowMs` | `3600000` | 记账滚动窗口 |
| `refCount` | `3` | 参考顾问数量 |
| `refTemps` | `[0.5,0.8,1.1]` | 各参考温度 |
| `fallbackToFlash` | `true` | 闸门拦截 V4P 时降级 V4F |
| `minBudgetMultiple` | `3` | 闸门:预算倍数 |
| `maxProPerWindow` | `3` | 闸门:窗口内 V4P 次数上限 |
| `minProIntervalMs` | `900000` | 闸门:最小间隔 |

示例:

```yaml
- insert:
    - id: hermeslike-moa
      name: 'hermeslike-moa'
      config:
        apiKey: !!js process.env.DEEPSEEK_API_KEY
        goApiKey: !!js process.env.OPENCODE_API_KEY
        ratio: 0.5
        refCount: 3
```

## 布局

```
hermeslike-moa/
├── package.json
├── cordis.patch.yml
├── index.js               # apply():配置解析 + registerAdapter
├── lib/
│   ├── adapter.js         # MoaAdapter extends LlmAdapter(双通道 + 故障切换)
│   ├── pipeline.js        # MoaPipeline:路由 → 参考×N → 聚合 → 流式
│   ├── router.js          # V4F 路由器 + 关键词兜底
│   ├── reference.js       # Hermes 顾问视图:渲染/裁剪/脱敏/裁剪/合成指令
│   ├── wire.js            # HTTP 单发/流式 + TokenUsage 归一化
│   ├── ledger.js          # 花费账本 + V4P 三重闸门
│   ├── prices.js          # 单价表
│   └── prompts.js         # 三个 system prompt
└── README / README.en
```

## 许可证

[MIT](./LICENSE)
