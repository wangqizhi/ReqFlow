import { useEffect, useState } from 'react';
import type { Project } from '../core/domain';
import { localDate } from '../core/dates';
import type { StatsDiscussionUsage, StatsDiscussionUsageResult, StatsAntigravityUsageResult, StatsLocalUsage, StatsLocalUsageResult, StatsUsageByRun } from './api';

const usageTypes = { all: '全部', create: '新建需求', implement: '需求实现' } as const;
type UsageType = keyof typeof usageTypes;
type UsageRow = { key: string; projectId: string; project: string; requirement: string; client: string; model: string; effort: string; input: number; output: number; cached: number; reasoning: number; source: string; shared: boolean; time: string; estimated?: boolean; type: Exclude<UsageType, 'all'> | 'local' };

const CLIENT_LABELS: Record<string, string> = { codex: 'Codex', zcode: 'ZCode', pi: 'Pi', 'claude-code': 'Claude Code', dsh: 'DeepSeek Harness', opencode: 'OpenCode', antigravity: 'Antigravity', agy: 'Antigravity (agy)', cli: 'CLI', 'ai-workspace': 'AI 需求工作台', 'chat-mode': '聊天模式' };
export const statsClientLabel = (id: string) => CLIENT_LABELS[id] || id || '未知';

export function statsExecutionClient(event: { execution?: { client?: string; runId?: string }; note?: string }): string {
  const { client = '', runId } = event.execution || {};
  if (client === 'pi' && runId && typeof event.note === 'string' && event.note.startsWith(`[ReqFlow Antigravity run ${runId}]\n`)) return 'antigravity';
  if (client === 'pi' && runId && typeof event.note === 'string' && event.note.startsWith(`[ReqFlow OpenCode run ${runId}]\n`)) return 'opencode';
  return client;
}

const tokenLabel = (value: number, estimated = false) => `${estimated ? '约 ' : ''}${value.toLocaleString('zh-CN')} Token`;
export function formatTokens(value: number): string {
  if (value < 10000) return value.toLocaleString('zh-CN');
  const unit = value >= 100000000 ? 100000000 : 10000;
  return `${Number((value / unit).toFixed(2)).toLocaleString('zh-CN')}${unit === 10000 ? '万' : '亿'}`;
}

// Use local calendar days, including days without a collected completion.
// Long histories are bucketed by month to keep the chart legible.
export function usageTrend(rows: UsageRow[], days: number) {
  const end = new Date(); end.setHours(0, 0, 0, 0);
  const times = rows.map(row => Date.parse(row.time)).filter(Number.isFinite);
  const start = days ? new Date(end) : new Date(times.reduce((earliest, time) => Math.min(earliest, time), end.getTime()));
  start.setHours(0, 0, 0, 0);
  if (days) start.setDate(start.getDate() - days + 1);
  const monthly = end.getTime() - start.getTime() > 90 * 86400000;
  const keyOf = (date: Date) => localDate(date).slice(0, monthly ? 7 : 10);
  const sums = new Map<string, number>();
  const estimatedDates = new Set<string>();
  for (const row of rows) {
    const date = new Date(row.time);
    if (!Number.isFinite(date.getTime())) continue;
    const key = keyOf(date);
    sums.set(key, (sums.get(key) || 0) + row.input + row.output);
    if (row.estimated) estimatedDates.add(key);
  }
  if (monthly) start.setDate(1);
  const points: { date: string; value: number; estimated: boolean }[] = [];
  for (const cursor = new Date(start); cursor <= end; monthly ? cursor.setMonth(cursor.getMonth() + 1) : cursor.setDate(cursor.getDate() + 1)) {
    const date = keyOf(cursor);
    points.push({ date, value: sums.get(date) || 0, estimated: estimatedDates.has(date) });
  }
  return { monthly, points };
}

function TokenTrend({ rows, days, includeLocal }: { rows: UsageRow[]; days: number; includeLocal: boolean }) {
  const { monthly, points } = usageTrend(rows, days);
  const [focus, setFocus] = useState('');
  const tip = points.find(point => point.date === focus);
  const width = 720, left = 76, right = 12, top = 14, bottom = 162;
  const max = Math.max(1, ...points.map(point => point.value));
  const slot = (width - left - right) / points.length;
  const x = (index: number) => left + slot * (index + 0.5);
  const y = (value: number) => bottom - value / max * (bottom - top);
  const labels = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  return <figure className="token-trend">
    <figcaption><strong>{monthly ? '每月' : '每日'} Token 消耗</strong><span role="status">{tip ? `${tip.date} · ${tokenLabel(tip.value, tip.estimated)}` : `${includeLocal ? '含本地会话' : '按记录日期汇总'} · 悬停或聚焦查看数值`}</span></figcaption>
    <svg viewBox={`0 0 ${width} 198`} role="group" aria-label={`${monthly ? '每月' : '每日'} Token 消耗趋势`}>
      {[0, max / 2, max].map(value => <g key={value} aria-hidden="true">
        <line x1={left} x2={width - right} y1={y(value)} y2={y(value)} className="token-grid" />
        <text x={left - 10} y={y(value) + 4} textAnchor="end" className="stats-axis">{formatTokens(Math.round(value))}</text>
      </g>)}
      {points.map((point, index) => <g key={point.date}>
        <rect x={left + index * slot + slot * 0.18} y={y(point.value)} width={slot * 0.64} height={bottom - y(point.value)} rx={Math.min(3, slot * 0.1)} className="token-trend-bar" aria-hidden="true" />
        <rect x={left + index * slot} y={top} width={slot} height={bottom - top} className="token-trend-hit" tabIndex={0} role="img" aria-label={`${point.date}：${tokenLabel(point.value, point.estimated)}`} onFocus={() => setFocus(point.date)} onBlur={() => setFocus('')} onPointerEnter={() => setFocus(point.date)} onPointerLeave={() => setFocus('')}>
          <title>{point.date}：{tokenLabel(point.value, point.estimated)}</title>
        </rect>
      </g>)}
      {labels.map(index => <text key={index} x={x(index)} y={185} textAnchor="middle" className="stats-axis">{points[index].date}</text>)}
    </svg>
    <details><summary>趋势数据明细</summary><div className="token-usage-scroll"><table className="stats-table"><thead><tr><th>{monthly ? '月份' : '日期'}</th><th>Token 合计</th></tr></thead><tbody>{points.map(point => <tr key={point.date}><td>{point.date}</td><td>{point.estimated ? '约 ' : ''}{point.value.toLocaleString('zh-CN')}</td></tr>)}</tbody></table></div></details>
  </figure>;
}

function TokenValue({ value, estimated }: { value: number; estimated?: boolean }) {
  return <span title={tokenLabel(value, estimated)} aria-label={tokenLabel(value, estimated)}>{estimated ? '约 ' : ''}{formatTokens(value)}</span>;
}

function usageRangeStart(days: number, today: string) {
  const start = new Date(today + 'T00:00:00');
  start.setDate(start.getDate() - Math.max(0, days - 1));
  return start;
}

const excludedModelsKey = 'reqflow.stats.excludedModels';

function readExcludedModels(): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(excludedModelsKey) || '[]');
    if (Array.isArray(saved)) return new Set(saved.filter(value => typeof value === 'string'));
  } catch { /* Storage can be unavailable in a private WebView. */ }
  return new Set();
}

export function usageModel(name: string, reported?: string) {
  const model = name?.trim() || '未知模型';
  const explicit = reported?.trim();
  const suffix = model.match(/(?:[-_:·\/\s]+|\s*[(（\[])\s*(none|minimal|low|medium|high|xhigh|extra[-_ ]?high|max|ultra|极低|低|中|高|极高|最高|超高)\s*[)）\]]?$/i);
  // Some model families use max/ultra as part of the actual model ID.
  if (!suffix?.index || /(?:^|\/)(?:qwen[^/]*-max|gpt-5\.1-codex-max|gemini[^/]*-ultra)$/i.test(model)) {
    return { model, effort: explicit || '未提供' };
  }
  const level = suffix[1].toLowerCase().replace(/^extra[-_ ]?high$/, 'xhigh');
  return { model: model.slice(0, suffix.index).trim(), effort: explicit && explicit !== '未提供' ? explicit : level };
}

export function taskUsageRows(projects: Project[], days: number, projectId = '', usageByRun?: StatsUsageByRun, today = localDate(), type: UsageType = 'all', discussionUsage: StatsDiscussionUsage[] = []): UsageRow[] {
  const cutoff = days ? usageRangeStart(days, today).getTime() : 0;
  const end = new Date(today + 'T00:00:00');
  end.setDate(end.getDate() + 1);
  const rows = new Map<string, UsageRow>();
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const discussionTurns = new Set(discussionUsage.filter(turn => projectNames.has(turn.projectId)).map(turn => turn.turnId));
  if (type !== 'implement') for (const turn of discussionUsage) {
    const project = projectNames.get(turn.projectId);
    if (project === undefined || (projectId && turn.projectId !== projectId)) continue;
    const key = `${turn.projectId}/discussion/${turn.turnId}`;
    rows.set(key, {
      key, projectId: turn.projectId, project, requirement: 'AI 讨论', client: 'chat-mode',
      ...usageModel(turn.model, turn.reasoningEffort), input: turn.inputTokens,
      output: turn.outputTokens, cached: 0, reasoning: 0, source: turn.estimated ? '聊天估算' : '供应商上报',
      estimated: turn.estimated, shared: false, time: turn.time, type: 'create',
    });
  }
  for (const project of projects) {
    if (projectId && project.id !== projectId) continue;
    for (const item of project.items || []) for (const event of item.history || []) {
      const stamp = Date.parse(event.time);
      const rowType = event.event === '创建' ? 'create' : event.event === '实现完成' ? 'implement' : undefined;
      if (!rowType || (type !== 'all' && rowType !== type) || !Number.isFinite(stamp)) continue;
      const run = event.execution?.runId;
      const client = rowType === 'create' ? event.creationUsage?.client : statsExecutionClient(event);
      const creation = event.creationUsage;
      const turn = client === 'ai-workspace' ? creation?.turnId : undefined;
      if (turn && discussionTurns.has(turn)) continue;
      if (!turn && (stamp < cutoff || stamp >= end.getTime())) continue;
      const usage = rowType === 'create' ? (creation?.requestedAt ? usageByRun?.[`create:${item.id}`] : event.usage)
        : Array.isArray(event.usage) && event.usage.length ? event.usage : client === 'antigravity' && run ? usageByRun?.[run] : undefined;
      if (!Array.isArray(usage)) continue;
      for (const [index, u] of usage.entries()) {
        const { model, effort } = usageModel(u.model, u.reasoningEffort);
        const shared = !!turn || (rowType === 'implement' && u.scope === 'run');
        // Shared task snapshots may be collected again as each requirement
        // completes. Keep the newest cumulative snapshot, never add copies.
        const key = turn ? `${project.id}/create/${turn}/${index}` : shared && run && u.sessionId
          ? `${project.id}/${run}/${u.sessionId}/${model}/${effort}`
          : `${project.id}/${item.id}/${rowType}/${event.time}/${index}`;
        const previous = rows.get(key);
        const requirement = previous && !previous.requirement.split('、').includes(item.number) ? `${previous.requirement}、${item.number}` : previous?.requirement || item.number;
        const previousStamp = previous ? Date.parse(previous.time) : 0;
        if (previous && (turn ? previousStamp <= stamp : previousStamp > stamp)) { previous.requirement = requirement; continue; }
        rows.set(key, { key, projectId: project.id, project: project.name, requirement, client, model, effort, input: Number(u.inputTokens) || 0, output: Number(u.outputTokens) || 0, cached: Number(u.cachedInputTokens) || 0, reasoning: Number(u.reasoningOutputTokens) || 0, source: u.source || '客户端上报', shared, time: event.time, type: rowType });
      }
    }
  }
  return [...rows.values()].filter(row => {
    const stamp = Date.parse(row.time);
    return stamp >= cutoff && stamp < end.getTime();
  });
}

function localUsageRows(sessions: StatsLocalUsage[], projects: Project[], projectId: string, since: string, today: string): UsageRow[] {
  const names = new Map(projects.map(project => [project.id, project.name]));
  return sessions.filter(row => (!projectId || row.projectId === projectId) && row.day >= since && row.day <= today)
    .map(row => ({
      key: JSON.stringify([row.projectId, row.client, row.sessionId, row.day, row.model, row.reasoningEffort]),
      projectId: row.projectId, project: names.get(row.projectId) || '未关联项目', requirement: '本地会话',
      client: row.client, ...usageModel(row.model, row.reasoningEffort), input: row.inputTokens,
      output: row.outputTokens, cached: row.cachedInputTokens || 0, reasoning: row.reasoningOutputTokens || 0,
      source: 'Agent 本地会话', shared: false, time: row.day + 'T00:00:00', type: 'local',
    }));
}

export function hasUnreportedAntigravityTask(projects: Project[]): boolean {
  for (const project of projects) {
    for (const item of project.items || []) {
      for (const event of item.history || []) {
        if (event.event !== '实现完成') continue;
        if (Array.isArray(event.usage) && event.usage.length) continue;
        if (event.execution?.runId && statsExecutionClient(event) === 'antigravity') return true;
      }
    }
  }
  return false;
}

export function TokenUsage({ projects, days, projectId, today, loadAntigravityUsage, loadDiscussionUsage, loadLocalUsage, includeLocal: controlledIncludeLocal, onIncludeLocalChange }: {
  projects: Project[]; days: number; projectId: string; today: string;
  loadAntigravityUsage?: () => Promise<StatsAntigravityUsageResult>;
  loadDiscussionUsage?: () => Promise<StatsDiscussionUsageResult>;
  loadLocalUsage?: (since: string) => Promise<StatsLocalUsageResult>;
  includeLocal?: boolean;
  onIncludeLocalChange?: (value: boolean) => void;
}) {
  const [excluded, setExcluded] = useState(readExcludedModels);
  function toggleModel(model?: string) {
    const next = new Set(excluded);
    if (!model) next.clear();
    else if (!next.delete(model)) next.add(model);
    setExcluded(next);
    try { localStorage.setItem(excludedModelsKey, JSON.stringify([...next])); } catch { /* Keep session selection. */ }
  }
  const [group, setGroup] = useState('model');
  const [type, setType] = useState<UsageType>('all');
  const [internalIncludeLocal, setInternalIncludeLocal] = useState(false);
  const includeLocal = controlledIncludeLocal ?? internalIncludeLocal;
  const setIncludeLocal = (value: boolean) => {
    setInternalIncludeLocal(value);
    onIncludeLocalChange?.(value);
  };
  const [recoveredUsage, setRecoveredUsage] = useState<StatsUsageByRun>({});
  const [discussionUsage, setDiscussionUsage] = useState<StatsDiscussionUsage[]>([]);
  const [discussionUsageError, setDiscussionUsageError] = useState('');
  const [localUsage, setLocalUsage] = useState<{ since: string; data: Extract<StatsLocalUsageResult, { ok: true }> } | null>(null);
  const [localUsageError, setLocalUsageError] = useState('');
  const since = days ? usageRangeStart(days, today).toISOString() : '';

  useEffect(() => {
    if (!loadDiscussionUsage) return;
    let cancelled = false;
    loadDiscussionUsage().then(result => {
      if (cancelled) return;
      if (result.ok) {
        setDiscussionUsage(result.turns);
        setDiscussionUsageError('');
      } else setDiscussionUsageError('读取聊天讨论用量失败');
    }).catch(() => { if (!cancelled) setDiscussionUsageError('读取聊天讨论用量失败'); });
    return () => { cancelled = true; };
  }, [projects, loadDiscussionUsage]);

  useEffect(() => {
    const hasCreationUsage = projects.some(project => project.items.some(item => item.history?.some(event => event.event === '创建' && event.creationUsage?.requestedAt)));
    if (!loadAntigravityUsage || (!hasCreationUsage && !hasUnreportedAntigravityTask(projects))) {
      setRecoveredUsage({});
      return;
    }
    let cancelled = false;
    loadAntigravityUsage().then(result => {
      if (!cancelled && result.ok) setRecoveredUsage(result.usageByRun);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [projects, loadAntigravityUsage]);

  useEffect(() => {
    if (!includeLocal) return;
    setLocalUsageError('');
    if (!loadLocalUsage) {
      setLocalUsageError('本地会话用量需要桌面版');
      return;
    }
    let cancelled = false;
    let timer: number;
    async function refresh() {
      try {
        const result = await loadLocalUsage!(since);
        if (cancelled) return;
        if (result.ok) {
          setLocalUsage({ since, data: result });
          setLocalUsageError('');
        } else setLocalUsageError(result.error);
      } catch {
        if (!cancelled) setLocalUsageError('读取本地会话用量失败');
      } finally {
        if (!cancelled) timer = window.setTimeout(refresh, 15000);
      }
    }
    // Workspace polling replaces the project list even when no data changed.
    // Refresh independently and keep the last snapshot while the logs are read.
    void refresh();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [includeLocal, since, loadLocalUsage]);

  const supplemental = includeLocal && localUsage && localUsage.since <= since ? localUsage.data : null;
  const localUsagePending = includeLocal && type === 'all' && !supplemental && !localUsageError;
  const showLocal = type === 'all' && !!supplemental;
  const available = taskUsageRows(projects, days, projectId, supplemental?.usageByRun ?? recoveredUsage, today, type, discussionUsage);
  if (showLocal) available.push(...localUsageRows(supplemental.sessions, projects, projectId, days ? localDate(new Date(since)) : '', today));
  const models = [...new Set(available.map(row => row.model))].sort();
  const rows = available.filter(row => !excluded.has(row.model));
  const groups = new Map<string, { label: string; input: number; output: number; cached: number; reasoning: number; estimated: boolean }>();
  for (const row of rows) {
    const label = group === 'model' ? `${row.model} · ${row.effort}` : group === 'project' ? row.project : `${row.project} · ${row.requirement}${row.shared ? '（共享执行）' : ''}`;
    const key = group === 'model' ? label : `${row.projectId}/${group === 'project' ? '' : row.requirement}`;
    const sum = groups.get(key) || { label, input: 0, output: 0, cached: 0, reasoning: 0, estimated: false };
    sum.input += row.input; sum.output += row.output; sum.cached += row.cached; sum.reasoning += row.reasoning;
    sum.estimated ||= !!row.estimated;
    groups.set(key, sum);
  }
  const totals = rows.reduce((sum, row) => ({ input: sum.input + row.input, output: sum.output + row.output, cached: sum.cached + row.cached, reasoning: sum.reasoning + row.reasoning }), { input: 0, output: 0, cached: 0, reasoning: 0 });
  const total = totals.input + totals.output;
  const estimated = rows.some(row => row.estimated);
  const ranked = [...groups].sort((a, b) => b[1].input + b[1].output - a[1].input - a[1].output);
  const largest = Math.max(1, ...ranked.map(([, sum]) => sum.input + sum.output));
  return <div className="stats-chart-block token-usage-block">
    <div className="stats-chart-head">
      <h4>任务 Token 消耗</h4>
      <div className="segmented" role="group" aria-label="Token 消耗类型">{(Object.keys(usageTypes) as UsageType[]).map(id => <button type="button" key={id} aria-pressed={type === id} className={type === id ? 'on' : ''} onClick={() => setType(id)}>{usageTypes[id]}</button>)}</div>
      <div className="segmented" role="group" aria-label="Token 统计维度">{[['model', '模型与思考等级'], ['project', '项目'], ['requirement', '需求']].map(([id, label]) => <button type="button" key={id} aria-pressed={group === id} className={group === id ? 'on' : ''} onClick={() => setGroup(id)}>{label}</button>)}</div>
      <label className="fb-show-hidden token-local-check"><input type="checkbox" checked={includeLocal && type === 'all'} disabled={type !== 'all'} onChange={e => setIncludeLocal(e.target.checked)} />计入 Agent 本地会话</label>
    </div>
    {!!models.length && <div className="token-models" role="group" aria-label="计入统计的模型">
      <span>计入模型 {models.filter(model => !excluded.has(model)).length}/{models.length}</span>
      <button type="button" className="btn sm" disabled={!excluded.size} onClick={() => toggleModel()}>全部开启</button>
      {models.map(model => <button type="button" key={model} title={model} className={excluded.has(model) ? 'tag-btn' : 'tag-btn on'} aria-pressed={!excluded.has(model)} onClick={() => toggleModel(model)}>{model}</button>)}
    </div>}
    <p className="settings-hint">聊天讨论用量计入「新建需求」。缓存输入、推理输出计入总量，共享用量只计一次。</p>
    {estimated && <p className="settings-hint">标有「约」的用量包含聊天估算值。</p>}
    {discussionUsageError && type !== 'implement' && <p className="settings-hint" role="status">{discussionUsageError}</p>}
    {includeLocal && type === 'all' && <p className="settings-hint" role="status">{localUsageError ? `${localUsageError}${supplemental ? '，继续显示上次读取结果。' : ''}` : localUsagePending ? '正在读取本地会话用量…' : '本地会话按实际用量日期统计。未关联项目的会话可在「全部」项目中查看。'}</p>}
    {!rows.length ? !localUsagePending && <p className="settings-hint">{models.length ? '当前范围的模型均已关闭，请选择要计入的模型。' : '当前筛选范围暂无已采集用量。'}</p> : <>
      <div className="token-summary">
        {[['总消耗', total, '输入 + 输出'], ['输入', totals.input, `其中缓存 ${formatTokens(totals.cached)}`], ['输出', totals.output, `其中推理 ${formatTokens(totals.reasoning)}`]].map(([label, value, hint]) => <div className="token-summary-card" key={label}><span>{label}</span><strong><TokenValue value={Number(value)} estimated={estimated} /><small>Token</small></strong><span>{hint}</span></div>)}
        <div className="token-summary-card"><span>缓存输入占比</span><strong>{totals.input ? `${estimated ? '约 ' : ''}${(totals.cached / totals.input * 100).toFixed(1)}%` : '—'}</strong><span title={tokenLabel(totals.cached)}>已采集缓存 / 输入</span></div>
      </div>
      <TokenTrend rows={rows} days={days} includeLocal={showLocal} />
      <div className="token-ranking"><h4>{group === 'model' ? '模型与思考等级' : group === 'project' ? '项目' : '需求'}消耗排行 <span>前 {Math.min(8, ranked.length)} 项 · 合计占比</span></h4>
        {ranked.slice(0, 8).map(([key, sum]) => { const value = sum.input + sum.output; return <div className="token-rank-row" key={key} title={`${sum.label}：${tokenLabel(value, sum.estimated)}`}>
          <span className="token-rank-label">{sum.label}</span><span className="token-rank-track" aria-hidden="true"><span style={{ width: `${value / largest * 100}%` }} /></span><strong><TokenValue value={value} estimated={sum.estimated} /></strong><span>{total ? `${estimated ? '约 ' : ''}${(value / total * 100).toFixed(1)}%` : '—'}</span>
        </div>; })}
      </div>
      <p className="settings-hint">悬停可查看完整 Token 数。无采集记录的日期显示 0。</p>
      <div className="token-usage-scroll"><table className="stats-table"><thead><tr><th>{group === 'model' ? '模型 · 思考等级' : group === 'project' ? '项目' : '需求'}</th><th>输入</th><th>其中缓存</th><th>输出</th><th>其中推理</th><th>合计</th></tr></thead><tbody>{ranked.map(([key, sum]) => <tr key={key}><td>{sum.label}</td><td><TokenValue value={sum.input} estimated={sum.estimated} /></td><td><TokenValue value={sum.cached} /></td><td><TokenValue value={sum.output} estimated={sum.estimated} /></td><td><TokenValue value={sum.reasoning} /></td><td><TokenValue value={sum.input + sum.output} estimated={sum.estimated} /></td></tr>)}</tbody></table></div>
      <details><summary>采集明细与来源 · {rows.length}</summary><div className="token-usage-scroll"><table className="stats-table"><thead><tr><th>项目 / 需求</th><th>操作类型</th><th>客户端</th><th>模型</th><th>思考等级</th><th>Token</th><th>来源</th></tr></thead><tbody>{rows.map(row => <tr key={row.key}><td>{row.project} / {row.requirement}{row.shared ? row.type === 'create' ? '（同轮生成）' : '（共享执行）' : ''}</td><td>{row.type === 'local' ? '本地会话' : usageTypes[row.type]}</td><td>{statsClientLabel(row.client)}</td><td>{row.model}</td><td>{row.effort}</td><td>{row.estimated ? '约 ' : ''}{(row.input + row.output).toLocaleString('zh-CN')}</td><td>{row.source}</td></tr>)}</tbody></table></div></details>
    </>}
  </div>;
}
