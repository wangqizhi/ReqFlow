import type { ChatCandidateItem } from './ai-chat';

/** REQ-395：检测聊天输入框是否触发发布指令（自然语言提到「发布」或 /publish）。 */
export function isPublishCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^\/publish$/i.test(trimmed)) return true;
  if (trimmed.startsWith('/')) return false;
  return /发布/.test(trimmed);
}

/** REQ-395：无发布配置时生成待确认入池的候选需求（由用户在聊天勾选列表确认后加入需求池）。 */
export function createPublishConfigCandidate(projectName: string, id = crypto.randomUUID()): ChatCandidateItem {
  return {
    id,
    type: 'improvement',
    priority: 'P1',
    title: '为该项目配置发布脚本',
    body: '为该项目配置发布脚本',
    criteria: [
      `为项目「${projectName || '当前项目'}」提供可执行的发布脚本（默认放置于 scripts/publish.*，或在项目设置「验证与发布」中指定脚本路径）。`,
      '配置完成后，ReqFlow 能自动识别发布配置并在聊天框或 Flow「待验证」处执行发布流程。',
    ],
  };
}
