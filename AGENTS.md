# hermeslike-moa

DSH (`dsh.bundle`) plugin: Hermes-style Mixture-of-Agents request aggregator.
Registers a dsh-llm `LlmAdapter` (providers `deepseek` + optional `go`) that
routes every model call through: V4F router → N parallel reference advisors
(Hermes-faithful advisory view, redacted) → aggregator stream (V4P triple-gate
cost guard), with go→official failover.

## Layout

- `package.json` — manifest: `name: hermeslike-moa`, `dsh.bundle.patch → cordis.patch.yml`.
- `cordis.patch.yml` — bundle row `insert` referencing `name: 'hermeslike-moa'`.
- `index.js` — `apply(ctx, config)`: config parse + `ctx.llm.registerAdapter`.
- `lib/` — `adapter.js`, `pipeline.js`, `router.js`, `reference.js`, `wire.js`, `ledger.js`, `prices.js`, `prompts.js`.

## Build / release notes

- Manifest references are package-root-relative; rows resolve by package name (Node), not path.
- Ships source directly (ESM, no build step). `pnpm check` runs `node --check` on all files.
- Public `@deepseek-ai/*` and `cordis` deps are intentionally undeclared (profile pnpm closure injects them).

## Testing

- `pnpm check` — syntax-validate every module.
- Module smoke tests: import `lib/reference.js` / `lib/ledger.js` standalone
  (they have no dsh-llm import; `wire.js`/`adapter.js`/`pipeline.js` import
  `@deepseek-ai/dsh-llm`, available inside the profile pnpm closure).
- Unit checks: `buildReferenceMessages` ends on user and contains zero
  tool-role messages; `redactReferenceText` masks sk-/Bearer/JWT/email/phone
  without touching SHAs/dates; `trimMessagesForReference` keeps system + user-first.

## Install (dev-locally)

```bash
dsh plugin --profile web add /path/to/hermeslike-moa
```
