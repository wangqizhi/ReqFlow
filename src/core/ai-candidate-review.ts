import type { AIDraft } from './ai';
import type { ChatCandidate, ChatCandidateReview, ChatMessage, ChatReviewField } from './ai-chat';

export const candidateFields = { title: '标题', body: '正文', type: '需求类型', priority: '优先级', criteria: '验收条件' } as const;
export const candidateKinds = { feature: '新需求', improvement: '优化', bug: '修复' } as Record<string, string>;
export const candidatePriorities = ['P0', 'P1', 'P2'];

export function candidateIssues(item: AIDraft) {
  const required: (keyof AIDraft)[] = [];
  const suggested: (keyof AIDraft)[] = [];
  if (!item.body.trim()) required.push('body');
  if (!Object.hasOwn(candidateKinds, item.type)) required.push('type');
  if (!candidatePriorities.includes(item.priority)) required.push('priority');
  if (!item.title.trim()) suggested.push('title');
  if (!item.criteria.some(criterion => criterion.trim())) suggested.push('criteria');
  return { required, suggested };
}

const fields = Object.keys(candidateFields) as (keyof AIDraft)[];
function same(left: string | string[], right: string | string[]) {
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function compare(before: AIDraft, after: AIDraft): ChatReviewField[] {
  return fields.flatMap<ChatReviewField>(field => {
    if (same(before[field], after[field])) return [];
    if (field === 'criteria') return [{ field, before: before[field], after: after[field] }];
    return [{ field, before: before[field], after: after[field] }];
  });
}

// Once another edit owns a field, a revert must never overwrite that edit.
function supersede(candidate: ChatCandidate, touched: (keyof AIDraft)[], except?: string) {
  return candidate.reviews?.map(review => review.id === except ? review : {
    ...review,
    fields: review.fields.map(change => change.state === 'applied' && touched.includes(change.field)
      ? { ...change, state: 'superseded' as const } : change),
  });
}

export function editCandidate(candidate: ChatCandidate, patch: Partial<AIDraft>): ChatCandidate {
  const item = { ...candidate.item, ...patch };
  return { ...candidate, item, reviews: supersede(candidate, compare(candidate.item, item).map(change => change.field)) };
}

export function mergeCandidateReply(
  sent: ChatCandidate[], current: ChatCandidate[], reply: (AIDraft & { id?: string })[], time: string,
) {
  const baseline = new Map(sent.map(draft => [draft.item.id, draft.item]));
  const candidates = new Map(current.map(draft => [draft.item.id, draft]));
  const changes: NonNullable<ChatMessage['changes']> = [];
  for (const proposed of reply) {
    const before = baseline.get(proposed.id || '');
    if (!before) {
      const item = { ...proposed, id: crypto.randomUUID() };
      candidates.set(item.id, { item, selected: true });
      changes.push({ action: '新增', item, candidateId: item.id });
      continue;
    }
    const draft = candidates.get(before.id);
    if (!draft) continue;
    const compared = compare(before, proposed);
    if (!compared.length) continue;
    const review: ChatCandidateReview = { id: crypto.randomUUID(), time, fields: [] };
    const item = { ...draft.item };
    for (const change of compared) {
      const local = item[change.field];
      if (same(local, change.after) && !same(local, change.before)) {
        review.fields.push({ ...change, state: 'superseded' });
      } else if (!same(local, change.before)) {
        review.fields.push({ ...change, state: 'conflict' });
      } else {
        Object.assign(item, { [change.field]: change.after });
        review.fields.push({ ...change, state: 'applied' });
      }
    }
    const applied = review.fields.filter(change => change.state === 'applied').map(change => change.field);
    candidates.set(item.id, { ...draft, item, reviews: [...(supersede(draft, applied) || []), review] });
    changes.push({ action: '修改', item: proposed, candidateId: item.id, revisionId: review.id });
  }
  return { drafts: [...candidates.values()], changes };
}

export function resolveCandidateReview(candidate: ChatCandidate, id: string, resolution: 'keep' | 'revert' | 'local' | 'ai', field?: keyof AIDraft): ChatCandidate {
  const review = candidate.reviews?.find(value => value.id === id);
  if (!review) return candidate;
  const item = { ...candidate.item };
  const touched: (keyof AIDraft)[] = [];
  let next: ChatCandidateReview | undefined = review;
  if (resolution === 'revert') {
    for (const change of review.fields) {
      if (change.state !== 'applied' || !same(item[change.field], change.after)) continue;
      Object.assign(item, { [change.field]: change.before });
      touched.push(change.field);
    }
    next = undefined;
  } else if (resolution === 'keep') {
    if (review.fields.some(change => change.state === 'conflict')) return candidate;
    next = undefined;
  } else {
    next = { ...review, fields: review.fields.map(change => {
      if (change.field !== field || change.state !== 'conflict') return change;
      if (resolution === 'local') return { ...change, state: 'kept' };
      // Reverting an accepted conflict restores the actual value replaced by AI.
      const before = item[field];
      Object.assign(item, { [field]: change.after });
      touched.push(field);
      return { ...change, before, state: 'applied' } as typeof change;
    }) };
  }
  return { ...candidate, item, reviews: supersede(candidate, touched, id)?.flatMap(value => value.id === id ? next ? [next] : [] : [value]) };
}
