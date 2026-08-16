// hermeslike-moa · entry
// Hermes-style Mixture-of-Agents request aggregator for DSH, with a settings
// section fused into the web system settings (like Hermes' model-mix config).
//
// Wiring (mirrors @deepseek-ai/dsh-llm-deepseek):
//   - `installSettingsSection(ctx, NS, Config, entry, hooks)` — registers the
//     `hermeslike-moa` settings namespace; the web settings UI renders the
//     schema form automatically; the cordis.yml entry is the composition base.
//   - `ctx.llm.registerConfigurableProviders([...])` — surfaces the provider
//     routes in the model settings page.
//   - API keys are credential-refs resolved per call via `ctx.credentials`;
//     settings never carry literal secrets.
//   - `apply` reads the current settings scope per request (live edits apply
//     without restart when the settings service is mounted).

import { credentialRef } from '@deepseek-ai/dsh-credentials';
import {
  installSettingsSection,
} from '@deepseek-ai/dsh-settings';

import { MoaAdapter } from './lib/adapter.js';
import { FLASH_CONTEXT_WINDOW, FLASH_ID } from './lib/prices.js';
import {
  Config,
  NS,
  resolveConfig,
  aggregatorModelId,
} from './lib/settings.js';

export const name = 'hermeslike-moa';
export const inject = ['llm'];

export function apply(ctx, config) {
  // `config` here is the composition entry (cordis.yml row config) — the
  // settings `base` layer. The effective value comes from the settings scope
  // when the settings service is mounted.
  const entry = resolveConfig(config || {});

  // Per-request connection facts (endpoint + credential refs + MoA knobs).
  // Re-read on every stream call so settings edits apply live.
  let current = () => entry;

  const resolveCredentials = async () => {
    const credentials = ctx.get('credentials');
    const resolveKey = async (literal, envRef) => {
      // 1) Literal key typed into the settings form (role('secret')) wins.
      if (typeof literal === 'string' && literal.trim()) return literal.trim();
      // 2) Credentials seam resolution of the env ref.
      if (credentials) {
        try {
          const resolved = await credentials.resolve(credentialRef(envRef));
          // dsh-credentials resolve() returns { value, source } — unwrap the
          // string. Returning the object turns the Bearer header into
          // "[object Object]" and every request fails with a 401
          // ("Authentication Fails, Your api key: ****ect] is invalid").
          if (resolved && typeof resolved.value === 'string' && resolved.value) return resolved.value;
        } catch { /* fall through to env */ }
      }
      // 3) Process environment.
      return process.env[envRef] ?? '';
    };
    const s = current();
    return {
      s,
      apiKey: await resolveKey(s.apiKey, s.apiKeyEnv),
      goApiKey: await resolveKey(s.goApiKey, s.goApiKeyEnv),
    };
  };
  // 合法性硬校验：拦截截断/粘贴坏的 key，避免把坏 key 发给上游（opencode
  // 会回显它看到的 key 尾部，造成"截断/编码"误判）。DeepSeek/OpenCode key
  // 形如 sk-<可打印 ASCII 长串>，且通常 ≥ 32 字符。
  const okKey = (k) =>
    typeof k === 'string' && k.length >= 32 &&
    /^[A-Za-z0-9_\-]+$/.test(k) && /^sk-/.test(k);

  // 实时计算 key 健康状态（供 getConfig RPC 与 getConnection 共用）。
  const computeKeyHealthFrom = (creds) => {
    const goKeyOk = !!creds.goApiKey && okKey(creds.goApiKey);
    const officialKeyOk = !!creds.apiKey && okKey(creds.apiKey);
    const notes = {};
    if (!creds.goApiKey) notes.go = 'go key 为空（未配置，或 seam/环境变量无法解析）';
    else if (!goKeyOk) notes.go = 'go key 格式异常（可能被截断/粘贴坏）：应以 sk- 开头、仅字母数字与 _-、长度≥32';
    if (!creds.apiKey) notes.official = '官方 key 为空（未配置，或 seam/环境变量无法解析）';
    else if (!officialKeyOk) notes.official = '官方 key 格式异常（可能被截断/粘贴坏）';
    return { goOk: goKeyOk, officialOk: officialKeyOk, notes };
  };

  const computeKeyHealth = async () => computeKeyHealthFrom(await resolveCredentials());

  // getConnection 必须直接传函数（MoaAdapter 构造签名 = constructor(getConnection)）
  // 传 {getConnection: fn} 对象会让 this.getConnection 变成对象 → "not a function"
  const getConnection = async () => {
    const creds = await resolveCredentials();
    const { s } = creds;
    const health = await computeKeyHealth();
    const conn = {
      settings: s,
      official: {
        name: 'official',
        endpoint: s.endpoint,
        apiKey: creds.apiKey,
        ...(health.officialOk ? {} : { disabled: true }),
      },
      go: s.preferGo && creds.goApiKey
        ? { name: 'go', endpoint: s.goEndpoint, apiKey: creds.goApiKey, ...(health.goOk ? {} : { disabled: true }) }
        : null,
      aggregatorModel: aggregatorModelId(s.aggregatorModel),
    };
    // Reference-model context window (advisory trim). FLASH's real window is
    // used directly — previously this re-entered our own adapter via
    // llm.resolveModelInfo('deepseek-moa', …), which always returned the
    // adapter's hardcoded 1M anyway (a self-loop that made trim a no-op).
    conn.referenceWindow = FLASH_CONTEXT_WINDOW;
    return conn;
  };

  const adapter = new MoaAdapter(getConnection, { logger: ctx.logger });

  // Surface the provider routes in the model settings page.
  // ⚠️ 用独立 provider 名（deepseek-moa/go-moa）——llm-pi-ai（官方 Models 页）
  //    catalog 已声明 deepseek/opencode-go，同名会 DUPLICATE_DIRECTORY 炸 boot
  ctx.llm.registerConfigurableProviders([
    {
      provider: 'deepseek-moa',
      displayName: 'DeepSeek (MoA)',
      settingsNs: NS,
      settingsPath: [],
    },
    {
      provider: 'go-moa',
      displayName: 'OpenCode Go (MoA)',
      settingsNs: NS,
      settingsPath: [],
    },
  ]);

  // Register the adapter for both routes; re-register routes when settings
  // change the enabled/credential situation (deepseek-moa always, go-moa conditional).
  // The first call registers; later calls swap routes atomically via the
  // registration handle's `replace` (idempotent, never DUPLICATE_ADAPTER).
  let handle = null;
  let lastProviders = null;
  const register = () => {
    const s = current();
    const providers = s.enabled ? ['deepseek-moa'] : [];
    if (s.enabled && s.preferGo) providers.push('go-moa');
    const key = providers.join(',');
    if (key === lastProviders) return;
    lastProviders = key;
    if (!providers.length) {
      if (handle) { handle(); handle = null; }
      return;
    }
    if (handle) {
      handle.replace(providers);
    } else {
      handle = ctx.llm.registerAdapter(providers, adapter);
    }
  };
  register();

  // Wire the settings section (web UI form + live scope).
  installSettingsSection(ctx, NS, Config, entry, {
    setSource: (source) => { current = source; },
    onChange: () => {
      // Re-resolve enabled/provider routes when the section changes.
      register();
    },
    validate: () => {},
  });

  // ── 设置页 RPC（native bundle: connection.rpc.handle 物理路由 /hermeslike）─
  // 官方 Models 页只给 llm-deepseek/llm-pi-ai 渲染编辑卡（layoutOf 硬编码），
  // 第三方 provider 的卡片被禁用（layout:"unknown" → submitDisabled），所以
  // hermeslike-moa 自带 settings.section 表单，经此 RPC 读写命名空间。
  // getConfig 绝不回传 secret 明文（apiKey/goApiKey 只报"是否已配置"）。
  const NON_SECRET_FIELDS = [
    'enabled', 'apiKeyEnv', 'endpoint', 'goApiKeyEnv', 'goEndpoint',
    'refCount', 'refTemps', 'aggregatorModel',
    'referenceReasoningEffort', 'aggregatorReasoningEffort',
    'preferGo', 'fanout', 'showProgress', 'ratio',
    'windowMs', 'fallbackToFlash', 'minBudgetMultiple', 'maxProPerWindow',
    'minProIntervalMs', 'privacyFilter',
  ];

  const wireSettingsRpc = (connection) => {
    if (!connection || !connection.rpc || typeof connection.rpc.handle !== 'function') {
      return null;
    }
    return connection.rpc.handle('/hermeslike', async (endpoint, payload) => {
      const method = typeof endpoint === 'string' ? endpoint : '';
      const a = (payload && typeof payload === 'object') ? payload : {};
      try {
        let value;
        if (method === 'getConfig') {
          const s = current();
          const settings = ctx.get('settings');
          let user = null;
          try {
            if (settings && typeof settings.get === 'function') user = settings.get(NS);
          } catch { /* user layer absent */ }
          const config = {};
          for (const k of NON_SECRET_FIELDS) config[k] = s[k];
          // 独立计算 key 健康状态（每次 getConfig 都实时解析，不依赖是否发过请求）。
          let health = { goOk: false, officialOk: false, notes: {} };
          let diag = null;
          try {
            const creds = await resolveCredentials();
            health = computeKeyHealthFrom(creds);
            diag = {
              apiKeyLen: creds.apiKey ? creds.apiKey.length : 0,
              apiKeySk: creds.apiKey ? creds.apiKey.startsWith('sk-') : false,
              goKeyLen: creds.goApiKey ? creds.goApiKey.length : 0,
              goKeySk: creds.goApiKey ? creds.goApiKey.startsWith('sk-') : false,
              apiKeyErr: null,
              goKeyErr: null,
            };
          } catch (err) {
            // 暴露解析异常（不含明文）——best-effort 吞错会掩盖真实故障。
            diag = { error: String((err && err.message) ? err.message : err) };
          }
          value = {
            config,
            apiKeyConfigured: !!(user && user.apiKey),
            goApiKeyConfigured: !!(user && user.goApiKey),
            keyHealth: health,
            diag,
          };
        } else if (method === 'setConfig') {
          const settings = ctx.get('settings');
          if (!settings || typeof settings.update !== 'function') {
            return { ok: false, error: { code: 'NO_SETTINGS', message: 'settings 服务不可用（未挂载 settings provider）', details: {} } };
          }
          const c = a.config || {};
          const patch = {};
          for (const k of NON_SECRET_FIELDS) {
            if (c[k] !== undefined) patch[k] = c[k];
          }
          if (a.apiKey !== undefined) patch.apiKey = a.apiKey;         // '' 清空；省略不改
          if (a.goApiKey !== undefined) patch.goApiKey = a.goApiKey;
          await settings.update(NS, patch);
          value = { ok: true };
        } else {
          return { ok: false, error: { code: 'bad-request', message: 'unknown endpoint: ' + endpoint, details: {} } };
        }
        return { ok: true, value };
      } catch (e) {
        return { ok: false, error: { code: 'internal', message: String((e && e.message) ? e.message : e), details: {} } };
      }
    }, { authority: 'trusted-host' });
  };
  if (ctx.inject && typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (cctx) => {
      const d = wireSettingsRpc(cctx.connection);
      if (d) ctx.on('dispose', () => { try { if (typeof d === 'function') d(); else d.then?.((dd) => dd?.()); } catch (e) {} });
    });
  }
}
