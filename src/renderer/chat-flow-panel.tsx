import { useEffect, useMemo, useState } from 'react';
import {
  activeAIExecution, compareArchivedItems, scheduledBatch, unresolvedFailures,
  type Item, type Project
} from '../core/domain';
import { localDate } from '../core/dates';
import { itemExecuting, type AgentSession } from './agent-session';
import { Check, ChevronDown, Copy, Play, Plus, RefreshCw, Search, X } from './icons';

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

export interface ChatFlowPanelProps {
  project: Project;
  agentSession?: AgentSession;
  busy: boolean;
  highlightItemId?: string;
  onClearHighlight?: () => void;
  onNewItem(): void;
  onOpenDetail(item: Item): void;
  onScheduleItem(item: Item): void;
  onSubmitVerify(item: Item): void;
  onRevertItem(item: Item): void;
  onVerifyPass(item: Item): void;
  onVerifyFail(item: Item): void;
  onReopenArchived(item: Item): void;
  onCopyPrompt(items: Item[]): void;
}

function archivedDate(item: Item) {
  const time = item.history.find(entry => entry.event === '归档')?.time;
  return time && Number.isFinite(Date.parse(time)) ? localDate(new Date(time)) : '';
}

export function ChatFlowPanel({
  project, agentSession, busy, highlightItemId, onClearHighlight,
  onNewItem, onOpenDetail, onScheduleItem, onSubmitVerify, onRevertItem,
  onVerifyPass, onVerifyFail, onReopenArchived, onCopyPrompt
}: ChatFlowPanelProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<StageKey, boolean>>({
    pool: false,
    schedule: false,
    verify: false,
    archived: false,
  });
  const [archivedLimit, setArchivedLimit] = useState(12);

  useEffect(() => {
    setQuery('');
    setArchivedLimit(12);
  }, [project.id]);

  useEffect(() => {
    if (!highlightItemId) return;
    setCollapsed(prev => prev.pool ? { ...prev, pool: false } : prev);
    const frame = requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`.chat-flow-panel [data-flow-item-id="${CSS.escape(highlightItemId)}"]`);
      node?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    const timer = window.setTimeout(() => onClearHighlight?.(), 2400);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [highlightItemId, onClearHighlight]);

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

  const toggleStage = (key: StageKey) => {
    setCollapsed(prev => ({ ...prev, [key]: !prev[key] }));
  };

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
                        return (
                          <article
                            key={item.id}
                            data-flow-item-id={item.id}
                            className={`chat-flow-card${highlighted ? ' highlighted' : ''}${key === 'archived' ? ' compact' : ''}`}
                          >
                            <div className="chat-flow-card-top">
                              <code>{item.number}</code>
                              <span className={`badge ${item.type}`}>{TYPE_LABELS[item.type] || item.type}</span>
                              <span className="priority">{item.priority}</span>
                              {isExec && <span className="status executing">执行中</span>}
                              {item.deferred && !item.archived && <span className="badge improvement">延迟</span>}
                              {key === 'archived' && archivedDate(item) && (
                                <span className="chat-flow-date">{archivedDate(item)}</span>
                              )}
                            </div>

                            <button
                              type="button"
                              className="chat-flow-card-text"
                              title={(item.title ? item.title + '\n' : '') + (item.body || '')}
                              onClick={() => onOpenDetail(item)}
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
                                  onClick={() => onScheduleItem(item)}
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
