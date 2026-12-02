import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AIDraft } from '../core/ai';
import type { ChatCandidate, ChatCandidateReview, ChatSubmissionReceipt } from '../core/ai-chat';
import { candidateFields, candidateIssues, candidateKinds, candidatePriorities } from '../core/ai-candidate-review';
import { indexProjectRequirements, similarProjectRequirements } from '../core/ai-candidate-similarity';
import type { Item, Project } from '../core/domain';
import { ChevronDown, FileText, Trash } from './icons';

type Focus = { field?: keyof AIDraft; revision?: string };
type Filter = 'all' | 'selected' | 'incomplete';
type Props = {
  project: Project; drafts: ChatCandidate[]; activeId?: string; focus?: Focus; hidden: boolean;
  disabled: boolean; editingDisabled: boolean; preview: boolean; saving: boolean; session: string; receipts: ChatSubmissionReceipt[];
  select(id: string, focus?: Focus): void; mark(ids: string[], selected: boolean): void;
  update(id: string, patch: Partial<AIDraft>): void; remove(id: string): void;
  review(id: string, revision: string, resolution: 'keep' | 'revert' | 'local' | 'ai', field?: keyof AIDraft): void;
  togglePreview(open: boolean): void; submit(): void; openPool(receipt: ChatSubmissionReceipt): void;
  statusLabel(item: Item): string;
};

function fieldValue(field: keyof AIDraft, value: string | string[]) {
  if (Array.isArray(value)) return value.join('\n');
  return field === 'type' ? candidateKinds[value] || value : value;
}

function changedText(before: string, after: string) {
  const previous = Array.from(before);
  const current = Array.from(after);
  const length = Math.min(previous.length, current.length);
  let prefix = 0;
  while (prefix < length && previous[prefix] === current[prefix]) prefix++;
  let suffix = 0;
  while (suffix < length - prefix && previous.at(-1 - suffix) === current.at(-1 - suffix)) suffix++;
  return [previous, current].map(text => {
    const end = text.length - suffix;
    return <>{text.slice(0, prefix).join('')}<mark>{text.slice(prefix, end).join('')}</mark>{text.slice(end).join('')}</>;
  });
}

function Review({ candidate, review, disabled, resolve }: {
  candidate: ChatCandidate; review: ChatCandidateReview; disabled: boolean;
  resolve(resolution: 'keep' | 'revert' | 'local' | 'ai', field?: keyof AIDraft): void;
}) {
  return <details className="ai-review" data-review={review.id} open>
    <summary>本轮改稿 · {new Date(review.time).toLocaleTimeString()} · {review.fields.length} 个字段</summary>
    {review.fields.map(({ field, state, before, after }) => {
      const previous = fieldValue(field, before);
      const proposed = fieldValue(field, after);
      const [removed, added] = changedText(previous, proposed);
      return <section className="ai-field-change" key={field} aria-label={candidateFields[field]}>
        <strong>{candidateFields[field]}{state === 'conflict' && <span className="ai-review-warning">有冲突</span>}{state === 'superseded' && <span className="muted">已有后续修改</span>}{state === 'kept' && <span className="muted">已保留手工版本</span>}</strong>
        <div className="ai-field-versions">
          <div className="ai-version removed"><span>− 改前</span><pre tabIndex={0}>{previous ? removed : '（空）'}</pre></div>
          <div className="ai-version added"><span>＋ AI 改后</span><pre tabIndex={0}>{proposed ? added : '（空）'}</pre></div>
        </div>
        {(state === 'conflict' || state === 'superseded' || state === 'kept') && <div className="ai-version"><span>当前内容</span><pre tabIndex={0}>{fieldValue(field, candidate.item[field]) || '（空）'}</pre></div>}
        {state === 'conflict' && <div className="ai-chat-actions">
          <button type="button" className="btn sm" disabled={disabled} onClick={() => resolve('local', field)}>保留手工版本</button>
          <button type="button" className="btn sm" disabled={disabled} onClick={() => resolve('ai', field)}>采用 AI 版本</button>
        </div>}
      </section>;
    })}
    <div className="ai-chat-actions">
      <button type="button" className="btn sm" disabled={disabled || review.fields.some(change => change.state === 'conflict')} onClick={() => resolve('keep')}>保留本轮</button>
      <button type="button" className="btn sm" disabled={disabled} onClick={() => resolve('revert')}>撤回本轮</button>
    </div>
  </details>;
}

function CandidateEditor({ candidate, focus, editingDisabled, disabled, update, remove, review }: {
  candidate: ChatCandidate; focus?: Focus; editingDisabled: boolean; disabled: boolean;
  update: Props['update']; remove: Props['remove']; review: Props['review'];
}) {
  const { item, reviews } = candidate;
  const issues = candidateIssues(item);
  const [confirm, setConfirm] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const focused = useRef<Focus>(undefined);
  useLayoutEffect(() => {
    if (!focus || focused.current === focus) return;
    focused.current = focus;
    if (focus?.revision) {
      const target = Array.from(region.current?.querySelectorAll('details[data-review]') || [])
        .find(node => node.getAttribute('data-review') === focus.revision) as HTMLDetailsElement | undefined;
      if (target) target.open = true;
      (target?.querySelector('summary') || region.current?.querySelector('h5'))?.focus();
    } else if (focus?.field) {
      region.current?.querySelector<HTMLElement>(`[data-field="${focus.field}"]`)?.focus();
    } else if (focus) region.current?.querySelector('h5')?.focus();
  }, [focus]);
  function invalid(field: keyof AIDraft) {
    return issues.required.includes(field) ? true : undefined;
  }
  return <div className="ai-candidate-editor" ref={region}>
    <div className="ai-editor-head">
      <h5 tabIndex={-1}>{item.title || '未命名候选'}</h5>
      <button type="button" className="btn sm" disabled={disabled} aria-label={`删除候选 ${item.title || ''}`.trim()} onClick={() => setConfirm(true)}><Trash />删除</button>
    </div>
    {confirm && <div className="ai-chat-confirm" role="group" aria-label="确认删除候选" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setConfirm(false); }
    }}>
      <p>删除此候选？聊天记录仍可查看。</p>
      <div className="ai-chat-actions">
        <button type="button" className="btn sm" onClick={() => setConfirm(false)}>取消</button>
        <button type="button" className="btn sm danger" disabled={disabled} onClick={() => remove(item.id)}>确认删除</button>
      </div>
    </div>}
    <label className="field">标题<input data-field="title" value={item.title} readOnly={editingDisabled} onChange={e => update(item.id, { title: e.target.value })} /></label>
    <label className="field">正文<textarea data-field="body" rows={5} value={item.body} readOnly={editingDisabled} aria-invalid={invalid('body')}
      aria-describedby={invalid('body') ? 'ai-candidate-body-error' : undefined} onChange={e => update(item.id, { body: e.target.value })} /></label>
    {invalid('body') && <p id="ai-candidate-body-error" className="error ai-field-error">请填写候选正文。</p>}
    <div className="ai-draft-options">
      <div className="segmented" role="group" aria-label="需求类型">{Object.entries(candidateKinds).map(([value, label], index) => <button type="button" data-field={index ? undefined : 'type'} className={item.type === value ? 'on' : ''} aria-pressed={item.type === value} disabled={editingDisabled} key={value} onClick={() => update(item.id, { type: value })}>{label}</button>)}</div>
      <div className="segmented" role="group" aria-label="优先级">{candidatePriorities.map((value, index) => <button type="button" data-field={index ? undefined : 'priority'} className={item.priority === value ? 'on' : ''} aria-pressed={item.priority === value} disabled={editingDisabled} key={value} onClick={() => update(item.id, { priority: value })}>{value}</button>)}</div>
    </div>
    <label className="field">验收条件<textarea data-field="criteria" rows={3} value={item.criteria.join('\n')} readOnly={editingDisabled} onChange={e => update(item.id, { criteria: e.target.value.split('\n') })} /></label>
    {reviews?.slice().reverse().map(change => <Review key={change.id} candidate={candidate} review={change} disabled={editingDisabled}
      resolve={(resolution, field) => review(item.id, change.id, resolution, field)} />)}
  </div>;
}

export function AICandidatePanel({ project, drafts, activeId, focus, hidden, disabled, editingDisabled, preview, saving, session, receipts,
  select, mark, update, remove, review, togglePreview, submit, openPool, statusLabel }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const [accepted, setAccepted] = useState<Record<string, string>>({});
  const [original, setOriginal] = useState<Item>();
  const originalTitle = useRef<HTMLHeadingElement>(null);
  const previewTitle = useRef<HTMLHeadingElement>(null);
  const originalTrigger = useRef<HTMLButtonElement>(null);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const located = useRef<Focus>(undefined);
  const selected = drafts.filter(draft => draft.selected);
  const issues = useMemo(() => new Map(drafts.map(({ item }) => [item.id, candidateIssues(item)])), [drafts]);
  const candidates = drafts.filter(draft => filter === 'all' || (filter === 'selected' && draft.selected)
    || (filter === 'incomplete' && !!(issues.get(draft.item.id)!.required.length + issues.get(draft.item.id)!.suggested.length)));
  const candidate = drafts.find(draft => draft.item.id === activeId) || candidates[0] || drafts[0];
  const matched = useMemo(() => {
    if (!preview) return new Map<string, { matches: ReturnType<typeof similarProjectRequirements>; key: string }>();
    const index = indexProjectRequirements(project.items);
    return new Map(drafts.filter(draft => draft.selected).map(({ item }) => {
      const matches = project.aiCandidateReceipts?.[session + '/' + item.id] ? [] : similarProjectRequirements(item, index);
      return [item.id, { matches, key: JSON.stringify([item.title, item.body, matches.map(({ item }) => [item.id, item.version])]) }];
    }));
  }, [preview, drafts, project.items, project.aiCandidateReceipts, session]);
  const unconfirmed = selected.filter(({ item }) => {
    const result = matched.get(item.id);
    return result?.matches.length && accepted[item.id] !== result.key;
  }).length;
  const invalid = selected.filter(({ item }) => issues.get(item.id)!.required.length).length;
  const conflicts = selected.filter(draft => draft.reviews?.some(change => change.fields.some(field => field.state === 'conflict'))).length;
  const limit = selected.length > 20;
  useLayoutEffect(() => {
    if (preview) previewTitle.current?.focus();
    else setOriginal(undefined);
  }, [preview]);
  useLayoutEffect(() => {
    if (original) originalTitle.current?.focus();
  }, [original]);
  useLayoutEffect(() => {
    if (!focus || located.current === focus || !activeId || preview || hidden) return;
    const row = Array.from(list.current?.children || []).find(node => node.getAttribute('data-candidate') === activeId);
    if (!row && filter !== 'all') { setFilter('all'); return; }
    located.current = focus;
    row?.scrollIntoView({ block: 'nearest' });
  }, [focus, activeId, preview, hidden, filter]);

  return <section className={`ai-drafts ai-candidate-pane${hidden ? ' ai-pane-hidden' : ''}`} inert={hidden} aria-label="候选需求">
    <div className="ai-drafts-head"><h4><FileText size={16} />候选需求</h4><span className="muted">已选 {selected.length} / {drafts.length}</span></div>
    <div className="ai-candidate-content">
      <div className={`ai-candidate-review${preview ? ' ai-inactive-view' : ''}`} inert={preview}>
        <div className="ai-candidate-controls">
          <div className="segmented" role="group" aria-label="筛选候选">
            {([['all', '全部'], ['selected', '已选'], ['incomplete', '待补充']] as const).map(([value, label]) =>
              <button type="button" key={value} aria-pressed={filter === value} className={filter === value ? 'on' : ''} onClick={() => setFilter(value)}>{label}</button>)}
          </div>
          <details className="ai-batch" onToggle={event => { if (!candidates.length) event.currentTarget.open = false; }}>
            <summary className="btn sm">批量选择 <ChevronDown size={14} /></summary>
            <div className="ai-option-panel">
              <p className="muted">仅当前筛选的 {candidates.length} 条</p>
              <button type="button" className="btn sm" disabled={editingDisabled || !candidates.some(draft => !draft.selected)} onClick={event => { event.currentTarget.closest('details')!.open = false; mark(candidates.map(draft => draft.item.id), true); }}>勾选筛选结果</button>
              <button type="button" className="btn sm" disabled={editingDisabled || !candidates.some(draft => draft.selected)} onClick={event => { event.currentTarget.closest('details')!.open = false; mark(candidates.map(draft => draft.item.id), false); }}>取消筛选结果勾选</button>
            </div>
          </details>
        </div>
        <div className="ai-draft-list" ref={list} tabIndex={0} aria-label="候选列表">
          {!candidates.length && <p className="settings-hint">{drafts.length ? '当前筛选没有候选。' : '对话生成的候选会出现在这里。'}</p>}
          {candidates.map(({ item, selected, reviews }) => {
            const { required, suggested } = issues.get(item.id)!;
            const title = item.title || '未命名候选';
            const conflict = reviews?.some(change => change.fields.some(field => field.state === 'conflict'));
            return <div className="ai-candidate-row" key={item.id} data-candidate={item.id} data-active={candidate?.item.id === item.id}>
              <input type="checkbox" aria-label={`勾选 ${title}`} checked={selected} disabled={editingDisabled} onChange={event => mark([item.id], event.target.checked)} />
              <button type="button" className="ai-candidate-title" title={title} aria-current={candidate?.item.id === item.id || undefined} onClick={() => select(item.id, {})}>
                <strong>{title}</strong><span>{candidateKinds[item.type]} · {item.priority}{conflict ? ' · 改稿有冲突' : reviews?.length ? ' · 改稿待审阅' : ''}</span>
              </button>
              {required.length > 0 ? <button type="button" className="btn sm ai-issue-required" onClick={() => select(item.id, { field: required[0] })}>缺{candidateFields[required[0]]}</button>
                : suggested.length > 0 && <button type="button" className="btn sm" onClick={() => select(item.id, { field: suggested[0] })}>待补充</button>}
            </div>;
          })}
        </div>
        <div key={candidate?.item.id} className="ai-candidate-detail" aria-label="当前候选详情" tabIndex={0}>
          {candidate ? <CandidateEditor candidate={candidate} focus={!preview && !hidden ? focus : undefined}
            disabled={disabled} editingDisabled={editingDisabled} update={update} remove={remove} review={review} />
            : <div className="ai-chat-intro"><span><FileText size={20} /></span><strong>暂无候选需求</strong></div>}
        </div>
      </div>
      {preview && <div className="ai-submission-view">
        <div className={`ai-submission-content${original ? ' ai-inactive-view' : ''}`} inert={!!original} tabIndex={0} aria-label="入池清单">
          <h5 ref={previewTitle} tabIndex={-1}>入池预览</h5>
          <p className="muted">目标项目 {project.name} · 共 {selected.length} 条</p>
          {!selected.length && <p>当前没有勾选候选。</p>}
          {limit && <p className="error">每次最多提交 20 条，请减少勾选。</p>}
          {selected.map(({ item, reviews }) => {
            const { required, suggested } = issues.get(item.id)!;
            const entry = matched.get(item.id);
            const receipt = project.aiCandidateReceipts?.[session + '/' + item.id];
            const hasConflict = reviews?.some(change => change.fields.some(field => field.state === 'conflict'));
            return <article className="ai-preview-card" key={item.id}>
              <div className="ai-editor-head"><h6>{item.title || '未命名候选'}</h6>
                <button type="button" className="btn sm" disabled={disabled} onClick={() => mark([item.id], false)}>移出本次提交</button>
              </div>
              <p className="muted">{candidateKinds[item.type]} · {item.priority}</p>
              {receipt && <p role="status">本次候选已写入为 {receipt.number}，确认后继续审阅。</p>}
              {item.body && <p className="ai-preview-excerpt" tabIndex={item.body.length > 90 ? 0 : undefined}>{item.body}</p>}
              {required.map(field => <button className="btn sm ai-issue-required" type="button" key={field} onClick={() => select(item.id, { field })}>填写{candidateFields[field]}</button>)}
              {suggested.length > 0 && <p className="ai-preview-suggested">建议补充 {suggested.map(field => candidateFields[field]).join('、')} <button type="button" className="btn sm" onClick={() => select(item.id, { field: suggested[0] })}>编辑</button></p>}
              {hasConflict && <button type="button" className="btn sm ai-issue-required" onClick={() => select(item.id, { revision: reviews!.findLast(change => change.fields.some(field => field.state === 'conflict'))!.id })}>处理改稿冲突</button>}
              {!!entry?.matches.length && <div className="ai-similar">
                <strong>本项目相似需求</strong>
                {entry.matches.map(({ item: match, score, evidence }) => <div className="ai-match" key={match.id}>
                  <button type="button" className="btn sm" onClick={event => { originalTrigger.current = event.currentTarget; setOriginal(match); }}>{match.number} · 查看原需求</button>
                  <span>{statusLabel(match)} · {score >= 0.8 ? '高度相似' : '内容相近'}</span>
                  {match.title && <strong>{match.title}</strong>}
                  <p>{evidence.join(' · ')}</p>
                </div>)}
                <label><input type="checkbox" disabled={disabled} checked={accepted[item.id] === entry.key} onChange={event => {
                  const checked = event.target.checked;
                  setAccepted(previous => ({ ...previous, [item.id]: checked ? entry.key : '' }));
                }} />仍然创建此候选</label>
              </div>}
            </article>;
          })}
        </div>
        {original && <div className="ai-submission-content ai-original" tabIndex={0} aria-label="原需求" onKeyDown={event => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          setOriginal(undefined);
          requestAnimationFrame(() => originalTrigger.current?.focus());
        }}>
          <button type="button" className="btn sm" onClick={() => { setOriginal(undefined); requestAnimationFrame(() => originalTrigger.current?.focus()); }}>返回入池预览</button>
          <h5 tabIndex={-1} ref={originalTitle}>{original.number} {original.title}</h5>
          <p className="muted">{statusLabel(original)} · {candidateKinds[original.type]} · {original.priority}</p>
          <p className="detail-body">{original.body || '暂无正文'}</p>
          {original.criteria.length > 0 && <><strong>验收条件</strong><ul>{original.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul></>}
        </div>}
      </div>}
    </div>
    {receipts.length > 0 && <div className="ai-candidate-receipts" role="group" aria-label="入池结果">
      <span role="status">已入池 {receipts.length} 条</span>{receipts.map(receipt => <button key={receipt.id} type="button" className="btn sm" disabled={disabled}
        aria-label={`在需求池定位 ${receipt.number}`} onClick={() => openPool(receipt)}>{receipt.number}</button>)}
    </div>}
    <div className="ai-candidate-footer">
      {preview ? <>
        <button type="button" className="btn" disabled={saving} onClick={() => { togglePreview(false); requestAnimationFrame(() => previewTrigger.current?.focus()); }}>返回候选</button>
        <span className="muted">{invalid ? `${invalid} 条缺必填项` : conflicts ? `${conflicts} 条有改稿冲突` : unconfirmed ? `${unconfirmed} 条待确认相似项` : ''}</span>
        <button type="button" className="btn primary" disabled={disabled || !!original || !selected.length || !!invalid || !!conflicts || !!unconfirmed || limit} onClick={submit}>{saving ? '提交中…' : `确认提交 · ${selected.length} 条`}</button>
      </> : <button ref={previewTrigger} type="button" className="btn primary" disabled={disabled || !selected.length} onClick={() => { setAccepted({}); togglePreview(true); }}>预览入池 · {selected.length} 条</button>}
    </div>
  </section>;
}
