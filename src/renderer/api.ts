// 渲染端桥接层。
// - Electron 运行时：window.reqflow（preload 注入，走 IPC）
// - 浏览器开发预览（npm run dev:renderer）：内置 mock，localStorage 持久化，
//   领域规则直接复用 src/core/domain.ts，与主进程行为一致。

import { apply, makeProject, normalizeWorkspace, mutationProjectIds, projectConcurrencyToken, type Workspace } from '../core/domain';
import { validateAISettings, type AISettings, type AIRequestLog, type AICLIStatus, type AICLIModel } from '../core/ai';
import pkg from '../../package.json';
import type { AIDraft } from '../core/ai';
import type { BackupSettings, BackupStatus, RemoteSettings } from '../core/remote';
import type { UpdateState } from '../core/update';
import type { PublishLogSettings, PublishRequestLog } from '../core/publish-log';
import type { AgentAssignment } from './agent-session';

import type { AIRequirementToolCall, ChatDraft, ChatModelInfo, ChatHistoryEntry, ChatMessage, ChatPoolAction, ChatSourceCounts, ChatSources, ChatSubmissionReceipt, ChatTurn, ChatTurnUsage } from '../core/ai-chat';

export type WorkspaceResult =
  | { ok: true; state: Workspace; version: number; warning?: string; summary?: string; createdProjectId?: string }
  | { ok: false; error: string; code?: string };

export type StatsTokenUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  reasoningEffort?: string;
  source?: string;
  scope?: 'run' | 'requirement';
  sessionId?: string;
};
export type StatsUsageByRun = Record<string, StatsTokenUsage[]>;
export type StatsDiscussionUsage = StatsTokenUsage & { projectId: string; turnId: string; time: string; estimated?: boolean };
export type StatsDiscussionUsageResult = { ok: true; turns: StatsDiscussionUsage[] } | { ok: false; error: string };
export type StatsAntigravityUsageResult = { ok: true; usageByRun: StatsUsageByRun } | { ok: false; error: string };
export type StatsLocalUsage = StatsTokenUsage & { projectId: string; client: string; sessionId: string; day: string };
export type StatsLocalUsageResult = { ok: true; usageByRun: StatsUsageByRun; sessions: StatsLocalUsage[] } | { ok: false; error: string };

/** 全局记忆（REQ-294）：跨项目记忆设置与已生成的 Markdown 文件。 */
export type MemorySettings = { enabled: boolean; limitKB: number; recentLimit: number; notes: Record<string, string> };
export type MemorySection = { key: string; file: string; title: string; hint: string; auto: boolean };
export type MemoryFile = MemorySection & { path: string; size: number; content?: string };
export type MemoryInfo = { settings: MemorySettings; sections: MemorySection[]; files: MemoryFile[]; dir: string; used: number; limit: number; prompt: string };

/** 「浏览项目」的目录条目（rel 为相对关联目录、以 / 分隔的路径）。 */
export type FileEntry = { name: string; rel: string; dir: boolean; size: number; hidden?: boolean };
export type FileInfo = {
  path: string; name: string; dir: boolean; size: number; mode: string; modified: string; writable: boolean;
  symlink?: boolean; attributes?: string; owner?: string; remote?: boolean;
};

/** Git 变动条目（porcelain XY：index=暂存区状态，worktree=工作区状态）。 */
export type GitChange = { path: string; index: string; worktree: string };
export type GitStatusInfo = {
  repo: boolean;
  hasRemote?: boolean;
  branch: string;
  ahead: number;
  behind: number;
  /** 当前分支是否已关联上游（origin）；未关联时首次 Push 会用 -u 建立。 */
  upstream: boolean;
  changes: GitChange[];
  branches: string[];
  log?: { hash: string; author: string; date: string; message: string }[];
};
export type GitOpResult = { ok: true; summary?: string; warning?: string } | { ok: false; error: string };

/** Git 提交（里程碑视图）：按提交时间倒序，refs 为 HEAD/标签/远端等装饰。 */
export type GitCommit = { hash: string; short: string; author: string; date: string; refs: string[]; subject: string; body: string };
export type GitMilestoneInfo = { repo: boolean; branch: string; total: number; commits: GitCommit[] };

/** Server Agent 状态：已连接 / 断开 / 证书异常 / 待确认信任（REQ-239）。 */
export type ServerAgentStatus = {
  state?: 'connected' | 'disconnected' | 'need_trust' | 'cert_error';
  error?: string;
  kind?: string;
  code?: string;
  lastConnectedAt?: string;
  lastSyncError?: string;
  fingerprint?: string;
  lastSync?: Record<string, string>;
  version?: string;
  lastUpdatedAt?: string;
};
export type ServerAgentEntry = {
  id: string; name: string; host: string; port: number;
  tlsMode: 'pin' | 'ca'; autoConnect: boolean;
  hasToken: boolean; trusted: boolean; fingerprint?: string;
  status?: ServerAgentStatus;
  ssh?: string;
};
export type ServerAgentDraft = Partial<ServerAgentEntry> & { token?: string };

export type LocalAgent = { id: string; name: string; command: string; package: string; installed: boolean; version?: string; latest?: string; update?: boolean; canUpdate?: boolean; error?: string; registryError?: string };
export type AgentUsageSettings = { enabled: string[]; zcodeRegion: 'cn' | 'global' };
export type AgentUsageSettingsPatch = { agent: string; enabled: boolean } | { zcodeRegion: AgentUsageSettings['zcodeRegion'] };
/** 开启了用量观测的 API 型 AI 配置；密钥不下发到界面。 */
export type AgentUsageProvider = { id: string; name: string };
export type AgentUsageLine = { label: string; group?: string; remainingPercent?: number; detail?: string; resetsAt?: number };
type AgentUsageFailure = { ok: false; error: string };
type AgentUsageSettingsResult = { ok: true; settings: AgentUsageSettings } | AgentUsageFailure;
type AgentUsageResult = { ok: true; lines: AgentUsageLine[] } | AgentUsageFailure;
/** 指派终端的启动选项（REQ-405）：留空的项不传参，遵从 CLI 自身配置。 */
export type AgentLaunchOptions = Record<string, { model?: string; effort?: string }>;
export type AgentLaunchPatch = { agent: string; model: string; effort: string };
type AgentLaunchResult = { ok: true; options: AgentLaunchOptions } | { ok: false; error: string };
type AgentModelsResult = { ok: true; models: AICLIModel[]; note: string } | { ok: false; error: string };
type AgentStartResult = { ok: boolean; runId?: string; agent?: string; items?: string[]; assignments?: Record<string, AgentAssignment>; preserveClaim?: boolean; error?: string };
export type PublishSession = { running: boolean; step: string; startedAt: number; endedAt?: number; revision: number; result: { ok: boolean; output: string; error?: string } | null };
export type TerminalSession = Omit<PublishSession, 'result'> & { project: string; projectId?: string; idle?: boolean; result: { ok: boolean; error?: string } | null };
export type TerminalPeer = { runId: string; agent?: string };
export interface ReqFlowBridge {
  dismissAgent?(runId: string): Promise<{ ok: boolean; error?: string }>;
  startShell?(project: string): Promise<{ ok: boolean; runId?: string; error?: string }>;
  startAgent?(project: string, agent: string, ids: string[]): Promise<AgentStartResult>;
  resumeAgent?(project: string, item: string, run: string): Promise<AgentStartResult>;
  readAgent?(runId: string, offset: number, maxBytes?: number): Promise<{ ok: boolean; data?: string; offset?: number; cols?: number; rows?: number; more?: boolean; done?: boolean; truncated?: boolean; idleMs?: number; error?: string }>;
  /** 终端收起后轮询会话状态（是否仍在运行、距上次输出的毫秒数），不需要传输终端内容。 */
  agentStatus?(runId: string): Promise<{ ok: boolean; done?: boolean; closed?: boolean; idleMs?: number; error?: string }>;
  writeAgent?(runId: string, input: string): Promise<{ ok: boolean; error?: string }>;
  resizeAgent?(runId: string, cols: number, rows: number): Promise<{ ok: boolean; error?: string }>;
  stopAgent?(runId: string): Promise<{ ok: boolean; error?: string }>;
  /** 指派终端最大化：在独立窗口打开同一个交互会话，与发布终端一致。 */
  openAgentTerminal?(runId: string): Promise<{ ok: boolean; error?: string }>;
  closeAgentTerminal?(runId: string): Promise<{ ok: boolean; error?: string }>;
  agentTerminalStatus?(runId: string): Promise<{ ok: boolean; detached?: boolean; closed?: boolean; peers?: TerminalPeer[]; error?: string }>;
  getTerminalSetting?(): Promise<{ ok: boolean; settings: { enabled: boolean } | null }>;
  saveTerminalSetting?(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  /** 实验室「指派」开关（REQ-207）：开启后「提交验证」弹窗才会显示指派浮层。 */
  getAssignSetting?(): Promise<{ ok: boolean; settings: { enabled: boolean } | null }>;
  saveAssignSetting?(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  /** 快捷键配置（REQ-332）：默认 Ctrl+N 新建需求，保存在数据目录 shortcuts.json。 */
  getShortcutSettings?(): Promise<{ ok: boolean; settings: Record<string, string> | null; error?: string }>;
  saveShortcutSettings?(settings: Record<string, string>): Promise<{ ok: boolean; settings?: Record<string, string> | null; error?: string }>;
  /** 通用偏好（REQ-338/339/343）：配色与默认项目目录，保存在数据目录 preferences.json。 */
  getPreferences?(): Promise<{ ok: boolean; settings: Record<string, unknown> | null; error?: string }>;
  savePreferences?(settings: Record<string, unknown>): Promise<{ ok: boolean; settings?: Record<string, unknown> | null; error?: string }>;
  getMemory?(): Promise<({ ok: true } & MemoryInfo) | { ok: false; error: string }>;
  saveMemory?(settings: MemorySettings): Promise<({ ok: true } & MemoryInfo) | { ok: false; error: string }>;
  getContextSettings?(): Promise<{ ok: boolean; dir?: string; git?: boolean; error?: string }>;
  saveContextSettings?(dir: string): Promise<{ ok: boolean; dir?: string; error?: string }>;
  listSSH?(root: string): Promise<{ ok: boolean; error?: string; dir?: string; path?: string; entries?: { name: string; path: string }[] }>;
  sshStatus?(root: string): Promise<{ ok: boolean; error?: string }>;
  getStorageStatus?(): Promise<{ ok: boolean; backend?: string; error?: string }>;
  migrateStorage?(): Promise<{ ok: boolean; backend?: string; error?: string }>;
  getLocalAgents?(): Promise<{ ok: boolean; enabled?: string[]; error?: string }>;
  saveLocalAgents?(enabled: string[]): Promise<{ ok: boolean; error?: string }>;
  getAgentUsageSettings?(): Promise<AgentUsageSettingsResult>;
  saveAgentUsageSettings?(patch: AgentUsageSettingsPatch): Promise<AgentUsageSettingsResult>;
  getAgentUsage?(id: string): Promise<AgentUsageResult>;
  getAgentUsageProviders?(): Promise<{ ok: true; providers: AgentUsageProvider[] } | AgentUsageFailure>;
  getProviderUsage?(id: string): Promise<AgentUsageResult>;
  getAgentLaunchOptions?(): Promise<AgentLaunchResult>;
  saveAgentLaunchOptions?(patch: AgentLaunchPatch): Promise<AgentLaunchResult>;
  getAgentModels?(agent: string): Promise<AgentModelsResult>;
  installLocalAgent?(id: string): Promise<{ ok: boolean; error?: string; message?: string }>;
  detectLocalAgents?(): Promise<{ ok: boolean; agents?: LocalAgent[]; error?: string }>;
  updateState?(): Promise<UpdateState>;
  checkUpdate?(): Promise<UpdateState>;
  /** 安装界面强制重新检测最新版本（REQ-257）：已下载的安装包不短路，可直接发现更新的版本。 */
  recheckUpdate?(): Promise<UpdateState>;
  downloadUpdate?(): Promise<UpdateState>;
  installUpdate?(): Promise<UpdateState>;
  openProjectBrowser?(id: string): Promise<{ ok: boolean; error?: string }>;
  closeProjectBrowser?(id: string): Promise<{ ok: boolean; error?: string }>;
  maximizeProjectBrowser?(id: string): Promise<{ ok: boolean; error?: string }>;
  openAIWorkspace?(id: string): Promise<{ ok: boolean; error?: string }>;
  closeAIWorkspace?(id: string): Promise<{ ok: boolean; error?: string }>;
  openAIWorkspacePool?(id: string, receipt: ChatSubmissionReceipt): Promise<{ ok: boolean; error?: string }>;
  windowControl?(action: 'minimize' | 'toggleMaximize' | 'isMaximized' | 'close' | 'confirmClose' | 'confirmStopPublish' | 'flash' | 'stopFlash'): Promise<boolean | void>;
  readTerminalClipboard?(): Promise<{ ok: boolean; text?: string; error?: string }>;
  writeTerminalClipboard?(text: string): Promise<{ ok: boolean; error?: string }>;
  aiRequirements?(project: string, mode: string, instruction: string, discussion: { role: string; content: string }[], images?: string[], imageTurn?: 'current' | 'previous', drafts?: (AIDraft & { id: string })[], contextToken?: string, requestId?: string, options?: { profileId?: string; model?: string; reasoningEffort?: string; allowPoolMutations?: boolean; trackDiscussionUsage?: boolean }): Promise<{ ok: boolean; canceled?: boolean; reply?: string; reasoning?: string; toolCalls?: AIRequirementToolCall[]; items?: (AIDraft & { id?: string })[] | null; poolActions?: ChatPoolAction[]; promptTemplate?: { name: string; content: string }; error?: string; sourceCounts?: ChatSourceCounts; usage?: ChatTurnUsage; model?: ChatModelInfo }>;
  getAIRequirementProgress?(id: string): Promise<{ phase?: string; text?: string; reasoning?: string; reply?: string; startedAt?: number }>;
  cancelAIRequirements?(id: string): Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
  prepareAIRequirementContext?(project: string, sources: ChatSources): Promise<{ ok: boolean; token?: string; counts?: ChatSourceCounts; error?: string }>;
  getAIChatState?(project: string): Promise<{ ok: boolean; draft?: ChatDraft; sources?: ChatSources; error?: string }>;
  saveAIChatDraft?(project: string, draft: ChatDraft | null, turn?: ChatTurn): Promise<{ ok: boolean; error?: string }>;
  saveAIChatSources?(project: string, sources: ChatSources): Promise<{ ok: boolean; error?: string }>;
  listAIChatHistory?(project: string): Promise<{ ok: boolean; entries?: ChatHistoryEntry[]; error?: string }>;
  readAIChatHistory?(project: string, session: string): Promise<{ ok: boolean; messages?: ChatMessage[]; error?: string }>;
  clearAIChatHistory?(project: string | null): Promise<{ ok: boolean; error?: string }>;
  gitPush?(root: string): Promise<GitOpResult>;
  /** REQ-318：读取最近一次 Push 的过程输出（进行中时轮询）。 */
  gitPushOutput?(root: string): Promise<{ ok: boolean; lines?: string[]; running?: boolean; failed?: boolean; started?: boolean; startedAt?: string; endedAt?: string; error?: string }>;
  gitPull?(root: string): Promise<GitOpResult>;
  getBackupSettings?(): Promise<{ ok: boolean; settings: BackupSettings; status: BackupStatus }>;
  saveBackupSettings?(settings: BackupSettings): Promise<{ ok: boolean; error?: string }>;
  syncBackup?(): Promise<{ ok: boolean; error?: string; status: BackupStatus }>;
  importBackup?(settings: BackupSettings): Promise<{ ok: boolean; error?: string; settings?: BackupSettings; status?: BackupStatus; projects?: number; items?: number }>;
  testRemote?(settings: RemoteSettings): Promise<{ ok: boolean; error?: string }>;
  detectProjectRemote?(dir: string): Promise<{ ok: true; remote: RemoteSettings } | { ok: false; error: string }>;
  applyRemote?(project: string): Promise<{ ok: boolean; error?: string }>;
  pickSSHKey?(): Promise<{ ok: boolean; path?: string }>;
  /** 验证源（REQ-060）：选择本地验证程序；打开配置的 exe / url。仅桌面版提供。 */
  pickVerifyProgram?(): Promise<{ ok: boolean; path?: string; error?: string }>;
  openVerifySource?(source: { kind: 'exe' | 'url'; value: string }): Promise<{ ok: boolean; error?: string }>;
  /** 发布脚本（REQ-070）：检测项目目录内的 publish 脚本（返回相对路径，空串表示没有）；执行发布并返回输出。仅桌面版提供。 */
  detectPublish?(root: string): Promise<{ ok: boolean; script?: string; error?: string }>;
  getPublishVersionStatus?(root: string, source: string, checkGit: boolean): Promise<{ ok: true; fingerprint: string; gitBaseline?: string } | { ok: false; error: string }>;
  runPublish?(root: string, rel: string, terminalRunId?: string, project?: string, items?: { id: string; version: number }[]): Promise<{ ok: boolean; output?: string; error?: string; warning?: string }>;
  preparePublish?(root: string, rel: string, runId: string): Promise<{ ok: boolean; error?: string }>;
  stopPublish?(runId: string): Promise<{ ok: boolean; error?: string }>;
  getPublishOutput?(runId: string, offset: number): Promise<{ ok: boolean; data: string; offset: number; done: boolean; started: boolean; truncated?: boolean; error?: string }>;
  syncPublishTerminal?(runId: string, session: TerminalSession): Promise<{ ok: boolean; error?: string }>;
  getPublishTerminal?(runId: string): Promise<{ ok: boolean; session: TerminalSession | null; detached: boolean; peers?: TerminalPeer[]; error?: string }>;
  openPublishTerminal?(runId: string): Promise<{ ok: boolean; error?: string }>;
  closePublishTerminal?(runId: string): Promise<{ ok: boolean; error?: string }>;
  /** 发布完成系统通知（REQ-110）：整个发布流程结束时上报结果，窗口不在最前端时由主进程弹系统通知。 */
  publishNotice?(notice: { ok: boolean; project: string; detail?: string }): Promise<{ ok: boolean }>;
  /** 数据用量与归档（REQ-112）：目录/数据库大小统计，按日期导出并清理。仅桌面版提供。 */
  getDataUsage?(): Promise<{ ok: boolean; dataDir?: string; backend?: string; dirSize?: number; databasePath?: string; databaseSize?: number; error?: string }>;
  previewDataArchive?(date: string): Promise<{ ok: boolean; items?: number; batches?: number; error?: string }>;
  archiveData?(date: string): Promise<{ ok: boolean; canceled?: boolean; items?: number; batches?: number; file?: string; dataDir?: string; backend?: string; dirSize?: number; databasePath?: string; databaseSize?: number; error?: string }>;
  exportArchivedData?(date: string): Promise<{ ok: boolean; canceled?: boolean; items?: number; batches?: number; file?: string; error?: string }>;
  clearArchivedData?(date: string): Promise<{ ok: boolean; items?: number; batches?: number; error?: string }>;
  getAISettings(): Promise<{ ok: true; settings: AISettings } | { ok: false; error: string }>;
  detectAIProviderCLIs?(): Promise<{ ok: boolean; agents?: AICLIStatus[]; error?: string }>;
  getAIRequestLogs?(): Promise<{ ok: boolean; entries?: AIRequestLog[]; error?: string }>;
  getPublishRequestLogs?(): Promise<{ ok: boolean; entries?: PublishRequestLog[]; error?: string }>;
  getPublishLogSettings?(): Promise<{ ok: boolean; settings?: PublishLogSettings; error?: string }>;
  savePublishLogSettings?(settings: PublishLogSettings): Promise<{ ok: boolean; error?: string }>;
  saveAISettings(settings: AISettings): Promise<{ ok: boolean; error?: string }>;
  testAISettings?(settings: AISettings): Promise<{ ok: boolean; error?: string }>;
  optimizeCommitMessage?(project: string, message: string): Promise<{ ok: boolean; message?: string; error?: string }>;
  // REQ-151：AI 优化项目引导词 / 交付引导词，携带最近提交与差异统计上下文；返回优化后文本供对比编辑
  optimizeGuidance?(project: string, kind: 'guidance' | 'delivery', text: string): Promise<{ ok: boolean; text?: string; contextNote?: string; error?: string }>;
  /** 全局记忆手动条目 AI 填写（REQ-295）：先 prepare 取得发送内容（key 为条目，current 为当前草稿，notes 为其他条目草稿），再 fill 发送。 */
  prepareMemoryFill?(key: string, current: string, notes: Record<string, string>): Promise<{ ok: boolean; system?: string; payload?: string; contextNote?: string; error?: string }>;
  fillMemory?(key: string, payload: string): Promise<{ ok: boolean; text?: string; raw?: string; error?: string }>;
  getWorkspace(known?: WorkspaceKnown): Promise<WorkspaceResult>;
  /** 只读本地备份，不触发远程刷新；用于独立窗口快速首屏。 */
  getLocalWorkspace?(known?: WorkspaceKnown): Promise<WorkspaceResult>;
  apply(action: any, known?: WorkspaceKnown): Promise<WorkspaceResult>;
  appInfo(): Promise<{ version: string; dataFile: string; platform: string }>;
  showDataFile?(): Promise<unknown>;
  openConfigDir?(): Promise<{ ok: boolean; error?: string }>;
  // 项目目录（REQ-146）：从资源管理器打开关联的项目目录。仅桌面版提供。
  openProjectTerminal?(project: string, cli?: string): Promise<{ ok: boolean; error?: string }>;
  openProjectDir?(dir: string): Promise<{ ok: boolean; error?: string }>;
  openProjectEditor?(dir: string): Promise<{ ok: boolean; error?: string }>;
  // 文件浏览仅桌面版提供；浏览器 mock 预览下为 undefined，界面做降级提示
  pickDir?(): Promise<{ ok: boolean; dir?: string; error?: string }>;
  importProject?(dir: string, remote?: RemoteSettings, overwrite?: boolean): Promise<{ ok: boolean; needsConfirmation?: boolean; dir?: string; name?: string; remote?: RemoteSettings; error?: string }>;
  prepareDir?(dir: string, remote?: RemoteSettings): Promise<{ ok: boolean; dir?: string; error?: string; warning?: string; summary?: string }>;
  listDir?(root: string, rel: string): Promise<{ ok: true; entries: FileEntry[] } | { ok: false; error: string }>;
  readFile?(root: string, rel: string): Promise<{ ok: true; content: string; size: number } | { ok: false; error: string }>;
  /** 读取已外置的需求图片附件（数据目录 images/ 下），返回 dataUrl 供界面显示。 */
  readAttachment?(path: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  readImage?(root: string, rel: string): Promise<{ ok: true; mime: string; dataUrl: string; size: number } | { ok: false; error: string }>;
  writeFile?(root: string, rel: string, content: string): Promise<{ ok: true } | { ok: false; error: string }>;
  revealFile?(root: string, rel: string): Promise<{ ok: boolean; error?: string }>;
  /** REQ-318：文件或目录的路径、大小、权限与修改时间。 */
  statFile?(root: string, rel: string): Promise<({ ok: true } & FileInfo) | { ok: false; error: string }>;
  openExternal?(url: string): Promise<{ ok: boolean; error?: string }>;
  // 实验室：仅放行 codex://threads 深链，用于调起 Codex 桌面窗口
  openCodexDeepLink?(url: string): Promise<{ ok: boolean; error?: string }>;
  // Git 支持：仅当主进程检测到本机 git 时可用（gitAvailable 返回 available=false 时界面不显示 Git 入口）
  gitAvailable?(): Promise<{ ok: boolean; available: boolean }>;
  gitDiff?(root: string): Promise<{ ok: boolean; error?: string; files?: { path: string; before: string; after: string }[] }>;
  gitStatus?(root: string): Promise<({ ok: true } & GitStatusInfo) | { ok: false; error: string }>;
  /** 里程碑视图：读取项目目录最近的 Git 提交历史（只读）。仅桌面版提供。 */
  gitMilestones?(root: string, limit?: number): Promise<({ ok: true } & GitMilestoneInfo) | { ok: false; error: string }>;
  getAntigravityStatsUsage?(): Promise<StatsAntigravityUsageResult>;
  getDiscussionStatsUsage?(): Promise<StatsDiscussionUsageResult>;
  getLocalStatsUsage?(since: string): Promise<StatsLocalUsageResult>;
  gitInit?(root: string): Promise<GitOpResult>;
  gitStage?(root: string, mode: 'stage' | 'unstage', paths: string[]): Promise<GitOpResult>;
  gitCommit?(root: string, message: string, project?: string, items?: { id: string; version: number }[]): Promise<GitOpResult>;
  gitBranchCreate?(root: string, name: string): Promise<GitOpResult>;
  gitBranchSwitch?(root: string, name: string): Promise<GitOpResult>;
  // Server Agent（REQ-237/238/239/240）：远程同步服务端的配置、信任与项目同步
  getServerAgents?(): Promise<{ ok: boolean; servers?: ServerAgentEntry[]; error?: string }>;
  saveServerAgent?(config: ServerAgentDraft): Promise<{ ok: boolean; id?: string; trusted?: boolean; hasToken?: boolean; error?: string }>;
  deleteServerAgent?(id: string): Promise<{ ok: boolean; error?: string }>;
  testServerAgent?(config: ServerAgentDraft): Promise<{ ok: boolean; kind?: 'network' | 'cert' | 'auth'; code?: string; error?: string; fingerprint?: string }>;
  trustServerAgent?(id: string, fingerprint?: string): Promise<{ ok: boolean; fingerprint?: string; error?: string }>;
  resetServerAgentTrust?(id: string): Promise<{ ok: boolean; error?: string }>;
  connectServerAgent?(id: string): Promise<{ ok: boolean; kind?: string; code?: string; error?: string; fingerprint?: string }>;
  disconnectServerAgent?(id: string): Promise<{ ok: boolean; error?: string }>;
  requestServerToken?(ssh: string): Promise<{ ok: boolean; token?: string; error?: string }>;
  installServerAgent?(info: { ssh: string; port: number; name?: string; dataDir?: string }): Promise<{ ok: boolean; name?: string; host?: string; port?: number; token?: string; dataDir?: string; ssh?: string; summary?: string; error?: string }>;
  updateServerAgent?(info: { id: string; ssh?: string }): Promise<{ ok: boolean; version?: string; dataDir?: string; warning?: string; error?: string }>;
  uninstallServerAgent?(info: { ssh: string; serverId?: string; cleanData: boolean; preview?: boolean; confirmedDataDir?: string }): Promise<{ ok: boolean; dataDir?: string; dataRemoved?: boolean; error?: string }>;
}

declare global {
  interface Window {
    reqflow?: ReqFlowBridge;
  }
}

/** 界面已持有的项目 revision；后端据此只回传有变化的项目（性能优化）。 */
export type WorkspaceKnown = { revisions: Record<string, number>; baseHash?: string };
type WorkspaceDelta = { base?: Omit<Workspace, 'projects'>; baseHash: string; order: string[]; projects: Record<string, Workspace['projects'][number]> };

/**
 * 工作区增量缓存：读取与保存时带上已持有的项目 revision，后端只回传变化的项目，
 * 未变化的项目沿用本地副本（对象引用不变，界面派生数据也可复用）。
 * 无法合并（本地副本与发送时不一致）时退回完整读取。
 */
function withWorkspaceCache(raw: ReqFlowBridge): ReqFlowBridge {
  let cache: { state: Workspace; version: number; baseHash?: string } | null = null;
  const known = (): WorkspaceKnown | undefined => cache ? {
    revisions: Object.fromEntries(cache.state.projects.filter(p => Number.isSafeInteger(p.revision)).map(p => [p.id, p.revision!])),
    baseHash: cache.baseHash
  } : undefined;
  const remember = (state: Workspace, version: number, baseHash?: string) => {
    if (!cache || version >= cache.version) cache = { state, version, baseHash };
  };
  const merge = (r: any, sent: WorkspaceKnown | undefined): WorkspaceResult | null => {
    if (!r?.ok) {
      if (r?.code === 'VERSION_CONFLICT') cache = null;
      return r;
    }
    if (r.state) { remember(r.state, r.version); return r; }
    const delta = r.delta as WorkspaceDelta | undefined;
    if (!delta) return r;
    let base = delta.base;
    if (!base) {
      if (!cache || sent?.baseHash !== delta.baseHash || cache.baseHash !== delta.baseHash) return null;
      const { projects: _projects, ...heldBase } = cache.state;
      base = heldBase;
    }
    const held = new Map((cache?.state.projects || []).map(p => [p.id, p]));
    const projects = [];
    for (const id of delta.order) {
      const project = delta.projects[id] ?? held.get(id);
      if (!project || (!delta.projects[id] && project.revision !== sent?.revisions[id])) return null;
      projects.push(project);
    }
    const { delta: _delta, ...rest } = r;
    const state = { ...base, projects } as Workspace;
    remember(state, r.version, delta.baseHash);
    return { ...rest, state };
  };
  const full = async () => {
    const r = await raw.getWorkspace();
    return merge(r, undefined) as WorkspaceResult;
  };
  const overrides: Partial<ReqFlowBridge> = {
    async getWorkspace() {
      const sent = known();
      return merge(await raw.getWorkspace(sent), sent) ?? full();
    },
    async getLocalWorkspace() {
      const sent = known();
      const r = merge(await raw.getLocalWorkspace!(sent), sent);
      if (r) return r;
      return merge(await raw.getLocalWorkspace!(), undefined) as WorkspaceResult;
    },
    async apply(action: any) {
      const sent = known();
      const result: any = await raw.apply(action, sent);
      const r = merge(result, sent);
      if (r) return r;
      // 保存已完成，仅本地副本无法合并：读取完整工作区，保留保存结果中的提示信息与新建项目 id。
      const latest = await full();
      if (!latest.ok) return latest;
      const { delta: _delta, ...rest } = result;
      return { ...rest, state: latest.state, version: latest.version };
    }
  };
  // 其余方法实时转发到桥对象（包括运行时被替换的方法）。
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === 'getLocalWorkspace' && !target.getLocalWorkspace) return undefined;
      if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof ReqFlowBridge];
      return Reflect.get(target, prop, receiver);
    }
  });
}

export const bridge: ReqFlowBridge = window.reqflow ? withWorkspaceCache(window.reqflow) : createMockBridge();

const MOCK_KEY = 'reqflow-mock-workspace';

function createMockBridge(): ReqFlowBridge {
  let version = 1;
  const load = (): { state: Workspace; version: number } => {
    try {
      const raw = localStorage.getItem(MOCK_KEY);
      if (raw) return { state: normalizeWorkspace(JSON.parse(raw).state), version: JSON.parse(raw).version };
    } catch { /* 重置 */ }
    const fresh = { state: { projects: [makeProject('我的第一个项目')] }, version: 1 };
    persist(fresh.state, fresh.version);
    return fresh;
  };
  const persist = (state: Workspace, v: number) => {
    version = v;
    localStorage.setItem(MOCK_KEY, JSON.stringify({ state, version: v }));
  };
  const mockLaunchOptions = (): AgentLaunchOptions => {
    try { return JSON.parse(localStorage.getItem('reqflow-agent-launch') || '{}'); } catch { return {}; }
  };
  return {
    async getAISettings() {
      try { return { ok: true, settings: validateAISettings(JSON.parse(localStorage.getItem('reqflow-ai-settings') || '{"provider":"","url":"","apiKey":""}')) }; }
      catch { return { ok: false, error: '读取 AI 设置失败' }; }
    },
    async saveAISettings(settings) {
      try { localStorage.setItem('reqflow-ai-settings', JSON.stringify(validateAISettings(settings))); return { ok: true }; }
      catch (e: any) { return { ok: false, error: e.message }; }
    },
    // 用量观测（REQ-399/REQ-400）：浏览器预览返回示例额度，用于检查浮层布局。
    async getAgentUsageSettings() { return { ok: true, settings: { enabled: ['codex', 'zcode', 'dsh', 'agy'], zcodeRegion: 'cn' as const } }; },
    async saveAgentUsageSettings() { return { ok: false, error: '用量设置仅桌面版可用' }; },
    async getAgentUsageProviders() { return { ok: true, providers: [{ id: 'preview', name: 'deepseek' }] }; },
    async getAgentUsage(id: string) {
      const samples: Record<string, AgentUsageLine[]> = {
        codex: [{ label: '5 小时', remainingPercent: 62, resetsAt: 1796600000 }, { label: '每周', remainingPercent: 31, resetsAt: 1797000000 }],
        zcode: [{ label: '5 小时', group: 'Token', remainingPercent: 83.2, detail: '832000 / 1000000', resetsAt: 1796600000 }, { label: '每周', group: 'Token', remainingPercent: 55.7, detail: '5570000 / 10000000', resetsAt: 1797000000 }, { label: '每周', group: '积分', remainingPercent: 91, detail: '910 / 1000', resetsAt: 1797000000 }],
        dsh: [{ label: '余额', detail: '37.67 CNY' }],
        agy: [{ label: '5 小时', group: 'Gemini', remainingPercent: 75, resetsAt: 1796600000 }, { label: '每周', group: 'Gemini', remainingPercent: 40, resetsAt: 1797000000 }],
      };
      return id in samples ? { ok: true, lines: samples[id] } : { ok: false, error: '此 Agent 未开启用量观测' };
    },
    async getProviderUsage(id: string) {
      return id === 'preview' ? { ok: true, lines: [{ label: '余额', detail: '37.67 CNY' }] } : { ok: false, error: '此配置未开启用量观测' };
    },
    // 模型与思考等级（REQ-405）：浏览器预览返回示例模型，用于检查 Local Agent 卡片布局。
    async getAgentLaunchOptions() { return { ok: true, options: mockLaunchOptions() }; },
    async saveAgentLaunchOptions(patch: AgentLaunchPatch) {
      const options = { ...mockLaunchOptions(), [patch.agent]: { model: patch.model, effort: patch.effort } };
      localStorage.setItem('reqflow-agent-launch', JSON.stringify(options));
      return { ok: true, options };
    },
    async getAgentModels(agent: string) {
      const models: AICLIModel[] = agent === 'agy'
        ? [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoningEfforts: ['low', 'medium', 'high'] }, { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', reasoningEfforts: ['low', 'medium', 'high'] }, { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }]
        : [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }, { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', reasoningEfforts: ['low', 'medium', 'high'] }];
      return { ok: true, models, note: agent === 'agy' ? '来自 Antigravity 本机可用模型列表；手工填写请使用不带思考等级后缀的模型 ID。' : '来自 Codex 本地模型缓存；可手工填写。' };
    },
    async getShortcutSettings() {
      try {
        const raw = localStorage.getItem('reqflow-shortcuts');
        return { ok: true, settings: raw ? JSON.parse(raw) : null };
      } catch { return { ok: false, settings: null, error: '读取快捷键设置失败' }; }
    },
    async saveShortcutSettings(settings) {
      try { localStorage.setItem('reqflow-shortcuts', JSON.stringify(settings)); return { ok: true, settings }; }
      catch (e: any) { return { ok: false, error: e.message }; }
    },
    async getPreferences() {
      try {
        const raw = localStorage.getItem('reqflow-preferences');
        return { ok: true, settings: raw ? JSON.parse(raw) : null };
      } catch { return { ok: false, settings: null, error: '读取偏好设置失败' }; }
    },
    async savePreferences(settings) {
      try { localStorage.setItem('reqflow-preferences', JSON.stringify(settings)); return { ok: true, settings }; }
      catch (e: any) { return { ok: false, error: e.message }; }
    },
    async getWorkspace() {
      const r = load();
      return { ok: true, state: r.state, version: r.version };
    },
    async apply(action: any) {
      const r = load();
      const scopes = mutationProjectIds(action);
      const projectVersions = action.expectedProjectVersions;
      const conflict = projectVersions !== undefined ? (!scopes || scopes.some(id => r.state.projects.find(p => p.id === id)?.revision !== projectVersions[id])) : action.expectedVersion !== undefined && action.expectedVersion !== r.version;
      const contentConflict = scopes && action.expectedProjectSignatures !== undefined && (await Promise.all(scopes.map(async id => {
        const project = r.state.projects.find(p => p.id === id);
        return !project || action.expectedProjectSignatures[id] !== await projectConcurrencyToken(project);
      }))).some(Boolean);
      if (conflict || contentConflict) return { ok: false, error: '数据已被其他方式修改，请刷新后重试。', code: 'VERSION_CONFLICT' };
      try {
        await apply(r.state, action);
        persist(r.state, r.version + 1);
        return { ok: true, state: normalizeWorkspace(r.state), version: version };
      } catch (e: any) {
        return { ok: false, error: e?.message || '保存失败' };
      }
    },
    async appInfo() {
      // 与 Electron 端 app.getVersion() 同源，浏览器预览也能看到真实版本号
      return { version: pkg.version, dataFile: '(浏览器预览 · localStorage)', platform: 'browser' };
    }
  };
}
