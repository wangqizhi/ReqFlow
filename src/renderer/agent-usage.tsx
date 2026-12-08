import { useEffect, useId, useRef, useState } from 'react';
import { bridge, type AgentUsageLine, type AgentUsageProvider, type AgentUsageSettings, type AgentUsageSettingsPatch } from './api';
import { agentName } from './assignment';
import { BarChart, RefreshCw } from './icons';

export const usageAgents: readonly string[] = ['codex', 'zcode', 'dsh', 'agy'];

// AI 供应商保存后通知顶栏刷新余额条目。
export const AI_SETTINGS_EVENT = 'reqflow-ai-settings-changed';

export function useAgentUsageSettings() {
  const [settings, setSettings] = useState<AgentUsageSettings>();
  const [providers, setProviders] = useState<AgentUsageProvider[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const saveInProgress = useRef(false);
  useEffect(() => {
    let current = true;
    bridge.getAgentUsageSettings?.()
      .then(result => {
        if (!current) return;
        if (result.ok) setSettings(result.settings);
        else setError(result.error || '读取用量设置失败');
      })
      .catch(() => { if (current) setError('读取用量设置失败'); });
    const loadProviders = () => bridge.getAgentUsageProviders?.()
      .then(result => { if (current && result.ok) setProviders(result.providers || []); })
      .catch(() => {});
    loadProviders();
    window.addEventListener(AI_SETTINGS_EVENT, loadProviders);
    return () => {
      current = false;
      window.removeEventListener(AI_SETTINGS_EVENT, loadProviders);
    };
  }, []);
  async function save(patch: AgentUsageSettingsPatch) {
    if (!bridge.saveAgentUsageSettings || saveInProgress.current) return;
    saveInProgress.current = true;
    setSaving(true);
    setError('');
    try {
      const result = await bridge.saveAgentUsageSettings(patch);
      if (result.ok) setSettings(result.settings);
      else setError(result.error || '保存用量设置失败，请重试');
    } catch {
      setError('保存用量设置失败，请重试');
    } finally {
      saveInProgress.current = false;
      setSaving(false);
    }
  }
  return { settings, providers, saving, error, save };
}

type UsageAnswer = { ok: true; lines: AgentUsageLine[] } | { ok: false; error: string };
type UsageTarget = { key: string; title: string; query: () => Promise<UsageAnswer> };
type UsageState = { lines?: AgentUsageLine[]; at?: number; error?: string; loading: boolean };
type UsageCache = Record<string, { at: number; lines: AgentUsageLine[] }>;

// 最近一次查询结果留在本机：打开浮层先显示缓存，同时后台重新查询。
const CACHE_KEY = 'reqflow-agent-usage-cache';
let usageCache: UsageCache = {};
try {
  const stored = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') as UsageCache;
  usageCache = Object.fromEntries(Object.entries(stored).filter(([, entry]) => Array.isArray(entry?.lines) && Number.isFinite(entry?.at)));
} catch { usageCache = {}; }
function rememberUsage(key: string, lines: AgentUsageLine[]) {
  usageCache[key] = { at: Date.now(), lines };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(usageCache)); } catch { /* ignore */ }
}

const pad = (value: number) => String(value).padStart(2, '0');
// 设置尚未加载时保持稳定的空列表，避免浮层打开时反复触发查询。
const NO_AGENTS: string[] = [];
const clock = (date: Date) => pad(date.getHours()) + ':' + pad(date.getMinutes());
// 当天的缓存只显示时间，更早的带上日期。
function formatUpdatedAt(at: number) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? clock(date) : date.getMonth() + 1 + '/' + date.getDate() + ' ' + clock(date);
}
function formatReset(at: number) {
  const date = new Date(at * 1000);
  return date.getMonth() + 1 + '/' + date.getDate() + ' ' + clock(date);
}

const quotaWindowOrder = ['5 小时', '每天', '每周', '每月'];
function orderUsageLines(lines: AgentUsageLine[]) {
  const groups = new Map<string, AgentUsageLine[]>();
  for (const line of lines) {
    const group = line.group || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(line);
  }
  const rank = (line: AgentUsageLine) => {
    const index = quotaWindowOrder.indexOf(line.label);
    return index === -1 ? quotaWindowOrder.length : index;
  };
  return Array.from(groups.values()).flatMap(group => group.sort((a, b) => rank(a) - rank(b)));
}

export function AgentUsageButton({ settings, providers }: { settings?: AgentUsageSettings; providers: AgentUsageProvider[] }) {
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<Record<string, UsageState>>({});
  const [refresh, setRefresh] = useState(0);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const enabled = settings?.enabled ?? NO_AGENTS;
  const global = settings?.zcodeRegion === 'global';
  const getUsage = bridge.getAgentUsage, getProviderUsage = bridge.getProviderUsage;
  const targets: UsageTarget[] = [
    ...(getUsage ? usageAgents.filter(id => enabled.includes(id)).map(id => ({
      key: id === 'zcode' && global ? 'zcode:global' : id,
      title: agentName(id) + (id === 'zcode' ? (global ? ' · 国际版' : ' · 国内版') : ''),
      query: () => getUsage(id),
    })) : []),
    ...(getProviderUsage ? providers.map(provider => ({
      key: 'provider:' + provider.id,
      title: provider.name || '未命名配置',
      query: () => getProviderUsage(provider.id),
    })) : []),
  ];
  const loading = targets.some(target => !results[target.key] || results[target.key].loading);

  useEffect(() => {
    if (!open) return;
    let current = true;
    // 打开或刷新时所有查询一起发出：已有缓存先显示，结果返回后逐项替换；刷新失败保留缓存。
    setResults(Object.fromEntries(targets.map(({ key }) => [key, { ...usageCache[key], loading: true }])));
    const settle = (target: UsageTarget, answer: UsageAnswer) => {
      if (!current) return;
      if (answer.ok && Array.isArray(answer.lines)) {
        rememberUsage(target.key, answer.lines);
        setResults(previous => ({ ...previous, [target.key]: { lines: answer.lines, at: usageCache[target.key].at, loading: false } }));
      } else {
        const message = (answer.ok ? '用量响应格式无效' : answer.error) || '查询用量失败';
        setResults(previous => ({ ...previous, [target.key]: { ...previous[target.key], error: message, loading: false } }));
      }
    };
    for (const target of targets) {
      void target.query().then(answer => settle(target, answer), (error: unknown) => settle(target, { ok: false, error: error instanceof Error ? error.message : '查询用量失败' }));
    }
    return () => { current = false; };
  }, [open, enabled, global, providers, refresh]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        if (anchor.current?.contains(document.activeElement)) button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  if (!targets.length) return null;
  return (
    <div className="agent-usage" ref={anchor}>
      <button ref={button} type="button" className={'icon-btn agent-usage-toggle' + (open ? ' on' : '')}
        aria-label="用量与余额" title="用量与余额" aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(value => !value)}>
        <BarChart size={16} />
      </button>
      {open && <section className="agent-usage-panel" id={panelId} aria-label="用量与余额">
        <header>
          <h2>用量与余额</h2>
          <button type="button" className="icon-btn agent-usage-refresh" aria-label="刷新用量" title="刷新用量" disabled={loading}
            onClick={() => setRefresh(value => value + 1)}>
            <RefreshCw size={14} className={loading ? 'terminal-loading-spinner' : undefined} />
          </button>
        </header>
        <div className="agent-usage-list" aria-live="polite">
          {targets.map(target => {
            const result = results[target.key];
            const lines = result?.lines || [];
            const error = result?.error;
            return <section key={target.key}>
              <h3>{target.title}{result?.at && <time dateTime={new Date(result.at).toISOString()}
                title={'更新于 ' + new Date(result.at).toLocaleString('zh-CN', { hour12: false })}>{formatUpdatedAt(result.at)}</time>}</h3>
              {!lines.length
                ? <p className={error && !result?.loading ? 'agent-usage-error' : undefined}>{result?.loading || !result ? '正在查询…' : error}</p>
                : <>
                  {orderUsageLines(lines).map((line, index) => {
                    const name = (line.group ? line.group + ' · ' : '') + line.label;
                    const percent = line.remainingPercent == null ? '' : '剩余 ' + Number(line.remainingPercent.toFixed(1)) + '%';
                    // 额度压成一行：名称、进度、剩余与重置时间；只有带用量明细时才另起一行。
                    return <div className="agent-usage-line" key={index}>
                      <div className="agent-usage-row">
                        <span title={[name, line.detail].filter(Boolean).join(' · ')}>{name}</span>
                        {line.remainingPercent != null && <progress max={100} value={line.remainingPercent} aria-label={`${line.group || ''} ${line.label}剩余额度`.trim()} />}
                        <strong>{percent || line.detail}</strong>
                        {!!line.resetsAt && <span className="agent-usage-reset">重置 {formatReset(line.resetsAt)}</span>}
                      </div>
                      {percent && line.detail && <div className="agent-usage-detail">{line.detail}</div>}
                    </div>;
                  })}
                  {error && <p className="agent-usage-error">刷新失败：{error}</p>}
                </>}
            </section>;
          })}
        </div>
      </section>}
    </div>
  );
}
