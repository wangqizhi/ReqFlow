import { activeAIExecution, scheduledBatch, type Item, type Project } from '../core/domain';

export type AgentAssignment = { version: number; batchId: string };

export type AgentSession = {
  runId: string;
  open: boolean;
  assignments: Record<string, AgentAssignment>;
  agent: string;
  startedAt: number;
  needsInput?: boolean;
  done?: boolean;
  preserveClaim?: boolean;
};

export function executionDuration(start: string, end = Date.now()) {
  const seconds = Math.max(0, Math.floor((end - Date.parse(start)) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}

function matchesAssignment(item: Item, session: AgentSession, project?: Project) {
  const assignment = session.assignments[item.id];
  if (!assignment || item.archived || assignment.version !== item.version) return false;
  if (item.status === 'pending_verification') return true;
  return !!project && (item.status === 'ready' || item.status === 'in_progress')
    && (item.executor || 'ai') === 'ai' && scheduledBatch(project, item)?.id === assignment.batchId;
}

export function sessionOwnsItem(item: Item, session?: AgentSession, project?: Project) {
  return !!session && !session.done && matchesAssignment(item, session, project);
}

export function itemExecuting(item: Item, session?: AgentSession, project?: Project) {
  return !item.archived && item.status !== 'archived' && item.status !== 'pending_verification'
    && (!!activeAIExecution(item) || sessionOwnsItem(item, session, project));
}

export function canResumeAgent(item: Item, session?: AgentSession, project?: Project) {
  const execution = activeAIExecution(item);
  return !!execution && execution.client !== 'opencode' && !sessionOwnsItem(item, session, project);
}

// REQ-248：同一会话中已有需求转入待验证、但仍有需求停留在执行中时，返回仍需推动的需求。
export function stalledSessionItems(project: Project, session: AgentSession) {
  const owned = project.items.filter(i => matchesAssignment(i, session, project));
  const finished = owned.filter(i => i.status === 'pending_verification');
  const stalled = owned.filter(i => i.status !== 'pending_verification' && (!session.done || !!activeAIExecution(i)));
  return { finished, stalled };
}

export function continuePrompt(stalled: Item[]) {
  const list = stalled.map(i => (i.number || i.id) + (i.title ? ' ' + i.title : '')).join('、');
  return '以下需求仍在执行中：' + list + '。请继续完成这些需求并提交到待验证；如果确实无法完成，请说明原因并结束会话，ReqFlow 会把它们退回排期表。\r';
}
