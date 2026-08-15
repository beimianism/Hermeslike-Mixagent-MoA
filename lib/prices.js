// hermeslike-moa · prices
// USD per million tokens — DeepSeek official off-peak pricing; Go rides the
// subscription quota at the same rates.

export const PRICES = {
  'deepseek-v4-pro':   { input: 0.435, cacheHit: 0.003625, output: 0.87 },
  'deepseek-v4-flash': { input: 0.14,  cacheHit: 0.0028,   output: 0.28 },
};

export const FLASH_ID = 'deepseek-v4-flash';
export const PRO_ID = 'deepseek-v4-pro';
// FLASH reference-model context window (tokens), used by the advisory-view
// trim. DeepSeek V4 Flash's real window (1M, matching the official adapter's
// DEFAULT_CONTEXT_WINDOW). Kept as a constant instead of a self-referential
// resolveModelInfo lookup through our own adapter.
export const FLASH_CONTEXT_WINDOW = 1024 * 1024;
// Virtual "mix" model: selecting it routes the request through the full MoA
// pipeline (router → reference advisors → aggregator). The aggregator model
// itself follows the settings choice or the router decision; only the
// pipeline activation is pinned by this id.
export const MIX_ID = 'deepseek-v4-mix';

export const MODEL_NAMES = {
  [PRO_ID]: 'V4 Pro · 直连（无 MoA）',
  [FLASH_ID]: 'V4 Flash · 直连（无 MoA）',
  [MIX_ID]: 'MoA Mix · 模型混合',
};
