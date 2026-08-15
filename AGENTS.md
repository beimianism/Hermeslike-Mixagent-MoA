# hermeslike-moa

DSH (`dsh.bundle`) plugin: Hermes-style Mixture-of-Agents request aggregator.
Registers a dsh-llm `LlmAdapter` (providers `deepseek-moa` + optional `go-moa`)
that routes every model call through: V4F router → N parallel reference advisors
(Hermes-faithful advisory view, redacted) → aggregator stream (V4P triple-gate
cost guard), with go→official failover. A settings section (web settings form)
configures the model mix, mirroring Hermes' model-mix config.

## Layout

- `package.json` — manifest: `name: hermeslike-moa`, `dsh.bundle.patch → cordis.patch.yml`,
  `dsh.client → ./client/index.js` (platform web).
- `cordis.patch.yml` — bundle row `insert` referencing `name: 'hermeslike-moa'`.
- `index.js` — `apply(ctx, config)`: settings wiring (`installSettingsSection`,
  `registerConfigurableProviders`) + `ctx.llm.registerAdapter` (idempotent via
  handle.replace) + `/hermeslike` settings RPC (`getConfig` masked / `setConfig`
  merge-write, native-bundle `connection.rpc.handle` route).
- `client/index.js` — web client half: registers `settings.section`
  (`id: 'hermeslike-moa'`) with the full MoA config form (keys, reference
  count/temperatures, aggregator, V4P gates, privacy). Official Models page
  disables third-party provider editors (`layoutOf` is hardcoded), so this page
  is the plugin's own settings surface.
- `lib/` — `adapter.js`, `pipeline.js`, `router.js`, `reference.js`, `wire.js`,
  `ledger.js`, `prices.js`, `prompts.js`, `settings.js`.

## Build / release notes

- Manifest references are package-root-relative; rows resolve by package name (Node), not path.
- Ships source directly (ESM, no build step). `pnpm check` runs `node --check` on all files.
- Public `@deepseek-ai/*` and `cordis` deps are intentionally undeclared (profile pnpm closure injects them).

## Testing

- `pnpm check` — syntax-validate every module.
- `node scripts/smoke.mjs` — regression smoke suite against a local mock
  DeepSeek-compatible HTTP server (no real keys): verifies the dsh-llm
  StreamChunk contract (block-end carries full text, reasoning/tool-call
  blocks, error taxonomy, EMPTY_RESPONSE), the MoA pipeline end-to-end
  (router → references → aggregator, aggregator-failure fallback), and the
  advisory-view semantics. Requires a dev-only junction so
  `@deepseek-ai/dsh-llm` resolves from this repo:
  `node_modules/@deepseek-ai/dsh-llm → <profile pnpm closure>/@deepseek-ai/dsh-llm`.
- Module smoke tests: import `lib/reference.js` / `lib/ledger.js` standalone
  (they have no dsh-llm import; `wire.js`/`adapter.js`/`pipeline.js` import
  `@deepseek-ai/dsh-llm`, available inside the profile pnpm closure).
- Unit checks: `buildReferenceMessages` ends on user and contains zero
  tool-role messages; `redactReferenceText` masks sk-/Bearer/JWT/email/phone
  without touching SHAs/dates; `trimMessagesForReference` keeps system + user-first.

## Install (dev-locally)

```bash
dsh plugin --profile web add /path/to/hermeslike-moa   # ← 换成你的实际路径
```
