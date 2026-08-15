// hermeslike-moa · client
// Native web client half: a `settings.section` page rendering the full MoA
// configuration form (provider keys, reference count/temperatures — the
// "weights", aggregator choice, V4P triple-gate, privacy).
//
// The official Models page only renders editors for llm-deepseek / llm-pi-ai
// (layoutOf is hardcoded), so third-party providers get a disabled card
// there. This page is the plugin's own settings surface; it talks to the
// host through the physical /hermeslike channel (connection.rpc).
//
// Bundle shape: window.__ModuleLoader__.load({ id, factory(require) }) with
// exports.apply — the native-bundle client contract (no TS/JSX/imports).

window.__ModuleLoader__.load({
  id: 'hermeslike-moa',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    const { useEffect, useState, useCallback } = React;

    function injectCss(css) {
      try {
        let el = document.getElementById('hermeslike-moa-settings-style');
        if (!el) {
          el = document.createElement('style');
          el.id = 'hermeslike-moa-settings-style';
          el.setAttribute('type', 'text/css');
          (document.head || document.documentElement).appendChild(el);
        }
        if (el.textContent !== css) el.textContent = css;
      } catch (e) { /* display must never break */ }
    }
    injectCss(`
      .hlm-settings { max-width: 720px; display: flex; flex-direction: column; gap: 10px; padding: 4px 2px 12px; }
      .hlm-settings h3 { margin: 6px 0 2px; font-size: 14px; font-weight: 600; }
      .hlm-settings .hlm-hint { color: var(--dsw-alias-label-tertiary, #888); font-size: 12px; margin: 0 0 8px; }
      .hlm-row { display: flex; align-items: center; gap: 10px; min-height: 30px; }
      .hlm-lbl { flex: 1 1 60%; font-size: 13px; color: var(--dsw-alias-label-primary, #ddd); }
      .hlm-tipwrap { position: relative; display: inline-flex; margin-left: 4px; cursor: help; }
      .hlm-tipico { color: var(--dsw-alias-label-tertiary, #888); font-size: 13px; line-height: 1; }
      .hlm-tipbubble {
        display: none; position: absolute; left: 14px; top: -6px; z-index: 50;
        width: 260px; padding: 8px 10px; border-radius: 8px;
        background: var(--dsw-alias-fill-l2, #1c1c1c); color: var(--dsw-alias-label-primary, #eee);
        border: 1px solid var(--dsw-alias-border-l3, #555); font-size: 12px; line-height: 1.5;
        white-space: normal; box-shadow: 0 4px 16px rgba(0,0,0,.35);
      }
      .hlm-tipwrap:hover .hlm-tipbubble { display: block; }
      .hlm-ctl { flex: 0 0 220px; }
      .hlm-ctl input[type="text"], .hlm-ctl input[type="password"], .hlm-ctl input[type="number"], .hlm-ctl select {
        width: 100%; box-sizing: border-box; padding: 4px 8px; border-radius: 6px;
        border: 1px solid var(--dsw-alias-border-l2, #444); background: var(--dsw-alias-fill-l1, #222);
        color: var(--dsw-alias-label-primary, #eee); font: inherit;
      }
      .hlm-actions { display: flex; align-items: center; gap: 12px; margin-top: 6px; }
      .hlm-save { padding: 6px 18px; border-radius: 16px; border: none; cursor: pointer;
        background: var(--dsw-alias-button-primary-fill, #4a90d9); color: var(--dsw-alias-label-primary-foreground, #fff); }
      .hlm-save:disabled { opacity: 0.5; cursor: default; }
      .hlm-msg { font-size: 12px; }
      .hlm-msg.ok { color: var(--dsw-alias-state-success-primary, #4caf50); }
      .hlm-msg.err { color: var(--dsw-alias-state-error-primary, #e05b5b); }
    `);

    // Host RPC compat: host.call(method, args) -> /hermeslike channel route.
    function makeHost(rpcCall) {
      return {
        call: async (method, args) => {
          const r = await rpcCall('/hermeslike', method, args || {});
          if (r && r.ok) return r.value;
          const msg = (r && r.error && r.error.message) ? r.error.message : ('RPC failed: ' + method);
          const err = new Error(msg); err.rpc = r; throw err;
        },
      };
    }

    // ── Form field model ────────────────────────────────────────────────
    // 每项可带 `hint`：标签旁渲染 ⓘ，鼠标悬停弹出说明气泡。
    const FIELDS = [
      { key: 'enabled', label: '启用 MoA 聚合', type: 'toggle',
        hint: '关闭后本插件不再注册适配器，模型选择里不会出现 MoA 提供商。' },
      { key: 'apiKey', label: 'DeepSeek 官方 API key（填写=设置；留空=不改动）', type: 'secret', secretOf: 'apiKeyConfigured', healthKey: 'official',
        hint: '官方 pay-as-you-go 通道的 key。留空则回退下方 "官方 key 环境变量/凭据引用"（如 seam 里的 DEEPSEEK_API_KEY）。' },
      { key: 'apiKeyEnv', label: '官方 key 环境变量/凭据引用', type: 'text',
        hint: '当你没在上方填明文 key 时，从该引用解析官方 key（优先凭据 seam，其次进程环境变量）。' },
      { key: 'endpoint', label: '官方端点', type: 'text',
        hint: 'DeepSeek 官方 chat/completions 地址。一般保持默认。' },
      { key: 'goApiKey', label: 'OpenCode Go API key（填写=设置；留空=不改动）', type: 'secret', secretOf: 'goApiKeyConfigured', healthKey: 'go',
        hint: 'OpenCode Go 订阅通道的 key（走订阅额度，比按量便宜）。留空则回退下方 "Go key 环境变量/凭据引用"。' },
      { key: 'goApiKeyEnv', label: 'Go key 环境变量/凭据引用', type: 'text',
        hint: '未填上方明文 go key 时，从该引用解析。默认 OPENCODE_GO_API_KEY（凭据 seam 里已有你的主模型 key）。' },
      { key: 'goEndpoint', label: 'Go 端点（pi-ai: opencode.ai/zen/go/v1/chat/completions）', type: 'text',
        hint: 'OpenCode Go 的 OpenAI-completions 端点。错误地址会导致 404/认证失败。' },
      { key: 'refCount', label: '参考顾问数量（1-8，并行扇出）', type: 'number', min: 1, max: 8, step: 1,
        hint: '并行跑几个参考模型做独立分析。越多质量越高但越慢越贵（每参考一次完整调用）。' },
      { key: 'refTemps', label: '各参考温度 / 权重（逗号分隔，如 0.5, 0.8, 1.1）', type: 'csv',
        hint: '每个参考顾问的采样温度，按顺序对应。温度越高越发散，越低越稳定。用于制造参考多样性。' },
      { key: 'aggregatorModel', label: '聚合（执行）模型', type: 'select', options: [
        ['auto', 'auto — 由路由器判定'],
        ['deepseek-v4-flash', 'flash — 轻量'],
        ['deepseek-v4-pro', 'pro — 旗舰（受 V4P 闸门约束）'],
      ],
        hint: '哪个模型综合所有参考输出形成最终回答。auto=由 V4F 路由器按任务复杂度判定（pro 受预算闸门约束）。' },
      { key: 'referenceReasoningEffort', label: '参考顾问思考强度（flash）', type: 'select', options: [
        ['auto', 'auto — 跟随会话'],
        ['off', 'off — 关闭思考'],
        ['high', 'high — 标准'],
        ['max', 'max — 最高'],
      ],
        hint: '参考模型（跑在 flash）的思考强度。max 更强分析但更慢更贵（reasoning 输出也计费）；off 最快最省。' },
      { key: 'aggregatorReasoningEffort', label: '聚合（执行）模型思考强度', type: 'select', options: [
        ['auto', 'auto — 跟随会话'],
        ['off', 'off — 关闭思考'],
        ['high', 'high — 标准'],
        ['max', 'max — 最高'],
      ],
        hint: '聚合（执行）模型的思考强度，与参考顾问独立设置。' },
      { key: 'preferGo', label: '优先走 OpenCode Go 订阅（失败自动切官方）', type: 'toggle',
        hint: '开启则优先用 Go 订阅额度（省钱）。Go 连续失败会自动切换到官方按量通道。' },
      { key: 'fanout', label: '参考扇出节奏', type: 'select', options: [
        ['user_turn', 'user_turn — 每用户轮一次（省成本，推荐）'],
        ['per_iteration', 'per_iteration — 每个工具步骤重跑（参考最新状态，贵）'],
      ],
        hint: 'agent 执行多步（写代码→测试→修复）时：user_turn 只在每轮第一次跑参考，后续步骤复用轮首指导（Hermes 默认）；per_iteration 每步重跑参考，参考能看到最新工具结果但成本成倍增加。' },
      { key: 'showProgress', label: '显示 MoA 进度（思考区）', type: 'toggle',
        hint: '在流式输出的"思考"区域显示进度（如 "🔄 MoA: 参考 2/3 完成…"、"聚合中…"），关闭则完全静默。' },
      { key: 'ratio', label: 'V4P 前瞻预算池比例（Flash已花 × ratio − Pro已花）', type: 'number', step: 0.1,
        hint: '控制敢不敢用 pro：允许的 pro 花费 ≈ flash 已花费 × 此比例。越高越敢用 pro，越低越保守。' },
      { key: 'windowMs', label: '记账滚动窗口（毫秒）', type: 'number', step: 60000,
        hint: '预算池的统计窗口。窗口内累计花费参与闸门判断，窗口滚动重置。' },
      { key: 'fallbackToFlash', label: '闸门拦截 V4P 时降级到 Flash（关闭则报错）', type: 'toggle',
        hint: '预算闸门判定"这次不该用 pro"时：开=自动降级 flash（不中断）；关=直接报预算超限错误。' },
      { key: 'minBudgetMultiple', label: '闸门：预算需达预估花费的倍数', type: 'number', step: 0.5,
        hint: '闸门要求剩余预算 ≥ 本次预估 pro 花费的多少倍才放行。越高越谨慎。' },
      { key: 'maxProPerWindow', label: '闸门：窗口内 V4P 介入次数上限', type: 'number', step: 1,
        hint: '一个记账窗口内最多允许触发多少次 pro。防止 pro 被高频使用烧光预算。' },
      { key: 'minProIntervalMs', label: '闸门：两次 V4P 最小间隔（毫秒）', type: 'number', step: 60000,
        hint: '两次 pro 介入之间至少间隔多久，避免连续请求都走高成本模型。' },
      { key: 'privacyFilter', label: '参考输出脱敏', type: 'select', options: [
        ['display', 'display — 聚合输入保持参考原文'],
        ['full', 'full — 进入聚合提示词前先脱敏'],
      ],
        hint: '参考顾问可能在输出里复述任务中的敏感信息（API key、邮箱、手机号、JWT）。display=保持原文（快）；full=进聚合器前先脱敏（更安全，适合简单/低频场景，复杂任务建议 display 以免脱敏影响内容）。' },
    ];

    function SettingsPanel(props) {
      const host = props.host;
      const [config, setConfig] = useState(null);
      const [secrets, setSecrets] = useState({ apiKeyConfigured: false, goApiKeyConfigured: false });
      const [keyHealth, setKeyHealth] = useState(null);
      const [keyDrafts, setKeyDrafts] = useState({ apiKey: '', goApiKey: '' });
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const [msg, setMsg] = useState(null);
      const [saving, setSaving] = useState(false);

      const load = useCallback(() => {
        setLoading(true);
        setError(null);
        host.call('getConfig', {}).then((res) => {
          setConfig(res.config || {});
          setSecrets({ apiKeyConfigured: !!res.apiKeyConfigured, goApiKeyConfigured: !!res.goApiKeyConfigured });
          setKeyHealth(res.keyHealth || null);
          setKeyDrafts({ apiKey: '', goApiKey: '' });
          setLoading(false);
        }, (e) => {
          setError(String((e && e.message) ? e.message : e));
          setLoading(false);
        });
      }, [host]);

      useEffect(() => { load(); }, [load]);

      if (loading) return React.createElement('div', { className: 'hlm-settings' }, '加载配置…');
      if (error) return React.createElement('div', { className: 'hlm-settings' },
        React.createElement('p', { className: 'hlm-msg err' }, '加载失败: ' + error),
        React.createElement('button', { className: 'hlm-save', onClick: load }, '重试'),
      );
      if (!config) return React.createElement('div', { className: 'hlm-settings' }, '无配置');

      const set = (key, value) => setConfig((c) => ({ ...c, [key]: value }));

      const save = () => {
        setSaving(true);
        setMsg(null);
        const body = { config: {} };
        for (const f of FIELDS) {
          if (f.type === 'secret') continue;
          body.config[f.key] = config[f.key];
        }
        if (keyDrafts.apiKey.trim()) body.apiKey = keyDrafts.apiKey.trim();
        if (keyDrafts.goApiKey.trim()) body.goApiKey = keyDrafts.goApiKey.trim();
        host.call('setConfig', body).then(() => {
          setMsg({ ok: true, text: '已保存 ✓（生效时间取决于 settings 刷新；provider 路由即时热更）' });
          setSaving(false);
          load();
        }, (e) => {
          setMsg({ ok: false, text: '保存失败: ' + String((e && e.message) ? e.message : e) });
          setSaving(false);
        });
      };

      // 统一 label 渲染：有 hint 时在标签后加 ⓘ 悬停气泡。
      const renderLabel = (f) => React.createElement('span', { className: 'hlm-lbl' },
        f.label,
        f.hint ? React.createElement('span', { className: 'hlm-tipwrap' },
          React.createElement('span', { className: 'hlm-tipico' }, 'ⓘ'),
          React.createElement('span', { className: 'hlm-tipbubble' }, f.hint),
        ) : null,
      );

      const controls = FIELDS.map((f) => {
        if (f.type === 'toggle') {
          return React.createElement('label', { key: f.key, className: 'hlm-row' },
            renderLabel(f),
            React.createElement('span', { className: 'hlm-ctl' },
              React.createElement('input', { type: 'checkbox', checked: !!config[f.key], onChange: (e) => set(f.key, e.target.checked) })),
          );
        }
        if (f.type === 'select') {
          return React.createElement('label', { key: f.key, className: 'hlm-row' },
            renderLabel(f),
            React.createElement('span', { className: 'hlm-ctl' },
              React.createElement('select', { value: String(config[f.key] ?? ''), onChange: (e) => set(f.key, e.target.value) },
                f.options.map(([v, t]) => React.createElement('option', { key: v, value: v }, t)))),
          );
        }
        if (f.type === 'secret') {
          const configured = !!secrets[f.secretOf];
          // 健康诊断（来自 /hermeslike getConfig 的 keyHealth）：
          //   healthKey === 'go'   → keyHealth.goOk / notes.go
          //   healthKey === 'official' → keyHealth.officialOk / notes.official
          const health = keyHealth && f.healthKey ? {
            ok: f.healthKey === 'go' ? !!keyHealth.goOk : !!keyHealth.officialOk,
            note: f.healthKey === 'go' ? (keyHealth.notes && keyHealth.notes.go) : (keyHealth.notes && keyHealth.notes.official),
          } : null;
          return React.createElement('label', { key: f.key, className: 'hlm-row' },
            renderLabel(f),
            React.createElement('span', { className: 'hlm-ctl' },
              React.createElement('input', {
                type: 'password',
                placeholder: configured ? '（已配置，填写可替换）' : '（未配置）',
                value: keyDrafts[f.key],
                onChange: (e) => setKeyDrafts((d) => ({ ...d, [f.key]: e.target.value })),
              }),
              health ? React.createElement('div', { className: health.ok ? 'hlm-msg ok' : 'hlm-msg err', style: { marginTop: 4 } },
                health.ok ? '✓ 此通道 key 有效，可正常请求' : ('✗ ' + (health.note || '此通道 key 无效/未解析'))) : null,
            ),
          );
        }
        if (f.type === 'csv') {
          const text = Array.isArray(config[f.key]) ? config[f.key].join(', ') : String(config[f.key] ?? '');
          return React.createElement('label', { key: f.key, className: 'hlm-row' },
            renderLabel(f),
            React.createElement('span', { className: 'hlm-ctl' },
              React.createElement('input', {
                type: 'text',
                value: text,
                onChange: (e) => {
                  const parts = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
                  const nums = parts.map(Number).filter((n) => Number.isFinite(n));
                  set(f.key, nums.length ? nums : []);
                },
              })),
          );
        }
        // number / text
        return React.createElement('label', { key: f.key, className: 'hlm-row' },
          renderLabel(f),
          React.createElement('span', { className: 'hlm-ctl' },
            React.createElement('input', {
              type: f.type === 'number' ? 'number' : 'text',
              value: String(config[f.key] ?? ''),
              min: f.min,
              max: f.max,
              step: f.step,
              onChange: (e) => {
                if (f.type === 'number') {
                  const n = e.target.value === '' ? undefined : Number(e.target.value);
                  set(f.key, n);
                } else {
                  set(f.key, e.target.value);
                }
              },
            })),
        );
      });

      return React.createElement('div', { className: 'hlm-settings' },
        React.createElement('h3', null, 'Hermeslike MoA · 模型混合'),
        React.createElement('p', { className: 'hlm-hint' },
          '官方 Models 页不渲染第三方 provider（其编辑卡被禁用），本页是 MoA 的完整配置面：' +
          '参考顾问数量/温度权重、聚合模型、双通道凭据与 V4P 预算闸门。'),
        ...controls,
        React.createElement('div', { className: 'hlm-actions' },
          React.createElement('button', { className: 'hlm-save', disabled: saving, onClick: save }, saving ? '保存中…' : '保存'),
          msg ? React.createElement('span', { className: 'hlm-msg ' + (msg.ok ? 'ok' : 'err') }, msg.text) : null,
        ),
      );
    }

    function apply(ctx) {
      const conn = ctx.get && ctx.get('connection');
      const host = makeHost(async (channel, endpoint, payload) => {
        if (conn && conn.rpc && typeof conn.rpc.call === 'function') return conn.rpc.call(channel, endpoint, payload);
        throw new Error('connection service unavailable');
      });
      const slots = ctx.get && ctx.get('slots');
      if (!slots) return;
      slots.inject('settings.section', () => slots.register(
        { name: 'settings.section', id: 'hermeslike-moa', order: 120, label: 'Hermeslike MoA' },
        (props) => React.createElement(SettingsPanel, { host, close: props.close }),
      ));
    }
    exports.apply = apply;
    return module.exports;
  },
});
