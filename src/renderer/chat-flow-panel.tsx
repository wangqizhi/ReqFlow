import { useEffect, useMemo, useRef, useState } from 'react';
import {
  activeAIExecution, compareArchivedItems, pendingVerificationPublished, scheduledBatch, unresolvedFailures, versionComponents,
  type Item, type Project
} from '../core/domain';
import { localDate } from '../core/dates';
import { canResumeAgent, executionDuration, itemExecuting, sessionOwnsItem, type AgentSession } from './agent-session';
import { agentName } from './assignment';
import { Check, ChevronDown, Copy, Trash, Play, RefreshCw, Rocket, Search, ShieldAlert, Terminal, X } from './icons';

const TYPE_LABELS: Record<string, string> = {
  feature: '新需求',
  improvement: '优化',
  bug: '修复',
};

export type StageKey = 'pool' | 'schedule' | 'verify' | 'archived';

const STAGE_META: readonly { key: StageKey; title: string; emptyHint: string }[] = [
  { key: 'pool', title: '需求池', emptyHint: '在聊天输入框按 Enter 创建需求' },
  { key: 'schedule', title: '排期表', emptyHint: '将需求池条目排期后进入这里' },
  { key: 'verify', title: '待验证', emptyHint: '开发完成后提交到这里验收' },
  { key: 'archived', title: '归档', emptyHint: '验证通过的需求会归档在这里' },
];

export interface ChatFlowPanelProps {
  project: Project;
  agentSession?: AgentSession;
  busy: boolean;
  highlight?: { id: string };
  onClearHighlight?: () => void;
  onMoveItem(item: Item): void;
  onDeferItem(item: Item): void;
  onRequestDelete(item: Item): void;
  onReview(items: Item[]): void;
  onOpenDetail(item: Item): void;
  onOpenEditModal(item: Item): void;
  onScheduleItems(ids: string[]): Promise<boolean> | void;
  scheduleStale?: boolean;
  canRescheduleStale?: boolean;
  onRescheduleStale?(): void;
  onSubmitVerify(item: Item): void;
  onRevertItem(item: Item): void;
  onRevertItems(items: Item[]): void;
  onReleaseItems(items: Item[]): void;
  onResumeItem?(item: Item): void;
  resuming?: boolean;
  onVerifyPass(item: Item): void;
  onVerifyItems(items: Item[]): void;
  onVerifyFail(item: Item): void;
  onReopenArchived(item: Item): void;
  onCopyPrompt(items: Item[]): void;
  onOpenAssign(items: Item[]): void;
  publishScript?: string;
  publishing?: boolean;
  publishStopping?: boolean;
  onPublish(): void;
  notify(text: string, kind?: 'ok' | 'err'): void;
}

function archivedDate(item: Item) {
  const time = item.history.find(entry => entry.event === '归档')?.time;
  return time && Number.isFinite(Date.parse(time)) ? localDate(new Date(time)) : '';
}

function compactVerifyVersion(item: Item): { text: string; title: string; missing: boolean } {
  const components = Object.entries(versionComponents(item.verificationComponents)).sort(([a], [b]) => a.localeCompare(b));
  const ver = item.verificationVersion?.trim() || '';
  if (ver && components.length) {
    const compSummary = components.map(([name, value]) => `${name} ${value}`).join(' · ');
    return {
      text: `${/^v/i.test(ver) ? ver : 'v' + ver} · ${compSummary}`,
      title: `在版本 ${ver} 及以上验证；组件版本：${components.map(([name, value]) => `${name} ${value}`).join('、')}`,
      missing: false,
    };
  }
  if (ver) {
    return {
      text: /^v/i.test(ver) ? ver : `v${ver}`,
      title: `在版本 ${ver} 及以上验证`,
      missing: false,
    };
  }
  if (components.length) {
    const compSummary = components.map(([name, value]) => `${name} ${value}`).join(' · ');
    return {
      text: compSummary,
      title: `组件版本（及以上验证）：${components.map(([name, value]) => `${name} ${value}`).join('、')}`,
      missing: false,
    };
  }
  return { text: '版本未提供', title: '在版本：项目版本未提供', missing: true };
}

function selectVisible(previous: string[], items: Item[], checked: boolean) {
  const ids = new Set(items.map(item => item.id));
  return checked ? [...new Set([...previous, ...ids])] : previous.filter(id => !ids.has(id));
}

export function redAlertStage(project: Project, agentSession?: AgentSession): StageKey | null {
  const items = project.items || [];
  if (items.some(item => !item.archived && itemExecuting(item, agentSession, project))) return 'schedule';
  if (items.some(item => !item.archived && item.status === 'pending_verification')) return 'verify';
  return null;
}

export function defaultOpenStage(project: Project, agentSession?: AgentSession): StageKey {
  const alert = redAlertStage(project, agentSession);
  if (alert) return alert;
  const items = project.items || [];
  const scheduled = new Set(items.filter(item => scheduledBatch(project, item)).map(item => item.id));
  if (items.some(item => !item.archived && !itemExecuting(item, agentSession, project) && item.status === 'ready' && !scheduled.has(item.id))) return 'pool';
  if (items.some(item => !item.archived && (itemExecuting(item, agentSession, project) || item.status === 'in_progress' || (item.status === 'ready' && scheduled.has(item.id))))) return 'schedule';
  if (items.some(item => !item.archived && item.status === 'pending_verification')) return 'verify';
  return 'pool';
}

export function ChatFlowPanel({
  project, agentSession, busy, highlight, onClearHighlight,
  onMoveItem, onDeferItem, onRequestDelete, onReview, onOpenDetail, onOpenEditModal, onScheduleItems, scheduleStale, canRescheduleStale, onRescheduleStale,
  onSubmitVerify, onRevertItem, onRevertItems, onReleaseItems, onResumeItem, resuming, onVerifyItems, onVerifyPass, onVerifyFail, onReopenArchived,
  onCopyPrompt, onOpenAssign, publishScript, publishing, publishStopping, onPublish, notify
}: ChatFlowPanelProps) {
  const highlightItemId = highlight?.id;
  const [query, setQuery] = useState('');
  const [openStage, setOpenStage] = useState<StageKey | null>(() => defaultOpenStage(project, agentSession));
  const [archivedLimit, setArchivedLimit] = useState(12);
  const [selectedPoolIds, setSelectedPoolIds] = useState<string[]>([]);
  const [selectedReleaseIds, setSelectedReleaseIds] = useState<string[]>([]);
  const [selectedRevertIds, setSelectedRevertIds] = useState<string[]>([]);
  const [selectedVerifyIds, setSelectedVerifyIds] = useState<string[]>([]);
  const [executionClock, setExecutionClock] = useState(Date.now);
  const lastSelectedRef = useRef<string>('');
  const userToggledRef = useRef(false);
  const prevRedAlertRef = useRef<StageKey | null>(redAlertStage(project, agentSession));
  const onClearHighlightRef = useRef(onClearHighlight);
  onClearHighlightRef.current = onClearHighlight;

  useEffect(() => {
    setQuery('');
    const nextAlert = redAlertStage(project, agentSession);
    setOpenStage(defaultOpenStage(project, agentSession));
    userToggledRef.current = false;
    prevRedAlertRef.current = nextAlert;
    setArchivedLimit(12);
    setSelectedPoolIds([]);
    setSelectedReleaseIds([]);
    setSelectedRevertIds([]);
    setSelectedVerifyIds([]);
    lastSelectedRef.current = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // REQ-396：进入聊天模式后若异步出现红色提示且用户尚未手动折叠/切换栏目，则默认展开带红色提示的栏目
  const currentRedAlert = useMemo(() => redAlertStage(project, agentSession), [project, agentSession]);
  const showExecutionClock = openStage === 'schedule' && currentRedAlert === 'schedule';
  useEffect(() => {
    if (!showExecutionClock) return;
    setExecutionClock(Date.now());
    const timer = window.setInterval(() => setExecutionClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [showExecutionClock]);

  useEffect(() => {
    const prev = prevRedAlertRef.current;
    prevRedAlertRef.current = currentRedAlert;
    if (!userToggledRef.current && currentRedAlert && currentRedAlert !== prev) {
      setOpenStage(currentRedAlert);
    }
  }, [currentRedAlert]);

  const scheduledIds = useMemo(
    () => new Set((project.items || []).filter(item => scheduledBatch(project, item)).map(item => item.id)),
    [project]
  );

  const keyword = query.trim().toLowerCase();
  const matches = (item: Item) => !keyword || [item.number, item.title, item.body].join(' ').toLowerCase().includes(keyword);
  const publishableCount = (project.items || []).filter(item => !item.archived && item.status === 'pending_verification').length;

  const stages = useMemo(() => {
    const items = project.items || [];
    const pool = items
      .filter(item => !item.archived && !itemExecuting(item, agentSession, project) && item.status === 'ready' && !scheduledIds.has(item.id))
      .filter(matches)
      .sort((a, b) => Number(b.number.replace('REQ-', '')) - Number(a.number.replace('REQ-', '')));

    const schedule = items
      .filter(item => !item.archived && (itemExecuting(item, agentSession, project) || item.status === 'in_progress' || (item.status === 'ready' && scheduledIds.has(item.id))))
      .filter(matches)
      .sort((a, b) => {
        const execDiff = Number(itemExecuting(b, agentSession, project)) - Number(itemExecuting(a, agentSession, project));
        if (execDiff !== 0) return execDiff;
        return a.priority.localeCompare(b.priority);
      });

    const verify = items
      .filter(item => !item.archived && item.status === 'pending_verification')
      .filter(matches)
      .sort((a, b) => a.priority.localeCompare(b.priority));

    const archived = items
      .filter(item => !!item.archived)
      .filter(matches)
      .sort(compareArchivedItems);

    return { pool, schedule, verify, archived };
  }, [project, agentSession, scheduledIds, keyword]);

  // 过滤掉已不在需求池的勾选条目
  const allPoolIdSet = useMemo(() => {
    return new Set(
      (project.items || [])
        .filter(item => !item.archived && !itemExecuting(item, agentSession, project) && item.status === 'ready' && !scheduledIds.has(item.id))
        .map(item => item.id)
    );
  }, [project, agentSession, scheduledIds]);

  useEffect(() => {
    setSelectedPoolIds(prev => {
      const next = prev.filter(id => allPoolIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [allPoolIdSet]);

  const { releases, reverts, pending } = useMemo(() => {
    const releases: Item[] = [], reverts: Item[] = [], pending: Item[] = [];
    for (const item of project.items) {
      if (item.archived) continue;
      if (item.status === 'pending_verification') pending.push(item);
      else if (itemExecuting(item, agentSession, project)) releases.push(item);
      else if (item.status === 'in_progress' || (item.status === 'ready' && scheduledIds.has(item.id))) reverts.push(item);
    }
    return { releases, reverts, pending };
  }, [project, agentSession, scheduledIds]);
  const executingItems = releases.filter(matches);
  useEffect(() => {
    setSelectedReleaseIds(prev => {
      const next = prev.filter(id => releases.some(item => item.id === id));
      return next.length === prev.length ? prev : next;
    });
    setSelectedRevertIds(prev => {
      const next = prev.filter(id => reverts.some(item => item.id === id));
      return next.length === prev.length ? prev : next;
    });
    setSelectedVerifyIds(prev => {
      const next = prev.filter(id => pending.some(item => item.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [releases, reverts, pending]);

  const poolAction = { label: '排期', ids: selectedPoolIds, setIds: setSelectedPoolIds, run: handleBatchSchedule };
  const revertAction = { label: '退回', ids: selectedRevertIds, setIds: setSelectedRevertIds,
    run: () => onRevertItems(reverts.filter(item => selectedRevertIds.includes(item.id))) };
  const releaseAction = { label: '释放', ids: selectedReleaseIds, setIds: setSelectedReleaseIds,
    run: () => onReleaseItems(releases.filter(item => selectedReleaseIds.includes(item.id))) };
  const verifyAction = { label: '通过', ids: selectedVerifyIds, setIds: setSelectedVerifyIds,
    run: () => onVerifyItems(pending.filter(item => selectedVerifyIds.includes(item.id))) };
  const scheduleAction = selectedReleaseIds.length || (!selectedRevertIds.length && !reverts.some(matches))
    ? releaseAction : revertAction;

  // 每次定位独立触发，即使同一条需求刚从需求池进入排期表。
  useEffect(() => {
    if (!highlightItemId) return;
    const target = project.items.find(item => item.id === highlightItemId);
    if (!target) return;
    const filteredOut = !matches(target);
    if (filteredOut) setQuery('');
    if (target.archived) {
      const archived = filteredOut ? project.items.filter(item => item.archived).sort(compareArchivedItems) : stages.archived;
      const idx = archived.findIndex(item => item.id === target.id);
      setArchivedLimit(prev => Math.max(prev, idx + 1));
      setOpenStage('archived');
    } else if (target.status === 'pending_verification') {
      setOpenStage('verify');
    } else {
      setOpenStage(allPoolIdSet.has(target.id) ? 'pool' : 'schedule');
    }
    const frame = requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`.chat-flow-panel [data-flow-item-id="${CSS.escape(highlightItemId)}"]`);
      node?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    const timer = window.setTimeout(() => onClearHighlightRef.current?.(), 2400);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [highlight]);

  const toggleStage = (key: StageKey) => {
    userToggledRef.current = true;
    onClearHighlightRef.current?.();
    setOpenStage(prev => prev === key ? null : key);
  };

  function toggleSelection(action: typeof revertAction, visible: Item[], id: string, shift: boolean) {
    // 释放和退回针对不同任务，切换类型时不保留另一组勾选。
    if (action === releaseAction) setSelectedRevertIds([]);
    if (action === revertAction) setSelectedReleaseIds([]);
    const from = visible.findIndex(item => item.id === lastSelectedRef.current);
    const to = visible.findIndex(item => item.id === id);
    if (shift && from >= 0 && to >= 0 && action.ids.includes(lastSelectedRef.current)) {
      const range = visible.slice(Math.min(from, to), Math.max(from, to) + 1);
      action.setIds(prev => selectVisible(prev, range, true));
    } else {
      action.setIds(prev => prev.includes(id) ? prev.filter(value => value !== id) : [...prev, id]);
    }
    lastSelectedRef.current = id;
  }

  async function handleBatchSchedule() {
    if (!selectedPoolIds.length || busy) return;
    const valid = selectedPoolIds.filter(id => allPoolIdSet.has(id));
    const skipped = selectedPoolIds.length - valid.length;
    if (!valid.length) {
      setSelectedPoolIds([]);
      notify('所选需求状态已变化，请刷新后重试', 'err');
      return;
    }
    const ok = await onScheduleItems(valid);
    if (ok !== false) {
      setSelectedPoolIds([]);
      userToggledRef.current = true;
      setOpenStage('schedule');
      if (skipped > 0) notify(`已排期 ${valid.length} 条需求，跳过 ${skipped} 条状态已变化的需求`);
    }
  }

  return (
    <aside className="chat-flow-panel" aria-label="Flow 流程区域">
      <div className="chat-flow-head">
        <div className="chat-flow-title">
          <h3>Flow 流程</h3>
          <span className="muted" title={project.name}>{project.name}</span>
        </div>
        <div className="chat-flow-tools">
          <label className="chat-flow-search">
            <Search size={13} />
            <input
              aria-label="筛选右侧流程需求"
              placeholder="筛选编号或关键词"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') setQuery(''); }}
            />
            {query && (
              <button type="button" className="icon-btn" aria-label="清除筛选" onClick={() => setQuery('')}>
                <X size={12} />
              </button>
            )}
          </label>
        </div>
      </div>

      <div className="chat-flow-stages">
        {STAGE_META.map(({ key, title, emptyHint }) => {
          const list = stages[key];
          const isCollapsed = openStage !== key;
          const shown = key === 'archived' ? list.slice(0, archivedLimit) : list;
          const isEmpty = list.length === 0;
          const executing = key === 'schedule' ? executingItems.length : 0;
          const waiting = list.length - executing;
          const batch = key === 'pool' ? poolAction : key === 'schedule' ? scheduleAction : key === 'verify' ? verifyAction : null;
          const eligible = key === 'pool' ? list.filter(item => !item.deferred)
            : key === 'schedule' ? list.filter(item => itemExecuting(item, agentSession, project) === (batch === releaseAction)) : list;
          const verifyPublished = key === 'verify' && pendingVerificationPublished(project);
          return (
            <section
              key={key}
              className={`chat-flow-stage stage-${key}${isCollapsed ? ' collapsed' : ''}${isEmpty ? ' empty-stage' : ''}`}
              aria-label={title}
            >
              <header className="chat-flow-stage-head">
                <button
                  type="button"
                  className="chat-flow-stage-toggle"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleStage(key)}
                >
                  <ChevronDown size={14} className={isCollapsed ? 'folded' : ''} />
                  <strong>{title}</strong>
                  {executing > 0 && <span className="chat-flow-count has-pending" title={`${executing} 条执行中`} aria-label={`${executing} 条执行中`}>{executing}</span>}
                  {(key !== 'schedule' || waiting > 0) && <span className={`chat-flow-count${key === 'verify' && waiting > 0 ? ' has-pending' : ''}`}
                    title={key === 'schedule' ? `${waiting} 条未执行` : undefined} aria-label={key === 'schedule' ? `${waiting} 条未执行` : undefined}>{waiting}</span>}
                </button>
                {key === 'schedule' && list.length > 0 && (
                  <div className="chat-flow-stage-tools">
                    <button
                      type="button"
                      className="btn sm chat-flow-stage-btn"
                      disabled={busy || !list.some(item => !itemExecuting(item, agentSession, project))}
                      title="弹出浮层选择 Agent 指派排期表中的需求"
                      onClick={() => onOpenAssign(list.filter(item => !itemExecuting(item, agentSession, project)))}
                    >
                      <Terminal size={12} />指派
                    </button>
                    <button
                      type="button"
                      className="btn sm chat-flow-stage-btn"
                      title="复制排期表 Prompt"
                      onClick={() => onCopyPrompt(list.filter(item => !itemExecuting(item, agentSession, project)))}
                    >
                      <Copy size={12} />Prompt
                    </button>
                  </div>
                )}
                {key === 'verify' && list.length > 0 && (
                  <button type="button" className="btn sm chat-flow-stage-btn" disabled={busy}
                    onClick={() => onReview(list)}>审阅</button>
                )}
                {key === 'verify' && (!!publishing || (!!publishScript && !!project.dir)) && (
                  <button
                    type="button"
                    className="btn sm chat-flow-stage-btn chat-flow-publish-btn"
                    disabled={!!publishing && !!publishStopping}
                    title={publishing
                      ? '中断本次发布及发布脚本的子进程'
                      : verifyPublished
                        ? `当前待验证需求均已发布成功，点击重新发布（${publishScript}）`
                        : publishableCount > 0
                          ? `有 ${publishableCount} 条需求待验证，点击发布时先确认`
                          : '运行发布脚本：' + publishScript}
                    onClick={onPublish}
                  >
                    <Rocket size={12} />
                    {publishing ? (publishStopping ? '中断中…' : '中断发布') : verifyPublished ? '重新发布' : '发布'}
                  </button>
                )}
              </header>

              {key === 'schedule' && scheduleStale && (canRescheduleStale || list.length > 0) && (
                <div className="chat-flow-stale-warning" role="status">
                  <ShieldAlert size={13} />
                  <span>源内容或项目引导词已变化，需重新排期。</span>
                  {canRescheduleStale && onRescheduleStale && (
                    <button type="button" className="btn sm primary" disabled={busy} onClick={onRescheduleStale}>
                      <RefreshCw size={12} />重新排期
                    </button>
                  )}
                </div>
              )}

              {!isCollapsed && (
                <div className="chat-flow-stage-body">
                  {batch && (list.length > 0 || batch.ids.length > 0) && (
                    <div className="chat-flow-batch-bar">
                      <label className="chat-flow-select-all" title={key === 'pool' ? '全选当前筛选结果，跳过延迟需求' : `全选当前筛选下可${batch.label}的需求`}>
                        <input type="checkbox" aria-label={`全选可${batch.label}需求`}
                          checked={eligible.length > 0 && eligible.every(item => batch.ids.includes(item.id))}
                          disabled={busy || !eligible.length} onChange={e => {
                            const checked = e.target.checked;
                            batch.setIds(prev => selectVisible(prev, !checked && key === 'pool' ? list : eligible, checked));
                            lastSelectedRef.current = '';
                          }} />
                        <span>全选{key === 'schedule' ? `可${batch.label}` : ''}</span>
                      </label>
                      {batch.ids.length > 0 && <>
                        <button type="button" className="btn sm primary" disabled={busy} onClick={() => void batch.run()}>
                          批量{batch.label} ({batch.ids.length})
                        </button>
                        <button type="button" className="icon-btn chat-flow-clear-sel" disabled={busy}
                          aria-label={`清空已选${batch.label}需求`} title="清空已选" onClick={() => batch.setIds([])}>
                          <X size={12} />
                        </button>
                      </>}
                    </div>
                  )}
                  {isEmpty ? (
                    <p className="chat-flow-empty">{keyword ? '无匹配条目' : emptyHint}</p>
                  ) : (
                    <>
                      {shown.map(item => {
                        const isExec = itemExecuting(item, agentSession, project);
                        const activeExec = activeAIExecution(item);
                        const sessionOwned = !activeExec && !!agentSession && sessionOwnsItem(item, agentSession, project);
                        const startedAt = activeExec?.startedAt || (sessionOwned && Number.isFinite(agentSession.startedAt) ? new Date(agentSession.startedAt).toISOString() : '');
                        const elapsed = Number.isFinite(Date.parse(startedAt)) ? executionDuration(startedAt, executionClock) : '';
                        const execAgentLabel = activeExec
                          ? `${agentName(activeExec.client)} 独占执行中`
                          : sessionOwned && agentSession
                            ? `${agentName(agentSession.agent)} 终端执行中${agentSession.needsInput ? ' · 等待输入' : ''}`
                            : '终端执行中';
                        const failures = unresolvedFailures(item);
                        const highlighted = highlightItemId === item.id;
                        const action = key === 'schedule' ? (isExec ? releaseAction : revertAction) : batch;
                        const isSelected = action?.ids.includes(item.id);
                        const canEdit = !item.archived && !isExec && key !== 'verify';

                        return (
                          <article
                            key={item.id}
                            data-flow-item-id={item.id}
                            className={`chat-flow-card${highlighted ? ' highlighted' : ''}${isSelected ? ' selected' : ''}${key === 'archived' ? ' compact' : ''}`}
                          >
                            <div className="chat-flow-card-top">
                              {action && (
                                <input type="checkbox" className="chat-flow-check" aria-label={`选择${action.label} ${item.number}`}
                                  checked={!!isSelected} disabled={busy}
                                  onClick={e => {
                                    const visible = key === 'schedule' ? list.filter(i => itemExecuting(i, agentSession, project) === isExec) : list;
                                    toggleSelection(action, visible, item.id, e.shiftKey);
                                  }}
                                  onChange={() => { /* Shift 区间选择由 onClick 处理 */ }} />
                              )}
                              <code>{item.number}</code>
                              <span className={`badge ${item.type}`}>{TYPE_LABELS[item.type] || item.type}</span>
                              <span className="priority">{item.priority}</span>
                              {isExec && <span className="status executing">执行中{elapsed && <span className="chat-flow-exec-elapsed">{elapsed}</span>}</span>}
                              {item.deferred && !item.archived && <span className="badge improvement">延迟</span>}
                              {key === 'verify' && (() => {
                                const ver = compactVerifyVersion(item);
                                return <span className={`chat-flow-ver${ver.missing ? ' missing' : ''}`} title={ver.title}>{ver.text}</span>;
                              })()}
                              {key === 'archived' && archivedDate(item) && (
                                <span className="chat-flow-date">{archivedDate(item)}</span>
                              )}
                            </div>

                            <button
                              type="button"
                              className="chat-flow-card-text"
                              title={canEdit ? '点击弹出编辑浮层（不丢失当前聊天上下文）' : ((item.title ? item.title + '\n' : '') + (item.body || ''))}
                              onClick={() => canEdit ? onOpenEditModal(item) : onOpenDetail(item)}
                            >
                              {item.title && <strong>{item.title}</strong>}
                              <span>{item.body || '暂无详细说明'}</span>
                            </button>

                            {failures.length > 0 && key !== 'archived' && (
                              <p className="chat-flow-failure">未通过：{failures[0].note}</p>
                            )}

                            <div className={'chat-flow-card-actions' + (key === 'schedule' && isExec ? ' is-executing' : '')}>
                              {key === 'pool' && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busy}
                                  onClick={() => void onScheduleItems([item.id])}
                                >
                                  <Play size={11} />排期
                                </button>
                              )}
                              {key === 'pool' && (
                                <button
                                  type="button"
                                  className={`btn sm${item.deferred ? ' is-deferred' : ''}`}
                                  disabled={busy}
                                  aria-pressed={!!item.deferred}
                                  title={item.deferred ? '取消延迟，恢复参与全选排期' : '延迟需求不会被全选选中，仍可手动勾选或单条排期'}
                                  onClick={() => {
                                    if (!item.deferred) setSelectedPoolIds(prev => prev.filter(id => id !== item.id));
                                    onDeferItem(item);
                                  }}
                                >
                                  {item.deferred ? '取消延迟' : '延迟'}
                                </button>
                              )}
                              {key === 'pool' && (
                                <button type="button" className="btn sm" disabled={busy} onClick={() => onMoveItem(item)}>迁移</button>
                              )}
                              {key === 'schedule' && !isExec && (
                                <>
                                  <button
                                    type="button"
                                    className="btn sm primary"
                                    disabled={busy}
                                    onClick={() => onSubmitVerify(item)}
                                  >
                                    提交验证
                                  </button>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busy}
                                    onClick={() => onRevertItem(item)}
                                  >
                                    退回需求池
                                  </button>
                                </>
                              )}
                              {key === 'schedule' && isExec && (
                                <>
                                  <span className="chat-flow-exec-note" title={execAgentLabel}>
                                    <RefreshCw size={11} className="terminal-loading-spinner" />
                                    <span>{execAgentLabel}</span>
                                  </span>
                                  {onResumeItem && canResumeAgent(item, agentSession, project) && <button type="button" className="btn sm" disabled={busy || resuming} onClick={() => onResumeItem(item)}>恢复</button>}
                                  <button type="button" className="btn sm" disabled={busy} onClick={() => onReleaseItems([item])}>
                                    释放任务
                                  </button>
                                </>
                              )}
                              {key === 'verify' && (
                                <>
                                  <button
                                    type="button"
                                    className="btn sm primary"
                                    disabled={busy}
                                    onClick={() => onVerifyPass(item)}
                                  >
                                    <Check size={12} />通过
                                  </button>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busy}
                                    onClick={() => onVerifyFail(item)}
                                  >
                                    未通过
                                  </button>
                                </>
                              )}
                              {key === 'archived' && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busy}
                                  onClick={() => onReopenArchived(item)}
                                >
                                  重新打开
                                </button>
                              )}
                              {key === 'pool' && (
                                <button type="button" className="btn sm plain" disabled={busy} onClick={() => onRequestDelete(item)}>
                                  <Trash size={11} />删除
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn sm plain"
                                onClick={() => onOpenDetail(item)}
                              >
                                详情
                              </button>
                            </div>
                          </article>
                        );
                      })}
                      {key === 'archived' && list.length > archivedLimit && (
                        <button
                          type="button"
                          className="btn sm chat-flow-more"
                          onClick={() => setArchivedLimit(n => n + 20)}
                        >
                          加载更多归档（剩余 {list.length - archivedLimit} 条）
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
