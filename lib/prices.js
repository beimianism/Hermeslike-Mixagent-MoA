// hermeslike-moa · prices
// USD per million tokens — DeepSeek official off-peak pricing; Go rides the
// subscription quota at the same rates.

export const PRICES = {
  'deepseek-v4-pro':   { input: 0.435, cacheHit: 0.003625, output: 0.87 },
  'deepseek-v4-flash': { input: 0.14,  cacheHit: 0.0028,   output: 0.28 },
};

export const FLASH_ID = 'deepseek-v4-flash';
export const PRO_ID = 'deepseek-v4-pro';

export const MODEL_NAMES = {
  [PRO_ID]: 'DeepSeek V4 Pro',
  [FLASH_ID]: 'DeepSeek V4 Flash',
};
