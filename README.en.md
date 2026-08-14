<div align="center">

[中文](README.md) · **English**

# hermeslike-MoA

**Hermes-style Mixture-of-Agents (MoA) request aggregator — runs every routed LLM call through a router → parallel reference advisors → aggregator streaming pipeline, with dual-provider failover and a V4P triple-gate cost guard.**

</div>

---

`hermeslike-moa` is a DSH plugin (`dsh.bundle`). It registers a dsh-llm `LlmAdapter` (provider route `deepseek`, plus `go` when an OpenCode Go key is configured); every model request routed to those providers runs the MoA pipeline:

```
user request
  → V4F router (one call, JSON verdict: does the task warrant V4P?)
  → reference advisors ×N in parallel (V4F; Hermes-style advisor system prompt;
     tool calls/results folded into plain text; tool results head+tail preview;
     reference outputs redacted; synthetic user judgement instruction appended)
  → aggregator (model: explicit user choice first → router → V4P triple gate)
  → streaming passthrough (standard dsh-llm StreamChunk)
```

## Highlights

- **Hermes-faithful advisory view** (`lib/reference.js`, modeled on Hermes `moa_loop.py`): drops the acting agent's system prompt, renders `tool_calls` as `[called tool: name(args)]`, folds each tool result (head+tail preview, 4000-char budget) into the preceding assistant turn, emits **zero tool-role messages** (strict-provider safe), appends a synthetic user judgement instruction so the view ends on user.
- **Redaction**: centralized secret shapes (sk-/Bearer/JWT/private keys/DB URLs) + safe email/phone regexes (delimited, never mangling SHAs/IDs/dates).
- **Context trim**: rough token estimate, drop oldest frames, keep user-first invariant, keep trailing synthetic instruction.
- **Dual channel**: official (DeepSeek pay-as-you-go) + go (OpenCode Go subscription); **go-preferred whole pipeline, auto-switch to official after 3 consecutive failures**.
- **V4P triple gate**: budget multiple (look-ahead pool = F spend×ratio − P spend) + per-window cap + min interval.
- **New-contract accounting**: dsh-llm disjoint `TokenUsage` (`inputTokens` = uncached input; cache read/write separate), rolling-window cost.

## Install

```bash
# bundle: enters the profile layer stack (restart web)
dsh plugin --profile web add github:beimianism/hermeslike-moa

# or local path
dsh plugin --profile web add /path/to/hermeslike-moa
```

> Public `@deepseek-ai/*` and `cordis` deps are intentionally undeclared (injected by the profile pnpm closure).

## Configuration

Provide via the plugin row `config:` in the profile `cordis.patch.yml` or env vars:

| Key | Default | Meaning |
|---|---|---|
| `apiKey` / `DEEPSEEK_API_KEY` | — | DeepSeek official key (one required) |
| `goApiKey` / `OPENCODE_API_KEY` | — | OpenCode Go key (optional; enables dual channel) |
| `endpoint` | `https://api.deepseek.com/chat/completions` | official endpoint |
| `goEndpoint` | `https://opencode.ai/api/v1/chat/completions` | Go endpoint |
| `ratio` | `0.5` | V4P look-ahead pool ratio (F×ratio−P) |
| `windowMs` | `3600000` | ledger rolling window |
| `refCount` | `3` | reference advisor count |
| `refTemps` | `[0.5,0.8,1.1]` | per-reference temperature |
| `fallbackToFlash` | `true` | degrade V4F when gate blocks V4P |
| `minBudgetMultiple` | `3` | gate: budget multiple |
| `maxProPerWindow` | `3` | gate: V4P per-window cap |
| `minProIntervalMs` | `900000` | gate: min interval |

Example:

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

## Layout

```
hermeslike-moa/
├── package.json
├── cordis.patch.yml
├── index.js               # apply(): config parse + registerAdapter
├── lib/
│   ├── adapter.js         # MoaAdapter extends LlmAdapter (dual + failover)
│   ├── pipeline.js        # MoaPipeline: route → refs×N → aggregate → stream
│   ├── router.js          # V4F router + keyword fallback
│   ├── reference.js       # Hermes advisory view: render/truncate/redact/trim
│   ├── wire.js            # HTTP one-shot/stream + TokenUsage normalization
│   ├── ledger.js          # spend ledger + V4P triple gate
│   ├── prices.js          # price table
│   └── prompts.js         # three system prompts
└── README / README.en
```

## License

[MIT](./LICENSE)
