import { useEffect, useId, useRef, useState } from 'react';
import type { AICLIModel, AIReasoningEffort } from '../core/ai';
import { bridge, type AgentLaunchOptions, type AgentLaunchPatch } from './api';

// REQ-405：可在指派终端指定模型与思考等级的 Agent，其余 Agent 始终遵从 CLI 配置。
export const launchAgents: readonly string[] = ['codex', 'agy'];

const effortOrder: AIReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const effortLabels: Record<string, string> = { none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' };

type AgentModelCatalog = { models: AICLIModel[]; note: string };
const NO_MODELS: AgentModelCatalog = { models: [], note: '未读取到可用模型，可手工填写或留空遵从 CLI 配置。' };

// 可用模型缓存 5 分钟并复用进行中的读取，进入 Local Agent 页签时刷新过期结果。
const MODEL_TTL = 5 * 60 * 1000;
const modelCaches: Partial<Record<string, { at: number; entry: AgentModelCatalog }>> = {};
const modelRequests: Partial<Record<string, Promise<AgentModelCatalog>>> = {};
function loadModels(agent: string, force = false): Promise<AgentModelCatalog> {
  const cached = modelCaches[agent];
  if (!force && cached && Date.now() - cached.at < MODEL_TTL) return Promise.resolve(cached.entry);
  if (modelRequests[agent]) return modelRequests[agent];
  if (!bridge.getAgentModels) return Promise.resolve(NO_MODELS);
  modelRequests[agent] = bridge.getAgentModels(agent).then(r => {
    // 读取失败不算错误：卡片已显示安装状态，这里只是退回手工填写。
    const entry: AgentModelCatalog = r?.ok ? { models: r.models || [], note: r.note } : NO_MODELS;
    modelCaches[agent] = { at: Date.now(), entry };
    return entry;
  }).catch(() => NO_MODELS).finally(() => { modelRequests[agent] = undefined; });
  return modelRequests[agent];
}

// 启动选项随改随存；留空的项不传参，由 CLI 自身配置决定。
export function useAgentLaunch(active: boolean) {
  const [options, setOptions] = useState<AgentLaunchOptions>({});
  const [catalog, setCatalog] = useState<Record<string, AgentModelCatalog>>({});
  const [error, setError] = useState('');
  // 保存按顺序排队，补丁始终基于最新值合并，连续修改不会互相覆盖。
  const latest = useRef<AgentLaunchOptions>({});
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const accept = (value: AgentLaunchOptions) => { latest.current = value; setOptions(value); };
  const load = (force: boolean) => {
    let current = true;
    for (const agent of launchAgents) void loadModels(agent, force).then(entry => { if (current) setCatalog(previous => ({ ...previous, [agent]: entry })); });
    return () => { current = false; };
  };
  useEffect(() => {
    let current = true;
    bridge.getAgentLaunchOptions?.().then(result => {
      if (!current) return;
      if (result.ok) accept(result.options);
      else setError(result.error || '读取模型设置失败');
    }).catch(() => { if (current) setError('读取模型设置失败'); });
    return () => { current = false; };
  }, []);
  useEffect(() => { if (active) return load(false); }, [active]);

  function save(patch: AgentLaunchPatch) {
    if (!bridge.saveAgentLaunchOptions) return;
    accept({ ...latest.current, [patch.agent]: { model: patch.model, effort: patch.effort } });
    queue.current = queue.current.then(async () => {
      try {
        const result = await bridge.saveAgentLaunchOptions!(patch);
        if (!result.ok) throw Error(result.error || '保存模型设置失败');
        accept(result.options);
      } catch (e: any) {
        setError(e.message);
        // 保存失败时回到已落盘的值，界面不显示未生效的选择。
        bridge.getAgentLaunchOptions?.().then(result => { if (result.ok) accept(result.options); });
      }
    });
  }
  return { options, catalog, save, error, refreshModels: () => load(true) };
}

export function AgentLaunchFields({ agent, name, launch }: { agent: string; name: string; launch: ReturnType<typeof useAgentLaunch> }) {
  const { options, catalog, save } = launch;
  const current = options[agent] || {};
  const entry = catalog[agent];
  const list = entry?.models || [];
  const selected = list.find(model => model.id === current.model);
  // 列表中的模型只提供它支持的等级（不支持时不提供）；留空或手工填写的模型列出全部等级，由 CLI 启动时校验。
  const levelsFor = (model: string) => {
    const picked = list.find(item => item.id === model);
    return picked ? picked.reasoningEfforts || [] : effortOrder.filter(level => list.some(item => item.reasoningEfforts?.includes(level)));
  };
  const levels = levelsFor(current.model || '');
  const [draft, setDraft] = useState(current.model || '');
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const listId = useId(), modelLabelId = useId();
  useEffect(() => { setDraft(current.model || ''); }, [current.model]);
  // 换模型后保留仍受支持的思考等级，否则回到「遵从 CLI 配置」。
  function choose(model: string) {
    const supported = levelsFor(model);
    save({ agent, model, effort: current.effort && supported.includes(current.effort as AIReasoningEffort) ? current.effort : '' });
    setOpen(false);
  }
  return <div className="agent-launch">
    <div className="agent-launch-row">
      <span className="agent-launch-label" id={modelLabelId}>模型</span>
      <div className="cli-model-picker agent-launch-picker" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
        <input aria-labelledby={modelLabelId} value={draft} placeholder="留空遵从 CLI 配置" onChange={e => setDraft(e.target.value)}
          onBlur={() => { if (draft.trim() !== (current.model || '')) choose(draft.trim()); }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
        <button type="button" className="btn sm" disabled={!list.length} aria-expanded={open} aria-controls={open ? listId : undefined}
          onClick={() => { setSearch(''); setOpen(!open); }}>选择可用模型（{list.length}）</button>
        {open && <div className="cli-model-list" id={listId} role="group" aria-label={name + ' 可用模型'} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } }}>
          <label className="field"><input autoFocus aria-label={'筛选 ' + name + ' 模型'} placeholder="输入模型名称筛选" value={search} onChange={e => setSearch(e.target.value)} /></label>
          <button type="button" className="tag-btn" aria-pressed={!current.model} onClick={() => choose('')}>遵从 CLI 配置</button>
          {list.filter(model => !search || (model.id + ' ' + model.name).toLowerCase().includes(search.toLowerCase())).map(model =>
            <button type="button" className="tag-btn" key={model.id} aria-pressed={current.model === model.id} title={model.id} onClick={() => choose(model.id)}>{model.name}</button>)}
        </div>}
      </div>
    </div>
    {selected && !levels.length
      ? <p className="settings-hint">{selected.name} 不支持单独设置思考等级，按 CLI 配置启动。</p>
      : !!levels.length && <div className="agent-launch-row">
        <span className="agent-launch-label">思考等级</span>
        <div className="segmented" role="group" aria-label={name + ' 思考等级'}>
          <button type="button" className={!current.effort ? 'on' : undefined} aria-pressed={!current.effort} onClick={() => save({ agent, model: current.model || '', effort: '' })}>遵从 CLI 配置</button>
          {levels.map(level => <button type="button" key={level} className={current.effort === level ? 'on' : undefined} aria-pressed={current.effort === level}
            onClick={() => save({ agent, model: current.model || '', effort: level })}>{effortLabels[level] || level}</button>)}
        </div>
      </div>}
    <p className="settings-hint">{entry ? entry.note : '正在读取可用模型…'}</p>
  </div>;
}
