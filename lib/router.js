// hermeslike-moa · router
// V4F router: one lightweight call decides whether the task warrants the
// premium model for aggregation; keyword fallback when the call fails.

import { ROUTER_SYSTEM_PROMPT } from './prompts.js';
import { callOnce } from './wire.js';
import { FLASH_ID } from './prices.js';

export function parseRouterOutput(text) {
  try {
    const match = String(text).match(/\{[\s\S]*\}/);
    if (match) {
      const j = JSON.parse(match[0]);
      return {
        needsPro: Boolean(j.needs_pro),
        taskType: String(j.task_type || 'other'),
        reason: String(j.reason || ''),
      };
    }
  } catch { /* fall through */ }
  return null;
}

const TASK_ROUTES = [
  { name: 'deep-swe',    pro: true,  keywords: ['重构', '修复 bug', '多文件', '单元测试', '集成测试', '代码审查', 'pull request', '提交', 'git', '调试', '内存泄漏', '并发', '性能优化', 'refactor', 'bug', 'test suite', 'code review', 'debug', 'concurrency', 'leak'] },
  { name: 'data-science', pro: true,  keywords: ['数据分析', 'pandas', 'numpy', '统计', '回归', '可视化', 'matplotlib', '机器学习', '训练', '特征工程', 'data analysis', 'statistics', 'machine learning', 'regression', 'feature engineering'] },
  { name: 'repo-gen',    pro: true,  keywords: ['生成项目', '脚手架', '新仓库', '从零搭建', '完整项目', 'scaffold', 'new project', 'from scratch', 'full project', 'generate repo'] },
  { name: 'automation',  pro: false, keywords: ['自动化', '批量', '脚本', 'cron', '定时', '循环处理', 'automation', 'batch', 'script', 'pipeline', 'schedule'] },
  { name: 'cyber',       pro: false, keywords: ['网络安全', '渗透', '漏洞', '攻防', '安全审计', 'cyber', 'penetration', 'vulnerability', 'security audit'] },
  { name: 'terminal',    pro: false, keywords: ['终端', '命令行', 'shell', '命令执行', 'terminal', 'command line', 'run command', 'ls', 'cd', 'grep'] },
];

export function detectTaskType(messages) {
  const pool = [];
  for (let i = Math.max(0, (messages?.length ?? 0) - 2); i < (messages?.length ?? 0); i++) {
    const m = messages[i];
    const c = m?.content;
    if (typeof c === 'string') pool.push(c);
    else if (Array.isArray(c)) for (const b of c) if (b?.type === 'text') pool.push(b.text);
  }
  const text = pool.join('\n').toLowerCase();
  for (const route of TASK_ROUTES) {
    if (route.keywords.some((k) => text.includes(k.toLowerCase()))) return route;
  }
  return null;
}

export function lastUserText(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') {
      const c = m.content;
      if (typeof c === 'string' && c.trim()) return c;
      if (Array.isArray(c)) {
        const text = c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
        if (text.trim()) return text;
      }
    }
  }
  return null;
}

// Router: V4F JSON decision with keyword fallback.
export async function routeTask(provider, messages, signal) {
  try {
    const routeMsg = [
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      ...(messages?.slice(-1) ?? []),
    ];
    const r = await callOnce(provider, FLASH_ID, routeMsg, { temperature: 0.2, signal });
    if (r.text) {
      const parsed = parseRouterOutput(r.text);
      if (parsed) return parsed;
    }
  } catch { /* fall through */ }
  const route = detectTaskType(messages);
  return {
    needsPro: route ? route.pro : true,
    taskType: route ? route.name : 'other',
    reason: 'keyword-fallback',
  };
}
