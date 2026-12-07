import type { Item, Workspace } from '../core/domain';
import { itemExecuting, type AgentSession } from './agent-session';

export interface TaskCompletionAlertState {
  initialized: boolean;
  startedAtMs: number;
  executingItems: Set<string>;
  notifiedKeys: Set<string>;
}

export function createTaskCompletionAlertState(startedAtMs = Date.now()): TaskCompletionAlertState {
  return {
    initialized: false,
    startedAtMs,
    executingItems: new Set(),
    notifiedKeys: new Set(),
  };
}

export function completionNotificationKey(projectId: string, item: Item): string {
  if (item.aiExecution?.outcome === 'completed') {
    return `${projectId}:${item.id}:${item.aiExecution.runId}:${item.aiExecution.endedAt || item.version}`;
  }
  return `${projectId}:${item.id}:v${item.version}`;
}

/**
 * REQ-394：检测是否有 Agent 任务首次从「执行中」切换到「待验证」。
 * 仅 Agent 任务完成触发（不因启动已有待验证项、手动提交验证或重复刷新再次触发）。
 * 返回本次新完成的任务 key 列表（空数组表示无需闪烁）。
 */
export function detectNewAgentCompletions(
  state: TaskCompletionAlertState,
  workspace: Workspace,
  agentSessions: Record<string, AgentSession>
): string[] {
  const currentExecuting = new Set<string>();
  const newlyCompleted: string[] = [];

  for (const project of workspace.projects || []) {
    const session = agentSessions[project.id];
    for (const item of project.items || []) {
      if (item.archived) continue;
      const itemKey = `${project.id}:${item.id}`;
      if (itemExecuting(item, session, project)) {
        currentExecuting.add(itemKey);
        continue;
      }
      if (item.status !== 'pending_verification') continue;
      const notifyKey = completionNotificationKey(project.id, item);
      if (!state.initialized) {
        // 启动时已处于待验证的需求先登记，避免首次加载误触发闪烁
        state.notifiedKeys.add(notifyKey);
        continue;
      }
      if (state.notifiedKeys.has(notifyKey)) continue;

      const wasExecuting = state.executingItems.has(itemKey);
      const endedMs = Date.parse(item.aiExecution?.endedAt || '');
      const completedAfterStart =
        item.aiExecution?.outcome === 'completed' &&
        Number.isFinite(endedMs) &&
        endedMs >= state.startedAtMs;

      if (wasExecuting || completedAfterStart) {
        state.notifiedKeys.add(notifyKey);
        newlyCompleted.push(notifyKey);
      }
    }
  }

  state.initialized = true;
  state.executingItems = currentExecuting;
  return newlyCompleted;
}
