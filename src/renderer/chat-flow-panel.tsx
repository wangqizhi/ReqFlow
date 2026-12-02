import { useEffect, useMemo, useRef, useState } from 'react';
import {
  activeAIExecution, compareArchivedItems, scheduledBatch, unresolvedFailures,
  type Item, type Project
} from '../core/domain';
import { localDate } from '../core/dates';
import { itemExecuting, type AgentSession } from './agent-session';
import { Check, ChevronDown, Copy, Pencil, Play, Plus, RefreshCw, Search, X } from './icons';

const TYPE_LABELS: Record<string, string> = {
  feature: '新需求',
  improvement: '优化',
  bug: '修复',
};

type StageKey = 'pool' | 'schedule' | 'verify' | 'archived';

const STAGE_META: readonly { key: StageKey; title: string; emptyHint: string }[] = [
  { key: 'pool', title: '需求池', emptyHint: '从左侧聊天讨论后点击加入，或点 + 新建' },
  { key: 'schedule', title: '排期表', emptyHint: '将需求池条目排期后进入这里' },
  { key: 'verify', title: '待验证', emptyHint: '开发完成后提交到这里验收' },
  { key: 'archived', title: '归档', emptyHint: '验证通过的需求会归档在这里' },
];

export type InlineItemPatch = {
  title: string;
  body: string;
  type: string;
  priority: string;
  criteria: string;
  scheduledDate?: string;
};

export interface ChatFlowPanelProps {
  project: Project;
  agentSession?: AgentSession;
  busy: boolean;
  highlightItemId?: string;
  onClearHighlight?: () => void;
  onNewItem(): void;
  onOpenDetail(item: Item): void;
  onOpenEditModal(item: Item): void;
  onUpdateItem(id: string, patch: InlineItemPatch): Promise<boolean>;
  onScheduleItems(ids: string[]): Promise<boolean> | void;
  onSubmitVerify(item: Item): void;
  onRevertItem(item: Item): void;
  onVerifyPass(item: Item): void;
  onVerifyFail(item: Item): void;
  onReopenArchived(item: Item): void;
  onCopyPrompt(items: Item[]): void;
  notify(text: string, kind?: 'ok' | 'err'): void;
}

function archivedDate(item: Item) {
  const time = item.history.find(entry => entry.event === '归档')?.time;
  return time && Number.isFinite(Date.parse(time)) ? localDate(new Date(time)) : '';
}

export function ChatFlowPanel({
  project, agentSession, busy, highlightItemId, onClearHighlight,
  onNewItem, onOpenDetail, onOpenEditModal, onUpdateItem, onScheduleItems,
  onSubmitVerify, onRevertItem, onVerifyPass, onVerifyFail, onReopenArchived,
  onCopyPrompt, notify
}: ChatFlowPanelProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<StageKey, boolean>>({
    pool: false,
    schedule: false,
    verify: false,
    archived: false,
  });
  const [archivedLimit, setArchivedLimit] = useState(12);
  const [selectedPoolIds, setSelectedPoolIds] = useState<string[]>([]);
  const lastSelectedRef = useRef<string>('');

  // REQ-360：右侧 Flow 卡片原地内联编辑状态（不遮挡聊天区，不丢失聊天上下文）
  const [editingId, setEditingId] = useState('');
  const [editDraft, setEditDraft] = useState<InlineItemPatch | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');

  useEffect(() => {
    setQuery('');
    setArchivedLimit(12);
    setSelectedPoolIds([]);
    lastSelectedRef.current = '';
    setEditingId('');
    setEditDraft(null);
    setEditError('');
  }, [project.id]);

  const scheduledIds = useMemo(
    () => new Set((project.items || []).filter(item => scheduledBatch(project, item)).map(item => item.id)),
    [project]
  );

  const keyword = query.trim().toLowerCase();
  const matches = (item: Item) => !keyword || [item.number, item.title, item.body].join(' ').toLowerCase().includes(keyword);

  const stages = useMemo(() => {
    const items = project.items || [];
    const pool = items
      .filter(item => !item.archived && !itemExecuting(item, agentSession) && item.status === 'ready' && !scheduledIds.has(item.id))
      .filter(matches)
      .sort((a, b) => Number(b.number.replace('REQ-', '')) - Number(a.number.replace('REQ-', '')));

    const schedule = items
      .filter(item => !item.archived && (itemExecuting(item, agentSession) || item.status === 'in_progress' || (item.status === 'ready' && scheduledIds.has(item.id))))
      .filter(matches)
      .sort((a, b) => {
        const execDiff = Number(itemExecuting(b, agentSession)) - Number(itemExecuting(a, agentSession));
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
        .filter(item => !item.archived && !itemExecuting(item, agentSession) && item.status === 'ready' && !scheduledIds.has(item.id))
        .map(item => item.id)
    );
  }, [project, agentSession, scheduledIds]);

  useEffect(() => {
    setSelectedPoolIds(prev => {
      const next = prev.filter(id => allPoolIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [allPoolIdSet]);

  useEffect(() => {
    if (!highlightItemId) return;
    const ownerStage: StageKey = stages.pool.some(i => i.id === highlightItemId)
      ? 'pool'
      : stages.schedule.some(i => i.id === highlightItemId)
        ? 'schedule'
        : stages.verify.some(i => i.id === highlightItemId)
          ? 'verify'
          : stages.archived.some(i => i.id === highlightItemId)
            ? 'archived'
            : 'pool';
    setCollapsed(prev => prev[ownerStage] ? { ...prev, [ownerStage]: false } : prev);
    const frame = requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`.chat-flow-panel [data-flow-item-id="${CSS.escape(highlightItemId)}"]`);
      node?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    const timer = window.setTimeout(() => onClearHighlight?.(), 2400);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [highlightItemId, onClearHighlight, stages]);

  const toggleStage = (key: StageKey) => {
    setCollapsed(prev => ({ ...prev, [key]: !prev[key] }));
  };

  function togglePoolSelect(itemId: string, shiftKey: boolean) {
    const visibleIds = stages.pool.map(item => item.id);
    if (shiftKey && lastSelectedRef.current && visibleIds.includes(lastSelectedRef.current)) {
      const from = visibleIds.indexOf(lastSelectedRef.current);
      const to = visibleIds.indexOf(itemId);
      if (from >= 0 && to >= 0) {
        const range = visibleIds.slice(Math.min(from, to), Math.max(from, to) + 1);
        setSelectedPoolIds(prev => Array.from(new Set([...prev, ...range])));
        lastSelectedRef.current = itemId;
        return;
      }
    }
    setSelectedPoolIds(prev => (
      prev.includes(itemId) ? prev.filter(id => id !== itemId) : [...prev, itemId]
    ));
    lastSelectedRef.current = itemId;
  }

  const bulkEligibleVisible = useMemo(
    () => stages.pool.filter(item => !item.deferred),
    [stages.pool]
  );
  const allBulkSelected = bulkEligibleVisible.length > 0 && bulkEligibleVisible.every(item => selectedPoolIds.includes(item.id));
  const selectedCount = selectedPoolIds.length;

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
      if (skipped > 0) notify(`已排期 ${valid.length} 条需求，跳过 ${skipped} 条状态已变化的需求`);
    }
  }

  function startInlineEdit(item: Item) {
    if (item.archived || itemExecuting(item, agentSession)) {
      onOpenDetail(item);
      return;
    }
    setEditingId(item.id);
    setEditError('');
    setEditDraft({
      title: item.title || '',
      body: item.body || '',
      type: item.type || 'feature',
      priority: item.priority || 'P1',
      criteria: (item.criteria || []).join('\n'),
      scheduledDate: item.scheduledDate || '',
    });
  }

  function cancelInlineEdit() {
    if (editSaving) return;
    setEditingId('');
    setEditDraft(null);
    setEditError('');
  }

  async function saveInlineEdit(item: Item) {
    if (!editDraft || editSaving) return;
    if (!editDraft.body.trim()) {
      setEditError('请填写需求说明');
      return;
    }
    setEditSaving(true);
    setEditError('');
    try {
      const ok = await onUpdateItem(item.id, editDraft);
      if (ok) {
        setEditingId('');
        setEditDraft(null);
      } else {
        setEditError('保存失败，输入已保留，请重试');
      }
    } catch (e) {
      setEditError((e as Error).message || '保存失败，输入已保留');
    } finally {
      setEditSaving(false);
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
          <button type="button" className="icon-btn" aria-label="新建需求" title="新建需求到需求池" onClick={onNewItem}>
            <Plus size={15} />
          </button>
        </div>
      </div>

      <div className="chat-flow-stages">
        {STAGE_META.map(({ key, title, emptyHint }) => {
          const list = stages[key];
          const isCollapsed = collapsed[key];
          const shown = key === 'archived' ? list.slice(0, archivedLimit) : list;
          const isEmpty = list.length === 0;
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
                  <span className={`chat-flow-count${key === 'verify' && list.length > 0 ? ' has-pending' : ''}`}>
                    {list.length}
                  </span>
                </button>
                {key === 'pool' && list.length > 0 && !isCollapsed && (
                  <div className="chat-flow-batch-bar">
                    <label className="chat-flow-select-all" title="按当前筛选全选可排期需求（自动跳过延迟条目）">
                      <input
                        type="checkbox"
                        aria-label="全选需求池条目"
                        checked={allBulkSelected}
                        disabled={!bulkEligibleVisible.length || busy}
                        onChange={e => {
                          if (e.target.checked) {
                            setSelectedPoolIds(prev => Array.from(new Set([...prev, ...bulkEligibleVisible.map(i => i.id)])));
                          } else {
                            const visibleSet = new Set(stages.pool.map(i => i.id));
                            setSelectedPoolIds(prev => prev.filter(id => !visibleSet.has(id)));
                          }
                        }}
                      />
                      <span>全选</span>
                    </label>
                    {selectedCount > 0 && (
                      <>
                        <button
                          type="button"
                          className="btn sm primary chat-flow-stage-btn"
                          disabled={busy}
                          onClick={() => void handleBatchSchedule()}
                        >
                          <Play size={11} />批量排期 ({selectedCount})
                        </button>
                        <button
                          type="button"
                          className="icon-btn chat-flow-clear-sel"
                          aria-label="清空已选"
                          title="清空勾选"
                          onClick={() => setSelectedPoolIds([])}
                        >
                          <X size={12} />
                        </button>
                      </>
                    )}
                  </div>
                )}
                {key === 'schedule' && list.length > 0 && (
                  <button
                    type="button"
                    className="btn sm plain chat-flow-stage-btn"
                    title="复制排期表 Prompt"
                    onClick={() => onCopyPrompt(list.filter(item => !itemExecuting(item, agentSession)))}
                  >
                    <Copy size={12} />Prompt
                  </button>
                )}
              </header>

              {!isCollapsed && (
                <div className="chat-flow-stage-body">
                  {isEmpty ? (
                    <p className="chat-flow-empty">{keyword ? '无匹配条目' : emptyHint}</p>
                  ) : (
                    <>
                      {shown.map(item => {
                        const isExec = itemExecuting(item, agentSession);
                        const activeExec = !!activeAIExecution(item);
                        const failures = unresolvedFailures(item);
                        const highlighted = highlightItemId === item.id;
                        const isSelected = key === 'pool' && selectedPoolIds.includes(item.id);
                        const isInlineEditing = editingId === item.id && !!editDraft;
                        const canInlineEdit = !item.archived && !isExec;

                        return (
                          <article
                            key={item.id}
                            data-flow-item-id={item.id}
                            className={`chat-flow-card${highlighted ? ' highlighted' : ''}${isSelected ? ' selected' : ''}${isInlineEditing ? ' editing' : ''}${key === 'archived' ? ' compact' : ''}`}
                          >
                            <div className="chat-flow-card-top">
                              {key === 'pool' && (
                                <input
                                  type="checkbox"
                                  className="chat-flow-check"
                                  aria-label={`选择排期 ${item.number}`}
                                  checked={isSelected}
                                  disabled={busy}
                                  onClick={e => {
                                    e.stopPropagation();
                                    togglePoolSelect(item.id, e.shiftKey);
                                  }}
                                  onChange={() => { /* controlled via onClick for Shift range selection */ }}
                                />
                              )}
                              <code>{item.number}</code>
                              <span className={`badge ${item.type}`}>{TYPE_LABELS[item.type] || item.type}</span>
                              <span className="priority">{item.priority}</span>
                              {isExec && <span className="status executing">执行中</span>}
                              {item.deferred && !item.archived && <span className="badge improvement">延迟</span>}
                              {key === 'archived' && archivedDate(item) && (
                                <span className="chat-flow-date">{archivedDate(item)}</span>
                              )}
                            </div>

                            {isInlineEditing && editDraft ? (
                              <form
                                className="chat-flow-inline-editor"
                                onSubmit={e => { e.preventDefault(); void saveInlineEdit(item); }}
                                onKeyDown={e => {
                                  if (e.key === 'Escape') { e.preventDefault(); cancelInlineEdit(); }
                                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveInlineEdit(item); }
                                }}
                              >
                                <div className="chat-flow-inline-picks">
                                  <div className="segmented" role="group" aria-label="类型">
                                    {(['feature', 'improvement', 'bug'] as const).map(v => (
                                      <button
                                        key={v}
                                        type="button"
                                        aria-pressed={editDraft.type === v}
                                        className={editDraft.type === v ? 'on' : ''}
                                        onClick={() => setEditDraft({ ...editDraft, type: v })}
                                      >
                                        {TYPE_LABELS[v]}
                                      </button>
                                    ))}
                                  </div>
                                  <div className="segmented" role="group" aria-label="优先级">
                                    {(['P0', 'P1', 'P2'] as const).map(v => (
                                      <button
                                        key={v}
                                        type="button"
                                        aria-pressed={editDraft.priority === v}
                                        className={editDraft.priority === v ? 'on' : ''}
                                        onClick={() => setEditDraft({ ...editDraft, priority: v })}
                                      >
                                        {v}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                                <label className="field chat-flow-inline-field">
                                  <span className="visually-hidden">标题</span>
                                  <input
                                    aria-label="需求标题"
                                    placeholder="标题（选填）"
                                    value={editDraft.title}
                                    onChange={e => setEditDraft({ ...editDraft, title: e.target.value })}
                                  />
                                </label>
                                <label className="field chat-flow-inline-field">
                                  <span className="visually-hidden">需求说明</span>
                                  <textarea
                                    autoFocus
                                    aria-label="需求说明"
                                    rows={3}
                                    placeholder="需求说明"
                                    value={editDraft.body}
                                    onChange={e => setEditDraft({ ...editDraft, body: e.target.value })}
                                  />
                                </label>
                                <label className="field chat-flow-inline-field">
                                  <span className="visually-hidden">验收条件</span>
                                  <textarea
                                    aria-label="验收条件"
                                    rows={2}
                                    placeholder="验收条件（每行一条，选填）"
                                    value={editDraft.criteria}
                                    onChange={e => setEditDraft({ ...editDraft, criteria: e.target.value })}
                                  />
                                </label>
                                <div className="chat-flow-inline-foot">
                                  <input
                                    type="date"
                                    className="gen-date chat-flow-inline-date"
                                    aria-label="计划日期"
                                    value={editDraft.scheduledDate || ''}
                                    onChange={e => setEditDraft({ ...editDraft, scheduledDate: e.target.value })}
                                  />
                                  <div className="chat-flow-inline-actions">
                                    <button type="button" className="btn sm plain" disabled={editSaving} onClick={() => { cancelInlineEdit(); onOpenEditModal(item); }}>
                                      更多
                                    </button>
                                    <button type="button" className="btn sm" disabled={editSaving} onClick={cancelInlineEdit}>
                                      取消
                                    </button>
                                    <button type="submit" className="btn sm primary" disabled={editSaving || busy}>
                                      {editSaving ? '保存中…' : '保存'}
                                    </button>
                                  </div>
                                </div>
                                {editError && <p className="chat-flow-failure" role="alert">{editError}</p>}
                              </form>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="chat-flow-card-text"
                                  title={canInlineEdit ? '点击直接编辑（不离开聊天上下文）' : ((item.title ? item.title + '\n' : '') + (item.body || ''))}
                                  onClick={() => canInlineEdit ? startInlineEdit(item) : onOpenDetail(item)}
                                >
                                  {item.title && <strong>{item.title}</strong>}
                                  <span>{item.body || '暂无详细说明'}</span>
                                </button>

                                {failures.length > 0 && key !== 'archived' && (
                                  <p className="chat-flow-failure">未通过：{failures[0].note}</p>
                                )}

                                <div className="chat-flow-card-actions">
                                  {key === 'pool' && (
                                    <button
                                      type="button"
                                      className="btn sm"
                                      disabled={busy}
                                      onClick={() => void onScheduleItems([item.id])}
                                    >
                                      <Play size={12} />排期
                                    </button>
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
                                        退回
                                      </button>
                                    </>
                                  )}
                                  {key === 'schedule' && isExec && (
                                    <span className="chat-flow-exec-note">
                                      <RefreshCw size={11} className="terminal-loading-spinner" />
                                      {activeExec ? 'AI 独占执行中' : '终端执行中'}
                                    </span>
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
                                  {canInlineEdit && (
                                    <button
                                      type="button"
                                      className="btn sm plain"
                                      title="原地编辑此需求"
                                      onClick={() => startInlineEdit(item)}
                                    >
                                      <Pencil size={12} />编辑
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
                              </>
                            )}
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
