import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { defaultChatContextTokens, type AIDraft, type AISettings } from '../core/ai';
import {
  chatModelLabel, chatSources,
  type ChatCandidate as Draft, type ChatCandidateItem, type ChatHistoryEntry,
  type ChatImage, type ChatMessage as Message, type ChatPoolAction, type ChatPublishAction,
  type ChatSource, type ChatSourceCounts, type ChatSubmissionReceipt, type DirectRequirementStage
} from '../core/ai-chat';
import { candidateKinds, mergeCandidateReply } from '../core/ai-candidate-review';
import { createPublishConfigCandidate, isPublishCommand } from '../core/chat-publish';
import { activeAIExecution, pendingVerificationPublished, scheduledBatch, unresolvedFailures, type Item, type Project } from '../core/domain';
import { itemExecuting, sessionOwnsItem, type AgentSession } from './agent-session';
import { agentName } from './assignment';
import { bridge, type FileEntry } from './api';
import { useAIChatSession } from './ai-chat-session';
import { ChatFlowPanel } from './chat-flow-panel';
import { isSSH } from './ssh-directory';
import {
  BarChart, Check, CheckSquare, ChevronDown, ChevronRight, Cpu, Eye, FileText, Folder, FolderOpen, History, ImageIcon,
  Layers, Plus, RefreshCw, Rocket, Send, Settings, ShieldAlert, Square, Terminal, Trash, Wand, X
} from './icons';
import { renderMarkdown } from './markdown';

export type ChatItemPatch = {
  title: string;
  body: string;
  type: string;
  priority: string;
  criteria: string;
  scheduledDate?: string;
};

const MENTION_MAX_ITEMS = 30;
const MENTION_SCAN_LIMIT = 800;
const MENTION_MAX_DEPTH = 4;
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'release', 'out', 'tmp', 'build',
  '.next', '.nuxt', '.cache', '.turbo', 'coverage', '__pycache__', 'target', 'vendor',
]);
const projectFilesCache = new Map<string, FileEntry[]>();

async function loadProjectFiles(root: string): Promise<FileEntry[]> {
  const cached = projectFilesCache.get(root);
  if (cached) return cached;
  if (!bridge.listDir) return [];
  const results: FileEntry[] = [];
  const queue: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }];
  while (queue.length > 0 && results.length < MENTION_SCAN_LIMIT) {
    const current = queue.shift()!;
    const res = await bridge.listDir(root, current.rel).catch(() => ({ ok: false as const, error: '' }));
    if (!res.ok) continue;
    for (const entry of res.entries) {
      if (entry.hidden || entry.name.startsWith('.')) continue;
      if (entry.dir) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (current.depth < MENTION_MAX_DEPTH) {
          queue.push({ rel: entry.rel, depth: current.depth + 1 });
        }
      } else {
        results.push(entry);
        if (results.length >= MENTION_SCAN_LIMIT) break;
      }
    }
  }
  projectFilesCache.set(root, results);
  return results;
}

function detectAtMention(value: string, caret: number): { query: string; start: number } | null {
  const before = value.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  const query = before.slice(at + 1);
  if (/[\s@]/.test(query)) return null;
  if (at > 0 && /[A-Za-z0-9]/.test(before[at - 1])) return null;
  return { query, start: at };
}

function detectSlashCommand(value: string, caret: number): string | null {
  const before = value.slice(0, caret);
  if (!before.startsWith('/')) return null;
  if (/\s/.test(before)) return null;
  return before.slice(1).toLowerCase();
}

type SlashCommandId = 'new' | 'history' | 'publish';
const SLASH_COMMANDS: readonly { id: SlashCommandId; name: string; keywords: readonly string[]; title: string; description: string }[] = [
  { id: 'publish', name: '/publish', keywords: ['publish', 'release', '发布'], title: '发布项目', description: '检测当前项目发布配置，有配置时确认后执行发布，无配置则生成配置需求' },
  { id: 'history', name: '/history', keywords: ['history', 'ls', '历史'], title: '历史会话', description: '查看并切换该项目的历史对话记录' },
  { id: 'new', name: '/new', keywords: ['new', 'clear', '新建'], title: '新建会话', description: '清空当前草稿并开启新对话，旧会话仍保留在历史中' },
];

// REQ-371：思考模式默认显示一行，提供展开/收起按钮
function previewReasoningLine(text: string, live: boolean) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  return live ? lines[lines.length - 1] : lines[0];
}

function ChatReasoningBlock({ text, live = false }: { text: string; live?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (live && expanded && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [live, expanded, text]);

  const preview = previewReasoningLine(text, live);
  return (
    <div className={`chat-reasoning${live ? ' live' : ''}${expanded ? ' expanded' : ' collapsed'}`}>
      <div className="chat-reasoning-row">
        <span className="chat-reasoning-tag">{live ? '思考中' : '思考过程'}</span>
        {!expanded && <span className="chat-reasoning-preview" title={preview}>{preview}</span>}
        {expanded && <span className="muted chat-reasoning-count">· {text.length} 字</span>}
        <button
          type="button"
          className="btn sm plain chat-reasoning-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          <ChevronDown size={12} className={expanded ? 'open' : ''} />
          {expanded ? '收起' : '展开'}
        </button>
      </div>
      {expanded && (
        <div className="chat-reasoning-body" ref={bodyRef}>{text}</div>
      )}
    </div>
  );
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const TOOL_ACTIONS: Record<string, string> = {
  create: '新增需求',
  update: '修改需求',
  list: '查看建议',
  delete: '删除需求',
  inspect: '查看状态',
};
const POOL_ACTION_LABELS: Record<ChatPoolAction['action'], string> = {
  create: '新增需求',
  update: '修改需求',
  delete: '删除需求',
  inspect: '需求状态',
};
const REQ_NUMBER_RE = /\bREQ-\d+\b/gi;
const CONTEXT_REFRESH_MS = 25 * 60 * 1000;
const PROFILE_STORAGE_KEY = 'reqflow-chat-mode-profile';
const SPLIT_WIDTH_KEY = 'reqflow-chat-mode-flow-width';
const FLOW_COLLAPSED_KEY = 'reqflow-chat-mode-flow-collapsed';

const PROGRESS_LABELS: Record<string, string> = {
  context: '正在准备项目上下文…',
  request: '正在连接模型…',
  response: '等待模型输出…',
  reasoning: '正在思考…',
  reply: '正在撰写回复…',
  tools: '正在整理需求列表…',
  draft: '正在提炼需求条目…',
  retry: '正在切换兼容模式…',
};

const CLI_DISPLAY_NAMES: Record<string, string> = {
  codex: 'Codex CLI',
  zcode: 'ZCode CLI',
  pi: 'Pi CLI',
  claude: 'Claude Code CLI',
};

type TurnMetric = {
  at: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  tpm: number;
  tps: number;
};

type MarkdownBlock =
  | { kind: 'md'; content: string }
  | { kind: 'checklist'; items: { key: string; checked: boolean; text: string }[] };

function splitChecklistBlocks(source: string, messageIndex: number): MarkdownBlock[] {
  if (!source) return [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let mdBuf: string[] = [];
  let checkBuf: { key: string; checked: boolean; text: string }[] = [];
  let inFence = false;
  let itemSeq = 0;

  const flushMd = () => {
    if (mdBuf.length) {
      blocks.push({ kind: 'md', content: mdBuf.join('\n') });
      mdBuf = [];
    }
  };
  const flushCheck = () => {
    if (checkBuf.length) {
      blocks.push({ kind: 'checklist', items: checkBuf });
      checkBuf = [];
    }
  };

  for (const line of lines) {
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      flushCheck();
      inFence = !inFence;
      mdBuf.push(line);
      continue;
    }
    const taskMatch = !inFence ? line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/) : null;
    if (taskMatch) {
      flushMd();
      checkBuf.push({
        key: `${messageIndex}:${itemSeq++}`,
        checked: taskMatch[1].toLowerCase() === 'x',
        text: taskMatch[2].trim(),
      });
    } else {
      flushCheck();
      mdBuf.push(line);
    }
  }
  flushMd();
  flushCheck();
  return blocks;
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2).replace(/\.?0+$/, '')}k`;
  return Math.round(value).toLocaleString();
}

function profileLabel(profile: AISettings): { title: string; short: string; detail: string } {
  if (profile.kind === 'cli') {
    const provider = CLI_DISPLAY_NAMES[profile.cli || ''] || profile.cli || 'CLI';
    const model = profile.model || '默认模型';
    const effort = profile.reasoningEffort && profile.reasoningEffort !== 'none' ? ` · ${profile.reasoningEffort}` : '';
    return { title: `${provider} / ${model}${effort}`, short: profile.model || provider, detail: '本地 CLI' };
  }
  let host = '';
  try {
    if (profile.url) host = new URL(profile.url).host;
  } catch { /* ignore */ }
  const provider = profile.provider || host || 'API';
  const model = profile.model || '未填模型';
  const effort = profile.reasoningEffort && profile.reasoningEffort !== 'none' ? ` · ${profile.reasoningEffort}` : '';
  return { title: `${provider} / ${model}${effort}`, short: profile.model || provider, detail: host || (profile.format === 'anthropic' ? 'Anthropic' : 'OpenAI') };
}

function normalizeProfiles(settings: AISettings | null): { list: AISettings[]; activeId: string } {
  if (!settings) return { list: [], activeId: '' };
  if (settings.profiles && settings.profiles.length > 0) {
    return { list: settings.profiles, activeId: settings.activeProfileId || settings.profiles[0].id || '' };
  }
  const fallbackId = settings.id || 'default';
  return { list: [{ ...settings, id: fallbackId }], activeId: fallbackId };
}

export type ChatTerminalView = 'docked' | 'chat' | 'terminal';

export interface ChatModeProps {
  project: Project;
  agentSession?: AgentSession;
  busy: boolean;
  onInsertItems(session: string, items: ChatCandidateItem[]): Promise<ChatSubmissionReceipt[]>;
  onQuickAddItem(body: string, title?: string, draft?: Partial<AIDraft>): Promise<ChatSubmissionReceipt | null>;
  onUpdateItem(id: string, patch: ChatItemPatch): Promise<boolean>;
  onDeleteItem(id: string): Promise<boolean>;
  onOpenSettings(): void;
  onOpenProjectSettings(): void;
  onSaveProjectDescription(description: string): Promise<boolean>;
  onOpenProjectRules?(): void;
  onOpenDetail(item: Item): void;
  onOpenEditModal(item: Item): void;
  onMoveItem(item: Item): void;
  onDeferItem(item: Item): void;
  onRequestDelete(item: Item): void;
  onReview(items: Item[]): void;
  onCreateItem(body: string, images: ChatImage[]): Promise<Item | undefined>;
  templateActions: { id: string; label: string; run(): void }[];
  onConfigureTemplates(): void;
  onSavePromptTemplate(template: { name: string; content: string }): Promise<boolean>;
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
  publishCanStop?: boolean;
  publishStep?: string;
  publishResult?: { ok: boolean; output: string; error?: string } | null;
  onPublish(): void;
  onDetectPublishScript?: () => Promise<{ script: string; dir: string; ssh: boolean }>;
  onExecutePublish?: (script: string) => Promise<{ ok: boolean; output: string; error?: string } | undefined>;
  onStopPublish?: () => Promise<void> | void;
  terminalSlot?: ReactNode;
  terminalView: ChatTerminalView;
  onSelectTerminalView(view: ChatTerminalView): void;
  terminalPanelOpen: boolean;
  notify(text: string, kind?: 'ok' | 'err'): void;
}

const DIRECT_STAGE_LABELS: Record<DirectRequirementStage, string> = {
  pool: '需求池',
  schedule: '排期表',
  executing: '执行中',
  pending_verification: '待验证',
  archived: '已归档',
  removed: '已删除',
};

const DIRECT_STAGE_ORDER: readonly DirectRequirementStage[] = [
  'executing', 'pending_verification', 'schedule', 'pool', 'archived', 'removed',
];

function StageStatusIcon({ stage, size = 12 }: { stage: DirectRequirementStage; size?: number }) {
  if (stage === 'pool') return <Layers size={size} />;
  if (stage === 'schedule') return <History size={size} />;
  if (stage === 'executing') return <RefreshCw size={size} className="terminal-loading-spinner" />;
  if (stage === 'pending_verification') return <Eye size={size} />;
  if (stage === 'archived') return <Check size={size} />;
  return <Trash size={size} />;
}

function getLiveStage(project: Project, item: Item, agentSession?: AgentSession) {
  if (item.archived) return { key: 'archived' as const, label: '已归档', editable: false };
  if (itemExecuting(item, agentSession, project)) return { key: 'executing' as const, label: '执行中', editable: false };
  if (item.status === 'pending_verification') return { key: 'pending_verification' as const, label: '待验证', editable: false };
  if (item.status === 'in_progress' || (item.status === 'ready' && !!scheduledBatch(project, item))) {
    return { key: 'schedule' as const, label: '排期表', editable: false };
  }
  return { key: 'pool' as const, label: '需求池', editable: true };
}

function getExecutingAgentLabel(project: Project, item: Item, agentSession?: AgentSession): string {
  const activeExec = activeAIExecution(item);
  if (activeExec) return agentName(activeExec.client);
  if (agentSession && sessionOwnsItem(item, agentSession, project)) return agentName(agentSession.agent);
  return '';
}

function SubmittedChatRequirement({
  item, stage, agentLabel, previousStage, updatedAt, recentlyUpdated, direct,
  onLocate, onSchedule, onDelete, onRevert, busy
}: {
  item: Item;
  stage: ReturnType<typeof getLiveStage>;
  agentLabel?: string;
  previousStage?: DirectRequirementStage;
  updatedAt?: string;
  recentlyUpdated?: boolean;
  direct?: boolean;
  onLocate(): void;
  onSchedule(): void;
  onDelete(): void;
  onRevert(): void;
  busy: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = item.title.trim() || item.body.trim();
  const criteria = item.criteria.filter(Boolean);
  const failures = unresolvedFailures(item);
  const stageText = stage.key === 'executing' && agentLabel ? `${stage.label} · ${agentLabel}` : stage.label;
  const formattedUpdatedAt = updatedAt && Number.isFinite(Date.parse(updatedAt))
    ? new Date(updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
  return <div
    className={`chat-req-item submitted chat-submitted-requirement stage-${stage.key}${direct ? ' is-direct' : ''}${recentlyUpdated ? ' is-updated' : ''}`}
    data-stage={stage.key}
  >
    <div className="chat-submitted-line">
      <span
        className={`chat-req-stage-badge stage-${stage.key}`}
        title={previousStage && previousStage !== stage.key ? `状态更新：${DIRECT_STAGE_LABELS[previousStage]} → ${stage.label}` : `当前状态：${stageText}`}
      >
        <StageStatusIcon stage={stage.key} size={12} />
        <span>{stage.label}</span>
      </span>
      <code className="chat-req-number">{item.number}</code>
      <button type="button" className="chat-req-item-title" title={`${item.number} · ${stageText}，点击定位\n${label}`} onClick={onLocate}>{label}</button>
      <div className="chat-submitted-actions">
        {stage.key === 'pool' ? <>
          <button type="button" className="btn sm" disabled={busy} onClick={onSchedule}>排期</button>
          <button type="button" className="btn sm" disabled={busy} onClick={onDelete}>删除</button>
        </> : stage.key === 'schedule' ? (
          <button type="button" className="btn sm" disabled={busy} title="退回需求池后可以重新排期或删除" onClick={onRevert}>退回需求池</button>
        ) : stage.key === 'executing' && agentLabel ? (
          <span className="chat-req-agent-tag" title={`${agentLabel} 正在执行`}>{agentLabel}</span>
        ) : null}
        <button type="button" className="btn sm plain" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开'}</button>
      </div>
    </div>
    {direct && previousStage && previousStage !== stage.key && (
      <div className="chat-req-status-trail" aria-label="状态更新记录">
        <span className="chat-req-status-trail-dot" aria-hidden="true" />
        <span>状态更新：{DIRECT_STAGE_LABELS[previousStage]} → {stage.label}{stage.key === 'executing' && agentLabel ? `（${agentLabel}）` : ''}</span>
        {formattedUpdatedAt && <time dateTime={updatedAt}>{formattedUpdatedAt}</time>}
      </div>
    )}
    {expanded && <div className="chat-submitted-details">
      <div className="chat-req-item-meta">
        <span>{item.number} · {stageText}</span>
        <span className={`badge ${item.type}`}>{candidateKinds[item.type] || item.type}</span>
        <span className="priority">{item.priority}</span>
        {formattedUpdatedAt && <span className="muted">更新于 {formattedUpdatedAt}</span>}
      </div>
      <p className="chat-req-item-body">{item.body}</p>
      {criteria.length > 0 && <ul>{criteria.map((entry, index) => <li key={index}>{entry}</li>)}</ul>}
      {failures.length > 0 && (
        <p className="chat-req-failure-note"><ShieldAlert size={12} /><span>最近退回：{failures[failures.length - 1].note}</span></p>
      )}
    </div>}
  </div>;
}

function ChatPromptTemplateCard({ template, onSave }: { template: NonNullable<Message['promptTemplate']>; onSave(): Promise<void> }) {
  const [saving, setSaving] = useState(false);
  return <div className="chat-prompt-template">
    <div className="chat-req-checklist-head"><strong><FileText size={14} />{template.name}</strong>
      {template.saved ? <span className="muted">模板已保存</span> : <button type="button" className="btn sm" disabled={saving} onClick={async () => {
        setSaving(true);
        try { await onSave(); } finally { setSaving(false); }
      }}>{saving ? '保存中…' : '保存为模板'}</button>}
    </div>
    <pre>{template.content}</pre>
  </div>;
}

function ChatHistoryDrawer({ projectId, onClose }: { projectId: string; onClose(): void }) {
  const [entries, setEntries] = useState<ChatHistoryEntry[]>([]);
  const [active, setActive] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const res = await bridge.listAIChatHistory?.(projectId);
        if (!res?.ok) throw Error(res?.error || '本地历史记录不可用');
        if (alive) {
          const list = res.entries || [];
          setEntries(list);
          if (list.length > 0) setActive(list[0].id);
        }
      } catch (e) {
        if (alive) setError(`无法读取聊天历史：${(e as Error).message}`);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [projectId]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const res = await bridge.readAIChatHistory?.(projectId, active);
        if (!res?.ok) throw Error(res?.error || '本地历史记录不可用');
        if (alive) setMessages(res.messages || []);
      } catch (e) {
        if (alive) setError(`无法读取这段对话：${(e as Error).message}`);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [projectId, active]);

  return (
    <div className="chat-history-view">
      <div className="chat-history-bar">
        <strong><History size={15} />历史会话记录</strong>
        <button type="button" className="btn sm" onClick={onClose}>返回当前对话</button>
      </div>
      <div className="chat-history-split">
        <nav className="chat-history-sessions" aria-label="历史会话列表">
          {!loading && !entries.length && <p className="settings-hint">该项目暂无历史对话。</p>}
          {entries.map(entry => (
            <button
              key={entry.id}
              type="button"
              className={`chat-history-item${active === entry.id ? ' active' : ''}`}
              aria-pressed={active === entry.id}
              onClick={() => setActive(entry.id)}
            >
              <strong>{entry.title || '图片讨论'}</strong>
              <small>{new Date(entry.time).toLocaleString('zh-CN')}</small>
            </button>
          ))}
        </nav>
        <div className="chat-history-messages" role="log" tabIndex={0}>
          {error ? <p className="error" role="alert">{error}</p>
            : loading ? <p className="settings-hint" role="status">正在读取历史消息…</p>
              : !active ? <p className="settings-hint">选择左侧会话查看完整记录。</p> : null}
          {messages.map((msg, idx) => (
            <article key={idx} className={`chat-msg ${msg.role}`}>
              <div className="chat-msg-head">
                <strong>{msg.role === 'user' ? '你' : <><Wand size={14} />需求助手</>}</strong>
                {msg.time && <time dateTime={msg.time}>{new Date(msg.time).toLocaleString('zh-CN')}</time>}
              </div>
              {msg.reasoning && <ChatReasoningBlock text={msg.reasoning} />}
              {msg.content && (
                msg.role === 'user'
                  ? <div className="chat-plain">{msg.content}</div>
                  : <div className="fb-md chat-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }} />
              )}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}

function ChatModeSession({
  project, agentSession, busy, onInsertItems, onQuickAddItem, onUpdateItem, onDeleteItem,
  onOpenSettings, onOpenProjectSettings, onSaveProjectDescription, onOpenProjectRules, onOpenDetail, onOpenEditModal, onMoveItem, onDeferItem, onRequestDelete, onReview, onCreateItem, templateActions, onConfigureTemplates, onSavePromptTemplate, onScheduleItems, scheduleStale, canRescheduleStale, onRescheduleStale, onSubmitVerify,
  onRevertItem, onRevertItems, onReleaseItems, onResumeItem, resuming, onVerifyItems, onVerifyPass, onVerifyFail, onReopenArchived, onCopyPrompt, onOpenAssign,
  publishScript, publishing, publishStopping, publishCanStop, publishStep, publishResult, onPublish,
  onDetectPublishScript, onExecutePublish, onStopPublish,
  terminalSlot, terminalView, onSelectTerminalView, terminalPanelOpen, notify
}: ChatModeProps) {
  const terminalExpanded = terminalView === 'terminal';
  const terminalInChatTabs = terminalPanelOpen && terminalView !== 'docked';
  const { draft, sources, setSources, ready, warning, edit, persist, flush } = useAIChatSession(project.id);
  const { input, images, messages, drafts, outgoing } = draft;
  const [pinCollapsed, setPinCollapsed] = useState(false);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(project.description || '');
  const [savingDesc, setSavingDesc] = useState(false);

  const [aiSettings, setAISettings] = useState<AISettings | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(() => {
    try { return localStorage.getItem(PROFILE_STORAGE_KEY) || ''; } catch { return ''; }
  });
  const [openPopover, setOpenPopover] = useState<'model' | 'tokens' | 'add' | null>(null);
  const [showTemplateMenu, setShowTemplateMenu] = useState(false);
  useEffect(() => { if (openPopover !== 'add') setShowTemplateMenu(false); }, [openPopover]);
  const [showHistory, setShowHistory] = useState(false);

  // REQ-367/374：@ 项目文件搜索与 / 斜杠命令补全（/history /new）
  const [atMention, setAtMention] = useState<{ query: string; start: number; caret: number } | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [suggestDismissed, setSuggestDismissed] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState(0);
  const [projectFiles, setProjectFiles] = useState<FileEntry[] | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);

  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pendingInterrupt, setPendingInterrupt] = useState<{ text: string; images: ChatImage[] } | null>(null);
  const [readingImages, setReadingImages] = useState(false);
  const [error, setError] = useState('');
  const [context, setContext] = useState<{ token: string; counts: ChatSourceCounts; time: number }>();
  const [contextError, setContextError] = useState('');
  const [refreshContext, setRefreshContext] = useState(0);

  const [requestId, setRequestId] = useState('');
  const [progress, setProgress] = useState<{ phase?: string; text?: string; reasoning?: string; reply?: string; startedAt?: number }>({});
  const [elapsedSec, setElapsedSec] = useState(0);
  const [turnMetrics, setTurnMetrics] = useState<TurnMetric[]>([]);
  const [submittingIds, setSubmittingIds] = useState<Set<string>>(() => new Set());
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>({});
  const [mdChecked, setMdChecked] = useState<Record<string, boolean>>({});
  const [mdReceipts, setMdReceipts] = useState<Record<string, ChatSubmissionReceipt>>({});
  const [highlight, setHighlight] = useState<{ id: string }>();
  const setHighlightItemId = (id: string) => setHighlight({ id });
  const [updatedReqIds, setUpdatedReqIds] = useState<Set<string>>(() => new Set());
  const [bumpSeq, setBumpSeq] = useState(0);
  const highlightTimersRef = useRef(new Map<string, number>());
  const summaryCursorRef = useRef<Partial<Record<DirectRequirementStage, number>>>({});
  const [away, setAway] = useState(false);
  const [detectingPublish, setDetectingPublish] = useState(false);
  const [activePublishActionId, setActivePublishActionId] = useState('');
  const activePublishActionRef = useRef('');
  const wasPublishingRef = useRef(!!publishing);

  const [flowWidth, setFlowWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(SPLIT_WIDTH_KEY));
      return Number.isFinite(saved) && saved >= 290 && saved <= 640 ? saved : 390;
    } catch { return 390; }
  });
  const [flowCollapsed, setFlowCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(FLOW_COLLAPSED_KEY) === 'true'; } catch { return false; }
  });

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const popoverPanelRef = useRef<HTMLDivElement>(null);
  const suggestMenuRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const composingRef = useRef(false);
  const activeRef = useRef(true);
  const sendingRef = useRef(false);
  const activeRequestIdRef = useRef('');
  const canceledIdsRef = useRef(new Set<string>());
  const progressSnapshotRef = useRef<{ reasoning?: string; reply?: string }>({});

  const { list: profiles, activeId: defaultProfileId } = useMemo(() => normalizeProfiles(aiSettings), [aiSettings]);
  const effectiveProfile = useMemo(() => {
    if (!profiles.length) return null;
    return profiles.find(item => item.id === selectedProfileId) || profiles.find(item => item.id === defaultProfileId) || profiles[0];
  }, [profiles, selectedProfileId, defaultProfileId]);

  const capacity = aiSettings?.chatContextTokens ?? defaultChatContextTokens;

  // 合并所有结构化候选需求（drafts + proposals），按 ID 索引供消息内勾选列表实时读取
  const candidateById = useMemo(() => {
    const map = new Map<string, ChatCandidateItem>();
    for (const entry of [...(draft.proposals || []), ...(drafts || [])]) {
      map.set(entry.item.id, entry.item);
    }
    return map;
  }, [draft.proposals, drafts]);

  const receiptOf = useCallback((candidateId: string): ChatSubmissionReceipt | undefined => {
    const key = `${draft.id}/${candidateId}`;
    return project.aiCandidateReceipts?.[key];
  }, [project.aiCandidateReceipts, draft.id]);

  // 所有已生成且当前可用的候选条目（用于在底部汇总或检查未入池数量）
  const allCandidates = useMemo(() => {
    const seen = new Set<string>();
    const result: ChatCandidateItem[] = [];
    for (const entry of [...(drafts || []), ...(draft.proposals || [])]) {
      if (!seen.has(entry.item.id)) {
        seen.add(entry.item.id);
        result.push(entry.item);
      }
    }
    return result;
  }, [drafts, draft.proposals]);

  const recent = useMemo(() => messages.filter(message => !message.interrupted && !message.directRequirement), [messages]);
  const previousImages = useMemo(() => recent.findLast(message => message.images?.length)?.images, [recent]);
  const attached = sources.images === false ? [] : images.length ? images : previousImages || [];
  const hasMessage = !!(input.trim() || (sources.images !== false && images.length));
  const conversation = outgoing ? [...messages, { ...outgoing, interrupted: !sending }] : messages;

  // 加载 AI 配置
  useEffect(() => {
    activeRef.current = true;
    const loadSettings = () => {
      void bridge.getAISettings().then(result => {
        if (activeRef.current && result.ok) setAISettings(result.settings);
      }).catch(() => {});
    };
    loadSettings();
    window.addEventListener('focus', loadSettings);
    return () => {
      activeRef.current = false;
      window.removeEventListener('focus', loadSettings);
      if (activeRequestIdRef.current) {
        canceledIdsRef.current.add(activeRequestIdRef.current);
        void bridge.cancelAIRequirements?.(activeRequestIdRef.current).catch(() => {});
      }
    };
  }, []);

  // REQ-365：点击选项浮层以外任意页面区域（含输入框与工具栏空白处）或 Esc 立即关闭浮层
  useEffect(() => {
    if (!openPopover) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (popoverPanelRef.current?.contains(target)) return;
      const trigger = target.closest<HTMLElement>('[data-popover-trigger]');
      if (trigger?.dataset.popoverTrigger === openPopover) return;
      setOpenPopover(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenPopover(null);
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [openPopover]);

  // REQ-367：点击外部关闭 @ 文件搜索 / 斜杠命令候选浮层
  const localRoot = project.dir && !isSSH(project.dir) ? project.dir : '';
  const atOpen = !!atMention && !suggestDismissed;
  const slashMatches = useMemo(() => {
    if (slashQuery === null || suggestDismissed) return [];
    if (!slashQuery) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(cmd =>
      cmd.name.slice(1).startsWith(slashQuery) ||
      cmd.keywords.some(kw => kw.includes(slashQuery)) ||
      cmd.title.includes(slashQuery)
    );
  }, [slashQuery, suggestDismissed]);
  const slashOpen = slashQuery !== null && !suggestDismissed && slashMatches.length > 0;
  const suggestOpen = atOpen || slashOpen;

  useEffect(() => {
    if (!suggestOpen) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (suggestMenuRef.current?.contains(target) || composerRef.current?.contains(target)) return;
      setSuggestDismissed(true);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [suggestOpen]);

  // 按需扫描并缓存当前本地项目文件列表
  useEffect(() => {
    if (!atOpen || !localRoot || projectFiles !== null) return;
    let alive = true;
    setFilesLoading(true);
    void loadProjectFiles(localRoot).then(list => {
      if (alive) setProjectFiles(list);
    }).finally(() => {
      if (alive) setFilesLoading(false);
    });
    return () => { alive = false; };
  }, [atOpen, localRoot, projectFiles]);

  const atMatchedFiles = useMemo(() => {
    if (!atOpen || !projectFiles) return [];
    const q = (atMention?.query || '').toLowerCase();
    if (!q) return projectFiles.slice(0, MENTION_MAX_ITEMS);
    const byNameStart: FileEntry[] = [];
    const byNameInc: FileEntry[] = [];
    const byPathInc: FileEntry[] = [];
    for (const entry of projectFiles) {
      const name = entry.name.toLowerCase();
      const rel = entry.rel.toLowerCase();
      if (name.startsWith(q)) byNameStart.push(entry);
      else if (name.includes(q)) byNameInc.push(entry);
      else if (rel.includes(q)) byPathInc.push(entry);
    }
    return [...byNameStart, ...byNameInc, ...byPathInc];
  }, [atOpen, projectFiles, atMention?.query]);

  const shownFiles = atMatchedFiles.slice(0, MENTION_MAX_ITEMS);
  const hiddenFilesCount = Math.max(0, atMatchedFiles.length - shownFiles.length);

  useEffect(() => { setSuggestIndex(0); }, [atMention?.query, slashQuery]);
  useEffect(() => {
    suggestMenuRef.current?.querySelector('.harness-suggest-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [suggestIndex]);

  function syncShortcuts(nextValue: string, caret: number) {
    const nextSlash = detectSlashCommand(nextValue, caret);
    const nextAt = nextSlash === null ? detectAtMention(nextValue, caret) : null;
    if (nextSlash !== null) {
      if (slashQuery !== nextSlash) { setSuggestDismissed(false); setSuggestIndex(0); }
      setSlashQuery(nextSlash);
      setAtMention(null);
      return;
    }
    setSlashQuery(null);
    if (nextAt) {
      if (atMention?.query !== nextAt.query) { setSuggestDismissed(false); setSuggestIndex(0); }
      setAtMention({ ...nextAt, caret });
    } else {
      setAtMention(null);
    }
  }

  function applyFileMention(entry: FileEntry) {
    const ta = composerRef.current;
    if (!ta || !atMention) return;
    const before = input.slice(0, atMention.start);
    const after = input.slice(atMention.caret);
    const inserted = `@${entry.rel} `;
    edit({ input: before + inserted + after });
    setAtMention(null);
    setSuggestDismissed(true);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = before.length + inserted.length;
      ta.setSelectionRange(pos, pos);
    });
  }

  async function startNewSession(direct = false) {
    if (sending) {
      handleStop();
    }
    try {
      await persist(null);
      setShowHistory(false);
      setAtMention(null);
      setSlashQuery(null);
      setCheckedMap({});
      setMdChecked({});
      setMdReceipts({});
      setTurnMetrics([]);
      if (direct) notify('已开启新会话，旧会话可通过 /history 查看');
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function runSlashCommand(id: SlashCommandId) {
    setOpenPopover(null);
    setAtMention(null);
    setSlashQuery(null);
    setSuggestDismissed(true);
    if (id === 'publish') {
      void handlePublishCommand('/publish');
      return;
    }
    if (id === 'history') {
      edit({ input: '' });
      setShowHistory(true);
      return;
    }
    void startNewSession(true);
  }

  const clearHighlight = useCallback(() => setHighlight(undefined), []);
  const locateFlowItem = useCallback((id: string) => {
    setFlowCollapsed(false);
    setHighlightItemId(id);
  }, []);

  const flashRequirementCards = useCallback((ids: string[], durationMs = 2400) => {
    if (!ids.length) return;
    setUpdatedReqIds(prev => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    for (const id of ids) {
      const prevTimer = highlightTimersRef.current.get(id);
      if (prevTimer) window.clearTimeout(prevTimer);
      const timer = window.setTimeout(() => {
        highlightTimersRef.current.delete(id);
        setUpdatedReqIds(prev => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, durationMs);
      highlightTimersRef.current.set(id, timer);
    }
  }, []);

  useEffect(() => () => {
    highlightTimersRef.current.forEach(timer => window.clearTimeout(timer));
    highlightTimersRef.current.clear();
  }, []);

  // REQ-447：汇总聊天区直接计入的需求，实时追踪状态并在状态变更时自动移至底部，避免旧需求沉底难找
  const directStageEntries = useMemo(() => {
    const entries: { id: string; number: string; stage: DirectRequirementStage; recordedStage?: DirectRequirementStage }[] = [];
    for (const msg of messages) {
      const req = msg.directRequirement;
      if (!req) continue;
      const item = project.items.find(entry => entry.id === req.id);
      const live: DirectRequirementStage = item ? getLiveStage(project, item, agentSession).key : 'removed';
      entries.push({ id: req.id, number: req.number, stage: live, recordedStage: req.stage });
    }
    return entries;
  }, [messages, project, agentSession]);

  useEffect(() => {
    if (!ready || !directStageEntries.length) return;
    let needsBaseline = false;
    const changedIds: string[] = [];
    for (const entry of directStageEntries) {
      if (!entry.recordedStage) needsBaseline = true;
      else if (entry.recordedStage !== entry.stage) changedIds.push(entry.id);
    }
    if (!needsBaseline && !changedIds.length) return;

    const now = new Date().toISOString();
    const changedSet = new Set(changedIds);
    edit(current => {
      const kept: Message[] = [];
      const bumped: Message[] = [];
      for (const msg of current.messages) {
        const req = msg.directRequirement;
        if (!req) {
          kept.push(msg);
          continue;
        }
        const item = project.items.find(entry => entry.id === req.id);
        const live: DirectRequirementStage = item ? getLiveStage(project, item, agentSession).key : 'removed';
        if (!req.stage) {
          kept.push({ ...msg, directRequirement: { ...req, stage: live } });
        } else if (changedSet.has(req.id) && req.stage !== live) {
          bumped.push({
            ...msg,
            directRequirement: {
              ...req,
              previousStage: req.stage,
              stage: live,
              updatedAt: now,
            },
          });
        } else {
          kept.push(msg);
        }
      }
      if (!bumped.length && !needsBaseline) return {};
      return { messages: [...kept, ...bumped] };
    });

    if (changedIds.length) {
      setBumpSeq(v => v + 1);
      flashRequirementCards(changedIds);
    }
  }, [ready, directStageEntries, project, agentSession, flashRequirementCards]);

  const directSummaryGroups = useMemo(() => {
    const grouped = new Map<DirectRequirementStage, string[]>();
    for (const entry of directStageEntries) {
      const list = grouped.get(entry.stage);
      if (list) list.push(entry.id);
      else grouped.set(entry.stage, [entry.id]);
    }
    return DIRECT_STAGE_ORDER
      .map(stage => ({ stage, ids: grouped.get(stage) || [] }))
      .filter(group => group.ids.length > 0);
  }, [directStageEntries]);

  function jumpToDirectStage(stage: DirectRequirementStage, ids: string[]) {
    if (!ids.length) return;
    const prevIdx = summaryCursorRef.current[stage] ?? -1;
    // 从最新（底部）向更早依次循环定位，方便快速查看该状态下的全部需求
    const ordered = [...ids].reverse();
    const nextIdx = (prevIdx + 1) % ordered.length;
    summaryCursorRef.current[stage] = nextIdx;
    const targetId = ordered[nextIdx];
    const node = historyRef.current?.querySelector<HTMLElement>(`[data-direct-req-id="${CSS.escape(targetId)}"]`);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashRequirementCards([targetId], 1800);
    }
  }

  function submittedCard(
    id: string,
    number: string,
    key = id,
    meta?: { direct?: boolean; previousStage?: DirectRequirementStage; updatedAt?: string; recentlyUpdated?: boolean }
  ) {
    const item = project.items.find(entry => entry.id === id);
    if (!item) {
      return <div
        key={key}
        className={`chat-req-item submitted chat-submitted-requirement stage-removed${meta?.direct ? ' is-direct' : ''}${meta?.recentlyUpdated ? ' is-updated' : ''}`}
        data-stage="removed"
      >
        <div className="chat-submitted-line">
          <span className="chat-req-stage-badge stage-removed">
            <StageStatusIcon stage="removed" size={12} />
            <span>已删除</span>
          </span>
          <code className="chat-req-number">{number}</code>
          <span className="chat-req-removed-text">{number} 已移出当前项目或删除</span>
        </div>
      </div>;
    }
    const stage = getLiveStage(project, item, agentSession);
    const agentLabel = stage.key === 'executing' ? getExecutingAgentLabel(project, item, agentSession) : '';
    return <SubmittedChatRequirement key={key} item={item} stage={stage} agentLabel={agentLabel}
      previousStage={meta?.previousStage} updatedAt={meta?.updatedAt} recentlyUpdated={meta?.recentlyUpdated} direct={meta?.direct}
      busy={busy} onLocate={() => locateFlowItem(id)} onDelete={() => onRequestDelete(item)}
      onSchedule={() => void onScheduleItems([id])} onRevert={() => onRevertItem(item)} />;
  }

  function patchPublishAction(actionId: string, patch: Partial<ChatPublishAction>) {
    edit(current => ({
      messages: current.messages.map(msg => (
        msg.publishAction?.id === actionId
          ? { ...msg, publishAction: { ...msg.publishAction, ...patch } }
          : msg
      )),
    }));
  }

  // 当已有发布任务在外部触发运行并在聊天中关联跟踪时，发布结束同步回写卡片状态
  useEffect(() => {
    const prev = wasPublishingRef.current;
    wasPublishingRef.current = !!publishing;
    if (prev && !publishing && activePublishActionRef.current && publishResult) {
      const actionId = activePublishActionRef.current;
      activePublishActionRef.current = '';
      setActivePublishActionId('');
      patchPublishAction(actionId, {
        state: publishResult.ok ? 'succeeded' : 'failed',
        error: publishResult.error,
        output: publishResult.output,
      });
      void flush().catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publishing, publishResult]);

  async function handlePublishCommand(rawText: string) {
    if (detectingPublish || !ready) return;
    const trimmed = rawText.trim();
    if (!trimmed) return;
    setDetectingPublish(true);
    setError('');
    setAtMention(null);
    setSlashQuery(null);
    setSuggestDismissed(true);
    scrollToLatest();

    const userTime = new Date().toISOString();
    const userMsg: Message = { role: 'user', content: trimmed, time: userTime };
    edit({ input: '' });

    try {
      const detected = onDetectPublishScript
        ? await onDetectPublishScript()
        : { script: publishScript || '', dir: project.dir || '', ssh: isSSH(project.dir) };
      if (!activeRef.current) return;

      const replyTime = new Date().toISOString();
      const actionId = crypto.randomUUID();
      const pendingItems = (project.items || [])
        .filter(item => !item.archived && item.status === 'pending_verification')
        .map(item => ({ id: item.id, number: item.number, title: item.title }));
      const alreadyPublished = pendingVerificationPublished(project);

      if (publishing) {
        const publishAction: ChatPublishAction = {
          id: actionId,
          commandText: trimmed,
          script: detected.script || publishScript || undefined,
          dir: detected.dir || project.dir || undefined,
          configured: true,
          alreadyPublished,
          pendingItems,
          state: 'running',
        };
        activePublishActionRef.current = actionId;
        setActivePublishActionId(actionId);
        const assistantMsg: Message = {
          role: 'assistant',
          content: `项目「${project.name}」当前正在执行发布流程，请等待本次发布完成或点击下方按钮中断发布。`,
          publishAction,
          time: replyTime,
        };
        edit(current => ({ messages: [...current.messages, userMsg, assistantMsg] }));
        await flush({ session: draft.id, time: replyTime, title: trimmed, messages: [userMsg, assistantMsg] }).catch(() => {});
        return;
      }

      if (detected.script && detected.dir && !detected.ssh) {
        const publishAction: ChatPublishAction = {
          id: actionId,
          commandText: trimmed,
          script: detected.script,
          dir: detected.dir,
          configured: true,
          alreadyPublished,
          pendingItems,
          state: 'pending',
        };
        const assistantMsg: Message = {
          role: 'assistant',
          content: `已检测到当前项目「${project.name}」的发布配置，请确认以下待执行的发布动作。**点击批准前不会执行发布命令。**`,
          publishAction,
          time: replyTime,
        };
        edit(current => ({ messages: [...current.messages, userMsg, assistantMsg] }));
        await flush({ session: draft.id, time: replyTime, title: trimmed, messages: [userMsg, assistantMsg] }).catch(() => {});
        return;
      }

      const candidate = createPublishConfigCandidate(project.name);
      const reason = !detected.dir
        ? '当前项目尚未关联本地目录'
        : detected.ssh
          ? '当前项目关联的是远程 SSH 目录，暂不支持直接运行本地发布脚本'
          : project.publishScript === ''
            ? '当前项目已在设置中将发布脚本设为「不使用」'
            : '当前项目未检测到发布脚本';
      const publishAction: ChatPublishAction = {
        id: actionId,
        commandText: trimmed,
        dir: detected.dir || undefined,
        configured: false,
        state: 'unconfigured',
        candidateId: candidate.id,
      };
      const assistantMsg: Message = {
        role: 'assistant',
        content: `${reason}。已生成「为该项目配置发布脚本」候选需求，请确认后点击下方「加入需求池」（未确认不会入池）。`,
        changes: [{ action: '新增', item: candidate, candidateId: candidate.id, proposal: true }],
        publishAction,
        time: replyTime,
      };
      edit(current => ({
        messages: [...current.messages, userMsg, assistantMsg],
        proposals: [...(current.proposals || []), { item: candidate, selected: true }],
      }));
      await flush({ session: draft.id, time: replyTime, title: trimmed, messages: [userMsg, assistantMsg] }).catch(() => {});
    } catch (e) {
      setError(`检测发布配置失败：${(e as Error).message || '未知错误'}`);
    } finally {
      if (activeRef.current) setDetectingPublish(false);
    }
  }

  async function approvePublishAction(action: ChatPublishAction) {
    if (!action.script || !onExecutePublish || publishing || activePublishActionRef.current) return;
    activePublishActionRef.current = action.id;
    setActivePublishActionId(action.id);
    patchPublishAction(action.id, { state: 'running', error: undefined, output: undefined });
    try {
      const result = await onExecutePublish(action.script);
      if (!activeRef.current) return;
      if (activePublishActionRef.current === action.id) {
        activePublishActionRef.current = '';
        setActivePublishActionId('');
      }
      if (result) {
        patchPublishAction(action.id, {
          state: result.ok ? 'succeeded' : 'failed',
          error: result.error,
          output: result.output,
        });
      } else {
        patchPublishAction(action.id, {
          state: 'failed',
          error: '发布未启动，请检查项目目录与发布脚本配置',
        });
      }
      void flush().catch(() => {});
    } catch (e) {
      if (activeRef.current) {
        patchPublishAction(action.id, { state: 'failed', error: (e as Error).message || '执行发布脚本失败' });
        void flush().catch(() => {});
      }
    } finally {
      if (activePublishActionRef.current === action.id) activePublishActionRef.current = '';
      if (activeRef.current) setActivePublishActionId(prev => prev === action.id ? '' : prev);
    }
  }

  function cancelPublishAction(actionId: string) {
    patchPublishAction(actionId, { state: 'canceled' });
    void flush().catch(() => {});
  }

  function forwardPublishAsChat(action: ChatPublishAction) {
    if (sending) return;
    patchPublishAction(action.id, { state: 'forwarded' });
    void sendPayload(action.commandText, []);
  }

  // 准备上下文预览（与 ai 讨论需求完全同源）
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    setContext(undefined);
    setContextError('');
    void (async () => {
      try {
        const result = await bridge.prepareAIRequirementContext?.(project.id, sources);
        if (!result?.ok || !result.token) throw Error(result?.error || '上下文预览不可用');
        if (alive) setContext({ token: result.token, counts: result.counts || {}, time: Date.now() });
      } catch (e) {
        if (alive) setContextError((e as Error).message);
      }
    })();
    return () => { alive = false; };
  }, [ready, sources, project.id, refreshContext]);

  // 上下文自动刷新
  useEffect(() => {
    if (!ready || sending) return;
    const delay = contextError ? 15000 : context ? Math.max(1000, context.time + CONTEXT_REFRESH_MS - Date.now()) : 0;
    if (!delay) return;
    const timer = window.setTimeout(() => setRefreshContext(v => v + 1), delay);
    return () => clearTimeout(timer);
  }, [ready, sending, context, contextError]);

  // 流式进度轮询（包含完整思考过程和实时回复）
  useEffect(() => {
    if (!requestId || !bridge.getAIRequirementProgress) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const startMs = Date.now();
    const tick = setInterval(() => {
      if (alive) setElapsedSec(Math.max(0, (Date.now() - startMs) / 1000));
    }, 250);
    async function poll() {
      try {
        const next = await bridge.getAIRequirementProgress!(requestId);
        if (alive && next && (next.phase || next.reasoning || next.reply)) {
          setProgress(next);
          progressSnapshotRef.current = { reasoning: next.reasoning, reply: next.reply };
        }
      } catch { /* ignore transient poll errors */ }
      if (alive) timer = setTimeout(poll, 180);
    }
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [requestId]);

  useLayoutEffect(() => {
    if (!terminalExpanded && historyRef.current && followRef.current) {
      historyRef.current.scrollTop = historyRef.current.scrollHeight;
    }
  }, [messages.length, bumpSeq, sending, progress.reasoning, progress.reply, terminalExpanded]);

  // 输入框自适应高度
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || terminalExpanded) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(168, Math.max(44, el.scrollHeight))}px`;
  }, [input, terminalExpanded]);

  function scrollToLatest() {
    followRef.current = true;
    setAway(false);
    if (historyRef.current) historyRef.current.scrollTop = historyRef.current.scrollHeight;
  }

  function selectProfile(id: string) {
    setSelectedProfileId(id);
    setOpenPopover(null);
    try { localStorage.setItem(PROFILE_STORAGE_KEY, id); } catch { /* ignore */ }
  }

  async function changeSource(key: ChatSource, enabled: boolean) {
    const next = { ...sources, [key]: enabled };
    setContext(undefined);
    setSources(next);
    const res = await bridge.saveAIChatSources?.(project.id, next);
    if (!res?.ok) setError(`来源开关未能保存：${res?.error || '本地设置不可用'}`);
  }

  async function addImages(files: File[]) {
    if (!files.length || readingImages) return;
    setReadingImages(true);
    setError('');
    try {
      if (images.length + files.length > 4) throw Error('每条消息最多插入 4 张图片');
      if (files.some(file => !IMAGE_TYPES.includes(file.type) || !file.size)) throw Error('请选择有效的 PNG、JPEG、WebP 或 GIF 图片');
      if ([...images, ...files].reduce((size, file) => size + file.size, 0) > 5 * 1024 * 1024) throw Error('每条消息的图片总大小不能超过 5 MB');
      const added = await Promise.all(files.map(file => new Promise<ChatImage>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: file.name, size: file.size, url: String(reader.result) });
        reader.onerror = () => reject(Error('读取图片失败，请重新选择'));
        reader.readAsDataURL(file);
      })));
      if (activeRef.current) edit(current => ({ images: [...current.images, ...added] }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReadingImages(false);
    }
  }

  async function freshContext() {
    const res = await bridge.prepareAIRequirementContext?.(project.id, sources);
    if (!res?.ok || !res.token) throw Error(res?.error || '上下文预览不可用');
    if (activeRef.current) setContext({ token: res.token, counts: res.counts || {}, time: Date.now() });
    return res.token;
  }

  async function sendPayload(text: string, sendImages: ChatImage[]) {
    if (sendingRef.current || !ready || !bridge.aiRequirements) return;
    const trimmed = text.trim();
    const usableImages = sources.images === false ? [] : sendImages;
    if (!trimmed && !usableImages.length) return;

    sendingRef.current = true;
    setSending(true);
    setStopping(false);
    setError('');
    setElapsedSec(0);
    setProgress({ phase: 'context' });
    progressSnapshotRef.current = {};

    const id = crypto.randomUUID();
    activeRequestIdRef.current = id;
    setRequestId(id);
    scrollToLatest();

    const available = Math.max(0, 20 - drafts.length);
    const visibleDrafts = available ? [...drafts, ...(draft.proposals || []).slice(-available)] : drafts;

    const message: Message = {
      role: 'user',
      content: trimmed,
      images: usableImages,
      time: new Date().toISOString(),
    };
    const previous = outgoing ? [...messages, { ...outgoing, interrupted: true }] : messages;
    const effectiveImages = usableImages.length ? usableImages : (sources.images === false ? [] : previousImages || []);
    const discussion = recent.map(({ role, content, images: pics }) => ({
      role,
      content: sources.images !== false && pics?.length ? `${content}\n（此消息附有 ${pics.length} 张图片）` : content,
    }));

    edit({
      messages: previous,
      outgoing: message,
      queued: false,
      input: '',
      images: sources.images === false ? sendImages : [],
    });

    const recordCanceled = () => {
      const snap = progressSnapshotRef.current;
      const partialMsgs: Message[] = [{ ...message, interrupted: true }];
      if (snap.reasoning || snap.reply) {
        partialMsgs.push({
          role: 'assistant',
          content: snap.reply ? `${snap.reply}\n\n*（已中断）*` : '*（生成已中断）*',
          reasoning: snap.reasoning || undefined,
          time: new Date().toISOString(),
          interrupted: true,
        });
      }
      edit(current => ({
        outgoing: undefined,
        messages: [...current.messages, ...partialMsgs],
      }));
    };

    try {
      await flush();
      if (!activeRef.current) return;
      if (canceledIdsRef.current.has(id)) {
        recordCanceled();
        return;
      }
      const token = context && Date.now() - context.time <= CONTEXT_REFRESH_MS ? context.token : await freshContext();
      if (!activeRef.current) return;
      if (canceledIdsRef.current.has(id)) {
        recordCanceled();
        return;
      }
      const options = {
        ...(effectiveProfile ? {
          profileId: effectiveProfile.id,
          model: effectiveProfile.model,
          reasoningEffort: effectiveProfile.reasoningEffort,
        } : {}),
        allowPoolMutations: true,
        trackDiscussionUsage: true,
      };

      const call = (ctxToken: string) => bridge.aiRequirements!(
        project.id,
        'chat',
        message.content,
        discussion,
        effectiveImages.map(img => img.url),
        usableImages.length ? 'current' : 'previous',
        visibleDrafts.map(({ item: { creationUsage: _, ...item } }) => item),
        ctxToken,
        id,
        options
      );

      let response = await call(token);
      if (!response?.ok && !response?.canceled && !canceledIdsRef.current.has(id) && /上下文预览已失效/.test(response?.error || '')) {
        const refreshed = await freshContext();
        if (!canceledIdsRef.current.has(id)) response = await call(refreshed);
      }

      if (!activeRef.current) return;

      const wasCanceled = !!response?.canceled || canceledIdsRef.current.has(id);
      if (wasCanceled) {
        recordCanceled();
        return;
      }

      if (!response?.ok) {
        throw Error(response?.error || 'AI 需求仅桌面版可用');
      }

      const replyTime = new Date().toISOString();
      const reported = response.usage;
      let turn: Message[] = [];

      // 处理聊天框直接触发的需求池增删改查：新增与修改在核对锁定边界后自动执行；删除列出详情等待用户确认
      const resolvedPoolActions: ChatPoolAction[] = [];
      for (const rawAct of response.poolActions || []) {
        const entry: ChatPoolAction = { ...rawAct, id: rawAct.id || crypto.randomUUID() };
        if (entry.blocked || entry.allowed === false) {
          entry.state = 'blocked';
          resolvedPoolActions.push(entry);
          continue;
        }
        if (entry.action === 'inspect') {
          entry.state = 'applied';
          resolvedPoolActions.push(entry);
          continue;
        }
        if (entry.action === 'delete') {
          const liveTarget = entry.targetId ? project.items.find(i => i.id === entry.targetId) : undefined;
          if (liveTarget) {
            const live = getLiveStage(project, liveTarget, agentSession);
            entry.stage = live.key;
            entry.stageLabel = live.label;
            entry.editable = live.editable;
            if (!live.editable) {
              entry.blocked = true;
              entry.allowed = false;
              entry.blockReason = `${liveTarget.number} 当前处于「${live.label}」（已排期之后），不可通过聊天删除，请先在右侧 Flow 回退到需求池后再操作。`;
              entry.state = 'blocked';
              resolvedPoolActions.push(entry);
              continue;
            }
          }
          entry.state = 'pending';
          resolvedPoolActions.push(entry);
          continue;
        }
        if (entry.action === 'create' && entry.draft) {
          try {
            const created = await onQuickAddItem(entry.draft.body, entry.draft.title, entry.draft);
            if (created) {
              entry.state = 'applied';
              entry.resultId = created.id;
              entry.resultNumber = created.number;
              entry.number = created.number;
              entry.targetId = created.id;
              entry.stage = 'pool';
              entry.stageLabel = '需求池';
              setHighlightItemId(created.id);
              notify(`已通过聊天新增需求：${created.number}`);
            } else {
              entry.state = 'failed';
              entry.error = '新增需求失败，请点击重试';
            }
          } catch (err) {
            entry.state = 'failed';
            entry.error = (err as Error).message || '新增需求失败';
          }
          resolvedPoolActions.push(entry);
          continue;
        }
        if (entry.action === 'update' && entry.targetId && entry.draft) {
          const liveTarget = project.items.find(i => i.id === entry.targetId);
          if (!liveTarget) {
            entry.state = 'blocked';
            entry.blocked = true;
            entry.blockReason = '目标需求已不存在或已被删除。';
            resolvedPoolActions.push(entry);
            continue;
          }
          const live = getLiveStage(project, liveTarget, agentSession);
          entry.stage = live.key;
          entry.stageLabel = live.label;
          entry.editable = live.editable;
          if (!live.editable) {
            entry.state = 'blocked';
            entry.blocked = true;
            entry.allowed = false;
            entry.blockReason = `${liveTarget.number} 当前处于「${live.label}」（已排期之后），不可通过聊天修改，请先在右侧 Flow 回退到需求池后再操作。`;
            resolvedPoolActions.push(entry);
            continue;
          }
          try {
            const ok = await onUpdateItem(liveTarget.id, {
              title: entry.draft.title,
              body: entry.draft.body,
              type: entry.draft.type,
              priority: entry.draft.priority,
              criteria: entry.draft.criteria.join('\n'),
              scheduledDate: liveTarget.scheduledDate,
            });
            if (ok) {
              entry.state = 'applied';
              entry.resultId = liveTarget.id;
              entry.resultNumber = liveTarget.number;
              setHighlightItemId(liveTarget.id);
              notify(`已通过聊天更新需求：${liveTarget.number}`);
            } else {
              entry.state = 'failed';
              entry.error = '更新需求失败，请点击重试';
            }
          } catch (err) {
            entry.state = 'failed';
            entry.error = (err as Error).message || '更新需求失败';
          }
          resolvedPoolActions.push(entry);
          continue;
        }
        resolvedPoolActions.push(entry);
      }

      if (reported) {
        const tpmValue = reported.tpm ?? Math.round((reported.tps || 0) * 60);
        setTurnMetrics(prev => [...prev.slice(-19), {
          at: Date.now(),
          inputTokens: reported.inputTokens,
          outputTokens: reported.outputTokens,
          elapsedMs: reported.elapsedMs || 1000,
          tpm: tpmValue,
          tps: reported.tps || 0,
        }]);
      }

      edit(current => {
        const existing = new Set(current.drafts.map(candidate => candidate.item.id));
        const combined = [...current.drafts, ...(current.proposals || [])];
        const revision = response.items ? mergeCandidateReply(visibleDrafts, combined, response.items, replyTime) : undefined;
        const changes = revision?.changes.map(change => (
          change.candidateId && !existing.has(change.candidateId) ? { ...change, proposal: true } : change
        ));
        const generatedIds = new Set(changes?.filter(change => change.proposal && change.action === '新增').map(change => change.candidateId));
        const model = response.model?.model;
        const creationUsage = reported && !reported.estimated && model ? {
          turnId: id,
          model,
          reasoningEffort: response.model?.reasoningEffort,
          inputTokens: reported.inputTokens,
          outputTokens: reported.outputTokens,
        } : undefined;

        turn = [
          message,
          {
            role: 'assistant',
            content: response.reply || '',
            reasoning: response.reasoning,
            toolCalls: response.toolCalls,
            changes,
            poolActions: resolvedPoolActions.length ? resolvedPoolActions : undefined,
            promptTemplate: response.promptTemplate ? { id, ...response.promptTemplate } : undefined,
            sourceCounts: response.sourceCounts,
            model: response.model,
            time: replyTime,
          },
        ];

        const prevUsage = current.usage;
        const prevUnavailable = !prevUsage && recent.some(m => m.role === 'assistant');

        return {
          outgoing: undefined,
          messages: [...current.messages, ...turn],
          drafts: revision?.drafts.filter(candidate => existing.has(candidate.item.id)) || current.drafts,
          proposals: revision?.drafts
            .filter(candidate => !existing.has(candidate.item.id))
            .map(candidate => (
              generatedIds.has(candidate.item.id) && creationUsage
                ? { ...candidate, item: { ...candidate.item, creationUsage } }
                : candidate
            )) || current.proposals,
          usage: reported ? {
            contextTokens: reported.contextTokens,
            tps: reported.tps,
            tpm: reported.tpm,
            elapsedMs: reported.elapsedMs,
            estimated: reported.estimated,
            inputTokens: (prevUsage?.inputTokens ?? 0) + reported.inputTokens,
            outputTokens: (prevUsage?.outputTokens ?? 0) + reported.outputTokens,
            compressedMessages: reported.compressedMessages,
            estimatedTotals: prevUsage?.estimatedTotals || reported.estimated,
            partialTotals: prevUsage?.partialTotals || prevUnavailable,
            model: response.model,
          } : prevUsage,
        };
      });

      try {
        await flush({ session: draft.id, time: replyTime, title: message.content || '图片讨论', messages: turn });
      } catch (saveErr) {
        setError(`已收到回复，但历史记录写入失败：${(saveErr as Error).message}`);
      }
    } catch (e) {
      if (!activeRef.current) return;
      if (canceledIdsRef.current.has(id)) {
        recordCanceled();
      } else {
        edit(current => {
          if (current.input || (sources.images !== false && current.images.length)) return { outgoing: undefined };
          return {
            outgoing: undefined,
            input: message.content,
            images: message.images?.length ? message.images : current.images,
          };
        });
        setError(`${(e as Error).message}`);
      }
    } finally {
      canceledIdsRef.current.delete(id);
      if (activeRequestIdRef.current === id) activeRequestIdRef.current = '';
      sendingRef.current = false;
      if (activeRef.current) {
        setSending(false);
        setStopping(false);
        setRequestId('');
        setProgress({});
      }
    }
  }

  // 在当前轮次完全中止后，使用最新渲染状态自动发送待插话消息
  useEffect(() => {
    if (!sending && pendingInterrupt && ready) {
      const queued = pendingInterrupt;
      setPendingInterrupt(null);
      void sendPayload(queued.text, queued.images);
    }
  }, [sending, pendingInterrupt, ready]);

  function handleStop() {
    const id = activeRequestIdRef.current;
    if (!id || stopping) return;
    setStopping(true);
    setPendingInterrupt(null);
    canceledIdsRef.current.add(id);
    void bridge.cancelAIRequirements?.(id).catch(() => {});
  }

  const canCreate = ready && !busy && !readingImages && !detectingPublish && !!input.trim();
  async function createRequirement() {
    if (!canCreate) return;
    const item = await onCreateItem(input.trim(), images);
    if (!item || !activeRef.current) return;
    const now = new Date().toISOString();
    const receipt: Message = {
      role: 'user', time: now, content: item.body,
      directRequirement: { id: item.id, number: item.number, stage: 'pool', updatedAt: now },
    };
    followRef.current = true;
    edit(current => ({
      messages: [...current.messages, receipt],
      input: current.input === input ? '' : current.input,
      images: current.images.filter(image => !images.includes(image)),
    }));
    setAtMention(null);
    setSlashQuery(null);
    setHighlightItemId(item.id);
    flashRequirementCards([item.id], 1600);
    notify(`已创建需求：${item.number}`);
  }

  function handleSubmit() {
    if (readingImages || detectingPublish || !ready) return;
    const trimmedCmd = input.trim().toLowerCase();
    if (!images.length) {
      if (trimmedCmd === '/new') {
        runSlashCommand('new');
        return;
      }
      if (trimmedCmd === '/history') {
        runSlashCommand('history');
        return;
      }
      if (trimmedCmd === '/publish') {
        runSlashCommand('publish');
        return;
      }
      if (!sending && isPublishCommand(input)) {
        void handlePublishCommand(input);
        return;
      }
    }
    if (sending) {
      if (!hasMessage) return;
      // 中断插话：先取消当前正在进行的请求，并排入本次插话消息
      const id = activeRequestIdRef.current;
      setPendingInterrupt({ text: input, images: [...images] });
      edit({ input: '', images: [] });
      setAtMention(null);
      setSlashQuery(null);
      if (id) {
        setStopping(true);
        canceledIdsRef.current.add(id);
        void bridge.cancelAIRequirements?.(id).catch(() => {});
      }
      return;
    }
    if (!hasMessage) return;
    setAtMention(null);
    setSlashQuery(null);
    void sendPayload(input, images);
  }

  async function submitCandidatesToFlow(items: ChatCandidateItem[]) {
    const pending = items.filter(item => !receiptOf(item.id) && !submittingIds.has(item.id));
    if (!pending.length) return;
    setSubmittingIds(prev => {
      const next = new Set(prev);
      pending.forEach(item => next.add(item.id));
      return next;
    });
    setError('');
    try {
      await flush();
      const receipts = await onInsertItems(draft.id, pending);
      if (receipts.length > 0) {
        setHighlightItemId(receipts[receipts.length - 1].id);
        notify(
          receipts.length === 1
            ? `已加入需求池：${receipts[0].number}`
            : `已批量加入 ${receipts.length} 条需求到需求池`
        );
      }
    } catch (e) {
      setError((e as Error).message || '加入需求池失败');
    } finally {
      setSubmittingIds(prev => {
        const next = new Set(prev);
        pending.forEach(item => next.delete(item.id));
        return next;
      });
    }
  }

  async function addChecklistLineToFlow(key: string, text: string) {
    if (mdReceipts[key] || submittingIds.has(key)) return;
    setSubmittingIds(prev => new Set(prev).add(key));
    setError('');
    try {
      const receipt = await onQuickAddItem(text);
      if (receipt) {
        setMdReceipts(prev => ({ ...prev, [key]: receipt }));
        setMdChecked(prev => ({ ...prev, [key]: true }));
        setHighlightItemId(receipt.id);
        notify(`已加入需求池：${receipt.number}`);
      }
    } catch (e) {
      setError((e as Error).message || '加入需求池失败');
    } finally {
      setSubmittingIds(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  function patchPoolAction(msgIndex: number, actionId: string, patch: Partial<ChatPoolAction>) {
    edit(current => ({
      messages: current.messages.map((msg, idx) => {
        if (idx !== msgIndex || !msg.poolActions) return msg;
        return {
          ...msg,
          poolActions: msg.poolActions.map(act => act.id === actionId ? { ...act, ...patch } : act),
        };
      }),
    }));
  }

  async function runPoolAction(msgIndex: number, act: ChatPoolAction) {
    const actionId = act.id || '';
    if (!actionId || submittingIds.has(actionId)) return;
    setSubmittingIds(prev => new Set(prev).add(actionId));
    setError('');
    try {
      if (act.action === 'create' && act.draft) {
        const created = await onQuickAddItem(act.draft.body, act.draft.title, act.draft);
        if (created) {
          patchPoolAction(msgIndex, actionId, {
            state: 'applied', resultId: created.id, resultNumber: created.number,
            number: created.number, targetId: created.id, stage: 'pool', stageLabel: '需求池', error: undefined,
          });
          setHighlightItemId(created.id);
          notify(`已新增需求：${created.number}`);
        } else {
          patchPoolAction(msgIndex, actionId, { state: 'failed', error: '新增失败，请重试' });
        }
        return;
      }
      const liveTarget = act.targetId ? project.items.find(i => i.id === act.targetId) : undefined;
      if (!liveTarget) {
        patchPoolAction(msgIndex, actionId, { state: 'blocked', blocked: true, blockReason: '目标需求已不存在或已被删除。' });
        return;
      }
      const live = getLiveStage(project, liveTarget, agentSession);
      if (!live.editable) {
        patchPoolAction(msgIndex, actionId, {
          state: 'blocked', blocked: true, allowed: false, stage: live.key, stageLabel: live.label, editable: false,
          blockReason: `${liveTarget.number} 当前处于「${live.label}」（已排期之后），不可通过聊天${act.action === 'delete' ? '删除' : '修改'}，请先在右侧 Flow 回退到需求池后再操作。`,
        });
        return;
      }
      if (act.action === 'delete') {
        const ok = await onDeleteItem(liveTarget.id);
        if (ok) {
          patchPoolAction(msgIndex, actionId, { state: 'applied', error: undefined });
          notify(`已从需求池删除 ${liveTarget.number}`);
        } else {
          patchPoolAction(msgIndex, actionId, { state: 'failed', error: '删除失败，请重试' });
        }
        return;
      }
      if (act.action === 'update' && act.draft) {
        const ok = await onUpdateItem(liveTarget.id, {
          title: act.draft.title,
          body: act.draft.body,
          type: act.draft.type,
          priority: act.draft.priority,
          criteria: act.draft.criteria.join('\n'),
          scheduledDate: liveTarget.scheduledDate,
        });
        if (ok) {
          patchPoolAction(msgIndex, actionId, { state: 'applied', resultId: liveTarget.id, resultNumber: liveTarget.number, error: undefined });
          setHighlightItemId(liveTarget.id);
          notify(`已更新需求：${liveTarget.number}`);
        } else {
          patchPoolAction(msgIndex, actionId, { state: 'failed', error: '更新失败，请重试' });
        }
      }
    } catch (e) {
      patchPoolAction(msgIndex, actionId, { state: 'failed', error: (e as Error).message || '操作失败' });
    } finally {
      setSubmittingIds(prev => {
        const next = new Set(prev);
        next.delete(actionId);
        return next;
      });
    }
  }

  // 计算实时 Token / TPM 显示值
  const usage = draft.usage;
  const contextPercent = usage ? (100 * usage.contextTokens) / capacity : 0;
  const { displayTpm, recentWindowTpm } = useMemo(() => {
    const now = Date.now();
    const recentTurns = turnMetrics.filter(m => now - m.at <= 60_000);
    const windowSum = recentTurns.reduce((sum, m) => sum + m.inputTokens + m.outputTokens, 0);
    const latestTurn = turnMetrics.at(-1);
    const turnRate = latestTurn?.tpm ?? usage?.tpm ?? (usage?.tps ? usage.tps * 60 : 0);
    return {
      displayTpm: recentTurns.length > 1 ? Math.max(windowSum, turnRate) : turnRate,
      recentWindowTpm: windowSum,
    };
  }, [turnMetrics, usage]);

  // 拖拽中间分隔条调整右侧 Flow 宽度
  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = flowWidth;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(640, Math.max(290, startW - (ev.clientX - startX)));
      setFlowWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      try { localStorage.setItem(SPLIT_WIDTH_KEY, String(flowWidth)); } catch { /* ignore */ }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // 持久化拖拽后的宽度与折叠状态
  useEffect(() => {
    try { localStorage.setItem(SPLIT_WIDTH_KEY, String(flowWidth)); } catch { /* ignore */ }
  }, [flowWidth]);
  useEffect(() => {
    try { localStorage.setItem(FLOW_COLLAPSED_KEY, String(flowCollapsed)); } catch { /* ignore */ }
  }, [flowCollapsed]);

  const unsubmittedCandidates = allCandidates.filter(item => !receiptOf(item.id));
  const enabledSourceCount = context
    ? chatSources.filter(([key]) => (key === 'images' ? attached.length : context.counts[key] || 0) > 0).length
    : 0;
  const activeProfileInfo = effectiveProfile ? profileLabel(effectiveProfile) : null;

  return (
    <div
      className={`chat-mode-grid${flowCollapsed ? ' flow-collapsed' : ''}`}
      style={{ gridTemplateColumns: flowCollapsed ? 'minmax(0, 1fr) 6px' : `minmax(0, 1fr) 6px ${flowWidth}px` }}
    >
      <section className="chat-pane" aria-label="AI 需求聊天区">
        {terminalInChatTabs && <div className="chat-pane-tabs" role="tablist" aria-label="聊天区视图">
          {([['chat', '聊天'], ['terminal', '终端']] as const).map(([view, label]) => {
            const selected = terminalExpanded === (view === 'terminal');
            return <button key={view} type="button" className="terminal-tab" role="tab" id={`chat-view-tab-${view}`}
              aria-selected={selected} aria-controls={`chat-view-panel-${view}`} tabIndex={selected ? 0 : -1}
              onClick={() => onSelectTerminalView(view)} onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === 'Home' ? 'chat' : event.key === 'End' ? 'terminal' : view === 'chat' ? 'terminal' : 'chat';
                onSelectTerminalView(next);
                document.getElementById(`chat-view-tab-${next}`)?.focus();
              }}>{label}</button>;
          })}
        </div>}
        <div className="chat-pane-content" id="chat-view-panel-chat" role={terminalInChatTabs ? 'tabpanel' : undefined}
          aria-labelledby={terminalInChatTabs ? 'chat-view-tab-chat' : undefined} hidden={terminalExpanded}>
        {showHistory ? (
          <ChatHistoryDrawer projectId={project.id} onClose={() => setShowHistory(false)} />
        ) : (
          <>
            <section className={`chat-project-pin${pinCollapsed ? ' collapsed' : ''}`} aria-label="项目背景与信息">
              <div className="chat-project-pin-top">
                <div className="chat-project-pin-title">
                  <strong title={project.name}>{project.name}</strong>
                  <span className="chat-project-pin-ver" title={`项目引导词版本 v${project.guideVersion}`}>v{project.guideVersion}</span>
                  <div className="chat-project-pin-flags">
                    {project.guidance && (
                      <button type="button" className="chat-project-flag on" title={`项目引导词：${project.guidance}`} onClick={onOpenProjectSettings}>
                        <Check size={11} />引导词
                      </button>
                    )}
                    {project.deliveryGuidance && (
                      <button type="button" className="chat-project-flag on" title={`交付引导：${project.deliveryGuidance}`} onClick={onOpenProjectSettings}>
                        <Check size={11} />引导交付
                      </button>
                    )}
                    {project.contextRules && onOpenProjectRules && (
                      <button type="button" className="chat-project-flag action" title="查看自动生成的项目守则" onClick={onOpenProjectRules}>
                        <FileText size={11} />守则
                      </button>
                    )}
                    {project.serverAgent && (
                      <span className="chat-project-flag on" title="已关联远程 Server Agent">远程同步</span>
                    )}
                  </div>
                </div>
                <div className="chat-project-pin-tools">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="项目设置"
                    title="项目与交付设置"
                    onClick={onOpenProjectSettings}
                  >
                    <Settings size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn sm plain chat-project-pin-toggle"
                    aria-expanded={!pinCollapsed}
                    aria-label={pinCollapsed ? '展开项目背景' : '收起项目背景'}
                    onClick={() => setPinCollapsed(v => !v)}
                  >
                    <ChevronDown size={12} className={pinCollapsed ? 'folded' : ''} />
                    <span>{pinCollapsed ? '展开' : '收起'}</span>
                  </button>
                </div>
              </div>
              {!pinCollapsed && (
                <div className="chat-project-pin-body">
                  {editingDesc ? (
                    <form
                      className="chat-project-desc-form"
                      onSubmit={async e => {
                        e.preventDefault();
                        if (savingDesc) return;
                        setSavingDesc(true);
                        try {
                          if (await onSaveProjectDescription(descDraft)) setEditingDesc(false);
                        } finally {
                          setSavingDesc(false);
                        }
                      }}
                    >
                      <textarea
                        autoFocus
                        className="field"
                        aria-label="项目背景"
                        rows={2}
                        value={descDraft}
                        onChange={e => setDescDraft(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Escape') setEditingDesc(false); }}
                      />
                      <div className="chat-project-desc-actions">
                        <button type="submit" className="btn sm primary" disabled={busy || savingDesc}>{savingDesc ? '保存中…' : '保存背景'}</button>
                        <button type="button" className="btn sm" disabled={savingDesc} onClick={() => setEditingDesc(false)}>取消</button>
                      </div>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className={`chat-project-pin-desc${project.description ? '' : ' empty'}`}
                      title={project.description ? `${project.description}\n（点击编辑项目背景）` : '点击添加项目背景、技术栈与运行方式'}
                      onClick={() => { setDescDraft(project.description || ''); setEditingDesc(true); }}
                    >
                      {project.description || '点击添加项目背景、技术栈与运行方式'}
                    </button>
                  )}
                  <div className="chat-project-pin-meta">
                    {project.dir && (
                      <span className="chat-project-pin-dir" title={project.dir}>
                        <FolderOpen size={12} />
                        <span>{project.dir}</span>
                      </span>
                    )}
                    <span className="chat-project-pin-count">需求 {project.items.length} 条</span>
                  </div>
                </div>
              )}
            </section>

            <div
              className="chat-feed"
              ref={historyRef}
              role="log"
              aria-label="聊天内容"
              tabIndex={0}
              onScroll={e => {
                const list = e.currentTarget;
                if (!list.clientHeight) return;
                followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
                setAway(!followRef.current);
              }}
            >
              {!conversation.length && !sending && (
                <div className="chat-empty">
                  <span className="chat-empty-icon"><Wand size={22} /></span>
                  <h3>与需求助手讨论「{project.name}」</h3>
                  <p>已自动结合项目说明、引导词、近期需求、Git 记录与关键文件。讨论出需求后，可直接点击勾选列表实时加入右侧 Flow 需求池。</p>
                </div>
              )}

              {directStageEntries.length >= 2 && (
                <div className="chat-direct-summary" role="navigation" aria-label="聊天区需求状态概览">
                  <span className="chat-direct-summary-label">会话需求</span>
                  {directSummaryGroups.map(({ stage, ids }) => (
                    <button
                      key={stage}
                      type="button"
                      className={`chat-direct-summary-pill stage-${stage}`}
                      title={`点击在聊天区定位「${DIRECT_STAGE_LABELS[stage]}」需求（共 ${ids.length} 条）`}
                      onClick={() => jumpToDirectStage(stage, ids)}
                    >
                      <StageStatusIcon stage={stage} size={11} />
                      <span>{DIRECT_STAGE_LABELS[stage]}</span>
                      <strong>{ids.length}</strong>
                    </button>
                  ))}
                </div>
              )}

              {conversation.map((message, msgIdx) => {
                if (message.directRequirement) {
                  const { id, number, previousStage, updatedAt } = message.directRequirement;
                  return (
                    <article
                      key={`direct-${id}`}
                      data-direct-req-id={id}
                      className="chat-msg chat-direct-requirement"
                      aria-label="已创建的需求"
                    >
                      {submittedCard(id, number, id, {
                        direct: true,
                        previousStage,
                        updatedAt,
                        recentlyUpdated: updatedReqIds.has(id),
                      })}
                    </article>
                  );
                }
                if (message.role === 'user') {
                  return (
                    <article key={msgIdx} className="chat-msg user" aria-label="你的消息">
                      {message.interrupted && <span className="chat-interrupted-pill">已中断</span>}
                      {message.content && <div className="chat-plain">{message.content}</div>}
                      {!!message.images?.length && (
                        <div className="ai-chat-images">
                          {message.images.map((img, i) => (
                            <img className="previewable-image" role="button" tabIndex={0} aria-haspopup="dialog" key={i} src={img.url} alt={img.name} title={img.name} />
                          ))}
                        </div>
                      )}
                    </article>
                  );
                }

                // 收集本条消息关联的需求条目（优先使用最新修订版本）
                const changeEntries = (message.changes || []).map((change, idx) => {
                  const id = change.candidateId || `inline-${msgIdx}-${idx}`;
                  const latest = change.candidateId ? candidateById.get(change.candidateId) : undefined;
                  const item: ChatCandidateItem = latest || { ...change.item, id };
                  const receipt = change.candidateId ? receiptOf(change.candidateId) : undefined;
                  return { id, action: change.action, item, receipt };
                });
                // 去重同 ID 变更
                const uniqueChanges = Array.from(new Map(changeEntries.map(entry => [entry.id, entry])).values());
                const pendingChanges = uniqueChanges.filter(entry => !entry.receipt);
                const selectedPending = pendingChanges.filter(entry => checkedMap[entry.id] !== false);
                const blocks = splitChecklistBlocks(message.content || '', msgIdx);

                return (
                  <article key={msgIdx} className="chat-msg assistant">
                    <div className="chat-msg-head">
                      <strong><Wand size={14} />需求助手</strong>
                      <div className="chat-msg-meta">
                        {message.model && <span className="muted">{chatModelLabel(message.model)}</span>}
                        {message.time && <time dateTime={message.time}>{new Date(message.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>}
                      </div>
                    </div>

                    {message.reasoning && <ChatReasoningBlock text={message.reasoning} />}

                    {!!message.toolCalls?.length && (
                      <div className="chat-tool-chips">
                        {message.toolCalls.map((call, i) => (
                          <span key={i} className="chat-tool-chip">
                            <Terminal size={12} />
                            {call.operations.map(op => TOOL_ACTIONS[op] || op).join(' · ')}
                          </span>
                        ))}
                      </div>
                    )}

                    {blocks.map((block, bIdx) => (
                      block.kind === 'md' ? (
                        <div
                          key={bIdx}
                          className="fb-md chat-md"
                          dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }}
                          onClick={e => {
                            const link = (e.target as HTMLElement).closest('a');
                            if (!link || !bridge.openExternal) return;
                            e.preventDefault();
                            void bridge.openExternal(link.href);
                          }}
                        />
                      ) : (
                        <div key={bIdx} className="chat-live-checklist" role="group" aria-label="讨论清单">
                          {block.items.map(task => {
                            const isChecked = mdChecked[task.key] ?? task.checked;
                            const addedReceipt = mdReceipts[task.key];
                            const adding = submittingIds.has(task.key);
                            return (
                              <div key={task.key} className={`chat-check-row${isChecked ? ' checked' : ''}${addedReceipt ? ' added' : ''}`}>
                                <label className="chat-check-label">
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={e => setMdChecked(prev => ({ ...prev, [task.key]: e.target.checked }))}
                                  />
                                  <span>{task.text}</span>
                                </label>
                                {addedReceipt ? (
                                  <button
                                    type="button"
                                    className="btn sm chat-added-badge"
                                    onClick={() => locateFlowItem(addedReceipt.id)}
                                  >
                                    <Check size={12} />{addedReceipt.number}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn sm chat-add-btn"
                                    disabled={adding}
                                    onClick={() => void addChecklistLineToFlow(task.key, task.text)}
                                  >
                                    <Plus size={12} />{adding ? '加入中…' : '加入需求池'}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )
                    ))}

                    {!!message.poolActions?.length && (
                      <div className="chat-pool-actions" role="region" aria-label="需求池调整">
                        <div className="chat-pool-actions-head">
                          <strong><Layers size={14} />需求池操作 · {message.poolActions.length} 项</strong>
                        </div>
                        <div className="chat-pool-action-list">
                          {message.poolActions.map((act, aIdx) => {
                            const actionId = act.id || `${msgIdx}-${aIdx}`;
                            const liveItem = act.targetId ? project.items.find(i => i.id === act.targetId) : undefined;
                            const liveStage = liveItem ? getLiveStage(project, liveItem, agentSession) : null;
                            const stageKey = liveStage?.key || act.stage || 'pool';
                            const stageLabel = liveStage?.label || act.stageLabel || (act.action === 'create' ? '需求池' : '未知');
                            const running = submittingIds.has(actionId);
                            const isBlocked = act.state === 'blocked' || act.blocked || act.allowed === false;
                            if (act.action === 'create' && act.state === 'applied' && act.draft && act.resultId && act.resultNumber) {
                              return submittedCard(act.resultId, act.resultNumber, actionId);
                            }
                            return (
                              <div key={actionId} className={`chat-pool-action-card state-${act.state || 'pending'}${isBlocked ? ' is-blocked' : ''}`}>
                                <div className="chat-pool-action-top">
                                  <span className={`chat-pool-op op-${act.action}`}>{POOL_ACTION_LABELS[act.action]}</span>
                                  {(act.resultNumber || act.number || act.ref) && (
                                    <code>{act.resultNumber || act.number || act.ref}</code>
                                  )}
                                  <span className={`chat-stage-pill stage-${stageKey}`} title="当前所处阶段">
                                    {stageLabel}
                                  </span>
                                  {(act.draft?.title || act.title || liveItem?.title) && (
                                    <strong className="chat-pool-action-title">{act.draft?.title || act.title || liveItem?.title}</strong>
                                  )}
                                </div>

                                {act.reason && <p className="chat-pool-action-reason">{act.reason}</p>}

                                {act.action === 'update' && act.draft && !isBlocked && (
                                  <div className="chat-pool-diff">
                                    {act.before?.body && act.before.body !== act.draft.body && (
                                      <p className="chat-pool-before"><span>改前：</span>{act.before.body}</p>
                                    )}
                                    <p className="chat-pool-after"><span>改后：</span>{act.draft.body}</p>
                                  </div>
                                )}

                                {act.action === 'create' && act.draft && (
                                  <p className="chat-pool-after">{act.draft.body}</p>
                                )}

                                {act.action === 'delete' && !isBlocked && act.state === 'pending' && (
                                  <p className="chat-pool-warn">
                                    将从需求池永久删除 <code>{act.number || act.ref}</code>{act.title ? `「${act.title}」` : ''}，请确认：
                                  </p>
                                )}

                                {isBlocked && act.blockReason && (
                                  <p className="chat-pool-block" role="status">
                                    <ShieldAlert size={13} />
                                    <span>{act.blockReason}</span>
                                  </p>
                                )}

                                {act.error && <p className="chat-pool-block" role="alert">{act.error}</p>}

                                <div className="chat-pool-action-foot">
                                  {act.state === 'applied' && act.action !== 'delete' && (act.resultId || act.targetId) && liveItem && (
                                    <button
                                      type="button"
                                      className="btn sm chat-added-badge"
                                      onClick={() => locateFlowItem((act.resultId || act.targetId)!)}
                                    >
                                      <Check size={12} />
                                      {act.action === 'create' ? `已新增 ${act.resultNumber || act.number}`
                                        : act.action === 'update' ? `已更新 ${act.resultNumber || act.number}`
                                          : '在右侧定位'}
                                    </button>
                                  )}
                                  {act.state === 'applied' && act.action === 'delete' && (
                                    <span className="chat-pool-done-text"><Check size={12} />已从需求池删除</span>
                                  )}
                                  {act.state === 'canceled' && (
                                    <span className="muted">已取消删除</span>
                                  )}
                                  {isBlocked && liveItem && (
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => locateFlowItem(liveItem.id)}
                                    >
                                      在右侧查看（{stageLabel}）
                                    </button>
                                  )}
                                  {act.action === 'delete' && act.state === 'pending' && !isBlocked && (
                                    <>
                                      <button
                                        type="button"
                                        className="btn sm danger"
                                        disabled={running || busy}
                                        onClick={() => void runPoolAction(msgIdx, act)}
                                      >
                                        <Trash size={12} />{running ? '删除中…' : '确认删除'}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn sm"
                                        disabled={running}
                                        onClick={() => patchPoolAction(msgIdx, actionId, { state: 'canceled' })}
                                      >
                                        取消
                                      </button>
                                    </>
                                  )}
                                  {act.state === 'failed' && !isBlocked && (
                                    <button
                                      type="button"
                                      className="btn sm primary"
                                      disabled={running || busy}
                                      onClick={() => void runPoolAction(msgIdx, act)}
                                    >
                                      {running ? '重试中…' : '重试'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {message.promptTemplate && <ChatPromptTemplateCard template={message.promptTemplate} onSave={async () => {
                      const template = message.promptTemplate!;
                      if (!await onSavePromptTemplate({ name: template.name, content: template.content })) return;
                      edit(current => ({ messages: current.messages.map(entry => entry.promptTemplate?.id === template.id
                        ? { ...entry, promptTemplate: { ...template, saved: true } } : entry) }));
                      void flush().catch(error => setError((error as Error).message));
                    }} />}

                    {message.publishAction && (() => {
                      const pub = message.publishAction!;
                      const isLiveRunning = pub.state === 'running' && (activePublishActionId === pub.id || !!publishing);
                      const statusLabel = pub.state === 'pending'
                        ? (pub.alreadyPublished ? '待批准重新发布' : '待批准执行')
                        : isLiveRunning
                          ? '发布中'
                          : pub.state === 'succeeded'
                            ? '发布成功'
                            : pub.state === 'failed'
                              ? '发布失败'
                              : pub.state === 'canceled'
                                ? '已取消'
                                : pub.state === 'forwarded'
                                  ? '已转为普通对话'
                                  : '未配置发布脚本';
                      return (
                        <div className={`chat-publish-card state-${isLiveRunning ? 'running' : pub.state}`} role="region" aria-label="发布指令确认">
                          <div className="chat-publish-head">
                            <strong><Rocket size={14} />发布指令</strong>
                            <span className={`chat-publish-pill state-${isLiveRunning ? 'running' : pub.state}`}>{statusLabel}</span>
                          </div>
                          {pub.configured ? (
                            <div className="chat-publish-body">
                              <div className="chat-publish-row">
                                <span className="chat-publish-label">发布脚本</span>
                                <code title={pub.script}>{pub.script}</code>
                              </div>
                              <div className="chat-publish-row">
                                <span className="chat-publish-label">执行动作</span>
                                <span>检查 Git 状态（有变动时自动暂存并提交，配置远程时推送）→ 执行发布脚本</span>
                              </div>
                              <div className="chat-publish-row">
                                <span className="chat-publish-label">发布范围</span>
                                <span>
                                  {pub.pendingItems && pub.pendingItems.length > 0
                                    ? <>Flow「待验证」{pub.pendingItems.length} 条需求（{pub.pendingItems.map(i => i.number).join('、')}）{pub.alreadyPublished ? ' · 均已发布过，本次将重新发布' : ''}</>
                                    : 'Flow「待验证」暂无需求，将直接运行发布脚本'}
                                </span>
                              </div>
                              {isLiveRunning && (
                                <p className="chat-publish-status" role="status">
                                  <RefreshCw size={12} className="terminal-loading-spinner" />
                                  <span>{publishStopping ? '正在中断发布…' : (publishStep || '正在执行发布流程…')}</span>
                                </p>
                              )}
                              {pub.state === 'succeeded' && (
                                <p className="chat-publish-status ok" role="status">
                                  <Check size={13} />
                                  <span>发布脚本已执行成功，详细日志见底部发布输出。</span>
                                </p>
                              )}
                              {pub.state === 'failed' && (
                                <p className="chat-publish-status err" role="alert">
                                  <ShieldAlert size={13} />
                                  <span>{pub.error || '发布执行失败，请查看发布输出日志。'}</span>
                                </p>
                              )}
                              {pub.state === 'canceled' && (
                                <p className="chat-publish-note">已取消，未执行任何发布命令。</p>
                              )}
                              <div className="chat-publish-foot">
                                {pub.state === 'pending' && (
                                  <>
                                    <button
                                      type="button"
                                      className="btn sm primary"
                                      disabled={!!publishing || !onExecutePublish}
                                      onClick={() => void approvePublishAction(pub)}
                                    >
                                      <Rocket size={12} />{pub.alreadyPublished ? '批准并重新发布' : '批准并发布'}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => cancelPublishAction(pub.id)}
                                    >
                                      取消
                                    </button>
                                    {pub.commandText !== '/publish' && bridge.aiRequirements && (
                                      <button
                                        type="button"
                                        className="btn sm plain"
                                        disabled={sending}
                                        onClick={() => forwardPublishAsChat(pub)}
                                      >
                                        改为普通对话
                                      </button>
                                    )}
                                  </>
                                )}
                                {isLiveRunning && onStopPublish && (
                                  <button
                                    type="button"
                                    className="btn sm harness-stop"
                                    disabled={!!publishStopping || !publishCanStop}
                                    onClick={() => void onStopPublish()}
                                  >
                                    <Square size={12} />{publishStopping ? '中断中…' : '中断发布'}
                                  </button>
                                )}
                                {pub.state === 'failed' && onExecutePublish && (
                                  <button
                                    type="button"
                                    className="btn sm primary"
                                    disabled={!!publishing}
                                    onClick={() => void approvePublishAction(pub)}
                                  >
                                    <Rocket size={12} />重试发布
                                  </button>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="chat-publish-body">
                              <p className="chat-publish-note">
                                {pub.state === 'forwarded'
                                  ? '已将该消息作为普通对话发送。'
                                  : '未检测到可用发布配置，未执行发布命令。可在下方候选需求确认后加入需求池，或前往项目设置配置发布脚本。'}
                              </p>
                              <div className="chat-publish-foot">
                                <button type="button" className="btn sm" onClick={onOpenProjectSettings}>
                                  <Settings size={12} />项目发布设置
                                </button>
                                {pub.state !== 'forwarded' && pub.commandText !== '/publish' && bridge.aiRequirements && (
                                  <button
                                    type="button"
                                    className="btn sm plain"
                                    disabled={sending}
                                    onClick={() => forwardPublishAsChat(pub)}
                                  >
                                    改为普通对话
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {(() => {
                      const mentionedNumbers = Array.from(new Set((message.content || '').match(REQ_NUMBER_RE)?.map(n => n.toUpperCase()) || []));
                      const actionNums = new Set((message.poolActions || []).map(a => (a.resultNumber || a.number || '').toUpperCase()));
                      const mentioned = mentionedNumbers
                        .filter(num => !actionNums.has(num))
                        .map(num => project.items.find(i => i.number.toUpperCase() === num))
                        .filter((item): item is Item => !!item);
                      if (!mentioned.length) return null;
                      return (
                        <div className="chat-mentioned-reqs" aria-label="涉及需求的当前状态">
                          {mentioned.map(item => {
                            const st = getLiveStage(project, item, agentSession);
                            return (
                              <button
                                key={item.id}
                                type="button"
                                className={`chat-mentioned-chip stage-${st.key}`}
                                title={`${item.number} · ${st.label}${item.title ? ' — ' + item.title : ''}（点击在右侧定位）`}
                                onClick={() => locateFlowItem(item.id)}
                              >
                                <code>{item.number}</code>
                                <span>{st.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      );
                    })()}

                    {uniqueChanges.length > 0 && (
                      <div className="chat-req-checklist" role="region" aria-label="讨论出的需求勾选列表">
                        <div className="chat-req-checklist-head">
                          <strong><CheckSquare size={14} />讨论出的需求 · {uniqueChanges.length} 条</strong>
                          {pendingChanges.length > 0 && (
                            <div className="chat-req-checklist-actions">
                              <button
                                type="button"
                                className="btn sm plain"
                                onClick={() => {
                                  const allChecked = selectedPending.length === pendingChanges.length;
                                  setCheckedMap(prev => {
                                    const next = { ...prev };
                                    for (const entry of pendingChanges) next[entry.id] = !allChecked;
                                    return next;
                                  });
                                }}
                              >
                                {selectedPending.length === pendingChanges.length ? '取消全选' : '全选'}
                              </button>
                              <button
                                type="button"
                                className="btn sm primary"
                                disabled={!selectedPending.length || submittingIds.size > 0}
                                onClick={() => void submitCandidatesToFlow(selectedPending.map(e => e.item))}
                              >
                                <Plus size={12} />加入已选 ({selectedPending.length})
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="chat-req-checklist-items">
                          {uniqueChanges.map(({ id, action, item, receipt }) => {
                            if (receipt) return submittedCard(receipt.id, receipt.number, id);
                            const checked = checkedMap[id] !== false;
                            const isSubmitting = submittingIds.has(id);
                            return (
                              <div key={id} className={`chat-req-item${checked ? ' selected' : ''}`}>
                                <div className="chat-req-item-main">
                                  <input
                                    type="checkbox"
                                    aria-label={`勾选需求：${item.title || item.body.slice(0, 30)}`}
                                    checked={checked}
                                    disabled={isSubmitting}
                                    onChange={e => setCheckedMap(prev => ({ ...prev, [id]: e.target.checked }))}
                                  />
                                  <div className="chat-req-item-content">
                                    <div className="chat-req-item-meta">
                                      <span className={`badge ${item.type}`}>{candidateKinds[item.type] || item.type}</span>
                                      <span className="priority">{item.priority}</span>
                                      <span className="muted">{action}</span>
                                      <strong className="chat-req-item-title">{item.title || '未命名需求'}</strong>
                                    </div>
                                    <p className="chat-req-item-body">{item.body}</p>
                                    {item.criteria.some(Boolean) && (
                                      <details className="chat-req-criteria">
                                        <summary>验收条件（{item.criteria.filter(Boolean).length} 项）</summary>
                                        <ul>
                                          {item.criteria.filter(Boolean).map((c, idx) => <li key={idx}>{c}</li>)}
                                        </ul>
                                      </details>
                                    )}
                                  </div>
                                </div>
                                <div className="chat-req-item-cta">
                                    <button
                                      type="button"
                                      className="btn sm"
                                      disabled={isSubmitting}
                                      onClick={() => void submitCandidatesToFlow([item])}
                                    >
                                      <Plus size={12} />{isSubmitting ? '加入中…' : '加入需求池'}
                                    </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}

              {sending && (
                <article className="chat-msg assistant streaming" aria-live="polite">
                  <div className="chat-msg-head">
                    <strong>
                      <RefreshCw size={14} className="terminal-loading-spinner" />
                      {stopping ? '正在中断…' : (PROGRESS_LABELS[progress.phase || 'context'] || '正在生成…')}
                    </strong>
                    <span className="muted chat-elapsed">{elapsedSec.toFixed(1)}s</span>
                  </div>
                  {(progress.reasoning || (progress.phase === 'reasoning' && progress.text)) && (
                    <ChatReasoningBlock text={progress.reasoning || progress.text || ''} live />
                  )}
                  {progress.reply && (
                    <div
                      className="fb-md chat-md"
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(progress.reply) }}
                    />
                  )}
                </article>
              )}
            </div>

            {away && (
              <button type="button" className="btn sm chat-scroll-latest" onClick={scrollToLatest}>
                <ChevronDown size={13} />回到最新
              </button>
            )}

            {(warning || error || contextError) && (
              <div className="chat-alerts" role="alert">
                {warning && <p>{warning}</p>}
                {error && <p>{error}</p>}
                {contextError && <p>上下文准备失败：{contextError}</p>}
              </div>
            )}

            {/* Harness 风格底部输入框（REQ-363 渐变衔接；REQ-373 紧凑单行与上拉浮层；REQ-374 / 命令激活历史与新建会话） */}
            <div className="harness-composer-wrap">
              {slashOpen && (
                <div ref={suggestMenuRef} className="harness-popover harness-popover-left harness-suggest-menu" role="listbox" aria-label="斜杠命令">
                  <div className="harness-popover-head">
                    <strong>快捷命令</strong>
                    <span className="muted">↑↓ 选择 · Enter 执行 · Esc 关闭</span>
                  </div>
                  <div className="harness-suggest-list">
                    {slashMatches.map((cmd, idx) => (
                      <button
                        key={cmd.name}
                        type="button"
                        role="option"
                        aria-selected={idx === suggestIndex}
                        className={`harness-suggest-item${idx === suggestIndex ? ' active' : ''}`}
                        onMouseDown={e => { e.preventDefault(); runSlashCommand(cmd.id); }}
                        onMouseEnter={() => setSuggestIndex(idx)}
                      >
                        <code>{cmd.name}</code>
                        <div className="harness-suggest-text">
                          <strong>{cmd.title}</strong>
                          <small>{cmd.description}</small>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {atOpen && (
                <div ref={suggestMenuRef} className="harness-popover harness-popover-left harness-suggest-menu" role="listbox" aria-label="搜索项目文件">
                  <div className="harness-popover-head">
                    <strong>引用项目文件</strong>
                    <span className="muted">↑↓ 选择 · Enter 插入 · Esc 关闭</span>
                  </div>
                  <div className="harness-suggest-list">
                    {!localRoot ? (
                      <p className="settings-hint">当前项目未关联本地目录，无法搜索项目文件。</p>
                    ) : filesLoading && projectFiles === null ? (
                      <p className="settings-hint">正在扫描项目文件…</p>
                    ) : shownFiles.length === 0 ? (
                      <p className="settings-hint">没有匹配「{atMention?.query}」的文件</p>
                    ) : (
                      <>
                        {shownFiles.map((entry, idx) => (
                          <button
                            key={entry.rel}
                            type="button"
                            role="option"
                            aria-selected={idx === suggestIndex}
                            className={`harness-suggest-item${idx === suggestIndex ? ' active' : ''}`}
                            title={entry.rel}
                            onMouseDown={e => { e.preventDefault(); applyFileMention(entry); }}
                            onMouseEnter={() => setSuggestIndex(idx)}
                          >
                            {entry.dir ? <Folder size={13} /> : <FileText size={13} />}
                            <span className="harness-suggest-name">{entry.name}</span>
                            <span className="harness-suggest-path">{entry.rel}</span>
                          </button>
                        ))}
                        {hiddenFilesCount > 0 && (
                          <p className="settings-hint">还有 {hiddenFilesCount} 个文件未显示，继续输入缩小范围</p>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {openPopover === 'model' && (
                <div ref={popoverPanelRef} className="harness-popover harness-popover-left harness-model-popover" role="dialog" aria-label="模型与上下文来源">
                  <div className="harness-popover-head">
                    <strong>AI 模型</strong>
                    <button type="button" className="btn sm plain" onClick={() => { setOpenPopover(null); onOpenSettings(); }}>
                      <Settings size={13} />管理配置
                    </button>
                  </div>
                  <div className="harness-model-list" role="menu" aria-label="选择模型配置">
                    {!profiles.length && (
                      <p className="settings-hint">尚未配置 AI 供应商，请前往设置添加。</p>
                    )}
                    {profiles.map(profile => {
                      const info = profileLabel(profile);
                      const isCurrent = effectiveProfile?.id === profile.id;
                      return (
                        <button
                          key={profile.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isCurrent}
                          className={`harness-model-option${isCurrent ? ' active' : ''}`}
                          onClick={() => selectProfile(profile.id || '')}
                        >
                          <div className="harness-model-text">
                            <strong>{info.title}</strong>
                            <small>{info.detail}</small>
                          </div>
                          {isCurrent && <Check size={14} />}
                        </button>
                      );
                    })}
                  </div>
                  <div className="harness-popover-section">
                    <div className="harness-popover-head">
                      <strong>本轮上下文来源 · {context ? `${enabledSourceCount} 类` : '加载中'}</strong>
                      <button
                        type="button"
                        className="btn sm plain"
                        disabled={sending}
                        onClick={() => { setContext(undefined); setRefreshContext(v => v + 1); }}
                      >
                        <RefreshCw size={12} />刷新
                      </button>
                    </div>
                    <div className="harness-sources-list">
                      {chatSources.map(([key, label]) => (
                        <div className="ai-chat-source-row" key={key}>
                          <label className="switch">
                            <input
                              type="checkbox"
                              role="switch"
                              checked={sources[key] !== false}
                              disabled={sending}
                              onChange={e => void changeSource(key, e.target.checked)}
                            />
                            <span className="slider" aria-hidden="true" />
                            {label}
                          </label>
                          <span className="muted">
                            {sources[key] === false ? '已关' : key === 'images' ? attached.length : context ? (context.counts[key] || 0) : '…'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {openPopover === 'tokens' && (
                <div ref={popoverPanelRef} className="harness-popover harness-popover-right" role="dialog" aria-label="Token 与 TPM 详情">
                  <div className="harness-popover-head">
                    <strong>Token 与速率统计</strong>
                    {usage?.model && <span className="muted">{chatModelLabel(usage.model)}</span>}
                  </div>
                  <div className="harness-token-detail">
                    <div className="harness-token-row">
                      <span>上下文占用</span>
                      <strong>
                        {usage?.estimated ? '约 ' : ''}
                        {(usage?.contextTokens ?? 0).toLocaleString()} / {capacity.toLocaleString()}
                        （{contextPercent.toFixed(1)}%）
                      </strong>
                    </div>
                    <progress aria-label="上下文占用比例" max={100} value={Math.min(100, contextPercent)} />
                    <div className="harness-token-grid">
                      <div><span>累计输入</span><strong>{(usage?.inputTokens ?? 0).toLocaleString()}</strong></div>
                      <div><span>累计输出</span><strong>{(usage?.outputTokens ?? 0).toLocaleString()}</strong></div>
                      <div><span>最近 TPM</span><strong>{displayTpm > 0 ? Math.round(displayTpm).toLocaleString() : '—'}</strong></div>
                      <div><span>输出 TPS</span><strong>{usage?.tps ? `${usage.tps.toFixed(1)}/s` : '—'}</strong></div>
                    </div>
                    {recentWindowTpm > 0 && (
                      <p className="settings-hint">近 1 分钟总吞吐：{recentWindowTpm.toLocaleString()} Token</p>
                    )}
                    {!!usage?.compressedMessages && (
                      <p className="settings-hint">已自动压缩 {usage.compressedMessages} 条早期历史消息。</p>
                    )}
                  </div>
                </div>
              )}

              <form
                className={`harness-composer${sending ? ' is-streaming' : ''}`}
                onSubmit={e => { e.preventDefault(); handleSubmit(); }}
              >
                {sending && (
                  <div className="harness-stream-banner">
                    <span className="harness-stream-dot" />
                    <span>{stopping ? '正在中断生成…' : '模型回复中 · 点击「插话」可中断当前回复'}</span>
                  </div>
                )}

                {!!images.length && (
                  <div className="ai-chat-images harness-images">
                    {images.map((img, index) => (
                      <div key={index}>
                        <img className="previewable-image" role="button" tabIndex={0} aria-haspopup="dialog" src={img.url} alt={img.name} title={img.name} />
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`移除图片 ${index + 1}`}
                          onClick={() => edit({ images: images.filter((_, n) => n !== index) })}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <textarea
                  ref={composerRef}
                  className="harness-input"
                  disabled={!ready}
                  rows={2}
                  maxLength={20000}
                  value={input}
                  placeholder="Enter 创建需求，Shift+Enter 换行。点击「发送AI」讨论，@ 引用文件，/ 打开命令…"
                  onChange={e => {
                    const nextVal = e.target.value;
                    edit({ input: nextVal });
                    syncShortcuts(nextVal, e.target.selectionStart ?? nextVal.length);
                  }}
                  onClick={e => syncShortcuts(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
                  onKeyUp={e => {
                    if (['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
                    syncShortcuts(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                  }}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={() => { composingRef.current = false; }}
                  onBlur={() => { composingRef.current = false; }}
                  onKeyDown={e => {
                    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (slashOpen) {
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        setSuggestIndex(i => e.key === 'ArrowDown' ? (i + 1) % slashMatches.length : (i - 1 + slashMatches.length) % slashMatches.length);
                        return;
                      }
                      if (e.key === 'Enter' || e.key === 'Tab') {
                        e.preventDefault();
                        const chosen = slashMatches[suggestIndex] || slashMatches[0];
                        if (chosen) runSlashCommand(chosen.id);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setSuggestDismissed(true);
                        return;
                      }
                    }
                    if (atOpen) {
                      if (shownFiles.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                        e.preventDefault();
                        setSuggestIndex(i => e.key === 'ArrowDown' ? (i + 1) % shownFiles.length : (i - 1 + shownFiles.length) % shownFiles.length);
                        return;
                      }
                      if (shownFiles.length > 0 && (e.key === 'Enter' || e.key === 'Tab')) {
                        e.preventDefault();
                        applyFileMention(shownFiles[suggestIndex] || shownFiles[0]);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setSuggestDismissed(true);
                        return;
                      }
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      if (e.repeat) return;
                      if (!images.length && /^\/(new|history|publish)$/i.test(input.trim())) handleSubmit();
                      else void createRequirement();
                    }
                  }}
                  onPaste={e => {
                    if (readingImages) return;
                    const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/'));
                    if (files.length) {
                      e.preventDefault();
                      void addImages(files);
                    }
                  }}
                />

                <div className="harness-bar">
                  <div className="harness-bar-left">
                    <button
                      type="button"
                      data-popover-trigger="model"
                      className={`harness-pill harness-model-compact${openPopover === 'model' ? ' on' : ''}`}
                      aria-expanded={openPopover === 'model'}
                      title={activeProfileInfo
                        ? `${activeProfileInfo.title} · 来源 ${context ? `${enabledSourceCount} 类` : '加载中'}（点击切换模型与来源）`
                        : '点击配置模型与上下文来源'}
                      onClick={() => setOpenPopover(v => v === 'model' ? null : 'model')}
                    >
                      <Cpu size={13} />
                      <span className="harness-pill-label">
                        {activeProfileInfo ? activeProfileInfo.short : '未配置'}
                      </span>
                      <ChevronDown size={11} />
                    </button>

                    <input
                      ref={fileInputRef}
                      className="visually-hidden"
                      tabIndex={-1}
                      type="file"
                      accept={IMAGE_TYPES.join(',')}
                      multiple
                      disabled={readingImages}
                      onChange={e => { void addImages(Array.from(e.target.files || [])); e.target.value = ''; }}
                    />

                    {unsubmittedCandidates.length > 0 && (
                      <button
                        type="button"
                        className="btn sm primary harness-batch-add"
                        disabled={submittingIds.size > 0}
                        onClick={() => void submitCandidatesToFlow(unsubmittedCandidates)}
                        title="将本轮讨论出的全部未入池需求加入右侧 Flow 需求池"
                      >
                        <Plus size={12} />入池 ({unsubmittedCandidates.length})
                      </button>
                    )}
                  </div>

                  <div className="harness-bar-right">
                    <button
                      type="button"
                      data-popover-trigger="tokens"
                      className={`harness-metrics${openPopover === 'tokens' ? ' on' : ''}`}
                      aria-label="查看 Token 与 TPM 详情"
                      aria-expanded={openPopover === 'tokens'}
                      title={`累计输入 ${(usage?.inputTokens ?? 0).toLocaleString()} · 累计输出 ${(usage?.outputTokens ?? 0).toLocaleString()} · TPM ${displayTpm > 0 ? Math.round(displayTpm).toLocaleString() : '—'} · 上下文 ${contextPercent.toFixed(1)}%`}
                      onClick={() => setOpenPopover(v => v === 'tokens' ? null : 'tokens')}
                    >
                      <span>入 {formatCompactNumber(usage?.inputTokens ?? 0)}</span>
                      <span className="sep">·</span>
                      <span>出 {formatCompactNumber(usage?.outputTokens ?? 0)}</span>
                      <span className="sep">·</span>
                      <span>TPM {displayTpm > 0 ? formatCompactNumber(displayTpm) : '—'}</span>
                      <BarChart size={14} className="harness-metrics-compact" />
                    </button>

                    <button type="button" className="btn sm chat-create-btn" aria-label="创建需求" title="按默认设置创建需求，不调用 AI"
                      disabled={!canCreate} onClick={() => void createRequirement()}>
                      <Plus size={13} /><span>创建需求</span>
                    </button>
                    {sending ? (
                      <div className="harness-send-group">
                        <button
                          type="button"
                          className="btn sm harness-stop"
                          aria-label={stopping ? '中断中' : '中断当前回复'}
                          disabled={stopping}
                          onClick={handleStop}
                          title="中断当前回复"
                        >
                          <Square size={12} /><span>{stopping ? '中断中' : '中断'}</span>
                        </button>
                        {hasMessage && (
                          <button
                            type="submit"
                            className="btn sm primary"
                            aria-label="插话"
                            disabled={stopping || readingImages}
                            title="中断当前回复并立即发送插话"
                          >
                            <Send size={13} /><span>插话</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <button
                        type="submit"
                        className="btn sm"
                        aria-label="发送AI"
                        disabled={!ready || readingImages || detectingPublish || !hasMessage || (!bridge.aiRequirements && !isPublishCommand(input))}
                      >
                        <Send size={13} /><span>{detectingPublish ? '检测中…' : '发送AI'}</span>
                      </button>
                    )}
                    <div className="harness-add-anchor">
                      <button type="button" className="icon-btn harness-icon" data-popover-trigger="add" aria-label="添加" title="添加" aria-expanded={openPopover === 'add'}
                        onClick={() => setOpenPopover(value => value === 'add' ? null : 'add')}><Plus size={16} /></button>
                      {openPopover === 'add' && <div ref={popoverPanelRef} className="harness-popover harness-add-popover" role="group" aria-label="添加操作">
                        <button type="button" className="btn plain" disabled={readingImages} onClick={() => { fileInputRef.current?.click(); setOpenPopover(null); }}><ImageIcon size={15} />添加图片</button>
                        <button type="button" className="btn plain" aria-expanded={showTemplateMenu} onClick={() => setShowTemplateMenu(value => !value)}><FileText size={15} />模板<ChevronDown size={13} /></button>
                        {showTemplateMenu && <div className="harness-template-menu" role="group" aria-label="模板">
                          {templateActions.map(({ id, label, run }) => <button type="button" key={id} className="btn plain" title={label} onClick={() => { setOpenPopover(null); run(); }}>{label}</button>)}
                          <button type="button" className="btn plain" onClick={() => { setOpenPopover(null); onConfigureTemplates(); }}><Settings size={14} />配置模板</button>
                        </div>}
                      </div>}
                    </div>
                  </div>
                </div>
              </form>
            </div>
          </>
        )}
        </div>
        {terminalSlot && <div className={`chat-terminal-host${terminalExpanded ? ' expanded' : ''}`} id="chat-view-panel-terminal"
          role={terminalInChatTabs ? 'tabpanel' : undefined} aria-labelledby={terminalInChatTabs ? 'chat-view-tab-terminal' : undefined}
          hidden={terminalView === 'chat'}>{terminalSlot}</div>}
      </section>

      <div
        className={`chat-mode-resizer${flowCollapsed ? ' is-collapsed' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label={flowCollapsed ? '展开右侧流程区' : '调整聊天区与右侧流程区宽度'}
        title={flowCollapsed ? '点击箭头展开右侧 Flow 流程' : '拖拽调整宽度，双击恢复默认'}
        onPointerDown={flowCollapsed ? undefined : startResize}
        onDoubleClick={flowCollapsed ? () => setFlowCollapsed(false) : () => setFlowWidth(390)}
      >
        <button
          type="button"
          className="chat-flow-collapse-btn"
          aria-label={flowCollapsed ? '展开 Flow 流程' : '收起 Flow 流程'}
          aria-expanded={!flowCollapsed}
          title={flowCollapsed ? '展开 Flow 流程' : '收起 Flow 流程'}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => { e.stopPropagation(); setFlowCollapsed(v => !v); }}
        >
          <ChevronRight size={13} className={flowCollapsed ? 'flipped' : ''} />
        </button>
      </div>

      {!flowCollapsed && (
        <ChatFlowPanel
          project={project}
          agentSession={agentSession}
          busy={busy}
          highlight={highlight}
          onClearHighlight={clearHighlight}
          onMoveItem={onMoveItem}
          onDeferItem={onDeferItem}
          onRequestDelete={onRequestDelete}
          onReview={onReview}
          onOpenDetail={onOpenDetail}
          onOpenEditModal={onOpenEditModal}
          onScheduleItems={onScheduleItems}
          scheduleStale={scheduleStale}
          canRescheduleStale={canRescheduleStale}
          onRescheduleStale={onRescheduleStale}
          onSubmitVerify={onSubmitVerify}
          onRevertItem={onRevertItem}
          onRevertItems={onRevertItems}
          onReleaseItems={onReleaseItems}
          onResumeItem={onResumeItem}
          resuming={resuming}
          onVerifyPass={onVerifyPass}
          onVerifyItems={onVerifyItems}
          onVerifyFail={onVerifyFail}
          onReopenArchived={onReopenArchived}
          onCopyPrompt={onCopyPrompt}
          onOpenAssign={onOpenAssign}
          publishScript={publishScript}
          publishing={publishing}
          publishStopping={publishStopping}
          onPublish={onPublish}
          notify={notify}
        />
      )}
    </div>
  );
}

export function ChatMode(props: ChatModeProps) {
  // 以 project.id 为 key，确保切换项目时草稿、上下文和流式状态完全隔离
  return <ChatModeSession key={props.project.id} {...props} />;
}
