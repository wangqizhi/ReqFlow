import type { AIDraft } from './ai';

export const chatSources = [
  ['overview', '项目说明'], ['guidance', '引导词与守则'], ['git', '近期 Git 记录'],
  ['requirements', '近期需求'], ['files', '项目文件'], ['images', '图片'],
] as const;
export type ChatSource = typeof chatSources[number][0];
export type ChatSources = Partial<Record<ChatSource, boolean>>;
export type ChatSourceCounts = Partial<Record<ChatSource, number>>;
export type ChatImage = { name: string; size: number; url: string };
export type AIRequirementToolCall = { name: string; operations: ('create' | 'update' | 'list' | 'delete' | 'inspect')[] };
export type ChatPoolAction = {
  id?: string;
  action: 'create' | 'update' | 'delete' | 'inspect';
  ref?: string;
  found?: boolean;
  allowed?: boolean;
  blocked?: boolean;
  blockReason?: string;
  targetId?: string;
  number?: string;
  title?: string;
  stage?: 'pool' | 'schedule' | 'executing' | 'pending_verification' | 'archived';
  stageLabel?: string;
  editable?: boolean;
  before?: AIDraft;
  draft?: AIDraft;
  reason?: string;
  state?: 'pending' | 'applied' | 'blocked' | 'failed' | 'canceled';
  resultNumber?: string;
  resultId?: string;
  error?: string;
};
export type ChatPublishAction = {
  id: string;
  commandText: string;
  script?: string;
  dir?: string;
  configured: boolean;
  alreadyPublished?: boolean;
  pendingItems?: { id: string; number: string; title?: string }[];
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'unconfigured' | 'forwarded';
  error?: string;
  output?: string;
  candidateId?: string;
};
/** REQ-319：本轮回复实际使用的模型供应商与模型。 */
export type ChatModelInfo = { provider: string; model: string; kind?: 'api' | 'cli'; host?: string; reasoningEffort?: string };
export const chatModelLabel = (info: ChatModelInfo) => [info.provider, info.model].filter(Boolean).join(' / ') + (info.reasoningEffort ? ` · ${info.reasoningEffort}` : '');
export type DirectRequirementStage = 'pool' | 'schedule' | 'executing' | 'pending_verification' | 'archived' | 'removed';
export type ChatMessage = {
  role: 'user' | 'assistant'; content: string; time?: string; images?: ChatImage[]; reasoning?: string; model?: ChatModelInfo;
  toolCalls?: AIRequirementToolCall[]; changes?: { action: '新增' | '修改'; item: AIDraft; candidateId?: string; revisionId?: string; proposal?: boolean }[];
  directRequirement?: {
    id: string;
    number: string;
    stage?: DirectRequirementStage;
    previousStage?: DirectRequirementStage;
    updatedAt?: string;
  };
  poolActions?: ChatPoolAction[];
  publishAction?: ChatPublishAction;
  promptTemplate?: { id: string; name: string; content: string; saved?: boolean };
  sourceCounts?: ChatSourceCounts;
  interrupted?: boolean;
};
export type ChatReviewField =
  | { field: 'title' | 'body' | 'type' | 'priority'; before: string; after: string }
  | { field: 'criteria'; before: string[]; after: string[] };
export type ChatFieldChange = ChatReviewField & { state: 'applied' | 'conflict' | 'superseded' | 'kept' };
export type ChatCandidateReview = { id: string; time: string; fields: ChatFieldChange[] };
export type ChatCandidateItem = AIDraft & { id: string; creationUsage?: { turnId: string; model: string; reasoningEffort?: string; inputTokens: number; outputTokens: number } };
export type ChatCandidate = { item: ChatCandidateItem; selected: boolean; reviews?: ChatCandidateReview[] };
export type ChatSubmissionReceipt = { id: string; number: string };
export type ChatDraft = {
  id: string; input: string; images: ChatImage[]; messages: ChatMessage[]; drafts: ChatCandidate[];
  outgoing?: ChatMessage; queued?: boolean; usage?: ChatUsage;
  activeCandidate?: string; submittedItems?: ChatSubmissionReceipt[];
  proposals?: ChatCandidate[];
};
export type ChatUsage = {
  contextTokens: number; inputTokens: number; outputTokens: number; tps: number; tpm?: number; elapsedMs?: number; estimated: boolean;
  compressedMessages?: number; estimatedTotals?: boolean; partialTotals?: boolean; model?: ChatModelInfo;
};
export type ChatTurnUsage = ChatUsage & { capacity: number };
export type ChatTurn = { session: string; time: string; title: string; messages: ChatMessage[] };
export type ChatHistoryEntry = { id: string; time: string; title: string };
