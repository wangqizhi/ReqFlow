import { useEffect, useId, useRef, useState } from 'react';
import { bridge, type AgentUsageLine, type AgentUsageSettings, type AgentUsageSettingsPatch } from './api';
import { agentName } from './assignment';
import { BarChart, RefreshCw } from './icons';

export const usageAgents: readonly string[] = ['codex', 'zcode', 'dsh', 'agy'];

export function useAgentUsageSettings() {
  const [settings, setSettings] = useState<AgentUsageSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const saveInProgress = useRef(false);
  useEffect(() => {
    let current = true;
    bridge.getAgentUsageSettings?.()
      .then(value => { if (current) setSettings(value); })
      .catch(() => { if (current) setError('读取用量设置失败'); });
    return () => { current = false; };
  }, []);
  async function save(patch: AgentUsageSettingsPatch) {
    if (!bridge.saveAgentUsageSettings || saveInProgress.current) return;
    saveInProgress.current = true;
    setSaving(true);
    setError('');
    try {
      setSettings(await bridge.saveAgentUsageSettings(patch));
    } catch {
      setError('保存用量设置失败，请重试');
    } finally {
      saveInProgress.current = false;
      setSaving(false);
    }
  }
  return { settings, saving, error, save };
}

type UsageResult = { lines: AgentUsageLine[] } | { error: string };

export function AgentUsageButton({ settings }: { settings?: AgentUsageSettings }) {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [results, setResults] = useState<Record<string, UsageResult>>({});
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const enabled = settings?.enabled;

  useEffect(() => {
    const getUsage = bridge.getAgentUsage;
    if (!open || !getUsage || !enabled?.length) return;
    let current = true;
    setResults({});
    for (const id of enabled) {
      const update = (result: UsageResult) => {
        if (current) setResults(previous => ({ ...previous, [id]: result }));
      };
      void getUsage(id)
        .then(lines => update({ lines }))
        .catch(error => update({ error: error instanceof Error ? error.message : '查询用量失败' }));
    }
    return () => { current = false; };
  }, [open, enabled, settings?.zcodeRegion, refresh]);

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

  if (!enabled?.length || !bridge.getAgentUsage) return null;
  const loading = enabled.some(id => !results[id]);
  return (
    <div className="agent-usage" ref={anchor}>
      <button ref={button} type="button" className={'icon-btn agent-usage-toggle' + (open ? ' on' : '')}
        aria-label="Agent 套餐用量" title="Agent 套餐用量" aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => { if (!open) setResults({}); setOpen(value => !value); }}>
        <BarChart size={16} />
      </button>
      {open && <section className="agent-usage-panel" id={panelId} aria-label="Agent 套餐用量">
        <header>
          <h2>Agent 套餐用量</h2>
          <button type="button" className="icon-btn" aria-label="刷新用量" title="刷新用量" disabled={loading}
            onClick={() => { setResults({}); setRefresh(value => value + 1); }}>
            <RefreshCw size={14} className={loading ? 'terminal-loading-spinner' : undefined} />
          </button>
        </header>
        <div className="agent-usage-list" aria-live="polite">
          {usageAgents.filter(id => enabled.includes(id)).map(id => {
            const result = results[id];
            return <section key={id}>
              <h3>{agentName(id)}{id === 'zcode' && (settings?.zcodeRegion === 'global' ? ' · 国际版' : ' · 国内版')}</h3>
              {!result ? <p>正在查询…</p> : 'error' in result ? <p className="agent-usage-error">{result.error}</p>
                : result.lines.map((line, index) => <div className="agent-usage-line" key={index}>
                  <div className="agent-usage-value">
                    <span>{line.group && line.group + ' · '}{line.label}</span>
                    <strong>{line.remainingPercent == null ? line.detail : '剩余 ' + Number(line.remainingPercent.toFixed(1)) + '%'}</strong>
                  </div>
                  {line.remainingPercent != null && <progress max={100} value={line.remainingPercent} aria-label={`${line.group || ''} ${line.label}剩余额度`.trim()} />}
                  {((line.remainingPercent != null && line.detail) || line.resetsAt) && <div className="agent-usage-detail">
                    {line.remainingPercent != null && line.detail && <span>{line.detail}</span>}
                    {!!line.resetsAt && <span>重置 {new Date(line.resetsAt * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</span>}
                  </div>}
                </div>)}
            </section>;
          })}
        </div>
      </section>}
    </div>
  );
}
