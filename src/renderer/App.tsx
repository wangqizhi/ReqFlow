import { FileDiff } from './file-diff';
import { VerificationVersions } from './verification-versions';
// ReqFlow 主界面 —— 移植自线上 app/page.tsx 的完整工作台逻辑，
// 交互与状态流与线上一致；新增「帮助 / CLI 参考」入口。

import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import {
  DEFAULT_BASELINE_TEMPLATE, DEFAULT_DELIVERY, DEFAULT_PUBLISH_TEMPLATE, DEFAULT_CONTEXT_RULES_LIMIT, MIN_CONTEXT_RULES_LIMIT, MAX_CONTEXT_RULES_LIMIT, buildPrompt, requirementSettings, unresolvedFailures, pendingCommitItems, pendingVerificationPublished, compareArchivedItems, mutationProjectIds, projectConcurrencyToken,
  scheduledBatch, activeAIExecution, type Attachment, type CustomPromptTemplate, type Item, type Project, type Workspace
} from '../core/domain';
import { bridge, type PublishSession, type ServerAgentEntry } from './api';
import { getPublishVersionBaseline, publishProject, publishVersionKey, savePublishVersionBaseline } from './publish';
import { AgentTerminal, PublishTerminal, useTerminalSetting, agentNeedsInput } from './publish-terminal';
import {
  Check, ChevronDown, Download, FileText, Folder, FolderOpen, GitBranch, HelpCircle, History,
  Layers, Maximize2, MessageSquare, Play, Plus, RefreshCw, Rocket, Search, Server, ShieldAlert, Terminal, Trash, X, ImageIcon, Settings, EyeOff, BarChart
} from './icons';
import { HelpOverlay } from './help';
import { UpdateButton } from './update';
import { ProjectBrowser } from './browser';
import { SettingsPage, settingsTabs, type SettingsPageHandle } from './settings';
import { GuidanceField, FileMentionTextarea } from './guide-fields';
import { AIRequirements } from './ai-requirements';
import { ChatMode, type ChatItemPatch, type ChatTerminalView } from './chat-mode';
import type { AIDraft } from '../core/ai';
import type { ChatCandidateItem, ChatSubmissionReceipt } from '../core/ai-chat';
import { ProjectCreate } from './project-create';
import { ProjectManager } from './project-manager';
import { SSHDirectory, isSSH } from './ssh-directory';
import { projectDragType, projectDrop, projectDragOver, projectDragLeave, projectDragEnd } from './project-drag';
import { renderMarkdown } from './markdown';
import { AttachmentImage } from './attachment-image';
import { PublishTail } from './publish-tail';
import { ContentWorkspace } from './content';
import { executorLabel, useLocalAgents, useAssignSetting, agentName, agentLogOnly, TERMINAL_AGENTS } from './assignment';
import { ModsPage, modsSettingTabs } from './mods';
import { AgentUsageButton, useAgentUsageSettings } from './agent-usage';
const allSettingsTabs: readonly (readonly [string, string])[] = [...settingsTabs, ...modsSettingTabs];
import { StatsPanel } from './stats-panel';
import { createTaskCompletionAlertState, detectNewAgentCompletions } from './task-completion-alert';
import { localDate, matchesSchedule } from '../core/dates';
import { AIConsole, aiConsole, useAIConsole } from './ai-console';
import { canResumeAgent, continuePrompt, executionDuration, itemExecuting, sessionOwnsItem, stalledSessionItems, type AgentSession } from './agent-session';
import { matchesShortcut, useShortcutSettings } from './shortcuts';

const labels: Record<string, string> = {
  feature: '新需求', improvement: '优化', bug: '修复',
  ready: '待执行', in_progress: '待开发', pending_verification: '待验证', archived: '已归档'
};
const phases: [string, string][] = [
  ['feature', '需求池'], ['generate', '排期表'],
  ['pending_verification', '待验证'], ['archived', '归档']
];
const clientLabels = { codex: 'Codex', zcode: 'ZCode', pi: 'Pi', 'claude-code': 'Claude Code', dsh: 'DeepSeek Harness', opencode: 'OpenCode', antigravity: 'Antigravity', agy: 'Antigravity (agy)' };
const TERMINAL_CLIS = [['codex', 'Codex'], ['claude-code', 'Claude Code'], ['pi', 'pi'], ['agy', 'Antigravity (agy)']] as const;
const emptyForm = { title: '', body: '', criteria: '', type: 'feature', priority: 'P1', executor: 'ai' };
// 上次使用的项目（REQ-029）：启动时恢复；项目切换即记录，关闭程序时最近一次选择已保存
const LAST_PROJECT_KEY = 'reqflow-last-project';
const SIDEBAR_VIEW_KEY = 'reqflow-sidebar-project-view';
const CHAT_MODE_KEY = 'reqflow-chat-mode';
// REQ-334：最近项目只按「新建需求」与「完成验证」排序，点击切换项目不再改变顺序
const RECENT_EVENTS = new Set(['创建', '验证通过', '验证失败']);
type ProjectCommand = 'cli' | 'run' | 'publish';
const projectCommandNames: Record<ProjectCommand, string> = { cli: '在 CLI 中打开', run: '运行', publish: '发布' };

function projectRecentTime(pr: Project): number {
  let latest = 0;
  for (const item of pr.items || []) {
    for (const h of item.history || []) {
      if (!h || !RECENT_EVENTS.has(h.event) || typeof h.time !== 'string') continue;
      const ms = Date.parse(h.time);
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    }
  }
  return latest;
}

export default function App() {
  const agentUsage = useAgentUsageSettings();
  const [data, setData] = useState<Workspace | null>(null);
  const [version, setVersion] = useState(0);
  const [appVersion, setAppVersion] = useState('');
  const [pid, setPid] = useState('');
  const [projectQuery, setProjectQuery] = useState('');
  const [sidebarView, setSidebarView] = useState<'folder' | 'recent'>(() => {
    try { return localStorage.getItem(SIDEBAR_VIEW_KEY) === 'recent' ? 'recent' : 'folder'; } catch { return 'folder'; }
  });
  const shortcuts = useShortcutSettings();
  function changeSidebarView(next: 'folder' | 'recent') {
    setSidebarView(next);
    try { localStorage.setItem(SIDEBAR_VIEW_KEY, next); } catch { /* ignore */ }
  }
  const [tab, setTabState] = useState('feature');
  const projectTabs = useRef<Record<string, string>>({});
  function savedTab(id: string) {
    try { return projectTabs.current[id] || localStorage.getItem('reqflow-flow-tab:' + id) || 'feature'; } catch { return projectTabs.current[id] || 'feature'; }
  }
  function setTab(next: string | ((previous: string) => string)) {
    setTabState(previous => {
      const value = typeof next === 'function' ? next(previous) : next;
      if (p) { projectTabs.current[p.id] = value; try { localStorage.setItem('reqflow-flow-tab:' + p.id, value); } catch {} }
      return value;
    });
  }
  // REQ-205：指派 Agent 的交互终端会话；item 为正在执行的需求，needsInput 表示终端可能在等待输入
  const [agentSessions, setAgentSessions] = useState<Record<string, AgentSession>>({});
  const [previousAgents, setPreviousAgents] = useState<Record<string, AgentSession[]>>({});
  // REQ-212：指派终端在独立窗口打开时隐藏停靠终端，窗口关闭后恢复
  const [agentDetached, setAgentDetached] = useState<Record<string, boolean>>({});
  const [executionClock, setExecutionClock] = useState(Date.now());
  const [releaseItem, setReleaseItem] = useState<Item | null>(null);
  const [chatRelease, setChatRelease] = useState<{ project: string; items: { id: string; number: string; run?: string; assignmentBatch?: string }[] } | null>(null);
  const [chatBatchConfirm, setChatBatchConfirm] = useState<{ action: '退回' | '通过'; project: string; items: Item[] } | null>(null);
  const [archiveView, setArchiveView] = useState('items');
  const [scheduleMode, setScheduleMode] = useState('through');
  const [scheduleDate, setScheduleDate] = useState(localDate());
  const [selected, setSelected] = useState<string[]>([]);
  const [globalSelected, setGlobalSelected] = useState<string[]>([]);
  const [bulkConfirm, setBulkConfirm] = useState<'project' | 'global' | null>(null);
  const [batchId, setBatchId] = useState('');
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [archiveDate, setArchiveDate] = useState('');
  // REQ-142：从批次历史进入某一批次后，归档列表只显示该批次的需求
  const [archiveBatchId, setArchiveBatchId] = useState('');
  // REQ-131：归档日期按「年 → 月 → 日」文件夹树展开浏览；同一层只保留一个展开项
  const [archiveOpenYear, setArchiveOpenYear] = useState('');
  const [archiveOpenMonth, setArchiveOpenMonth] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('已保存');
  const [modal, setModal] = useState('');
  const [reviewIds, setReviewIds] = useState<string[]>([]);
  const [reviewTotal, setReviewTotal] = useState(0);
  const [editing, setEditing] = useState<Item | null>(null);
  const [form, setForm] = useState<any>(emptyForm);
  const [guide, setGuide] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [note, setNote] = useState('');
  const [returnImages, setReturnImages] = useState<Attachment[]>([]);
  const [readingReturnImages, setReadingReturnImages] = useState(false);
  const returnImageSession = useRef(0);
  const [fixedIdx, setFixedIdx] = useState<number[]>([]); // 二次退回时确认「已修复」的旧问题下标
  const [delivery, setDelivery] = useState('');
  const [verifyKind, setVerifyKind] = useState<'none' | 'exe' | 'url'>('none'); // 验证源类型（REQ-060）
  const [verifyValue, setVerifyValue] = useState('');
  const [baselineTpl, setBaselineTpl] = useState(''); // 基线需求模板（REQ-064），空串表示使用默认模板
  const [deleteRulesConfirm, setDeleteRulesConfirm] = useState(false);
  const [rulesLimit, setRulesLimit] = useState(DEFAULT_CONTEXT_RULES_LIMIT); // 守则字数上限（REQ-185）
  const [guideTab, setGuideTab] = useState('guide'); // REQ-151：编辑设置浮层按功能分 tab
  const [guideSaving, setGuideSaving] = useState(false);
  const guideSavingRef = useRef(false);
  const [guideSaveMessage, setGuideSaveMessage] = useState('');
  const [guideSyncServer, setGuideSyncServer] = useState(''); // REQ-240：项目关联的 Server Agent
  const [serverAgents, setServerAgents] = useState<ServerAgentEntry[]>([]);
  const [terminalCli, setTerminalCli] = useState('codex');
  const [terminalFullAccess, setTerminalFullAccess] = useState(true);
  const [versionFile, setVersionFile] = useState('');
  const [terminalOpening, setTerminalOpening] = useState(false);
  const [publishMode, setPublishMode] = useState('auto');
  const [publishPath, setPublishPath] = useState('');
  const [settingsTab, setSettingsTab] = useState('ai');
  const [settingsBusy, setSettingsBusy] = useState(false);
  const settingsPage = useRef<SettingsPageHandle>(null);
  const settingsModsTab = modsSettingTabs.some(([id]) => id === settingsTab);
  const [modsUpdates, setModsUpdates] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [mode, setMode] = useState<'FLOW' | 'CHAT' | 'CONTENT' | 'SETTINGS' | 'STATS' | 'EXECUTING'>(() => {
    try { return localStorage.getItem(CHAT_MODE_KEY) === 'true' ? 'CHAT' : 'FLOW'; } catch { return 'FLOW'; }
  });
  const mainModeRef = useRef<'FLOW' | 'CHAT'>(mode === 'CHAT' ? 'CHAT' : 'FLOW');
  function toggleChatMode() {
    const next = mode === 'CHAT' ? 'FLOW' : 'CHAT';
    mainModeRef.current = next;
    setNewMenu(false);
    setMode(next);
    try { localStorage.setItem(CHAT_MODE_KEY, String(next === 'CHAT')); } catch { /* 保留当前会话的选择 */ }
  }
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [projectCommand, setProjectCommand] = useState<{ id: string; action: ProjectCommand; cli?: string } | null>(null);
  const [projectCommandBusy, setProjectCommandBusy] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!projectMenu) return;
    projectMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const dismiss = (event: PointerEvent) => { if (!projectMenuRef.current?.contains(event.target as Node)) setProjectMenu(null); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setProjectMenu(null);
      document.querySelector<HTMLElement>(`.side-project[data-project-id="${CSS.escape(projectMenu.id)}"]`)?.focus();
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('keydown', onKey, true); };
  }, [projectMenu]);
  useEffect(() => {
    if (!projectCommand || projectCommandBusy) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setProjectCommand(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [projectCommand, projectCommandBusy]);
  const [deletingFolder, setDeletingFolder] = useState<{ id: string; name: string } | null>(null); // REQ-111 文件夹删除确认
  const [targetProject, setTargetProject] = useState('');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [directoryPicker, setDirectoryPicker] = useState(false);
  const [sshPicker, setSSHPicker] = useState(false);
  const [sshConnections, setSSHConnections] = useState<Record<string, { ok: boolean; error?: string }>>({});
  const remoteRoots = data?.projects.filter(pr => isSSH(pr.dir)).map(pr => pr.dir!).join('\n') || '';
  useEffect(() => {
    if (!bridge.sshStatus || !remoteRoots) return;
    let cancelled = false, running = false;
    const check = async () => {
      if (running) return;
      running = true;
      try { await Promise.all([...new Set(remoteRoots.split('\n'))].map(async root => {
        const result = await bridge.sshStatus!(root).catch(e => ({ ok: false, error: e.message }));
        if (!cancelled) setSSHConnections(previous => ({ ...previous, [root]: result }));
      })); } finally { running = false; }
    };
    void check(); const timer = window.setInterval(check, 15000);
    window.addEventListener('focus', check);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', check); };
  }, [remoteRoots]);
  const [advanced, setAdvanced] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const newMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!newMenu) return;
    const closeOutside = (event: PointerEvent) => {
      if (!newMenuRef.current?.contains(event.target as Node)) setNewMenu(false);
    };
    const closeEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setNewMenu(false); };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeEscape);
    };
  }, [newMenu]);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPoolTarget, setAIPoolTarget] = useState<string>();
  const [projectManagerOpen, setProjectManagerOpen] = useState(false);
  const [publishScript, setPublishScript] = useState(''); // 发布脚本相对路径（REQ-070），空串表示未检测到
  const [changedPublishVersionKey, setChangedPublishVersionKey] = useState('');
  const publishDetectKeyRef = useRef('');
  const [contextWizard, setContextWizard] = useState(false);
  const [contextFeature, setContextFeature] = useState('');
  const [rulesOpen, setRulesOpen] = useState(false);
  const [terminalSettingEnabled] = useTerminalSetting();
  const [publishStates, setPublishStates] = useState<Record<string, PublishSession & { idle?: boolean; resultDismissed?: boolean; terminalRunId?: string; terminalOpen?: boolean; terminalProject?: string; canStop?: boolean; stopping?: boolean }>>({});
  const publishControllers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const stop = () => { for (const controller of publishControllers.current.values()) controller.abort(); };
    window.addEventListener('reqflow-stop-publish-for-close', stop);
    return () => window.removeEventListener('reqflow-stop-publish-for-close', stop);
  }, []);
  const [terminalTabs, setTerminalTabs] = useState<Record<string, string>>({});
  const [chatTerminalViews, setChatTerminalViews] = useState<Record<string, ChatTerminalView>>({});
  const [shellSessions, setShellSessions] = useState<Record<string, { runId: string; open: boolean; done: boolean }>>({});
  const shellLaunching = useRef(new Set<string>());
  const [launchingShells, setLaunchingShells] = useState<Record<string, boolean>>({});
  const [detachedTerminals, setDetachedTerminals] = useState<Record<string, boolean>>({});
  const publishingIds = useRef(new Set<string>());
  const p = data?.projects.find((x) => x.id === pid && !x.hidden) || data?.projects.find(x => !x.hidden) || data?.projects[0];
  // REQ-295：AI 交互开始时展开底部终端并切到「AI 交互」页签
  const aiConsoleState = useAIConsole();
  useEffect(() => { if (aiConsoleState.focus) selectTerminalTab(p?.id || '', 'ai'); }, [aiConsoleState.focus]); // eslint-disable-line react-hooks/exhaustive-deps
  // Project snapshots are immutable: reuse derived indexes across Flow switches.
  const scheduledIds = useMemo(() => new Set((p?.items || []).filter(i => scheduledBatch(p!, i)).map(i => i.id)), [p]);
  const pendingCommitIds = useMemo(() => new Map((data?.projects || []).map(project => [project.id, new Set(pendingCommitItems(project).map(i => i.id))])), [data]);
  // REQ-289：项目列表计数随 data 缓存，设置保存等无关重渲染不再逐个项目扫描需求。
  const sidebarCounts = useMemo(() => new Map<string, { active: number; pending: number }>((data?.projects || []).map(project => {
    const active = project.items.filter(i => !i.archived);
    return [project.id, { active: active.length, pending: active.filter(i => i.status === 'pending_verification').length }];
  })), [data]);
  const terminalEnabled = terminalSettingEnabled || !!agentSessions[p?.id || ''];
  const publishing = !!publishStates[p?.id || '']?.running;
  const publishVersionSource = p?.versionFile || 'VERSION';
  const currentPublishVersionKey = p ? publishVersionKey(p) : '';
  const versionFileChanged = !!changedPublishVersionKey && changedPublishVersionKey === currentPublishVersionKey;
  const publishStep = publishStates[p?.id || '']?.step || '';
  const publishResult = publishStates[p?.id || '']?.resultDismissed ? null : publishStates[p?.id || '']?.result || null;
  const terminalSession = publishStates[p?.id || ''];
  const terminalRunId = terminalSession?.terminalRunId;
  const terminalDetached = !!terminalRunId && !!detachedTerminals[terminalRunId];
  function rememberTerminal(id: string, open: boolean) {
    try { localStorage.setItem('reqflow-terminal-open:' + id, String(open)); } catch {}
  }
  function setTerminalOpen(id: string, open: boolean) {
    rememberTerminal(id, open);
    setPublishStates(states => ({ ...states, [id]: { ...states[id], terminalOpen: open } }));
  }
  useEffect(() => {
    if (!terminalEnabled || !p || !bridge.getPublishOutput) return;
    const id = p.id, name = p.name;
    setPublishStates(states => {
      if (states[id]?.terminalRunId) return states;
      let open = false;
      // Each application session starts with the terminal collapsed.
      const now = Date.now();
      const session = states[id] || { running: false, step: '', result: null, startedAt: now, endedAt: now, revision: 1, idle: true };
      return { ...states, [id]: { ...session, terminalRunId: crypto.randomUUID(), terminalProject: name, terminalOpen: open } };
    });
  }, [terminalEnabled, p?.id, p?.name]);
  useEffect(() => {
    for (const [projectId, session] of Object.entries(publishStates)) {
      if (session.terminalRunId && session.terminalProject) {
        void bridge.syncPublishTerminal?.(session.terminalRunId, { ...session, projectId, project: session.terminalProject, result: session.result ? { ok: session.result.ok, error: session.result.error } : null }).catch(() => {});
      }
    }
  }, [publishStates]);
  useEffect(() => {
    if (!terminalRunId || !bridge.getPublishTerminal) return;
    let cancelled = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await bridge.getPublishTerminal!(terminalRunId);
        if (!cancelled && result.ok) setDetachedTerminals(previous => previous[terminalRunId] === result.detached ? previous : { ...previous, [terminalRunId]: result.detached });
      } finally { if (!cancelled) timer = setTimeout(() => void poll().catch(() => {}), 500); }
    };
    void poll().catch(() => {});
    return () => { cancelled = true; clearTimeout(timer); };
  }, [terminalRunId]);
  async function detachTerminal() {
    if (!terminalSession?.terminalRunId || !p || !bridge.openPublishTerminal || !bridge.syncPublishTerminal) throw Error('独立终端仅桌面版支持');
    const synced = await bridge.syncPublishTerminal(terminalSession.terminalRunId, { ...terminalSession, projectId: p.id, project: p.name, result: terminalSession.result ? { ok: terminalSession.result.ok, error: terminalSession.result.error } : null });
    if (!synced.ok) throw Error(synced.error || '无法同步终端状态');
    const opened = await bridge.openPublishTerminal(terminalSession.terminalRunId);
    if (!opened.ok) throw Error(opened.error || '无法打开独立终端');
    setDetachedTerminals(previous => ({ ...previous, [terminalSession.terminalRunId!]: true }));
  }
  const [publishConfirm, setPublishConfirm] = useState(false); // 待验证需求未处理时确认是否先验证（REQ-090）
  const [dirConfirm, setDirConfirm] = useState(false); // REQ-146：点击项目目录后确认是否从资源管理器打开
  const [editorOpening, setEditorOpening] = useState(false);
  // REQ-277：目录浮层与项目设置目录旁的图标按钮共用打开终端 CLI 逻辑，防重复提交
  const openTerminalCli = async (cli?: string) => {
    if (!p || terminalOpening || !bridge.openProjectTerminal) return;
    setTerminalOpening(true);
    try { const r = await bridge.openProjectTerminal(p.id, cli); if (!r.ok) notify(r.error || '打开终端失败', 'err'); else { setDirConfirm(false); setCliPicker(null); } }
    catch (e: any) { notify(e.message, 'err'); }
    finally { setTerminalOpening(false); }
  };
  // REQ-341：单击弹出 CLI 选择浮层（默认选中项目设置中的 CLI），双击直接以默认 CLI 打开
  const [cliPicker, setCliPicker] = useState<string | null>(null);
  const cliClickTimer = useRef<number | undefined>(undefined);
  const pickTerminalCli = () => {
    window.clearTimeout(cliClickTimer.current);
    cliClickTimer.current = window.setTimeout(() => setCliPicker(p?.terminalCli || 'codex'), 240);
  };
  const openDefaultTerminalCli = () => {
    window.clearTimeout(cliClickTimer.current);
    setCliPicker(null);
    void openTerminalCli();
  };
  useEffect(() => {
    if (!publishConfirm) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !publishing) setPublishConfirm(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [publishConfirm, publishing]);
  const [completeConfirm, setCompleteConfirm] = useState<{ project: string; bulk?: boolean; items: { id: string; version: number; number: string }[] } | null>(null);
  const [assignModal, setAssignModal] = useState<{ project: string; items: Item[]; selectedIds: string[] } | null>(null);
  const completingRef = useRef(false);
  const [completing, setCompleting] = useState(false);
  useEffect(() => {
    if (!completeConfirm) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape' && !completingRef.current) setCompleteConfirm(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [completeConfirm]);
  useEffect(() => {
    if (!assignModal) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setAssignModal(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [assignModal]);
  // REQ-101/206/207/375：提交验证弹窗与聊天模式排期表指派浮层共用已配置的 Local Agent 列表
  const [assignEnabled] = useAssignSetting();
  const { agents: localAgents } = useLocalAgents(!!assignModal || (!!completeConfirm && assignEnabled));
  const [codexBusy, setCodexBusy] = useState(false);
  const [bodyOverflows, setBodyOverflows] = useState(false); // 需求说明超出输入框（REQ-074）
  const [bodyExpanded, setBodyExpanded] = useState(false); // 打开放大编辑需求说明的大输入框
  const [sort, setSort] = useState('desc');
  const [folderName, setFolderName] = useState('');
  const [folderForm, setFolderForm] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [backgroundEditing, setBackgroundEditing] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const bodyInput = useRef<HTMLTextAreaElement>(null); // 需求说明输入框（REQ-074 溢出检测）

  const versionRef = useRef(0);
  const workspaceRef = useRef<Workspace | null>(null);
  const busyRef = useRef(false);
  const autoRef = useRef<any>(null);
  const formRef = useRef(form);
  const dirtyRef = useRef(false);
  formRef.current = form;

  function setPublishResult(result: { ok: boolean; output: string; error?: string } | null) {
    if (p) setPublishStates(states => ({ ...states, [p.id]: { ...states[p.id], running: !!states[p.id]?.running, step: states[p.id]?.step || '', result: result || states[p.id]?.result || null, resultDismissed: !result } }));
  }

  function notify(text: string, kind: 'ok' | 'err' = 'ok') {
    setToast({ text, kind });
    window.setTimeout(() => setToast(null), 1800);
  }

  function switchProject(id: string) {
    setMode(mainModeRef.current);
    setAssignModal(null);
    setProjectMenu(null);
    setNewMenu(false);
    setBackgroundEditing(false);
    setPid(id); setSelected([]); setBatchId(''); setQuery(''); setTabState(savedTab(id));
    setBrowserOpen(false); setTypeFilter('all'); setArchiveDate(''); setArchiveBatchId('');
    setPublishConfirm(false); setPublishScript('');
    void load({ quiet: true }); // REQ-076：切换项目时立即刷新 flow 状态
  }

  async function insertChatCandidates(session: string, items: ChatCandidateItem[]): Promise<ChatSubmissionReceipt[]> {
    if (!p) throw Error('项目已不存在');
    const r = await act({
      op: 'aiCandidateSubmit',
      project: p.id,
      chatSession: session,
      items: items.map(item => ({ ...item, criteria: item.criteria.join('\n') })),
    }, true);
    if (!r) throw Error('加入需求池失败，请重试');
    const updated = r.projects.find(project => project.id === p.id);
    const receipts = items.map(item => updated?.aiCandidateReceipts?.[`${session}/${item.id}`]);
    if (!updated || receipts.some(receipt => !receipt)) throw Error('未收到入池编号，请重试');
    return receipts as ChatSubmissionReceipt[];
  }

  async function quickAddChatRequirement(body: string, title = '', draft?: Partial<AIDraft>): Promise<ChatSubmissionReceipt | null> {
    if (!p) return null;
    const r = await act({
      op: 'item',
      project: p.id,
      title: draft?.title ?? title,
      body: draft?.body ?? body,
      type: draft?.type || 'feature',
      priority: draft?.priority || 'P1',
      executor: 'ai',
      fromAIChat: true,
    }, true);
    if (!r) return null;
    const updated = r.projects.find(project => project.id === p.id);
    const added = updated?.items[updated.items.length - 1];
    return added ? { id: added.id, number: added.number } : null;
  }

  async function updateChatRequirement(id: string, patch: ChatItemPatch): Promise<boolean> {
    if (!p) return false;
    const existing = p.items.find(item => item.id === id);
    if (!existing) return false;
    const r = await act({
      op: 'item',
      project: p.id,
      id,
      title: patch.title,
      body: patch.body,
      type: patch.type,
      priority: patch.priority,
      criteria: patch.criteria,
      executor: existing.executor || 'ai',
      scheduledDate: patch.scheduledDate || '',
      aiValidation: existing.aiValidation,
      attachments: existing.attachments,
    }, true);
    if (r) notify(`已保存 ${existing.number}`);
    return !!r;
  }

  async function deleteChatRequirement(id: string): Promise<boolean> {
    if (!p) return false;
    const r = await act({ op: 'deleteItem', project: p.id, id }, true);
    if (r) setSelected(ids => ids.filter(itemId => itemId !== id));
    return !!r;
  }

  async function openAIWorkspace() {
    setNewMenu(false);
    if (!p) return;
    if (!bridge.openAIWorkspace) { setAiOpen(true); return; }
    try {
      const result = await bridge.openAIWorkspace(p.id);
      if (!result.ok) throw Error(result.error || '无法打开 AI 需求工作台');
    } catch (error) { notify((error as Error).message, 'err'); }
  }

  function locateAIPoolItem(project: string, receipt: ChatSubmissionReceipt) {
    switchProject(project);
    setTabState('feature');
    setQuery(receipt.number);
    setAIPoolTarget(receipt.id);
  }

  useEffect(() => {
    const receive = (event: Event) => {
      const [project, receipt] = (event as CustomEvent<[string, ChatSubmissionReceipt]>).detail;
      locateAIPoolItem(project, receipt);
    };
    window.addEventListener('reqflow-ai-pool', receive);
    return () => window.removeEventListener('reqflow-ai-pool', receive);
  }, []);

  useEffect(() => {
    if (!aiPoolTarget) return;
    const card = document.querySelector<HTMLElement>(`[data-requirement-id="${CSS.escape(aiPoolTarget)}"]`);
    if (!card) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
    setAIPoolTarget(undefined);
  }, [aiPoolTarget, data, mode, pid, tab, query]);

  // 浏览项目：未关联目录先弹出系统目录选择框，关联后打开文件浏览器
  async function browseProject() {
    if (!bridge.pickDir || !bridge.listDir) {
      notify('文件浏览仅桌面版支持（浏览器预览无本地文件访问）', 'err');
      return;
    }
    if (!p?.dir) {
      setDirectoryPicker(true);
      return;
    }
    if (bridge.openProjectBrowser) { const result = await bridge.openProjectBrowser(p.id); if (!result.ok) notify(result.error || '打开浏览窗口失败', 'err'); }
    else setBrowserOpen(true);
  }

  // REQ-146：确认后用系统资源管理器打开项目目录；浏览器预览无本地能力时降级提示
  async function openProjectDir() {
    if (!p?.dir) return;
    if (!bridge.openProjectDir) { notify('仅桌面版支持从资源管理器打开', 'err'); setDirConfirm(false); return; }
    const r = await bridge.openProjectDir(p.dir);
    setDirConfirm(false);
    if (!r.ok) notify(r.error || '打开目录失败', 'err');
  }

  async function openProjectEditor(dir = p?.dir) {
    if (!dir || !bridge.openProjectEditor || editorOpening) return;
    setEditorOpening(true);
    try {
      const result = await bridge.openProjectEditor(dir);
      if (!result.ok) throw Error(result.error || '无法用 VS Code 打开目录，请确认已安装 VS Code');
      setDirConfirm(false);
    } catch (error: any) { notify(error.message || '打开编辑器失败', 'err'); }
    finally { setEditorOpening(false); }
  }

  async function load(opts: { quiet?: boolean } = {}) {
    try {
      const r = await bridge.getWorkspace();
      if (!r.ok) throw Error(r.error);
      if (r.version >= versionRef.current) { setData(r.state); workspaceRef.current = r.state; setVersion(r.version); versionRef.current = r.version; setError(''); }
    } catch (e: any) {
      if (opts.quiet) return; // 后台自动刷新失败时保持现状，不打扰用户（手动刷新仍会提示）
      setError(e.message);
    }
  }
  // REQ-249：启动先读本地备份立即显示项目，Server Agent 远程刷新在后台异步进行，不阻塞首屏。
  const [remoteSyncing, setRemoteSyncing] = useState(false);
  const initialSyncRef = useRef<Promise<void> | null>(null);
  useEffect(() => {
    void (async () => {
      const local = await bridge.getLocalWorkspace?.().catch(() => null);
      if (local?.ok && !workspaceRef.current) {
        setData(local.state); workspaceRef.current = local.state; setVersion(local.version); versionRef.current = local.version;
      }
      if (!local?.ok) { await load(); return; }
      if (!local.state.projects.some(pr => pr.serverAgent?.id)) { initialSyncRef.current = load({ quiet: true }); return; }
      setRemoteSyncing(true);
      initialSyncRef.current = load({ quiet: true }).finally(() => setRemoteSyncing(false));
    })();
    bridge.appInfo().then((i) => setAppVersion(i.version)).catch(() => { /* 取不到版本号时仅不显示 */ });
  }, []);

  // REQ-076：flow 状态自动更新 —— 每 15 秒静默轮询，窗口重获焦点时也刷新；
  // 切换模块（changeTab）与切换项目（switchProject）会各自立即刷新。
  // 新需求表单独立于工作区快照，弹窗打开时仍可刷新 Agent 状态；已有需求编辑期间暂停。
  useEffect(() => {
    const refresh = () => { if (!busyRef.current && (!modal || (modal === 'item' && !editing))) void load({ quiet: true }); };
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [modal, editing]);

  // REQ-029：首次数据加载后恢复上次使用的项目（项目已被删除时回退第一个）
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!data || restoredRef.current) return;
    restoredRef.current = true;
    try {
      const last = localStorage.getItem(LAST_PROJECT_KEY);
      if (last && data.projects.some((x) => x.id === last)) { setPid(last); setTabState(savedTab(last)); }
    } catch { /* localStorage 不可用时保持默认项目 */ }
  }, [data]);
  useEffect(() => {
    if (!p) return;
    try { localStorage.setItem(LAST_PROJECT_KEY, p.id); } catch { /* 记录失败不影响使用 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p?.id]);

  // 数据刷新后同步弹窗持有的条目快照：弹窗标题/正文始终显示该需求最新信息，
  // 避免连续操作多条需求时显示退回前的旧条目
  useEffect(() => {
    if (!editing || !data) return;
    const fresh = p?.items.find((x) => x.id === editing.id);
    if (fresh && fresh !== editing) setEditing(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // REQ-062：Esc 关闭当前弹窗（复用关闭按钮逻辑：编辑中内容自动保存，保存中不打断）；
  // REQ-074：需求说明处于放大编辑时，Esc 先收起放大框而不关闭整个弹窗
  useEffect(() => {
    if (!modal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (deleteRulesConfirm) { if (!busy) setDeleteRulesConfirm(false); return; }
      if (bodyExpanded) { setBodyExpanded(false); return; }
      void closeModal();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal, editing, bodyExpanded, deleteRulesConfirm, busy]);

  // REQ-337：打开记录新需求弹窗（含 Ctrl+N）时默认聚焦需求说明输入框，光标置于末尾
  useEffect(() => {
    if (modal !== 'item' || editing) return;
    const timer = window.setTimeout(() => {
      const el = bodyInput.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      try { el.setSelectionRange(end, end); } catch { /* ignore */ }
    }, 30);
    return () => window.clearTimeout(timer);
  }, [modal, editing]);

  // REQ-074：需求说明超出输入框高度时，在「展开更多设置」旁显示「放大编辑」按钮
  useEffect(() => {
    if (modal !== 'item') { setBodyOverflows(false); return; }
    const el = bodyInput.current;
    setBodyOverflows(!!el && el.scrollHeight > el.clientHeight + 1);
  }, [modal, form.body]);

  // 发布脚本检测（REQ-070 / REQ-393）：检测到 scripts/ 或项目根目录下的 publish 脚本时显示「发布」按钮，
  // 切换项目或发布配置期间先清空旧脚本，识别完成前不提前露出按钮。脚本常由 AI 在应用外创建，窗口重获焦点或关闭文件浏览器时重查。
  useEffect(() => {
    let cancelled = false;
    const detectKey = `${p?.id || ''}|${p?.dir || ''}|${p?.publishScript ?? '__auto__'}`;
    const targetChanged = publishDetectKeyRef.current !== detectKey;
    publishDetectKeyRef.current = detectKey;
    const detect = async (reset = false) => {
      if (isSSH(p?.dir)) { setPublishScript(''); return; }
      if (p?.publishScript !== undefined) { setPublishScript(p.publishScript); return; }
      if (!p?.dir || !bridge.detectPublish) { setPublishScript(''); return; }
      if (reset) setPublishScript('');
      const r = await bridge.detectPublish(p.dir);
      if (!cancelled && r.ok) setPublishScript(r.script || '');
    };
    void detect(targetChanged);
    const onFocus = () => { void detect(false); };
    window.addEventListener('focus', onFocus);
    return () => { cancelled = true; window.removeEventListener('focus', onFocus); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p?.id, p?.dir, p?.publishScript, browserOpen]);

  useEffect(() => {
    const dir = p?.dir;
    const loadVersion = bridge.getPublishVersionStatus;
    if (mode !== 'CHAT' || publishing || !dir || isSSH(dir) || !loadVersion) return;
    let cancelled = false;
    let checking = false;
    const checkVersion = async () => {
      if (checking) return;
      checking = true;
      try {
        const baseline = getPublishVersionBaseline(currentPublishVersionKey);
        const result = await loadVersion(dir, publishVersionSource, baseline === undefined);
        if (cancelled || !result.ok) return;
        const knownVersion = baseline ?? result.gitBaseline ?? result.fingerprint;
        if (baseline === undefined) savePublishVersionBaseline(currentPublishVersionKey, knownVersion);
        setChangedPublishVersionKey(knownVersion !== result.fingerprint ? currentPublishVersionKey : '');
      } catch { /* 下一次轮询重试 */ }
      finally { checking = false; }
    };
    void checkVersion();
    const timer = window.setInterval(checkVersion, 10000);
    window.addEventListener('focus', checkVersion);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkVersion);
    };
  }, [mode, publishing, p?.dir, publishVersionSource, currentPublishVersionKey]);

  // REQ-070：Esc 关闭发布输出弹窗
  useEffect(() => {
    if (!publishResult || (terminalEnabled && terminalSession?.terminalRunId)) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPublishResult(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [publishResult, terminalEnabled, terminalSession?.terminalRunId]);

  // REQ-146：Esc 关闭目录打开确认浮层
  useEffect(() => {
    if (!dirConfirm) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDirConfirm(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirConfirm]);

  async function act(a: any, quiet = false, interactive = false): Promise<(Workspace & { createdProjectId?: string }) | false> {
    if (busyRef.current) {
      if (!quiet) notify('正在保存，请稍后再试', 'err');
      return false;
    }
    busyRef.current = true; if (!interactive) setBusy(true); setSaved('保存中…');
    try {
      // 默认作用于当前项目；操作显式携带 project 时（如删除其他项目）以传入值为准
      const action = { project: p?.id, ...a };
      // REQ-249：关联 Server Agent 的项目在启动同步完成前先等待连接，避免基于旧备份提交冲突。
      if (initialSyncRef.current && workspaceRef.current?.projects.find(pr => pr.id === action.project)?.serverAgent?.id) {
        setSaved('正在连接 Server Agent…');
        await initialSyncRef.current;
        setSaved('保存中…');
      }
      const initialDraft = JSON.stringify(workspaceRef.current?.projects.find(pr => pr.id === action.project)?.requirementDraft);
      const chatSubmission = action.op === 'aiCandidateSubmit';
      const canRebase = action.op === 'requirementDraft' || (action.op === 'executionRelease' && !!action.run) || (action.op === 'item' && !action.id);
      const save = async () => {
        const scopes = mutationProjectIds(action);
        const expectedProjectVersions = scopes ? Object.fromEntries(scopes.map(id => [id, workspaceRef.current?.projects.find(pr => pr.id === id)?.revision ?? 0])) : undefined;
        const expectedProjectSignatures = scopes ? Object.fromEntries(await Promise.all(scopes.map(async id => {
          const project = workspaceRef.current?.projects.find(pr => pr.id === id);
          if (!project) throw Error('项目已不存在，请刷新后重试');
          return [id, await projectConcurrencyToken(project)];
        }))) : undefined;
        return bridge.apply({ ...action, expectedVersion: versionRef.current, expectedProjectVersions, expectedProjectSignatures });
      };
      let r = await save();
      if (!r.ok && r.code === 'VERSION_CONFLICT') {
        // Refresh concurrency metadata without touching the local form. Only a
        // new requirement/draft or run-scoped release can merge unrelated changes.
        const latest = await bridge.getWorkspace();
        if (!latest.ok) throw Error(latest.error);
        const project = latest.state.projects.find(pr => pr.id === action.project);
        const sameDraft = project && JSON.stringify(project.requirementDraft) === initialDraft;
        setData(latest.state); workspaceRef.current = latest.state;
        setVersion(latest.version); versionRef.current = latest.version;
        const hasReceipts = chatSubmission && action.items.every((item: { id: string }) =>
          project?.aiCandidateReceipts?.[action.chatSession + '/' + item.id]);
        if (hasReceipts || (canRebase && project && (sameDraft || action.op === 'executionRelease'))) r = await save();
      }
      if (!r.ok) throw Error(r.error);
      if (r.version >= versionRef.current) { setData(r.state); workspaceRef.current = r.state; setVersion(r.version); versionRef.current = r.version; }
      setSaved('已保存'); setError(r.warning || '');
      if (r.warning) notify(r.warning, 'err');
      else if (!quiet) notify(r.summary || '已保存');
      return { ...r.state, createdProjectId: r.createdProjectId };
    } catch (e: any) {
      setError(e.message); setSaved('保存失败');
      if (interactive) setGuideSaveMessage('保存失败，输入已保留：' + e.message);
      notify(e.message, 'err');
      return false;
    } finally {
      busyRef.current = false; if (!interactive) setBusy(false);
    }
  }

  function defaultRequirementForm() {
    return {
      ...emptyForm, aiValidation: false,
      deliveryGuidance: p!.deliveryGuidance === DEFAULT_DELIVERY
        ? '说明改动、未解决的问题。' : p!.deliveryGuidance
    };
  }

  async function clearRequirement() {
    if (editing || busyRef.current || uploading) return;
    clearTimeout(autoRef.current);
    const defaults = defaultRequirementForm();
    if (!await act({ op: 'requirementDraft', draft: defaults }, true)) return;
    dirtyRef.current = false;
    formRef.current = defaults;
    setForm(defaults);
    setAdvanced(false); setBodyExpanded(false); setBodyOverflows(false);
    if (imageInput.current) imageInput.current.value = '';
    bodyInput.current?.focus();
  }

  function edit(i?: Item, template?: CustomPromptTemplate) {
    dirtyRef.current = false;
    clearTimeout(autoRef.current);
    setEditing(i || null);
    setForm(i
      ? { ...i, ...requirementSettings(p!, i), criteria: i.criteria.join('\n'), failureNotes: Object.fromEntries(unresolvedFailures(i).map(f => [f.time, f.note])) }
      : template ? { ...defaultRequirementForm(), title: template.name, body: template.content } : p!.requirementDraft || defaultRequirementForm());
    setAdvanced(false); setNewMenu(false);
    setModal('item');
  }

  // 基线需求（REQ-064）：项目模板 > 全局模板（REQ-071，设置中统一配置）> 默认模板
  function editBaseline() {
    setNewMenu(false);
    dirtyRef.current = false;
    clearTimeout(autoRef.current);
    setEditing(null);
    setForm({
      ...emptyForm, type: 'improvement', aiValidation: false,
      deliveryGuidance: p!.deliveryGuidance === DEFAULT_DELIVERY
        ? '说明改动、未解决的问题。' : p!.deliveryGuidance,
      body: p!.baselineTemplate || data?.baselineTemplate || DEFAULT_BASELINE_TEMPLATE
    });
    setAdvanced(false);
    setModal('item');
  }

  // 发布功能需求（REQ-070）：预填一条在 scripts/ 下创建 publish 发布脚本的需求；
  // AI 完成后应用检测到脚本，「浏览项目」旁出现「发布」按钮，菜单里此项随之隐藏
  function editPublish() {
    setNewMenu(false);
    dirtyRef.current = false;
    clearTimeout(autoRef.current);
    setEditing(null);
    setForm({
      ...emptyForm, title: '创建发布脚本', type: 'improvement', aiValidation: false,
      deliveryGuidance: p!.deliveryGuidance === DEFAULT_DELIVERY
        ? '说明改动、未解决的问题。' : p!.deliveryGuidance,
      body: data?.publishTemplate || DEFAULT_PUBLISH_TEMPLATE
    });
    setAdvanced(false);
    setModal('item');
  }

  // 执行发布脚本（REQ-070）：运行项目目录下的 publish 脚本，完成后弹窗展示输出（含产物位置）
  async function runPublish(project = p, script = publishScript): Promise<{ ok: boolean; output: string; error?: string } | undefined> {
    if (!project?.dir || !script || publishingIds.current.has(project.id)) return undefined;
    if (!bridge.runPublish) { notify('发布仅桌面版支持（浏览器预览无本地脚本访问）', 'err'); return undefined; }
    setPublishConfirm(false);
    const controller = new AbortController();
    publishControllers.current.set(project.id, controller);
    publishingIds.current.add(project.id);
    const update = (patch: Partial<typeof publishStates[string]>) => setPublishStates(states => ({ ...states, [project.id]: { ...(states[project.id] || { running: false, step: '', result: null, startedAt: 0 }), ...patch, revision: (states[project.id]?.revision || 0) + 1 } }));
    const terminalRunId = crypto.randomUUID();
    const previousAgent = agentSessions[project.id], previousPublish = publishStates[project.id];
    const wasOpen = !!shellSessions[project.id]?.open || (!!previousAgent?.open && !agentDetached[previousAgent.runId]) ||
      (!!previousPublish?.terminalOpen && !detachedTerminals[previousPublish.terminalRunId || '']) || (project.id === p?.id && aiConsoleState.open);
    if (wasOpen) selectTerminalTab(project.id, 'publish');
    update({ running: true, idle: false, step: '', result: null, resultDismissed: false, startedAt: Date.now(), endedAt: undefined, terminalRunId, terminalOpen: wasOpen, terminalProject: project.name, canStop: false, stopping: false });
    let finalResult: { ok: boolean; output: string; error?: string } | undefined;
    try {
      const prepared = await bridge.preparePublish?.(project.dir!, script, terminalRunId);
      if (prepared && !prepared.ok) throw Error(prepared.error || '无法准备发布任务');
      update({ canStop: !!prepared && !!bridge.stopPublish });
      const r = await publishProject(project, script, bridge, step => {
        if (controller.signal.aborted) throw Error('发布已中断');
        update({ step });
      }, terminalRunId);
      finalResult = { ok: !!r.ok, output: r.output || '', error: r.error };
      update({ result: finalResult });
      if (r.ok) {
        const snapshot = await bridge.getPublishVersionStatus?.(project.dir, project.versionFile || 'VERSION', false).catch(() => undefined);
        if (snapshot?.ok) {
          const key = publishVersionKey(project);
          savePublishVersionBaseline(key, snapshot.fingerprint);
          setChangedPublishVersionKey(current => current === key ? '' : current);
        }
      }
      if (r.warning) notify(r.warning, 'err');
      // REQ-110：整个发布流程结束时上报，窗口不在最前端时由主进程弹系统通知
      void bridge.publishNotice?.({ ok: !!r.ok, project: project.name, detail: r.ok ? '发布脚本已执行完毕，产物位置见应用内发布输出。' : r.error || '发布脚本执行失败' });
    } catch (e: any) {
      finalResult = { ok: false, output: '', error: e?.message || '执行发布脚本失败' };
      update({ result: finalResult });
      void bridge.publishNotice?.({ ok: false, project: project.name, detail: e?.message || '发布流程执行失败' });
    } finally {
      await bridge.stopPublish?.(terminalRunId).catch(() => {});
      publishControllers.current.delete(project.id);
      publishingIds.current.delete(project.id);
      update({ running: false, step: '', endedAt: Date.now(), canStop: false, stopping: false });
      void load({ quiet: true });
    }
    return finalResult;
  }

  async function stopPublish() {
    const id = p?.id, session = id ? publishStates[id] : undefined;
    if (!id || !session?.running || !session.canStop || session.stopping || !session.terminalRunId) return;
    publishControllers.current.get(id)?.abort();
    setPublishStates(states => ({ ...states, [id]: { ...states[id], stopping: true, step: '正在中断…' } }));
    try {
      const r = await bridge.stopPublish?.(session.terminalRunId);
      if (!r?.ok) throw Error(r?.error || '中断失败');
    } catch (e: any) {
      setPublishStates(states => ({ ...states, [id]: { ...states[id], stopping: false } }));
      notify(e.message, 'err');
    }
  }

  // REQ-205/206/216：在提交验证弹窗指派 Codex / pi / Claude Code / DeepSeek Harness，终端立即执行这条需求并进入「执行中」
  async function startAgentSession(items: { id: string }[], agent: string, project = p, claimRun?: string) {
    if (!project || codexBusy) return;
    const projectId = project.id;
    setCodexBusy(true);
    try {
      const result = claimRun ? await bridge.resumeAgent?.(projectId, items[0].id, claimRun)
        : await bridge.startAgent?.(projectId, agent, items.map(item => item.id));
      if (!result?.ok || !result.runId) throw Error(result?.error || '当前桌面版不支持交互终端');
      // 重复指派同一需求会复用已有会话，以后端返回的实际 Agent 为准
      const actual = result.agent && TERMINAL_AGENTS.includes(result.agent) ? result.agent : agent;
      const oldSession = agentSessions[projectId];
      if (oldSession && oldSession.runId !== result.runId) setPreviousAgents(history => ({ ...history, [projectId]: [...(history[projectId] || []).filter(s => s.runId !== oldSession.runId), oldSession] }));
      setAgentSessions(sessions => {
        const previous = sessions[projectId];
        const ids = result.items || items.map(item => item.id);
        const assignments = result.assignments || Object.fromEntries(project.items.flatMap(item => {
          if (!ids.includes(item.id)) return [];
          const saved = previous?.runId === result.runId ? previous?.assignments[item.id] : undefined;
          if (saved) return [[item.id, saved]];
          const batch = scheduledBatch(project, item);
          return batch ? [[item.id, { version: item.version, batchId: batch.id }]] : [];
        }));
        return { ...sessions, [projectId]: { runId: result.runId!, open: true, assignments, agent: actual, preserveClaim: result.preserveClaim, startedAt: previous?.runId === result.runId ? previous.startedAt : Date.now() } };
      });
      if (mode === 'EXECUTING' || projectId !== p?.id) {
        switchProject(projectId);
        setTabState('executing');
      } else {
        setTab('executing');
      }
      selectTerminalTab(projectId, 'agent');
      setCompleteConfirm(null);
      setAssignModal(null);
      notify(claimRun ? '正在恢复 ' + agentName(actual) + ' 会话，请查看终端'
        : agentLogOnly(actual) ? '已启动 ' + agentName(actual) + ' 任务日志，等待插件完成需求' : '已在终端启动 ' + agentName(actual) + '，需求进入执行中');
    } catch (e: any) { notify(e.message, 'err'); }
    finally { setCodexBusy(false); }
  }

  function resumeAgentSession(project: Project, item: Item) {
    const execution = activeAIExecution(item);
    if (execution) void startAgentSession([item], execution.client, project, execution.runId);
  }

  // 运行验证源（REQ-077）：按钮移到顶部「浏览项目 / 发布」旁，仅项目配置了验证源时出现
  async function runVerifySource(project = p) {
    if (!project?.verifySource) return;
    if (!bridge.openVerifySource) { notify('运行验证源仅桌面版支持', 'err'); return; }
    const r = await bridge.openVerifySource(project.verifySource);
    if (!r.ok) notify(r.error || '打开验证源失败', 'err');
  }

  async function readImages(files: FileList | File[], current: Attachment[]) {
    if (current.length + files.length > 12) throw Error('每条需求最多保留 12 张图片');
    let next = Math.max(0, ...current.map(a => Number(a.label.replace('图片', '')))) + 1;
    const additions: Attachment[] = [];
    for (const file of Array.from(files)) {
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 10 * 1024 * 1024)
        throw Error('支持 PNG/JPG/WebP/GIF，每张最多 10MB');
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(Error('读取图片失败'));
        reader.readAsDataURL(file);
      });
      additions.push({ id: crypto.randomUUID(), label: '图片' + next++, name: file.name, dataUrl });
    }
    return additions;
  }

  function pastedImages(event: ClipboardEvent) {
    const images = Array.from(event.clipboardData.items)
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile()).filter((file): file is File => !!file);
    if (images.length) event.preventDefault();
    return images;
  }

  async function uploadImages(files: FileList | File[] | null) {
    if (!files?.length || uploading) return;
    setUploading(true);
    try {
      const current = formRef.current.attachments || [];
      const additions = await readImages(files, current);
      change({ ...formRef.current, attachments: [...current, ...additions] });
    } catch (e: any) { notify(e.message, 'err'); }
    finally { setUploading(false); }
  }

  function itemAction(formValue: any) {
    const { deliveryGuidance: _deliveryGuidance, ...fields } = formValue;
    return fields;
  }

  function change(f: any) {
    dirtyRef.current = true;
    formRef.current = f;
    setForm(f);
    if (editing) {
      setSaved('等待保存…');
      clearTimeout(autoRef.current);
      autoRef.current = setTimeout(async () => {
        if (await act({ op: 'item', ...itemAction(f), id: editing.id }, true)) {
          if (formRef.current === f) dirtyRef.current = false;
        }
      }, 800);
    }
  }

  // 执行中的需求也可参与生成：前一轮未完成时可与新需求累积生成，或单独生成
  // REQ-205：指派的交互终端会话同样视为执行中；插件领取后由 aiExecution 记录呈现
  const agentSession = agentSessions[p?.id || ''];
  const executing = (i: Item) => itemExecuting(i, agentSession, p);
  const [diffOpen, setDiffOpen] = useState(false);
  const [executionView, setExecutionView] = useState<'executing' | 'pending'>('executing');
  const globalPending = useMemo(() => (data?.projects || []).flatMap(project => project.items.filter(i => !i.archived && i.status === 'pending_verification').map(item => ({ project, item }))), [data]);
  const globalExecuting = useMemo(() => (data?.projects || []).flatMap(project => project.items.filter(i => itemExecuting(i, agentSessions[project.id], project)).map(item => ({ project, item }))), [data, agentSessions]);
  const eligible = (i: Item) => !i.archived && !executing(i) && (i.status === 'ready' || i.status === 'in_progress');
  const bulkEligible = (i: Item) => eligible(i) && !i.deferred;
  const actionEligible = (i: Item) => tab === 'generate' ? allInProgress.some(x => x.id === i.id) : tab === 'executing' ? !!activeAIExecution(i) : bulkEligible(i);
  const picked = selected.map((id) => p?.items.find((i) => i.id === id)).filter((i): i is Item => !!i && eligible(i));
  // 「提交验证」页顶部按钮：把待执行与执行中的全部需求合成一条 Prompt
  const executingItems = useMemo(() => (p?.items || []).filter(i => itemExecuting(i, agentSession, p)), [p, agentSession]);
  const allInProgress = useMemo(() => (p?.items || []).filter((i) => !i.archived && !itemExecuting(i, agentSession, p) && (i.status === 'in_progress' || (i.status === 'ready' && !!p && scheduledIds.has(i.id)))), [p, agentSession, scheduledIds]);
  // 待验证需求（REQ-090 / REQ-390）：存在时点击「发布」先弹确认浮层；当前待验证需求均已发布成功过则显示「重新发布」
  const pendingVerifyItems = useMemo(() => (p?.items || []).filter((i) => !i.archived && i.status === 'pending_verification'), [p]);
  const pendingVerifyPublished = useMemo(() => pendingVerificationPublished(p), [p]);
  const inProgressIds = useMemo(() => new Set(allInProgress.map(i => i.id)), [allInProgress]);
  const inProgress = useMemo(() => allInProgress.filter(i => matchesSchedule(i.scheduledDate, scheduleMode, scheduleDate)
    && (typeFilter === 'all' || i.type === typeFilter)
    && [i.title, i.number, i.body].join(' ').toLowerCase().includes(query.toLowerCase())), [allInProgress, scheduleMode, scheduleDate, typeFilter, query]);
  useEffect(() => {
    if (!executingItems.length) setTab(current => current === 'executing' ? 'generate' : current);
  }, [executingItems.length, tab]);
  const showExecutionClock = (mode === 'FLOW' || mode === 'EXECUTING') && globalExecuting.length > 0;
  useEffect(() => {
    if (!showExecutionClock) return;
    setExecutionClock(Date.now());
    const timer = window.setInterval(() => setExecutionClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [showExecutionClock]);
  // REQ-394：存在执行中任务时加快后台轮询，确保应用最小化时任务完成后及时闪烁任务栏图标
  useEffect(() => {
    if (!globalExecuting.length) return;
    const poll = () => { if (!busyRef.current && (!modal || (modal === 'item' && !editing))) void load({ quiet: true }); };
    const timer = window.setInterval(poll, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalExecuting.length > 0, modal, editing]);
  // REQ-394：Agent 任务首次从「执行中」切换到「待验证」时，最小化/非前台状态下闪烁任务栏图标，恢复/激活后立即停止
  const taskCompletionAlertRef = useRef(createTaskCompletionAlertState());
  useEffect(() => {
    if (!data) return;
    const completed = detectNewAgentCompletions(taskCompletionAlertRef.current, data, agentSessions);
    if (completed.length > 0) {
      void bridge.windowControl?.('flash').catch(() => {});
    }
  }, [data, agentSessions]);
  useEffect(() => {
    const stopFlash = () => { void bridge.windowControl?.('stopFlash').catch(() => {}); };
    const onVisibility = () => { if (document.visibilityState === 'visible' && document.hasFocus()) stopFlash(); };
    window.addEventListener('focus', stopFlash);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', stopFlash);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  // REQ-205：终端收起后仍轮询会话状态；等待输入时在「执行中」页签红色提醒
  useEffect(() => {
    const collapsed = Object.entries(agentSessions).filter(([, s]) => !s.done);
    if (!collapsed.length || !bridge.agentStatus) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      for (const [projectId, session] of collapsed) {
        void bridge.agentStatus!(session.runId).then(r => {
          if (cancelled || !r?.ok) return;
          if (r.done) void load({ quiet: true });
          setAgentSessions(previous => previous[projectId]?.runId === session.runId
            ? { ...previous, [projectId]: { ...previous[projectId], needsInput: agentNeedsInput(r.done, r.idleMs), done: !!r.done } }
            : previous);
        }).catch(() => { /* 状态轮询失败时保持现状，下一轮重试 */ });
      }
    }, 3000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [agentSessions]);
  // 待验证期间继续交互；全部关联需求归档或移除后停止会话。
  const agentClosedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    for (const [projectId, session] of Object.entries(agentSessions)) {
      if (session.done || agentClosedRef.current.has(session.runId)) continue;
      const project = data.projects.find(project => project.id === projectId);
      if (project?.items.some(i => sessionOwnsItem(i, session, project))) continue;
      agentClosedRef.current.add(session.runId);
      void bridge.stopAgent?.(session.runId).catch(() => { /* 会话可能已结束 */ });
      notify('本次指派已结束，' + agentName(session.agent) + ' 终端保留执行输出');
    }
  }, [data, agentSessions]);
  // REQ-243：进入本地项目即在项目目录默认启动一个 PowerShell 会话，无需手动点击；退出后不自动重启。
  const shellStartedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!p?.dir || isSSH(p.dir) || !bridge.startShell || shellStartedRef.current.has(p.id)) return;
    const projectId = p.id;
    shellStartedRef.current.add(projectId);
    void bridge.startShell(projectId).then(r => {
      if (r.ok && r.runId) setShellSessions(s => ({ ...s, [projectId]: { runId: r.runId!, open: false, done: false } }));
      else shellStartedRef.current.delete(projectId);
    }).catch(() => { shellStartedRef.current.delete(projectId); });
  }, [p?.id, p?.dir]);
  // REQ-248：部分需求已转待验证而其余仍卡在执行中时，终端空闲后推动 Agent 继续一次；
  // 会话已结束仍未完成的需求释放独占领取，退回排期表等待重新执行。
  const agentNudgedRef = useRef(new Set<string>());
  const agentReleasedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    for (const [projectId, session] of Object.entries(agentSessions)) {
      const project = data.projects.find(project => project.id === projectId);
      if (!project) continue;
      const { finished, stalled } = stalledSessionItems(project, session);
      if (!stalled.length) continue;
      if (!session.done) {
        const key = session.runId + ':' + finished.map(i => i.id).sort().join(',');
        if (!finished.length || !session.needsInput || agentNudgedRef.current.has(key) || !bridge.writeAgent || agentLogOnly(session.agent)) continue;
        agentNudgedRef.current.add(key);
        void bridge.writeAgent(session.runId, continuePrompt(stalled)).then(r => {
          if (r.ok) notify(agentName(session.agent) + ' 已完成部分需求，已推动继续执行其余 ' + stalled.length + ' 条');
        }).catch(() => { /* 会话可能刚结束，交由结束分支释放 */ });
        continue;
      }
      if (session.preserveClaim) continue;
      const releasable = stalled.filter(i => i.aiExecution?.runId && !agentReleasedRef.current.has(i.id + ':' + i.aiExecution.runId));
      if (!releasable.length) continue;
      void (async () => {
        let released = 0;
        for (const item of releasable) {
          agentReleasedRef.current.add(item.id + ':' + item.aiExecution!.runId);
          const project = data.projects.find(project => project.id === projectId)!;
          const r = await bridge.apply({ op: 'executionRelease', project: projectId, id: item.id, run: item.aiExecution!.runId, note: agentName(session.agent) + ' 会话已结束但需求未完成，自动退回排期表', expectedProjectVersions: { [projectId]: project.revision || 0 }, expectedProjectSignatures: { [projectId]: await projectConcurrencyToken(project) } });
          if (r.ok) released++;
        }
        if (released) { notify(agentName(session.agent) + ' 会话已结束，' + released + ' 条未完成需求已退回排期表，可重新执行'); void load({ quiet: true }); }
      })();
    }
  }, [data, agentSessions]);
  // REQ-212：指派终端最大化到独立窗口后，主界面不再渲染停靠终端，并轮询窗口是否仍然打开
  const agentTerminalRunId = agentSession?.runId;
  useEffect(() => {
    if (!agentTerminalRunId || !bridge.agentTerminalStatus) return;
    let cancelled = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await bridge.agentTerminalStatus!(agentTerminalRunId);
        if (cancelled || !result.ok) return;
        if (result.closed && p) {
          removeAgentTab(p.id, agentTerminalRunId);
          void load({ quiet: true });
          return;
        }
        setAgentDetached(previous => previous[agentTerminalRunId] === !!result.detached ? previous : { ...previous, [agentTerminalRunId]: !!result.detached });
      } catch { /* 状态轮询失败时保持现状，下一轮重试 */ }
      if (!cancelled) timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [agentTerminalRunId]);
  const agentTerminalDetached = !!agentTerminalRunId && !!agentDetached[agentTerminalRunId];
  async function detachAgentTerminal() {
    if (!agentSession || !bridge.openAgentTerminal) throw Error('独立终端仅桌面版支持');
    const opened = await bridge.openAgentTerminal(agentSession.runId);
    if (!opened.ok) throw Error(opened.error || '无法打开独立终端');
    setAgentDetached(previous => ({ ...previous, [agentSession.runId]: true }));
  }
  const shownPhases: [string, string][] = executingItems.length ? [...phases.slice(0, 2), ['executing', '执行中'], ...phases.slice(2)] : phases;
  const viewingHistory = tab === 'archived' && archiveView === 'batches';
  const visible = (p?.items || []).filter((i) =>
    (tab === 'executing' ? executing(i) : tab === 'archived' ? !!i.archived
      : !i.archived && (tab === 'feature' ? i.status === 'ready' && !executing(i) && !scheduledIds.has(i.id) : tab === 'generate' ? inProgressIds.has(i.id) : i.status === tab))
    && (tab !== 'generate' || matchesSchedule(i.scheduledDate, scheduleMode, scheduleDate))
    && (typeFilter === 'all' || i.type === typeFilter)
    && [i.title, i.number, i.body].join(' ').toLowerCase().includes(query.toLowerCase()));
  const archivedDate = (i: Item) => {
    const time = i.history.find(h => h.event === '归档')?.time;
    return time && Number.isFinite(Date.parse(time)) ? localDate(new Date(time)) : '日期未知';
  };
  const archiveDates = tab === 'archived' ? [...new Set(visible.map(archivedDate))].sort().reverse() : [];
  // REQ-131：把归档日期组织成「年 → 月 → 日」的文件夹树（archiveDates 已按日期倒序，最新年份/月份在前）；无法解析的日期单独归为一组
  const archiveTree = (() => {
    const years: { year: string; count: number; months: { month: string; count: number; days: { day: string; date: string; count: number }[] }[] }[] = [];
    for (const date of archiveDates) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
      if (!match) continue;
      const count = visible.filter(i => archivedDate(i) === date).length;
      let year = years.find(n => n.year === match[1]);
      if (!year) { year = { year: match[1], count: 0, months: [] }; years.push(year); }
      let month = year.months.find(n => n.month === match[2]);
      if (!month) { month = { month: match[2], count: 0, days: [] }; year.months.push(month); }
      month.days.push({ day: match[3], date, count });
      month.count += count;
      year.count += count;
    }
    return { years, unknown: archiveDates.filter(date => !/^\d{4}-\d{2}-\d{2}$/.test(date)) };
  })();
  // REQ-141/142：归档列表一行一条；可按批次筛选；未选日期时显示全部归档
  const archiveBatch = archiveBatchId ? p?.batches.find((b) => b.id === archiveBatchId) : undefined;
  const shownItems = tab === 'archived'
    ? visible.filter(i => (!archiveDate || archivedDate(i) === archiveDate) && (!archiveBatch || archiveBatch.items.some((old) => old.id === i.id)))
    : visible;
  const [windowMaximized, setWindowMaximized] = useState(false);
  useEffect(() => {
    if (!bridge.windowControl) return;
    let timer: ReturnType<typeof setTimeout>;
    const sync = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void bridge.windowControl!('isMaximized').then(value => setWindowMaximized(value === true)).catch(() => {});
      }, 80);
    };
    sync();
    window.addEventListener('resize', sync);
    return () => { window.removeEventListener('resize', sync); clearTimeout(timer); };
  }, []);
  const maximizeLabel = windowMaximized ? '还原窗口' : '最大化窗口';
  const windowControls = () => <div className="window-controls">
    <button aria-label="最小化" onClick={() => void bridge.windowControl?.('minimize')}><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 8h10" stroke="currentColor" /></svg></button>
    <button aria-label={maximizeLabel} title={maximizeLabel} onClick={() => {
      void bridge.windowControl?.('toggleMaximize').then(value => setWindowMaximized(value === true)).catch(e => notify(e.message, 'err'));
    }}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor">
        {windowMaximized ? <path d="M6.5 5.5v-2h7v7h-2m-8-5h8v8h-8z" /> : <rect x="3.5" y="3.5" width="9" height="9" />}
      </svg>
    </button>
    <button className="window-close" aria-label="关闭窗口" onClick={() => void bridge.windowControl?.('close')}><X size={16} /></button>
  </div>;
  const windowBar = bridge.windowControl ? <div className="window-bar">{windowControls()}</div> : null;
  const batch = p?.batches.find((b) => b.id === batchId) || p?.batches.find((b) => b.mode === 'develop');
  // 项目背景和交付引导也会递增 guideVersion。聊天排期只比较批次生成时的引导词正文。
  const originalGuide = batch && p?.guideHistory?.findLast(entry => entry.version >= batch.guideVersion);
  const chatScheduleStale = !!originalGuide && originalGuide.text !== p?.guidance;
  const stale = !!batch && !!p && (
    batch.guideVersion !== p.guideVersion ||
    batch.items.some((old) => p.items.find((i) => i.id === old.id)?.version !== old.version));

  // REQ-332：全局快捷键（默认 Ctrl+N 新建需求）
  useEffect(() => {
    const binding = shortcuts.newRequirement;
    if (!binding || !p) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || mode === 'SETTINGS') return;
      if (modal || aiOpen || helpOpen || browserOpen || projectManagerOpen || projectCommand || projectMenu || completeConfirm || assignModal || publishConfirm || dirConfirm || bulkConfirm || releaseItem || chatRelease || chatBatchConfirm || contextWizard || rulesOpen || directoryPicker || sshPicker || diffOpen || cliPicker !== null) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('.xterm, [data-shortcut-capture="true"]')) return;
      if (!matchesShortcut(e, binding)) return;
      e.preventDefault();
      if (mode !== 'FLOW' && mode !== 'CHAT') setMode(mainModeRef.current);
      edit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shortcuts.newRequirement, p, mode, modal, aiOpen, helpOpen, browserOpen, projectManagerOpen, projectCommand, projectMenu, completeConfirm, assignModal, publishConfirm, dirConfirm, bulkConfirm, releaseItem, chatRelease, chatBatchConfirm, contextWizard, rulesOpen, directoryPicker, sshPicker, diffOpen, cliPicker]);
  // REQ-333：修改项目引导词或源内容变化后，一键重新排期覆盖当前排期表中的待开发需求（排除已归档与执行中）
  const rescheduleTargets = useMemo(() => {
    if (!stale || !p) return [];
    const seen = new Set<string>();
    const list: Item[] = [];
    for (const item of allInProgress) {
      if (!seen.has(item.id)) { seen.add(item.id); list.push(item); }
    }
    for (const old of batch?.items || []) {
      const current = p.items.find(i => i.id === old.id);
      if (current && !seen.has(current.id) && !current.archived && !executing(current) && (current.status === 'ready' || current.status === 'in_progress')) {
        seen.add(current.id);
        list.push(current);
      }
    }
    return list;
  }, [stale, p, allInProgress, batch, agentSession]);

  async function generate(ids = picked.map((i) => i.id)): Promise<boolean> {
    const r = await act({ op: 'generate', ids });
    if (!r) return false;
    const pr = r.projects.find((x) => x.id === p?.id)!;
    const b = pr.batches[0];
    // 界面没有「确认提交」步骤：生成即提交，需求直接进入执行中（CLI 仍可 generate/submit 分步）
    if (!await act({ op: 'submit', batch: b.id }, true)) return false;
    setBatchId(b.id);
    setSelected([]);
    notify(`已排期 ${ids.length} 条需求，进入待开发`);
    return true;
  }

  async function rescheduleStale() {
    if (!rescheduleTargets.length) return;
    const ids = rescheduleTargets.map(i => i.id);
    const r = await act({ op: 'generate', ids }, true);
    if (!r) return;
    const pr = r.projects.find((x) => x.id === p?.id)!;
    const b = pr.batches[0];
    if (!await act({ op: 'submit', batch: b.id }, true)) return;
    setBatchId(b.id);
    setSelected([]);
    notify(`已重新排期 ${ids.length} 条需求`);
  }

  // 单条提交：AI 完成这一条后，单独把它送入待验证，不影响同批其他需求
  async function submitItem(i: Item) {
    setCompleteConfirm({ project: p!.id, items: [{ id: i.id, version: i.version, number: i.number }] });
  }

  async function completeBatch() {
    if (inProgress.length) setCompleteConfirm({ project: p!.id, bulk: true, items: inProgress.map(({ id, version, number }) => ({ id, version, number })) });
  }
  // 指派 / 取消指派（恢复默认 AI 执行）都在提交验证弹窗内完成，不关闭弹窗
  async function assignItems(ids: string[], executor: string) {
    if (await act({ op: 'assign', ids, executor }, true))
      notify(executor === 'ai' ? '已取消指派，恢复 AI 执行' : '已指派给 ' + executorLabel(executor));
  }
  async function confirmComplete() {
    if (!completeConfirm || busyRef.current || completingRef.current) return;
    const request = completeConfirm;
    const current = workspaceRef.current?.projects.find(project => project.id === request.project);
    if (p?.id !== request.project || request.items.some(old => {
      const item = current?.items.find(i => i.id === old.id);
      return !item || item.version !== old.version || item.archived || !['ready', 'in_progress'].includes(item.status);
    })) { setCompleteConfirm(null); notify('需求已变化，请刷新后重新提交验证', 'err'); return; }
    completingRef.current = true; setCompleting(true);
    try {
      for (const item of request.items) {
        if (!await act({ op: 'complete', id: item.id, manualConfirmation: true }, true)) { setCompleteConfirm(null); return; }
      }
      setCompleteConfirm(null); setTab('pending_verification'); setSelected([]);
      notify(`已提交 ${request.items.length} 条需求进入待验证`);
    } finally { completingRef.current = false; setCompleting(false); }
  }
  function showReview(ids: string[], project: Project | undefined) {
    const pending = new Map(project?.items.filter(i => !i.archived && i.status === 'pending_verification').map(i => [i.id, i]));
    const remaining = ids.filter(id => pending.has(id));
    setReviewIds(remaining);
    setEditing(pending.get(remaining[0]) || null);
    setModal(remaining.length ? 'review' : '');
  }

  function openMoveItem(item: Item) {
    setEditing(item);
    setTargetProject(data?.projects.find(pr => pr.id !== p?.id)?.id || '');
    setModal('moveItem');
  }

  async function recordPass(i: Item) {
    const result = await act({ op: 'verify', id: i.id, pass: true });
    if (result) {
      if (modal === 'review') showReview(reviewIds.slice(1), result.projects.find(pr => pr.id === p?.id));
      setSelected([]);
      notify('验证通过，已直接归档');
    }
  }
  async function revertItem(i: Item) {
    if (await act({ op: 'revert', id: i.id, destination: 'pool' }, true)) {
      setTab('feature');
      notify('已退回需求池，可编辑后重新排期');
    }
  }
  async function bulkAction() {
    const items = visible.filter(i => selected.includes(i.id) && actionEligible(i));
    if (!items.length) return;
    let count = 0;
    for (const item of items) {
      const action = tab === 'executing' ? { op: 'executionRelease', id: item.id, run: item.aiExecution?.runId, note: '用户批量释放任务' } : { op: 'revert', id: item.id, destination: 'pool' };
      if (!await act(action, true)) break;
      count++;
    }
    setSelected([]);
    notify(`已${tab === 'executing' ? '释放' : '退回'} ${count} / ${items.length} 条需求`, count === items.length ? undefined : 'err');
  }
  async function bulkReleaseGlobal() {
    const entries = globalExecuting.filter(({ project, item }) => globalSelected.includes(project.id + ':' + item.id) && activeAIExecution(item));
    if (!entries.length) return;
    let count = 0;
    for (const { project, item } of entries) {
      if (!await act({ op: 'executionRelease', project: project.id, id: item.id, run: item.aiExecution?.runId, note: '用户批量释放任务' }, true)) break;
      count++;
    }
    setGlobalSelected([]);
    notify(`已释放 ${count} / ${entries.length} 条任务`, count === entries.length ? undefined : 'err');
  }
  function confirmChatRelease(items: Item[]) {
    if (!p) return;
    const tasks = items.flatMap(item => {
      const run = activeAIExecution(item)?.runId;
      const assignmentBatch = run ? undefined : agentSession?.assignments[item.id]?.batchId;
      return run || assignmentBatch ? [{ id: item.id, number: item.number, run, assignmentBatch }] : [];
    });
    if (tasks.length) setChatRelease({ project: p.id, items: tasks });
  }
  async function releaseChatTasks() {
    if (!chatRelease || busyRef.current) return;
    const { project, items } = chatRelease;
    let count = 0;
    for (const { id, run, assignmentBatch } of items) {
      if (!await act({ op: 'executionRelease', project, id, run, assignmentBatch, destination: 'schedule', note: '用户在聊天模式释放任务' }, true)) break;
      count++;
    }
    setChatRelease(null);
    if (count) notify(`已释放 ${count} / ${items.length} 条任务并退回排期表`, count === items.length ? undefined : 'err');
  }
  async function applyChatBatch() {
    if (!chatBatchConfirm || busyRef.current) return;
    const { project, items, action } = chatBatchConfirm;
    let count = 0;
    for (const item of items) {
      const current = workspaceRef.current?.projects.find(entry => entry.id === project);
      const fresh = current?.items.find(entry => entry.id === item.id);
      if (!current || !fresh || fresh.version !== item.version || fresh.archived) break;
      if (action === '通过') {
        if (fresh.status !== 'pending_verification' || !await act({ op: 'verify', project, id: item.id, pass: true }, true)) break;
      } else {
        if (itemExecuting(fresh, agentSessions[project], current) ||
          (fresh.status !== 'in_progress' && (fresh.status !== 'ready' || !scheduledBatch(current, fresh)))) break;
        if (!await act({ op: 'revert', project, id: item.id, destination: 'pool' }, true)) break;
      }
      count++;
    }
    setChatBatchConfirm(null);
    notify(`已${action} ${count} / ${items.length} 条需求`, count === items.length ? undefined : 'err');
  }
  function openReturnDialog(item: Item, kind: 'verify' | 'regress') {
    returnImageSession.current++;
    setReadingReturnImages(false);
    setReturnImages([]);
    setEditing(item);
    setNote('');
    setFixedIdx([]);
    setModal(kind);
  }
  async function pasteReturnImages(event: ClipboardEvent) {
    const files = pastedImages(event);
    if (!files.length || readingReturnImages || busy || !editing) return;
    const session = returnImageSession.current;
    setReadingReturnImages(true);
    try {
      const additions = await readImages(files, [...(editing.attachments || []), ...returnImages]);
      if (returnImageSession.current === session) setReturnImages(images => [...images, ...additions]);
    } catch (error) {
      if (returnImageSession.current === session) notify((error as Error).message, 'err');
    } finally {
      if (returnImageSession.current === session) setReadingReturnImages(false);
    }
  }
  async function returnFromVerification(destination: 'schedule' | 'pool') {
    if (!editing || readingReturnImages) return;
    const action = modal === 'verify' ? { op: 'verify', pass: false, fixed: fixedIdx } : { op: 'regress' };
    const result = await act({ ...action, id: editing.id, note, destination, attachments: returnImages }, true);
    if (result) {
      if (reviewIds.length) showReview(reviewIds.slice(1), result.projects.find(pr => pr.id === p?.id));
      else setModal('');
      setReturnImages([]);
      setSelected([]);
      notify(destination === 'pool' ? '已退回需求池' : '已退回排期表');
    }
  }
  function changeTab(v: string) {
    setTab(v);
    void load({ quiet: true }); // REQ-076：切换模块时立即刷新 flow 状态
    if (v === 'generate') { setScheduleMode('through'); setScheduleDate(localDate()); }
    // REQ-131：进入归档页时展开最新年份与月份，直接看到最近的日期文件夹。
    // 这里必须直接统计归档需求：当前渲染的 visible 仍是旧 tab 的过滤结果，取不到归档日期
    if (v === 'archived') {
      setArchiveView('items');
      setArchiveBatchId('');
      const latest = /^(\d{4})-(\d{2})-\d{2}$/.exec([...new Set((p?.items || []).filter(i => i.archived).map(archivedDate))].sort().reverse()[0] || '');
      setArchiveOpenYear(latest?.[1] || '');
      setArchiveOpenMonth(latest?.[2] || '');
    }
    setSelected([]);
  }

  async function copyPrompt(items: Item[]) {
    if (!p || !items.length) return;
    // REQ-294：与后端生成的开发 Prompt 一致，末尾引用全局记忆文件。
    const memory = await bridge.getMemory?.().catch(() => null);
    const memoryPrompt = memory?.ok && memory.prompt ? '\n\n' + memory.prompt : '';
    try { await navigator.clipboard.writeText(buildPrompt(p, items) + memoryPrompt); notify('Prompt 已复制'); }
    catch { notify('复制失败，请检查剪贴板权限', 'err'); }
  }

  async function closeModal() {
    setDeleteRulesConfirm(false);
    if (busyRef.current || guideSavingRef.current) return;
    if (modal === 'verify' && reviewIds.length) return showReview(reviewIds, p);
    if (modal === 'review') setReviewIds([]);
    clearTimeout(autoRef.current);
    if (modal === 'item' && !editing && dirtyRef.current) {
      if (!await act({ op: 'requirementDraft', draft: formRef.current }, true)) return;
      dirtyRef.current = false;
    }
    if (modal === 'item' && editing && dirtyRef.current) {
      if (!await act({ op: 'item', ...itemAction(formRef.current), id: editing.id }, true)) return;
      dirtyRef.current = false;
    }
    setModal('');
  }

  function download(text: string, file: string) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = file; a.click();
    URL.revokeObjectURL(url);
  }

  const folderNameById = useMemo(
    () => new Map((data?.folders || [{ id: 'default', name: 'default' }]).map(f => [f.id, f.name])),
    [data]
  );
  const recentProjects = useMemo(() => {
    const keyword = projectQuery.trim().toLowerCase();
    return (data?.projects || [])
      .map((pr, index) => ({ pr, index, recent: projectRecentTime(pr) }))
      .filter(({ pr }) => !pr.hidden && pr.name.toLowerCase().includes(keyword))
      .sort((a, b) => b.recent - a.recent || a.index - b.index)
      .map(({ pr }) => pr);
  }, [data, projectQuery]);

  if (!data) {
    return (
      <div className="boot">
        {windowBar}
        <img className="mark" src="./app-icon.png" alt="ReqFlow" />
        <h1>ReqFlow · 需求流</h1>
        <p>{error || '正在打开你的工作区…'}</p>
        {error && <button className="btn primary" onClick={() => void load()}>重试</button>}
      </div>
    );
  }

  function renderSidebarProject(pr: Project, showFolder = false) {
    const counts = sidebarCounts.get(pr.id) || { active: 0, pending: 0 };
    // REQ-336：有待验证时红色徽标只显示待验证数量
    const countLabel = counts.pending > 0 ? `${counts.pending} 条待验证（共 ${counts.active} 条未归档需求）` : `${counts.active} 条未归档需求`;
    const folderName = folderNameById.get(pr.folderId || 'default') || 'default';
    return (<div key={pr.id} role="button" tabIndex={0}
              draggable={!busy && !showFolder} onDragEnd={showFolder ? undefined : projectDragEnd} onDragStart={showFolder ? undefined : (e) => { e.dataTransfer.setData(projectDragType, pr.id); e.dataTransfer.effectAllowed = 'move'; }}
              onDragOver={busy || showFolder ? undefined : projectDragOver} onDragLeave={showFolder ? undefined : projectDragLeave} onDrop={showFolder ? undefined : e => { if (!busy) projectDrop(e, pr.id, act); }}
              data-project-id={pr.id}
              className={'side-project' + (showFolder ? ' recent-mode' : '') + (p?.id === pr.id ? ' active' : '')}
              onClick={() => switchProject(pr.id)}
              onContextMenu={event => {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                setProjectMenu({ id: pr.id, x: event.clientX || rect.left + 12, y: event.clientY || rect.bottom });
              }}
              onKeyDown={event => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); switchProject(pr.id); }
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setProjectMenu({ id: pr.id, x: rect.left + 12, y: rect.bottom });
                }
              }}
              title={showFolder ? `${pr.name} · 分组：${folderName}` : pr.name}>
              {isSSH(pr.dir) ? <Server size={16} /> : <Layers size={16} />}
              {showFolder ? (
                <span className="side-project-main">
                  <span className="project-name">{pr.name}</span>
                  <span className="side-project-group"><Folder size={11} /><span>{folderName}</span></span>
                </span>
              ) : (
                <span className="project-name">{pr.name}</span>
              )}
              {isSSH(pr.dir) && sshConnections[pr.dir!] && (
                <span className={'ssh-status-dot' + (sshConnections[pr.dir!]?.ok ? ' on' : ' off')}
                  role="img"
                  aria-label={sshConnections[pr.dir!]?.ok ? '远程连接正常' : '远程连接已断开'}
                  title={sshConnections[pr.dir!]?.ok ? '远程连接正常' : (sshConnections[pr.dir!]?.error || '远程连接已断开')} />
              )}
              <span className={'small-count' + (counts.pending > 0 ? ' has-pending' : '')} title={countLabel} aria-label={countLabel}>{counts.pending > 0 ? counts.pending : counts.active}</span>
              <button className="side-project-hide" aria-label={'隐藏项目 ' + pr.name} title="隐藏项目" disabled={busy} onClick={async e => {
                e.stopPropagation();
                const result = await act({ op: 'projectVisibility', project: pr.id, hidden: true });
                const next = result && result.projects.find(project => !project.hidden);
                if (result && pr.id === p?.id && next) switchProject(next.id);
              }}><EyeOff size={13} /></button>
              {data!.projects.length > 1 && (
                <button className="side-project-del" aria-label={'删除项目 ' + pr.name} title="删除项目"
                  onClick={(e) => { e.stopPropagation(); setDeleting(pr); setModal('deleteProject'); }}>
                  <Trash size={13} />
                </button>
              )}
            </div>);
  }

  const projectId = p?.id || '';
  const shellSession = shellSessions[projectId];
  const extraSessions = previousAgents[projectId] || [];
  const terminalPreference = terminalTabs[projectId];
  const selectedExtra = extraSessions.find(session => session.runId === terminalPreference);
  const publishTabVisible = terminalEnabled && !!terminalRunId && !terminalDetached && terminalSession != null && !terminalSession.idle;
  const shellTabOpen = !!shellSession?.open;
  const agentTabOpen = !!agentSession?.open && !agentTerminalDetached;
  const publishTabOpen = publishTabVisible && !!terminalSession?.terminalOpen;
  const aiTabOpen = mode !== 'EXECUTING' && aiConsoleState.open;
  const aiTabVisible = mode !== 'EXECUTING' && (aiConsoleState.open || aiConsoleState.entries.length > 0);
  const openTabs = [
    shellTabOpen ? 'shell' : undefined,
    agentTabOpen ? 'agent' : undefined,
    publishTabOpen ? 'publish' : undefined,
    aiTabOpen ? 'ai' : undefined,
    selectedExtra?.runId
  ].filter(Boolean);
  const activeTerminalTab = openTabs.includes(terminalPreference) ? terminalPreference : openTabs[0];
  const projectTerminals = mode !== 'EXECUTING' && !!p && !!(shellSession || extraSessions.length || (agentSession && !agentTerminalDetached) || publishTabVisible);

  function selectTerminalTab(projectId: string, tab: string) {
    setTerminalTabs(tabs => ({ ...tabs, [projectId]: tab }));
    setChatTerminalViews(views => views[projectId] === 'chat' ? { ...views, [projectId]: 'terminal' } : views);
  }
  function removeAgentTab(projectId: string, runId: string) {
    setAgentSessions(sessions => {
      if (sessions[projectId]?.runId !== runId) return sessions;
      const next = { ...sessions };
      delete next[projectId];
      return next;
    });
    setPreviousAgents(history => ({ ...history, [projectId]: (history[projectId] || []).filter(session => session.runId !== runId) }));
    setAgentDetached(previous => {
      const next = { ...previous };
      delete next[runId];
      return next;
    });
  }
  async function closeAgentTab(projectId: string, runId: string) {
    const result = await bridge.dismissAgent?.(runId);
    if (!result?.ok) throw Error(result?.error || '无法关闭终端');
    removeAgentTab(projectId, runId);
    void load({ quiet: true });
  }
  async function startShellTab(extra: boolean) {
    if (!p || !bridge.startShell || shellLaunching.current.has(p.id)) return;
    const id = p.id;
    shellLaunching.current.add(id);
    setLaunchingShells(launching => ({ ...launching, [id]: true }));
    try {
      const result = await bridge.startShell(id);
      if (!result.ok || !result.runId) throw Error(result.error || '启动 PowerShell 失败');
      const runId = result.runId;
      if (extra) {
        const session = { runId, agent: 'PowerShell', assignments: {}, startedAt: Date.now(), open: true };
        setPreviousAgents(history => ({ ...history, [id]: [...(history[id] || []), session] }));
      } else {
        setShellSessions(sessions => ({ ...sessions, [id]: { runId, open: true, done: false } }));
        if (shellSession?.done) void bridge.dismissAgent?.(shellSession.runId).catch(() => {});
      }
      selectTerminalTab(id, extra ? runId : 'shell');
    } catch (error) { notify((error as Error).message, 'err'); }
    finally {
      shellLaunching.current.delete(id);
      setLaunchingShells(launching => ({ ...launching, [id]: false }));
    }
  }
  // 默认 PowerShell 退出后可在项目目录重新启动。
  function openShell() {
    if (!p || !shellSession) return;
    if (shellSession.done) return startShellTab(false);
    setShellSessions(s => ({ ...s, [p.id]: { ...s[p.id], open: true } }));
    selectTerminalTab(p.id, 'shell');
  }
  function openAgentTab() {
    if (!p) return;
    selectTerminalTab(p.id, 'agent');
    setAgentSessions(s => s[p.id] ? { ...s, [p.id]: { ...s[p.id], open: true } } : s);
  }
  function openPublishTab() {
    if (!p) return;
    selectTerminalTab(p.id, 'publish');
    setTerminalOpen(p.id, true);
  }
  function openTerminal() {
    if (publishTabVisible && publishing) return openPublishTab();
    if (shellSession) return openShell();
    if (publishTabVisible) return openPublishTab();
    if (agentSession && !agentTerminalDetached) return openAgentTab();
    if (p && extraSessions[0]) selectTerminalTab(p.id, extraSessions[0].runId);
  }
  function minimizeTerminals() {
    aiConsole.setOpen(false);
    if (!p) return;
    setChatTerminalViews(views => ({ ...views, [p.id]: 'docked' }));
    setTerminalTabs(tabs => ({ ...tabs, [p.id]: '' }));
    setShellSessions(s => s[p.id] ? { ...s, [p.id]: { ...s[p.id], open: false } } : s);
    setAgentSessions(s => s[p.id] ? { ...s, [p.id]: { ...s[p.id], open: false } } : s);
    setTerminalOpen(p.id, false);
  }
  const terminalPanelOpen = !!activeTerminalTab;
  const openAIConsole = () => { aiConsole.setOpen(true); selectTerminalTab(projectId, 'ai'); };
  const canAddShell = !!p?.dir && !isSSH(p.dir) && !!bridge.startShell;
  const terminalTabBar = p || aiTabVisible ? (
    <div className="terminal-tabs">
      <div className="terminal-tab-list" role="tablist" aria-label="终端会话">
        {shellSession && <button className="terminal-tab" role="tab" aria-selected={activeTerminalTab === 'shell'} onClick={() => void openShell()}>PowerShell{shellSession.done ? ' · 已退出' : ''}</button>}
        {extraSessions.map((session, index) => <button key={session.runId} className="terminal-tab" role="tab" aria-selected={activeTerminalTab === session.runId} onClick={() => selectTerminalTab(projectId, session.runId)}>{agentName(session.agent)} · {index + 1}</button>)}
        {agentSession && !agentTerminalDetached && <button className="terminal-tab" role="tab" aria-selected={activeTerminalTab === 'agent'} onClick={openAgentTab}>{agentName(agentSession.agent)}{agentSession.needsInput && !agentSession.done ? ' · 等待输入' : ''}</button>}
        {publishTabVisible && <button className="terminal-tab" role="tab" aria-selected={activeTerminalTab === 'publish'} onClick={openPublishTab}>发布{publishing ? ' · 执行中' : ''}</button>}
        {aiTabVisible && <button className="terminal-tab" role="tab" aria-selected={activeTerminalTab === 'ai'} onClick={openAIConsole}>AI 交互{aiConsoleState.pending ? ' · 等待响应' : ''}</button>}
      </div>
      {canAddShell && <button className="icon-btn terminal-add" aria-label="新建 PowerShell 终端" title="新建 PowerShell 终端" disabled={launchingShells[projectId]} onClick={() => void startShellTab(true)}><Plus size={16} /></button>}
    </div>
  ) : null;

  const openProjectGuide = (initialTab = 'guide', project = p) => {
    if (!project) return;
    setGuideSaveMessage('');
    setGuide(project.guidance); setDelivery(project.deliveryGuidance);
    setRulesLimit(project.contextRulesLimit || DEFAULT_CONTEXT_RULES_LIMIT);
    setTerminalCli(project.terminalCli || 'codex'); setTerminalFullAccess(project.terminalFullAccess !== false); setVersionFile(project.versionFile || 'VERSION');
    setVerifyKind(project.verifySource?.kind || 'none'); setVerifyValue(project.verifySource?.value || '');
    setPublishMode(project.publishScript === undefined ? 'auto' : project.publishScript ? 'script' : 'none'); setPublishPath(project.publishScript || '');
    setBaselineTpl(project.baselineTemplate || '');
    setGuideSyncServer(project.serverAgent?.id || '');
    void bridge.getServerAgents?.().then(r => { if (r?.ok) setServerAgents(r.servers || []); }).catch(() => {});
    setGuideTab(initialTab);
    setModal('guide');
  };

  const triggerPublishFromChat = () => {
    if (publishing) {
      void stopPublish();
      return;
    }
    if (publishScript && p?.dir) {
      if (pendingVerifyItems.length) setPublishConfirm(true);
      else void runPublish();
      return;
    }
    openProjectGuide('run');
    notify('请先在「验证与发布」中配置发布脚本');
  };

  // REQ-395：聊天框发布指令实时检测当前项目的发布配置
  const detectPublishScriptForChat = async () => {
    if (!p?.dir) return { script: '', dir: '', ssh: false };
    if (isSSH(p.dir)) {
      setPublishScript('');
      return { script: '', dir: p.dir, ssh: true };
    }
    if (p.publishScript !== undefined) {
      setPublishScript(p.publishScript);
      return { script: p.publishScript, dir: p.dir, ssh: false };
    }
    if (!bridge.detectPublish) return { script: publishScript, dir: p.dir, ssh: false };
    const r = await bridge.detectPublish(p.dir);
    const script = r.ok ? (r.script || '') : '';
    if (r.ok) setPublishScript(script);
    return { script, dir: p.dir, ssh: false };
  };

  const menuProject = data.projects.find(project => project.id === projectMenu?.id);
  const commandProject = data.projects.find(project => project.id === projectCommand?.id);
  async function handleProjectCommand(overrideCli?: string) {
    if (!projectCommand || !commandProject || projectCommandBusy) return;
    const target = commandProject;
    setProjectCommandBusy(true);
    try {
      if (projectCommand.action === 'cli') {
        const chosenCli = overrideCli || projectCommand.cli || target.terminalCli || 'codex';
        const result = await bridge.openProjectTerminal?.(target.id, chosenCli);
        if (!result?.ok) throw Error(result?.error || '打开终端失败');
      } else if (projectCommand.action === 'run') {
        await runVerifySource(target);
      } else {
        if (!target.dir || publishingIds.current.has(target.id)) throw Error('该项目无法启动发布');
        const script = target.publishScript ?? (await bridge.detectPublish?.(target.dir))?.script;
        if (!script) throw Error('请先在该项目「验证与发布」中配置发布脚本');
        if (target.id !== p?.id) switchProject(target.id);
        void runPublish(target, script);
      }
      setProjectCommand(null);
    } catch (error) { notify((error as Error).message, 'err'); }
    finally { setProjectCommandBusy(false); }
  }

  const hasTerminalDock = (projectTerminals && !!p) || aiTabOpen || (!projectTerminals && aiTabVisible && !terminalPanelOpen);
  const chatTerminalThemed = mode === 'CHAT';
  const chatTerminalView = terminalPanelOpen && p ? chatTerminalViews[p.id] || 'docked' : 'docked';
  const selectChatTerminalView = (view: ChatTerminalView) => {
    if (p) setChatTerminalViews(views => ({ ...views, [p.id]: view }));
  };
  const chatTerminalLayout = chatTerminalThemed ? {
    expanded: chatTerminalView === 'terminal',
    onToggle: () => selectChatTerminalView(chatTerminalView === 'terminal' ? 'docked' : 'terminal'),
  } : undefined;
  const terminalGPUEnabled = (tab: string) => chatTerminalThemed && chatTerminalView !== 'chat' && activeTerminalTab === tab;
  const terminalDock = hasTerminalDock ? <>
      {projectTerminals && p && <>
        {shellSession && activeTerminalTab === 'shell' && <div className="terminal-tab-panel" role="tabpanel" aria-label="PowerShell">
          <AgentTerminal chatThemed={chatTerminalThemed} layout={chatTerminalLayout} gpuEnabled={terminalGPUEnabled('shell')} tabs={terminalTabBar} key={shellSession.runId} runId={shellSession.runId} project={p.name} agent="PowerShell" onMinimize={minimizeTerminals}
            onState={state => setShellSessions(s => s[p.id]?.runId === shellSession.runId ? { ...s, [p.id]: { ...s[p.id], done: state.done } } : s)} />
        </div>}
        {selectedExtra && <div className="terminal-tab-panel" role="tabpanel" aria-label={agentName(selectedExtra.agent)}>
          <AgentTerminal chatThemed={chatTerminalThemed} layout={chatTerminalLayout} gpuEnabled={terminalGPUEnabled(selectedExtra.runId)} tabs={terminalTabBar} key={selectedExtra.runId} runId={selectedExtra.runId} project={p.name} agent={agentName(selectedExtra.agent)} onMinimize={minimizeTerminals} onClose={() => closeAgentTab(p.id, selectedExtra.runId)} />
        </div>}
        {agentSession && activeTerminalTab === 'agent' && <div className="terminal-tab-panel" role="tabpanel" aria-label={agentName(agentSession.agent)}>
          <AgentTerminal chatThemed={chatTerminalThemed} layout={chatTerminalLayout} gpuEnabled={terminalGPUEnabled('agent')} tabs={terminalTabBar} key={agentSession.runId} runId={agentSession.runId} project={p.name} agent={agentName(agentSession.agent)} onDetach={bridge.openAgentTerminal ? detachAgentTerminal : undefined} onMinimize={minimizeTerminals}
            onClose={() => closeAgentTab(p.id, agentSession.runId)}
            onState={state => setAgentSessions(s => s[p.id]?.runId === agentSession.runId ? { ...s, [p.id]: { ...s[p.id], needsInput: state.needsInput, done: state.done } } : s)} />
        </div>}
        {terminalSession?.terminalRunId && activeTerminalTab === 'publish' && <div className="terminal-tab-panel" role="tabpanel" aria-label="发布">
          <PublishTerminal chatThemed={chatTerminalThemed} layout={chatTerminalLayout} gpuEnabled={terminalGPUEnabled('publish')} tabs={terminalTabBar} key={terminalSession.terminalRunId} runId={terminalSession.terminalRunId} project={p.name} session={terminalSession} onDetach={bridge.openPublishTerminal ? detachTerminal : undefined} onClose={minimizeTerminals} />
        </div>}
        {/* REQ-243/258：所有终端收起时只保留底部一行信息栏；PowerShell 与发布终端合并为一个「终端」按钮，默认展开 PowerShell */}
        {!terminalPanelOpen && <div className="terminal-collapsed-bar" role="toolbar" aria-label="终端">
          {(shellSession || extraSessions.length > 0 || publishTabVisible || (agentSession && !agentTerminalDetached)) && <button className="publish-terminal-reopen" onClick={() => void openTerminal()}>终端</button>}
          {agentSession && !agentTerminalDetached && <button className="publish-terminal-reopen" onClick={openAgentTab}>{agentName(agentSession.agent)} 终端{agentSession.needsInput && !agentSession.done ? ' · 等待输入' : ''}</button>}
          {aiTabVisible && <button className="publish-terminal-reopen" onClick={openAIConsole}>AI 交互{aiConsoleState.pending ? ' · 等待响应' : ''}</button>}
          {publishTabVisible && <button className="publish-terminal-reopen" onClick={openPublishTab}>发布输出</button>}
          {publishTabVisible && <PublishTail runId={terminalRunId!} failure={!publishing && !!terminalSession?.result && !terminalSession.result.ok} status={publishing ? publishStep || '准备发布…' : terminalSession?.result?.ok ? '发布完成' : '发布失败：' + (terminalSession?.result?.error || '执行失败')} onOpen={openPublishTab} />}
        </div>}
      </>}
      {activeTerminalTab === 'ai' && <div className="terminal-tab-panel" role="tabpanel" aria-label="AI 交互"><AIConsole tabs={terminalTabBar} onClose={minimizeTerminals} /></div>}
      {!projectTerminals && aiTabVisible && !terminalPanelOpen && <div className="terminal-collapsed-bar" role="toolbar" aria-label="终端"><button className="publish-terminal-reopen" onClick={openAIConsole}>AI 交互{aiConsoleState.pending ? ' · 等待响应' : ''}</button></div>}
  </> : null;

  return (
    <div className={"app" + (bridge.windowControl ? " desktop-app" : "") + (mode === 'CHAT' ? " chat-shell" : "")}>
      {toast && <div className={'toast ' + toast.kind}>{toast.text}</div>}
      {projectMenu && menuProject && <div ref={projectMenuRef} className="sidebar-project-menu" role="group" aria-label={`${menuProject.name} 的项目操作`}
        style={{ left: Math.max(8, Math.min(projectMenu.x, innerWidth - 200)), top: Math.max(8, Math.min(projectMenu.y, innerHeight - 320)) }}
        onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setProjectMenu(null); }}>
        <button type="button" disabled={!menuProject.dir || isSSH(menuProject.dir) || !bridge.openProjectDir} onClick={async () => {
          setProjectMenu(null);
          try { const result = await bridge.openProjectDir!(menuProject.dir!); if (!result.ok) notify(result.error || '打开目录失败', 'err'); }
          catch (error) { notify((error as Error).message, 'err'); }
        }}><FolderOpen size={15} />在资源管理器中打开</button>
        {mode === 'CHAT' && <button type="button" onClick={() => {
          setProjectMenu(null);
          if (menuProject.id !== p?.id) switchProject(menuProject.id);
          openProjectGuide('guide', menuProject);
        }}><Settings size={15} />项目设置</button>}
        {mode === 'CHAT' && <button type="button" disabled={editorOpening || !menuProject.dir || isSSH(menuProject.dir) || !bridge.openProjectEditor}
          onClick={() => { setProjectMenu(null); void openProjectEditor(menuProject.dir); }}><FileText size={15} />在编辑器中打开</button>}
        <button type="button" disabled={!menuProject.dir || isSSH(menuProject.dir) || !bridge.openProjectTerminal} onClick={() => { setProjectMenu(null); setProjectCommand({ id: menuProject.id, action: 'cli', cli: menuProject.terminalCli || 'codex' }); }}><Terminal size={15} />在 CLI 中打开</button>
        <button type="button" disabled={!bridge.pickDir || !bridge.listDir} onClick={async () => {
          setProjectMenu(null);
          if (!menuProject.dir || !bridge.openProjectBrowser) {
            if (menuProject.id !== p?.id) switchProject(menuProject.id);
            if (!menuProject.dir) setDirectoryPicker(true); else setBrowserOpen(true);
            return;
          }
          try { const result = await bridge.openProjectBrowser(menuProject.id); if (!result.ok) notify(result.error || '打开浏览窗口失败', 'err'); }
          catch (error) { notify((error as Error).message, 'err'); }
        }}><Folder size={15} />浏览项目</button>
        <button type="button" disabled={!menuProject.verifySource || !bridge.openVerifySource} onClick={() => { setProjectMenu(null); setProjectCommand({ id: menuProject.id, action: 'run' }); }}><Play size={15} />运行</button>
        <button type="button" disabled={!menuProject.dir || isSSH(menuProject.dir) || menuProject.publishScript === '' || !bridge.runPublish || !!publishStates[menuProject.id]?.running}
          onClick={() => { setProjectMenu(null); setProjectCommand({ id: menuProject.id, action: 'publish' }); }}><Rocket size={15} />{pendingVerificationPublished(menuProject) ? '重新发布' : '发布'}</button>
        <button type="button" className="remove-project" disabled={busy || data.projects.length <= 1} onClick={() => { setProjectMenu(null); setDeleting(menuProject); setModal('deleteProject'); }}><Trash size={15} />删除</button>
      </div>}
      {projectCommand && commandProject && <div className="overlay" role="dialog" aria-modal="true" aria-label={`确认${projectCommand.action === 'publish' && pendingVerificationPublished(commandProject) ? '重新发布' : projectCommandNames[projectCommand.action]}`}
        onClick={event => { if (event.target === event.currentTarget && !projectCommandBusy) setProjectCommand(null); }}>
        <div className={'dialog ' + (projectCommand.action === 'cli' ? 'cli-picker-dialog' : 'assign-picker-dialog')}>
          <div className="dialog-head">
            <div>
              <h3>{projectCommand.action === 'publish' && pendingVerificationPublished(commandProject) ? '重新发布' : projectCommandNames[projectCommand.action]}「{commandProject.name}」</h3>
              {projectCommand.action === 'cli' && <p>在项目目录打开所选 CLI；默认项来自项目设置，双击选项可直接打开。</p>}
            </div>
            {projectCommand.action === 'cli' && <button type="button" className="icon-btn" aria-label="关闭" disabled={projectCommandBusy} onClick={() => setProjectCommand(null)}><X size={18} /></button>}
          </div>
          {projectCommand.action === 'cli' ? <>
            <p className="detail-body" title={commandProject.dir}>{commandProject.dir}</p>
            <div className="segmented cli-picker-options" role="group" aria-label="终端 CLI">{TERMINAL_CLIS.map(([id, label]) => {
              const selected = (projectCommand.cli || commandProject.terminalCli || 'codex') === id;
              return <button type="button" key={id} autoFocus={selected} aria-pressed={selected} className={selected ? 'on' : ''} disabled={projectCommandBusy}
                onClick={() => setProjectCommand(current => current ? { ...current, cli: id } : null)}
                onDoubleClick={() => void handleProjectCommand(id)}>{label}{(commandProject.terminalCli || 'codex') === id ? ' · 默认' : ''}</button>;
            })}</div>
          </> : <p className="detail-body">{projectCommand.action === 'run'
            ? `将运行验证源 ${commandProject.verifySource?.value || ''}。`
            : `将运行项目的发布脚本。当前有 ${commandProject.items.filter(item => item.status === 'pending_verification').length} 条待验证需求。`}</p>}
          <div className="dialog-actions"><button type="button" className="btn" autoFocus={projectCommand.action !== 'cli'} disabled={projectCommandBusy} onClick={() => setProjectCommand(null)}>取消</button>
            <button type="button" className="btn primary" disabled={projectCommandBusy} onClick={() => void handleProjectCommand()}>{projectCommandBusy ? '正在启动…' : '确认'}</button></div>
        </div>
      </div>}

      <aside className="side">
        <div className="brand"><img className="mark" src="./app-icon.png" alt="ReqFlow" /><div>ReqFlow<small>需求流{appVersion ? ` v${appVersion}` : ''}</small></div></div>
        {mode === 'SETTINGS' ? <>
          <div className="side-label">设置</div>
          <nav className="side-projects side-menu" aria-label="设置功能菜单">
            <button className="side-project" disabled={settingsBusy} onClick={() => settingsPage.current?.requestLeave()}><FolderOpen size={16} /><span className="project-name">返回项目菜单</span></button>
            {allSettingsTabs.map(([id, title]) => <button className={'side-project' + (settingsTab === id ? ' active' : '')} aria-current={settingsTab === id ? 'page' : undefined} key={id} disabled={settingsBusy} onClick={() => setSettingsTab(id)}>{modsSettingTabs.some(([tab]) => tab === id) ? <Layers size={16} /> : <Settings size={16} />}<span className="project-name">{title}</span>{id === 'agents' && modsUpdates > 0 && <span className="small-count" title={modsUpdates + ' 个 Agent 有可用更新'}>{modsUpdates}</span>}</button>)}
          </nav>
        </> : mode === 'CONTENT' ? <>
          <div className="side-label">上下文管理</div>
          <nav className="side-projects side-menu" aria-label="上下文管理功能菜单">
            <button className="side-project" onClick={() => setMode(mainModeRef.current)}><FolderOpen size={16} /><span className="project-name">返回项目菜单</span></button>
            <div className="side-project active" aria-current="page"><FileText size={16} /><span className="project-name">上下文 · 提示词</span></div>
          </nav>
        </> : <>
        <section className="side-project-section" aria-label="我的项目">
        <div className="side-label side-label-row"><span className="side-project-heading">我的项目</span>
          <label className="field side-project-search"><input aria-label="搜索项目" placeholder="搜索" value={projectQuery} onChange={e => setProjectQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setProjectQuery(''); }} />{projectQuery && <button type="button" className="icon-btn" aria-label="清除项目搜索" title="清除搜索" onClick={() => setProjectQuery('')}><X size={12} /></button>}</label>
          <div className="side-project-tools"><button className="icon-btn side-add-folder" aria-label="管理项目" title="排序、隐藏与分组" onClick={() => setProjectManagerOpen(true)}><Settings size={15} /></button>
          <button className="icon-btn side-add-folder" aria-label="新建文件夹" title="新建文件夹" disabled={busy} onClick={() => setFolderForm(!folderForm)}><Plus size={13} /></button>
          </div>
        </div>
        <div className="side-view-switch" role="group" aria-label="项目排序方式">
          <button type="button" aria-pressed={sidebarView === 'folder'} className={sidebarView === 'folder' ? 'on' : ''} onClick={() => changeSidebarView('folder')}>按分组</button>
          <button type="button" aria-pressed={sidebarView === 'recent'} className={sidebarView === 'recent' ? 'on' : ''} onClick={() => changeSidebarView('recent')}>最近项目</button>
        </div>
        <nav className="side-projects side-project-scroll" aria-label="项目列表">
          {folderForm && <form className="folder-form" onKeyDown={e => { if (e.key === 'Escape' && !busy) { setFolderForm(false); setFolderName(''); } }} onSubmit={async (e) => { e.preventDefault(); if (await act({ op: 'folder', name: folderName })) { setFolderName(''); setFolderForm(false); } }}><label className="field"><input autoFocus aria-label="文件夹名称" value={folderName} onChange={(e) => setFolderName(e.target.value)} placeholder="文件夹名称" /></label><button className="icon-btn" aria-label="创建文件夹" title="创建文件夹" disabled={busy || !folderName.trim()}><Check size={15} /></button><button type="button" className="icon-btn" aria-label="取消创建文件夹" title="取消" disabled={busy} onClick={() => { setFolderForm(false); setFolderName(''); }}><X size={15} /></button></form>}
          {sidebarView === 'recent' ? (
            recentProjects.map(pr => renderSidebarProject(pr, true))
          ) : (
            (data.folders || [{id: 'default', name: 'default'}]).filter(folder => !projectQuery.trim() || data.projects.some(pr => !pr.hidden && (pr.folderId || 'default') === folder.id && pr.name.toLowerCase().includes(projectQuery.trim().toLowerCase()))).map((folder) => <details open className="project-folder" key={folder.id} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData('application/reqflow-project'); if (id) void act({op: 'projectFolder', project: id, folderId: folder.id}); }}><summary><FolderOpen size={14} /><span className="folder-name" title={folder.name}>{folder.name}</span>{folder.id !== 'default' && (
              // REQ-111：鼠标悬浮显示删除按钮；default 固定不可删，删除后项目迁移到 default
              <button className="side-folder-del" aria-label={'删除文件夹 ' + folder.name} title="删除文件夹（项目迁移到 default）"
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setDeletingFolder(folder); setModal('deleteFolder'); }}>
                <Trash size={12} />
              </button>
            )}</summary>{data.projects.filter((pr) => !pr.hidden && (pr.folderId || 'default') === folder.id && pr.name.toLowerCase().includes(projectQuery.trim().toLowerCase())).map((pr) => (
              renderSidebarProject(pr)
            ))}</details>)
          )}
        </nav>
          <button className="side-project add" onClick={() => { setName(''); setDescription(''); setModal('project'); }}>
            <Plus size={16} /><span className="project-name">新建项目</span>
          </button>
        </section>
        <button className="side-label side-label-action" onClick={() => { setMode('CONTENT'); setNewMenu(false); }}>上下文管理</button>
        <button className={'side-label side-label-action' + (mode === 'EXECUTING' ? ' active' : '')} aria-current={mode === 'EXECUTING' ? 'page' : undefined} onClick={() => { setMode('EXECUTING'); setNewMenu(false); }}>执行中 <span className="small-count">{globalExecuting.length}</span></button>
        </>}
        <div className="side-foot">
          <button
            className={'btn plain' + (mode === 'STATS' ? ' active' : '')}
            aria-current={mode === 'STATS' ? 'page' : undefined}
            onClick={() => { setNewMenu(false); setMode('STATS'); }}
          ><BarChart />数据看板</button>
          <button
            className={'btn plain' + (mode === 'SETTINGS' ? ' active' : '')}
            aria-current={mode === 'SETTINGS' ? 'page' : undefined}
            onClick={() => { setNewMenu(false); setMode('SETTINGS'); }}
          ><Settings />设置</button>
          <div className="side-help-update"><button
            className="btn plain"
            title="帮助 · CLI 参考"
            onClick={() => setHelpOpen(true)}
          >
            <HelpCircle size={15} />帮助 · CLI 参考
          </button><UpdateButton /></div>
          <p className="side-hint">本地工作区 · 数据保存在本机</p>
        </div>
      </aside>

      <div className="main-column">
      <main className={"main" + (mode === 'FLOW' ? ' flow-main' : mode === 'CHAT' ? ' chat-main' : '')}>
        <header className="top">
          <div className="save">
            {remoteSyncing
              ? <span className="remote-syncing" role="status"><RefreshCw size={14} className="terminal-loading-spinner" />正在连接 Server Agent…</span>
              : <><Check size={14} />{saved}</>}
            <button className="icon-btn" aria-label="刷新数据" title="数据每 15 秒自动刷新，点击立即刷新" onClick={() => void load()}><RefreshCw size={15} /></button>
            <AgentUsageButton settings={agentUsage.settings} providers={agentUsage.providers} />
            <button
              type="button"
              className={'mode-switch-btn' + (mode === 'CHAT' ? ' on' : '')}
              aria-pressed={mode === 'CHAT'}
              aria-label={mode === 'CHAT' ? '切回标准工作台模式' : '切换为聊天模式'}
              title={mode === 'CHAT' ? '切回标准工作台模式' : '切换为三屏聊天模式（菜单 / 聊天 / Flow 流程）'}
              onClick={toggleChatMode}
            >
              <MessageSquare size={14} />
              <span>{mode === 'CHAT' ? '退出聊天' : '聊天模式'}</span>
            </button>
          </div>
          {windowBar}
        </header>

        {error && (
          <div className="error">
            {error} <button className="btn plain" onClick={() => void load()}>刷新数据</button>
            <p>当前编辑内容会保留在编辑框中，请确认最新内容后再保存。</p>
          </div>
        )}

        {mode === 'SETTINGS' && settingsModsTab && <ModsPage tab={settingsTab} projectDir={p?.dir} onUpdateCountChange={setModsUpdates} notify={notify} agentUsage={agentUsage} />}
        {mode === 'SETTINGS' ? <div className="settings-host" style={settingsModsTab ? { display: 'none' } : undefined}><SettingsPage ref={settingsPage} tab={settingsTab} project={p} onBusyChange={setSettingsBusy} onLeave={() => { setMode(mainModeRef.current); void load({ quiet: true }); }} notify={notify} onArchived={() => void load({ quiet: true })} onExport={async () => {
          const result = await bridge.getWorkspace();
          if (!result.ok) throw Error(result.error || '读取工作区失败');
          download(JSON.stringify(result.state, null, 2), 'reqflow-backup.json');
          notify('全部数据已导出');
        }} /></div> : mode === 'STATS' ? <div className="stats-page"><div className="stats-page-heading"><div><h1><BarChart size={22} />数据看板</h1><p>查看需求增长与 AI 执行情况</p></div><button className="btn" onClick={() => setMode(mainModeRef.current)}><FolderOpen />返回项目</button></div><StatsPanel workspace={data} /></div> : mode === 'EXECUTING' ? <div className="stats-page execution-page"><div className="stats-page-heading"><div><h1><Play size={22} />执行中</h1><p>{globalExecuting.length} 条任务 · {new Set(globalExecuting.map(entry => entry.project.id)).size} 个项目</p></div><button className="btn" onClick={() => setMode(mainModeRef.current)}><FolderOpen />返回项目</button></div><div className="segmented" aria-label="执行状态"><button aria-pressed={executionView === 'executing'} onClick={() => setExecutionView('executing')}>执行中 · {globalExecuting.length}</button><button aria-pressed={executionView === 'pending'} onClick={() => setExecutionView('pending')}>待验证 {globalPending.length > 0 && <span className="pending-count">{globalPending.length}</span>}</button></div><div className="execution-list">{executionView === 'pending' ? <>{!globalPending.length && <div className="empty">暂无待验证需求</div>}{globalPending.map(({ project, item }) => <article className="req-card" key={item.id}><div className="card-body"><div className="meta"><button className="btn" onClick={() => { switchProject(project.id); setTabState('pending_verification'); }}>{project.name}</button><code>{item.number}</code><span className="status pending_verification">待验证</span></div><p className="body-copy">{item.title || item.body}</p><VerificationVersions item={item} /></div></article>)}</> : <>
          {globalExecuting.some(({ item }) => !!activeAIExecution(item)) && <div className="settings-actions"><label className="check-label"><input type="checkbox" checked={globalExecuting.filter(({ item }) => !!activeAIExecution(item)).every(({ project, item }) => globalSelected.includes(project.id + ':' + item.id))} onChange={e => setGlobalSelected(e.target.checked ? globalExecuting.filter(({ item }) => !!activeAIExecution(item)).map(({ project, item }) => project.id + ':' + item.id) : [])} />全选可释放任务</label><button className="btn" disabled={busy || !globalSelected.length} onClick={() => setBulkConfirm('global')}>批量释放 · 已选 {globalSelected.length} 条</button></div>}
          {!globalExecuting.length && <div className="empty">暂无执行中的任务</div>}
          {globalExecuting.map(({ project, item: i }) => {
            const session = agentSessions[project.id];
            return <article className="req-card" key={project.id + ':' + i.id}>{activeAIExecution(i) && <div className="card-selection"><input type="checkbox" aria-label={'选择 ' + (i.title || i.number)} checked={globalSelected.includes(project.id + ':' + i.id)} onChange={e => setGlobalSelected(e.target.checked ? [...globalSelected, project.id + ':' + i.id] : globalSelected.filter(id => id !== project.id + ':' + i.id))} /></div>}<div className="card-body">
              <div className="meta"><button className="btn" onClick={() => { switchProject(project.id); setTabState('executing'); }}>{project.name}</button><code>{i.number}</code><span className={'badge ' + i.type}>{labels[i.type]}</span><span className="priority">{i.priority}</span><span className="status executing">执行中</span><span className="revision">v{i.version}</span>{i.deferred && <span className="badge improvement">已延迟</span>}<span className="revision">{executorLabel(i.executor)}</span>{i.scheduledDate && <span className="revision">计划 {i.scheduledDate}</span>}{pendingCommitIds.get(project.id)?.has(i.id) && <span className="badge improvement">待 Git 提交</span>}</div>
              {i.title && <strong className="item-title">{i.title}</strong>}<p className="body-copy">{i.body || '暂无详细说明'}</p>
              {!!i.attachments?.length && <p className="muted">参考图片 · {i.attachments.map(a => a.label).join('、')}</p>}
              {unresolvedFailures(i).length > 0 && <div className="failure-content" tabIndex={0} role="region" aria-label="未通过的问题"><strong>未通过的问题</strong>{unresolvedFailures(i).map((f, n) => <p key={n}>{f.note}</p>)}</div>}
              <div className="criteria" tabIndex={0} role="region" aria-label="验收条件">{i.criteria.length ? i.criteria.map((c, n) => <p key={n}><Check size={13} /><span>{c}</span></p>) : <p>按需求说明确认结果即可。</p>}</div>
              <ExecutionInfo item={i} session={session} project={project} now={executionClock} />
              <div className="next-step">{activeAIExecution(i) ? '任务已被独占领取；AI 完成后会进入待验证。中断后可手动释放任务。' : '已在交互终端执行；可进入项目在终端输入沟通，完成后自动转入待验证。'}</div>
              <div className="card-actions">
                {bridge.resumeAgent && canResumeAgent(i, session, project) && <button className="btn" disabled={codexBusy || busy} onClick={() => resumeAgentSession(project, i)}>恢复</button>}
                <button className="btn" onClick={() => { switchProject(project.id); setTabState('executing'); }}>进入项目</button>
              </div>
            </div></article>;
          })}
        </>}</div></div> : mode === 'CONTENT' ? <ContentWorkspace projects={data.projects} prompts={data.contextPrompts || []} busy={busy} apply={act} notify={notify} /> : mode === 'CHAT' && p ? (
          <ChatMode
            project={p}
            agentSession={agentSession}
            busy={busy}
            onInsertItems={insertChatCandidates}
            onQuickAddItem={quickAddChatRequirement}
            onUpdateItem={updateChatRequirement}
            onDeleteItem={deleteChatRequirement}
            onOpenSettings={() => { setSettingsTab('ai'); setMode('SETTINGS'); }}
            onOpenProjectSettings={() => openProjectGuide()}
            onSaveProjectDescription={async nextDesc => !!(await act({ op: 'projectDescription', description: nextDesc }))}
            onOpenProjectRules={p.contextRules ? () => setRulesOpen(true) : undefined}
            onOpenDetail={item => { setEditing(item); setModal('detail'); }}
            onOpenEditModal={item => edit(item)}
            onMoveItem={openMoveItem}
            onDeferItem={async item => {
              if (await act({ op: 'deferItem', id: item.id, deferred: !item.deferred }, true)) {
                if (!item.deferred) setSelected(ids => ids.filter(id => id !== item.id));
                notify(item.deferred ? '已取消延迟' : '已延迟，全选时将跳过');
              }
            }}
            onRequestDelete={item => { setEditing(item); setModal('deleteItem'); }}
            onReview={items => {
              setReviewTotal(items.length);
              showReview(items.map(item => item.id), p);
            }}
            onCreateItem={async (body, images) => {
              const attachments = images.map(({ name, url }, index) => ({
                id: crypto.randomUUID(), name, dataUrl: url, label: '图片' + (index + 1),
              }));
              const result = await act({ op: 'item', ...itemAction(defaultRequirementForm()), body, attachments });
              return result ? result.projects.find(pr => pr.id === p.id)?.items.at(-1) : undefined;
            }}
            templateActions={[
              { id: 'context', label: '功能转上下文', run: () => { setContextFeature(''); setContextWizard(true); } },
              { id: 'baseline', label: '基线需求', run: editBaseline },
              { id: 'publish', label: '发布功能需求', run: editPublish },
              ...(data.customPromptTemplates || []).map(template => ({ id: template.id, label: template.name, run: () => edit(undefined, template) })),
            ]}
            onConfigureTemplates={() => { setSettingsTab('template'); setMode('SETTINGS'); }}
            onSavePromptTemplate={async template => {
              if (!await act({ op: 'customPromptTemplate', project: undefined, ...template })) return false;
              notify('提示词模板已保存');
              return true;
            }}
            onScheduleItems={ids => generate(ids)}
            scheduleStale={chatScheduleStale}
            canRescheduleStale={rescheduleTargets.length > 0}
            onRescheduleStale={() => void rescheduleStale()}
            onSubmitVerify={item => void submitItem(item)}
            onRevertItem={item => void revertItem(item)}
            onRevertItems={items => setChatBatchConfirm({ action: '退回', project: p.id, items })}
            onVerifyItems={items => setChatBatchConfirm({ action: '通过', project: p.id, items })}
            onReleaseItems={confirmChatRelease}
            onResumeItem={bridge.resumeAgent ? (item: Item) => resumeAgentSession(p, item) : undefined}
            resuming={codexBusy}
            onVerifyPass={item => void recordPass(item)}
            onVerifyFail={item => openReturnDialog(item, 'verify')}
            onReopenArchived={item => openReturnDialog(item, 'regress')}
            onCopyPrompt={items => void copyPrompt(items)}
            onOpenAssign={items => {
              if (!items.length || !p) return;
              setAssignModal({ project: p.id, items, selectedIds: items.map(i => i.id) });
            }}
            publishScript={publishScript}
            publishing={publishing}
            publishStopping={!!terminalSession?.stopping}
            publishCanStop={!!terminalSession?.canStop}
            publishStep={publishStep}
            publishResult={publishStates[p.id]?.result ?? null}
            onPublish={triggerPublishFromChat}
            onDetectPublishScript={detectPublishScriptForChat}
            onExecutePublish={script => runPublish(p, script)}
            onStopPublish={stopPublish}
            terminalSlot={terminalDock}
            terminalView={chatTerminalView}
            onSelectTerminalView={selectChatTerminalView}
            terminalPanelOpen={terminalPanelOpen && hasTerminalDock}
            notify={notify}
          />
        ) : <>
        <section className="title-row">
          <div>
            <div className="eyebrow">PROJECT WORKSPACE</div>
            <h1>{p?.name}</h1>
            {backgroundEditing ? <form className="background-editor" onSubmit={async (e) => { e.preventDefault(); if (await act({ op: 'projectDescription', description })) setBackgroundEditing(false); }}>
              <textarea autoFocus aria-label="项目背景" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setBackgroundEditing(false); }} />
              <div className="settings-actions"><button className="btn sm primary" disabled={busy}>保存背景</button><button type="button" className="btn sm" onClick={() => setBackgroundEditing(false)}>取消</button></div>
            </form> : <button className="project-background" title="点击编辑项目背景" onClick={() => { setDescription(p?.description || ''); setBackgroundEditing(true); }}>{p?.description || '点击添加项目背景、技术栈与运行方式'}</button>}
          </div>
          <div className="title-actions">
            <button className="btn" onClick={browseProject} title={p?.dir ? '浏览项目文件：' + p.dir : '关联本地项目目录并浏览文件'}>
              <FolderOpen size={16} />{p?.dir ? '浏览项目' : '关联目录'}
            </button>
            {!!publishScript && p?.dir && (
              <button className="btn accent" disabled={publishing && (!terminalSession?.canStop || terminalSession.stopping)}
                onClick={() => { if (publishing) void stopPublish(); else if (pendingVerifyItems.length) setPublishConfirm(true); else void runPublish(); }}
                title={publishing ? '中断本次发布及发布脚本的子进程' : pendingVerifyPublished ? `当前 ${pendingVerifyItems.length} 条待验证需求均已发布成功，点击重新发布` : pendingVerifyItems.length ? `有 ${pendingVerifyItems.length} 条需求待验证，点击发布时先确认` : '运行发布脚本：' + publishScript}>
                <Rocket size={16} />{publishing ? terminalSession?.stopping ? '正在中断…' : '中断发布' : pendingVerifyPublished ? '重新发布' : '发布'}
              </button>
            )}
            {terminalDetached && <button className="btn" onClick={() => void detachTerminal().catch(e => notify(e.message, 'err'))}>终端</button>}
            {agentTerminalDetached && agentSession && <button className="btn" onClick={() => void detachAgentTerminal().catch(e => notify(e.message, 'err'))} title={'把 ' + agentName(agentSession.agent) + ' 指派终端切回前台'}>{agentName(agentSession.agent)} 终端</button>}
            {!!p?.verifySource && (
              <button className="btn run" onClick={() => void runVerifySource()} title={'运行验证源：' + p.verifySource.value}>
                <Play size={16} />运行
              </button>
            )}
            <div className="new-requirement-split" ref={newMenuRef} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setNewMenu(false); }}><button className="btn primary" title={shortcuts.newRequirement ? `记录新需求 (${shortcuts.newRequirement})` : '记录新需求'} onClick={() => edit()}><Plus size={17} />记录新需求</button><button className="btn primary" aria-label="选择记录需求方式" aria-expanded={newMenu} onClick={() => setNewMenu(!newMenu)}><ChevronDown size={17} /></button>{newMenu && <div className="new-requirement-menu"><button type="button" onClick={() => void openAIWorkspace()}>AI 需求</button><button type="button" onClick={() => { setNewMenu(false); setContextFeature(''); setContextWizard(true); }}>功能转上下文</button><button type="button" onClick={editBaseline} title="按模板生成检查 .gitignore、输出目录与 scripts/ 脚本的基线需求">基线需求</button>{!publishScript && <button type="button" onClick={editPublish} title="生成在 scripts/ 下创建 publish 发布脚本的需求；完成后「浏览项目」旁出现「发布」按钮一键执行">发布功能需求</button>}</div>}</div>
          </div>
        </section>

        <section className="guidance">
          <div className="guide-symbol"><FileText size={20} /></div>
          <div className="guide-main">
            <h2>项目设置 <span>v{p?.guideVersion}</span></h2>
            <p>{p?.guidance}</p>
            <div className="guide-settings-summary">
              {p?.dir && <button type="button" className="linked-dir" title={p.dir + '（点击确认后从资源管理器打开）'} onClick={() => isSSH(p.dir) ? void browseProject() : setDirConfirm(true)}><FolderOpen size={13} />{p.dir}</button>}
              {/* REQ-277：目录后提供打开终端 CLI 图标按钮，远程目录不支持本机终端 */}
              {p?.dir && !isSSH(p.dir) && bridge.openProjectTerminal && <button type="button" className="icon-btn dir-terminal" aria-label="打开终端 CLI" title="单击选择 CLI，双击直接打开默认 CLI" disabled={terminalOpening} onClick={pickTerminalCli} onDoubleClick={openDefaultTerminalCli}><Terminal size={14} /></button>}
              {/* REQ-147：以简要标志说明项目设置，替代「新需求的默认设置」占位，保持一行 */}
              {p?.contextRules && <button className="btn sm" onClick={() => setRulesOpen(true)}>守则</button>}
              <span className={'guide-flag' + (p?.guidance ? ' on' : '')} title={p?.guidance ? '已配置项目引导词' : '未配置项目引导词'}>{p?.guidance && <Check size={12} />}引导词</span>
              <span className={'guide-flag' + (p?.deliveryGuidance ? ' on' : '')} title={p?.deliveryGuidance ? '已配置引导交付' : '未配置引导交付'}>{p?.deliveryGuidance && <Check size={12} />}引导交付</span>
              {p?.serverAgent && <span className="guide-flag on" title={'已关联 Server Agent：' + (serverAgents.find(a => a.id === p.serverAgent!.id)?.name || p.serverAgent.id)}>远程同步</span>}
              <span className="guide-flag" title="该项目记录的全部需求数">历史需求 {p?.items.length ?? 0} 条</span>
            </div>
          </div>
          <button className="btn plain" onClick={() => {
            setGuideSaveMessage('');
            setGuide(p!.guidance); setDelivery(p!.deliveryGuidance);
            setRulesLimit(p!.contextRulesLimit || DEFAULT_CONTEXT_RULES_LIMIT);
            setTerminalCli(p!.terminalCli || 'codex'); setTerminalFullAccess(p!.terminalFullAccess !== false); setVersionFile(p!.versionFile || 'VERSION');
            setVerifyKind(p!.verifySource?.kind || 'none'); setVerifyValue(p!.verifySource?.value || '');
            setPublishMode(p!.publishScript === undefined ? 'auto' : p!.publishScript ? 'script' : 'none'); setPublishPath(p!.publishScript || '');
            setBaselineTpl(p!.baselineTemplate || '');
            setGuideSyncServer(p!.serverAgent?.id || '');
            void bridge.getServerAgents?.().then(r => { if (r?.ok) setServerAgents(r.servers || []); }).catch(() => {});
            setGuideTab('guide');
            setModal('guide');
          }}>编辑设置</button>
        </section>

        <div className="workspace-grid single">
          <section className="requirements">
            <div className="navtabs">
              {shownPhases.map(([v, l]) => (
                <button key={v} className={'navtab' + (tab === v ? ' active' : '')}
                  title={v === 'executing' && agentSession?.needsInput && !agentSession.done ? 'Agent 终端可能正在等待输入，请打开终端处理交互' : undefined}
                  onClick={() => changeTab(v)}>
                  {l}
                  {v === 'executing' && agentSession?.needsInput && !agentSession.done && <i className="navtab-alert" role="img" aria-label="Agent 终端等待输入，请处理交互" />}
                  <span>{v === 'executing' ? executingItems.length : v === 'generate' ? allInProgress.length
                    : p!.items.filter((i) =>
                      v === 'archived' ? !!i.archived : !i.archived && (v === 'feature' ? i.status === 'ready' && !executing(i) && !scheduledIds.has(i.id) : i.status === v)).length}</span>
                </button>
              ))}
            </div>

            {/* REQ-139/140：批次与排序信息固定在需求列表上方，不随列表滚动 */}
            {(tab === 'feature' || tab === 'generate') && (
              <div className="list-header">
                {tab === 'feature' && <div className="requirement-sort segmented" role="group" aria-label="需求排序">{[['desc', '最新在前'], ['asc', '最早在前'], ['priority', '优先级']].map(([id, label]) => <button key={id} aria-pressed={sort === id} className={sort === id ? 'on' : ''} onClick={() => setSort(id)}>{label}</button>)}</div>}
                {tab === 'generate' && <>
                  <span className="gen-count">{batch ? '批次 ' + String(batch.number).padStart(2, '0') : '暂无批次'}</span>
                  <div className="segmented" role="group" aria-label="排期日期范围">{[['through', '日期及之前'], ['exact', '当天'], ['all', '全部日期']].map(([id, label]) => <button key={id} className={scheduleMode === id ? 'on' : ''} aria-pressed={scheduleMode === id} onClick={() => setScheduleMode(id)}>{label}</button>)}</div>
                  <input type="date" className="gen-date" aria-label="排期筛选日期" value={scheduleDate} onChange={e => { if (e.target.value) setScheduleDate(e.target.value); }} disabled={scheduleMode === 'all'} />
                  {stale && (
                    <div className="warning gen-warning" role="status">
                      <span>源内容或项目引导词已变化，排期表里的需求需要重新排期。</span>
                      {rescheduleTargets.length > 0 && (
                        <button type="button" className="btn sm primary" disabled={busy} onClick={() => void rescheduleStale()}>
                          <RefreshCw size={13} />重新排期
                        </button>
                      )}
                    </div>
                  )}
                </>}
              </div>
            )}

            <div className="list-scroll">
              {viewingHistory ? (
              <div className="batch-list">
                {p!.batches.length === 0 ? (
                  <div className="empty"><History size={28} /><h3>还没有批次</h3><p>选择待执行需求，创建第一轮排期。</p></div>
                ) : p!.batches.map((b) => (
                  <article key={b.id} className={'batch-card' + (batch?.id === b.id ? ' chosen' : '')}>
                    <button className="batch-open" title="查看该批次的归档需求" onClick={() => { setArchiveBatchId(b.id); setArchiveView('items'); setArchiveDate(''); }}>
                      <strong>批次 {String(b.number).padStart(2, '0')}</strong>
                      <span>开发任务 · {b.items.length} 条需求 · 已归档 {(p?.items || []).filter(i => i.archived && b.items.some((old) => old.id === i.id)).length} 条</span>
                      <small>{new Date(b.time).toLocaleString('zh-CN')}</small>
                    </button>
                    <span className={'batch-badge ' + b.status}>
                      {({ draft: '未提交', submitted: '已提交', cancelled: '已取消' } as any)[b.status]}
                    </span>
                    {b.status === 'submitted' && (
                      <button className="btn plain" disabled={busy} onClick={() => act({ op: 'cancel', batch: b.id })}>取消执行</button>
                    )}
                    <div className="batch-ids">{b.items.map((i) => (i.number + ' ' + i.title).trim()).join(' · ')}</div>
                  </article>
                ))}
              </div>
            ) : (
              <>
                {!shownItems.length && (
                  <div className="empty"><Layers size={28} /><h3>{archiveBatch ? '该批次还没有归档的需求' : query ? '没有匹配的需求' : tab === 'executing' ? '没有正在执行的任务' : tab === 'generate' ? '还没有待开发的需求' : '这里还没有需求'}</h3>
                    <p>{archiveBatch ? '批次中的需求完成验证后会归档到这里。'
                      : tab === 'feature' ? '记录想法，按需求说明加入下一轮任务。'
                      : tab === 'generate' ? '排期后需求进入这里跟踪；开发完成后提交验证。'
                      : '需求进入此阶段后，会在这里显示。'}</p></div>
                )}

                {tab === 'archived' && archiveBatch && (
                  <div className="archive-batch-bar">
                    <strong>批次 {String(archiveBatch.number).padStart(2, '0')}</strong>
                    <span className="gen-count">开发任务 · {archiveBatch.items.length} 条需求 · 已归档 {shownItems.length} 条 · 创建于 {new Date(archiveBatch.time).toLocaleString('zh-CN')}</span>
                    <button className="btn sm" onClick={() => setArchiveBatchId('')}>返回全部归档</button>
                  </div>
                )}

                {tab === 'archived' && !archiveBatch && archiveDates.length > 0 && (
                  <nav className="archive-folders" aria-label="归档日期文件夹">
                    <button className={'archive-row archive-root' + (!archiveDate ? ' chosen' : '')} onClick={() => setArchiveDate('')}><FolderOpen size={16} /><strong>全部日期</strong><span>{visible.length} 条需求</span></button>
                    {archiveTree.years.map(n => (
                      <div className="archive-branch" key={n.year}>
                        <button className="archive-row" aria-expanded={archiveOpenYear === n.year} onClick={() => { const opening = archiveOpenYear !== n.year; setArchiveOpenYear(opening ? n.year : ''); setArchiveOpenMonth(opening ? n.months[0]?.month || '' : ''); }}>
                          <ChevronDown size={14} className={'archive-chevron' + (archiveOpenYear === n.year ? ' open' : '')} /><FolderOpen size={17} /><strong>{n.year} 年</strong><span>{n.count} 条</span>
                        </button>
                        {archiveOpenYear === n.year && n.months.map(m => (
                          <div className="archive-branch" key={m.month}>
                            <button className="archive-row archive-month" aria-expanded={archiveOpenMonth === m.month} onClick={() => setArchiveOpenMonth(archiveOpenMonth === m.month ? '' : m.month)}>
                              <ChevronDown size={14} className={'archive-chevron' + (archiveOpenMonth === m.month ? ' open' : '')} /><FolderOpen size={16} /><strong>{Number(m.month)} 月</strong><span>{m.count} 条</span>
                            </button>
                            {archiveOpenMonth === m.month && m.days.map(d => (
                              <button key={d.date} className={'archive-row archive-day' + (archiveDate === d.date ? ' chosen' : '')} onClick={() => setArchiveDate(d.date)}>
                                <FolderOpen size={15} /><strong>{Number(d.day)} 日</strong><span>{d.count} 条</span>
                              </button>
                            ))}
                          </div>
                        ))}
                      </div>
                    ))}
                    {archiveTree.unknown.map(date => (
                      <button key={date} className={'archive-row archive-day' + (archiveDate === date ? ' chosen' : '')} onClick={() => setArchiveDate(date)}><FolderOpen size={16} /><strong>{date}</strong><span>{visible.filter(i => archivedDate(i) === date).length} 条</span></button>
                    ))}
                  </nav>
                )}
                {[...shownItems].sort(tab === 'archived' ? compareArchivedItems : tab === 'feature' && sort !== 'priority' ? (a, b) => (sort === 'desc' ? -1 : 1) * (Number(a.number.replace('REQ-', '')) - Number(b.number.replace('REQ-', ''))) : (a, b) => a.priority.localeCompare(b.priority)).map((i) => tab === 'archived' ? (
                  // REQ-141：归档需求合并为一行一条，正文缩略显示，其余信息放进「查看详情」
                  <article key={i.id} className="archived-item">
                    <code>{i.number}</code>
                    <span className={'badge ' + i.type}>{labels[i.type]}</span>
                    <span className="priority">{i.priority}</span>
                    <button className="archived-excerpt" title={(i.title ? i.title + '\n\n' : '') + (i.body || '暂无详细说明')} onClick={() => { setEditing(i); setModal('detail'); }}>
                      {(i.title ? i.title + ' — ' : '') + (i.body || '暂无详细说明')}
                    </button>
                    <span className="archived-date">{archivedDate(i)}</span>
                    <div className="archived-item-actions">
                      <button className="btn sm" disabled={busy} onClick={() => openReturnDialog(i, 'regress')}>重新打开</button>
                      <button className="btn sm" onClick={() => { setEditing(i); setModal('detail'); }}>查看详情</button>
                    </div>
                  </article>
                ) : (
                  <article key={i.id} data-requirement-id={i.id} tabIndex={-1} className={'req-card' + (selected.includes(i.id) ? ' chosen' : '')}>
                    {/* 需求池延迟需求保留手动勾选（全选自动跳过）；排期/执行中列表仅显示可操作需求 */}
                    {['feature', 'generate', 'executing'].includes(tab) && (tab === 'feature' ? eligible(i) : actionEligible(i)) && (
                      <div className="card-selection">
                        <input type="checkbox" checked={selected.includes(i.id)} aria-label={'选择 ' + (i.title || i.number)}
                          onChange={(e) => setSelected(e.target.checked ? [...selected, i.id] : selected.filter((id) => id !== i.id))} />
                      </div>
                    )}
                    <div className="card-body">
                      <div className="meta">
                        <code>{i.number}</code>
                        <span className={'badge ' + i.type}>{labels[i.type]}</span>
                        <span className="priority">{i.priority}</span>
                        <span className={'status ' + (executing(i) ? 'executing' : i.status)}>{executing(i) ? '执行中' : labels[i.status]}</span>
                        <span className="revision">v{i.version}</span>{i.deferred && <span className="badge improvement" title="全选时跳过，仍可手动勾选或单条排期">已延迟</span>}<span className="revision">{executorLabel(i.executor)}</span>{i.scheduledDate && <span className="revision">计划 {i.scheduledDate}</span>}{pendingCommitIds.get(p!.id)?.has(i.id) && <span className="badge improvement">待 Git 提交</span>}
                      </div>
                      {i.title && <button className="item-title" title={i.title} onClick={() => { setEditing(i); setModal('detail'); }}>{i.title}</button>}
                      <p className="body-copy" tabIndex={0} aria-label="需求正文">{i.body || '暂无详细说明'}</p>{!!i.attachments?.length && <button className="btn sm" onClick={() => { setEditing(i); setModal('detail'); }}>参考图片 · {i.attachments.map((a) => a.label).join('、')}</button>}
                      {unresolvedFailures(i).length > 0 && (
                        <div className="failure-content" tabIndex={0} role="region" aria-label="未通过的问题">
                          <strong>未通过的问题</strong>
                          {unresolvedFailures(i).map((f, n) => (
                            <p key={n}>
                              {unresolvedFailures(i).length > 1 ? (f.current ? '【新问题】' : '【仍未修复】') : ''}{f.note}
                            </p>
                          ))}
                          <p className="failure-hint">重新生成 Prompt 时会自动带上以上内容。</p>
                        </div>
                      )}
                      <div className="criteria" tabIndex={0} role="region" aria-label="验收条件">
                        {i.criteria.length ? i.criteria.map((c, n) => <p key={n}><Check size={13} /><span>{c}</span></p>)
                          : <p>按需求说明确认结果即可。</p>}
                      </div>
                      {i.status === 'pending_verification' && i.completionNote && i.completionNoteVersion === i.version && <div className="completion-note"><strong>开发完成说明</strong><p tabIndex={0} role="region" aria-label="开发完成说明">{i.completionNote}</p></div>}
                      {i.status === 'pending_verification' && <VerificationVersions item={i} />}
                      <ExecutionInfo item={i} session={agentSession} project={p} now={executionClock} />
                      <div className="next-step">
                        {activeAIExecution(i) ? '任务已被独占领取；AI 完成后会进入待验证。中断后可手动释放任务。'
                          : executing(i) ? '已在 ' + agentName(agentSession!.agent) + ' 交互终端执行；可直接在终端输入沟通，完成后自动转入待验证，终端可继续对话至需求归档。'
                          : i.status === 'ready' ? '点击排期转入待开发，或勾选后批量排期。'
                          : i.status === 'in_progress' ? '开发完成后提交验证；需修改时退回需求池重新编辑。'
                          : i.status === 'pending_verification' ? '验证完成后，直接记录通过或未通过。'
                          : '已归档，历史记录仍可查看。'}
                      </div>
                      <div className="card-actions">
                        {!activeAIExecution(i) && <>
                        {i.status === 'in_progress' && <button className="btn" onClick={() => copyPrompt([i])}>复制 Prompt</button>}
                        {i.status === 'ready' && tab === 'generate' && <button className="btn accent" disabled={busy} onClick={async () => { const draft = scheduledBatch(p!, i); if (draft && await act({ op: 'submit', batch: draft.id }, true)) notify('已继续排期，进入待开发'); }}>继续排期</button>}
                        {i.status === 'ready' && tab !== 'generate' && <button className="btn accent" disabled={busy} onClick={() => generate([i.id])}>排期</button>}
                        {i.status === 'ready' && tab !== 'generate' && <button className="btn" disabled={busy} onClick={() => edit(i)}>编辑</button>}
                        {tab === 'feature' && i.status === 'ready' && <button className="btn" disabled={busy} aria-pressed={!!i.deferred} title="延迟需求不会被全选选中，仍可手动勾选或单条排期" onClick={async () => {
                          if (await act({ op: 'deferItem', id: i.id, deferred: !i.deferred }, true)) {
                            if (!i.deferred) setSelected(ids => ids.filter(id => id !== i.id));
                            notify(i.deferred ? '已取消延迟' : '已延迟，全选时将跳过');
                          }
                        }}>{i.deferred ? '取消延迟' : '延迟'}</button>}
                        {i.status === 'ready' && tab !== 'generate' && <button className="btn" disabled={busy} onClick={() => openMoveItem(i)}>迁移到其他项目</button>}
                        {i.status === 'ready' && tab !== 'generate' && <button className="btn" disabled={busy} onClick={() => {
                          setEditing(i); setModal('deleteItem');
                        }}><Trash size={14} />删除</button>}
                        {i.status === 'in_progress' && <button className="btn primary" disabled={busy} onClick={() => submitItem(i)}>提交验证</button>}
                        {i.status === 'in_progress' && <button className="btn" disabled={busy} onClick={() => revertItem(i)}>退回需求池</button>}
                        {i.status === 'pending_verification' && (
                          <>
                            <button className="btn accent" disabled={busy} onClick={() => recordPass(i)}>通过并归档</button>
                            <button className="btn" disabled={busy} onClick={() => openReturnDialog(i, 'verify')}>未通过，退回</button>
                          </>
                        )}
                        {i.status === 'archived' && <button className="btn" disabled={busy} onClick={() => openReturnDialog(i, 'regress')}>重新打开</button>}
                        </>}
                        {activeAIExecution(i) && <button className="btn primary" disabled={busy} onClick={() => submitItem(i)}>提交验证</button>}
                        {p && bridge.resumeAgent && canResumeAgent(i, agentSession, p) && <button className="btn" disabled={codexBusy || busy} onClick={() => resumeAgentSession(p, i)}>恢复</button>}
                        {activeAIExecution(i) && <button className="btn" disabled={busy} onClick={() => setReleaseItem(i)}>释放任务</button>}
                        <button className="btn" onClick={() => { setEditing(i); setModal('detail'); }}>查看详情</button>
                      </div>
                    </div>
                  </article>
                ))}
                <footer className="list-foot">
                  <span>{tab === 'archived' && !archiveDate && !archiveBatch ? visible.length : shownItems.length} 条需求{tab === 'archived' && !archiveDate && !archiveBatch ? ` · ${archiveTree.years.length} 个年份 · ${archiveDates.length} 个日期文件夹` : ''}</span>
                  <span>{tab === 'archived' ? '归档时间倒序' : '优先级排序'}{tab === 'feature' ? ` · 已选择 ${picked.length} 条` : ''}</span>
                </footer>
              </>
              )}
            </div>
            <div className="workspace-toolbar" aria-label="需求操作与筛选">
              {!viewingHistory && <div className="workspace-filters">
                <div className="segmented" role="group" aria-label="按需求类型筛选">{['all', 'feature', 'improvement', 'bug'].map(type => <button key={type} className={typeFilter === type ? 'on' : ''} aria-pressed={typeFilter === type} onClick={() => { setTypeFilter(type); setArchiveDate(''); }}>{type === 'all' ? '全部' : labels[type]}</button>)}</div>
                {tab === 'pending_verification' && <button className="btn" disabled={!p?.dir} onClick={() => setDiffOpen(true)}>文件对比</button>}<div className="search"><Search size={15} /><input aria-label="搜索需求" value={query} onChange={e => { setQuery(e.target.value); setArchiveDate(''); }} placeholder="搜索需求" /></div>
              </div>}
              <div className="workspace-actions">
                {tab === 'feature' && <><label className="check-label"><input type="checkbox"
                  checked={visible.filter(bulkEligible).length > 0 && visible.filter(bulkEligible).every(i => selected.includes(i.id))}
                  onChange={e => setSelected(e.target.checked ? [...new Set([...selected, ...visible.filter(bulkEligible).map(i => i.id)])] : selected.filter(id => !visible.some(i => i.id === id)))} />全选需求</label>
                  <button className="btn primary" disabled={busy || picked.length === 0} onClick={() => generate()}>排期 · 已选 {picked.length} 条</button></>}
                {/* REQ-291：排期表操作区与筛选保持同一行，文案精简，完整含义放在提示与读屏标签中 */}
                {tab === 'generate' && <><strong>本轮排期</strong><span className="gen-count" title={`当前 ${inProgress.length} 条 / 全部 ${allInProgress.length} 条`}>{inProgress.length}/{allInProgress.length} 条</span>
                  <label className="check-label" title="全选需求"><input type="checkbox" aria-label="全选需求" checked={visible.filter(actionEligible).length > 0 && visible.filter(actionEligible).every(i => selected.includes(i.id))} onChange={e => setSelected(e.target.checked ? visible.filter(actionEligible).map(i => i.id) : [])} />全选</label><button className="btn" aria-label={`批量退回 · 已选 ${selected.length} 条`} title="批量退回已选需求" disabled={busy || !selected.length} onClick={() => setBulkConfirm('project')}>退回 · {selected.length}</button>
                  <button className="btn" aria-label="复制全部 Prompt" title="复制全部 Prompt" disabled={inProgress.length === 0} onClick={() => copyPrompt(inProgress)}>复制 Prompt</button>
                  <button className="btn primary" aria-label={`提交验证 · 当前 ${inProgress.length} 条`} title="提交当前排期需求进入验证" disabled={busy || inProgress.length === 0} onClick={completeBatch}><Check size={15} />提交验证 · {inProgress.length}</button></>}
                {tab === 'executing' && <><strong>执行中</strong><span className="gen-count">{visible.length} 条任务正在由 AI 执行</span><label className="check-label"><input type="checkbox" checked={visible.filter(actionEligible).length > 0 && visible.filter(actionEligible).every(i => selected.includes(i.id))} onChange={e => setSelected(e.target.checked ? visible.filter(actionEligible).map(i => i.id) : [])} />全选任务</label><button className="btn" disabled={busy || !selected.length} onClick={() => setBulkConfirm('project')}>批量释放 · 已选 {selected.length} 条</button></>}
                {tab === 'pending_verification' && <><strong>待验证</strong><span className="gen-count">{visible.length} 条需求</span></>}
                {tab === 'archived' && <div className="archive-navigation segmented" role="group" aria-label="归档次级入口">
                  <button className={archiveView === 'items' ? 'on' : ''} aria-pressed={archiveView === 'items'} onClick={() => { setArchiveView('items'); setArchiveBatchId(''); }}>归档需求</button>
                  <button className={archiveView === 'batches' ? 'on' : ''} aria-pressed={archiveView === 'batches'} onClick={() => setArchiveView('batches')}>批次历史 · {p!.batches.length}</button>
                </div>}
              </div>
            </div>
          </section>


        </div>

        </>}
      </main>
      {contextWizard && p && <div className="overlay" role="dialog" aria-modal="true" aria-label="功能转上下文"><form className="dialog" onSubmit={e => {
        e.preventDefault(); setContextWizard(false); edit();
        const feature = contextFeature.trim();
        setForm({ ...defaultRequirementForm(), body: [
          '将现有功能「' + feature + '」整理为一条项目上下文。',
          '只说明这个上下文与该功能的联系，不需要完整架构：简述功能职责、关键入口或文件、与相邻模块的边界与约束，保持精简。不要臆造不存在的实现。',
          '同时把相关代码文件带入上下文管理：阅读该功能的实现，选择相关源代码文件，保留原始文件内容与项目相对路径，不要把代码改写成 Markdown 摘录。',
          '只有功能总结保存为 Markdown。通过 --files 指定项目内的原始代码文件，系统会复制到每个上下文片段的独立目录并用 Git 管理：',
          'ReqFlow.exe --cli context put --project ' + p.id + ' --feature ' + JSON.stringify(feature) + ' --title ' + JSON.stringify(feature + ' · 功能文档') + ' --file "<说明文件绝对路径>" --files "相对路径1,相对路径2"',
          '先运行 context list 检查已有文档；更新时在 context put 中携带 --id，避免重复创建。使用当前 ReqFlow 数据目录。',
          '提交后运行 context list 确认说明、相关代码和项目关联；如返回 warning，解决目录或 Git 同步问题。守则会自动生成并加入后续需求 Prompt。'
        ].join('\n\n') });
      }}><div className="dialog-head"><h3>功能转上下文</h3><button type="button" className="icon-btn" aria-label="关闭" onClick={() => setContextWizard(false)}><X /></button></div><label className="field">指定现有功能<input autoFocus required value={contextFeature} onChange={e => setContextFeature(e.target.value)} placeholder="例如：需求排期、终端" /></label><p className="muted">生成一条需求，由 Agent 阅读代码并通过 CLI 提交该功能与上下文的简短说明及相关代码。</p><div className="settings-actions"><button type="button" className="btn" onClick={() => setContextWizard(false)}>取消</button><button className="btn primary" disabled={!contextFeature.trim()}>生成需求</button></div></form></div>}
      {rulesOpen && p && <div className="overlay" role="dialog" aria-modal="true" aria-label="项目守则" onClick={e => { if (e.target === e.currentTarget) setRulesOpen(false); }}><div className="dialog"><div className="dialog-head"><div><h3>项目守则 · 自动生成</h3><p>{Array.from(p.contextRules || '').length} / {p.contextRulesLimit || DEFAULT_CONTEXT_RULES_LIMIT} 字 · 仅保留上下文与功能的联系</p></div><button className="icon-btn" aria-label="关闭守则" onClick={() => setRulesOpen(false)}><X /></button></div><div className="md-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(p.contextRules || '') }} /></div></div>}
      {mode !== 'CHAT' && terminalDock}
      </div>

      {bulkConfirm && <div className="overlay" role="dialog" aria-modal="true" aria-label="确认批量操作"><div className="dialog"><div className="dialog-head"><h3>确认批量{bulkConfirm === 'global' || tab === 'executing' ? '释放' : '退回'}</h3></div><p>将处理选中的 {bulkConfirm === 'global' ? globalSelected.length : selected.length} 条需求。{(bulkConfirm === 'global' || tab === 'executing') && '释放任务后，原执行者将无法回写。'}</p><div className="settings-actions"><button className="btn" disabled={busy} onClick={() => setBulkConfirm(null)}>取消</button><button className="btn primary" disabled={busy} onClick={() => { const target = bulkConfirm; setBulkConfirm(null); void (target === 'global' ? bulkReleaseGlobal() : bulkAction()); }}>确认</button></div></div></div>}
      {releaseItem && <div className="overlay" role="dialog" aria-modal="true" aria-label="释放 AI 任务" onClick={e => { if (e.target === e.currentTarget && !busy) setReleaseItem(null); }}>
        <div className="dialog"><div className="dialog-head"><h3>释放 AI 任务</h3><button className="icon-btn" disabled={busy} aria-label="关闭释放确认" onClick={() => setReleaseItem(null)}><X /></button></div>
          <p>确认 {releaseItem.number} 的 {releaseItem.aiExecution && clientLabels[releaseItem.aiExecution.client]} 已停止执行后释放。释放后其他 AI 可以领取，原运行记录将不能再提交完成。</p>
          <div className="settings-actions"><button className="btn" disabled={busy} onClick={() => setReleaseItem(null)}>取消</button><button className="btn primary" disabled={busy} onClick={async () => { if (await act({ op: 'executionRelease', id: releaseItem.id, run: releaseItem.aiExecution?.runId, note: '用户手动释放中断任务' })) { setReleaseItem(null); notify('任务已释放，可重新领取'); } }}>确认释放</button></div>
        </div></div>}
      {chatBatchConfirm && <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="chat-batch-title">
        <div className="dialog">
          <div className="dialog-head"><h3 id="chat-batch-title">确认批量{chatBatchConfirm.action}</h3></div>
          <p>将选中的 {chatBatchConfirm.items.length} 条需求{chatBatchConfirm.action === '通过' ? '标记为验证通过并归档' : '退回需求池'}。</p>
          <div className="settings-actions">
            <button className="btn" disabled={busy} onClick={() => setChatBatchConfirm(null)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => void applyChatBatch()}>确认{chatBatchConfirm.action}</button>
          </div>
        </div>
      </div>}
      {chatRelease && <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="chat-release-title">
        <div className="dialog">
          <div className="dialog-head"><h3 id="chat-release-title">{chatRelease.items.length === 1 ? '确认释放任务' : '确认批量释放任务'}</h3></div>
          <p>{chatRelease.items.length === 1 ? chatRelease.items[0].number : `${chatRelease.items.length} 条选中任务`}将退回排期表。请确认对应的 Agent 已停止处理这些任务。释放后，原运行记录无法提交完成。</p>
          <div className="settings-actions">
            <button className="btn" disabled={busy} onClick={() => setChatRelease(null)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => void releaseChatTasks()}>确认释放</button>
          </div>
        </div>
      </div>}
      {aiOpen && p && <AIRequirements key={p.id} project={p} onClose={() => setAiOpen(false)}
        statusLabel={item => item.archived ? '已归档' : executing(item) ? '执行中' : labels[item.status] || item.status}
        insert={async (session, items) => {
          const r = await act({ op: 'aiCandidateSubmit', chatSession: session, items: items.map(i => ({ ...i, criteria: i.criteria.join('\n') })) }, true);
          if (!r) throw Error('提交失败，候选和勾选已保留，可以重试。');
          const receipts = r.projects.find(project => project.id === p.id)?.aiCandidateReceipts;
          return items.map(item => {
            const receipt = receipts?.[session + '/' + item.id];
            if (!receipt) throw Error('未收到入池编号，候选已保留，可以重试。');
            return receipt;
          });
        }}
        openPool={receipt => { setAiOpen(false); locateAIPoolItem(p.id, receipt); }} />}
      {directoryPicker && <div className="overlay" role="dialog" aria-modal="true" aria-label="选择项目目录"><div className="dialog"><h3>选择项目目录</h3><p>绑定本地文件夹，或连接远程服务器选择目录。</p><div className="settings-actions"><button className="btn" onClick={async () => { const r = await bridge.pickDir?.(); if (r?.ok && r.dir && await act({ op: 'projectDir', dir: r.dir }, true)) { setDirectoryPicker(false); if (bridge.openProjectBrowser && p) await bridge.openProjectBrowser(p.id); else setBrowserOpen(true); } }}>本地文件夹</button><button className="btn primary" onClick={() => { setDirectoryPicker(false); setSSHPicker(true); }}>远程服务器</button><button className="btn" onClick={() => setDirectoryPicker(false)}>取消</button></div></div></div>}
      {sshPicker && <SSHDirectory initial={p?.dir} onClose={() => setSSHPicker(false)} onSelect={async dir => { if (await act({ op: 'projectDir', dir }, true)) { setSSHPicker(false); if (bridge.openProjectBrowser && p) await bridge.openProjectBrowser(p.id); else setBrowserOpen(true); } else { throw Error('项目目录未保存，请查看主界面提示'); } }} />}
      {projectManagerOpen && <ProjectManager data={data} busy={busy} act={act} onClose={() => setProjectManagerOpen(false)} />}
      {completeConfirm && <div className="overlay" role="dialog" aria-modal="true" aria-label="确认任务已完成" onClick={e => { if (!busy && !completing && e.target === e.currentTarget) setCompleteConfirm(null); }}>
        <div className="dialog"><div className="dialog-head"><div><h3>确认任务已完成</h3><p>确认以下 {completeConfirm.items.length} 条需求已经完成，再提交到待验证{assignEnabled ? (completeConfirm.bulk ? '，或合并 Prompt 统一指派 Agent 执行。' : '，或在下方指派 Agent 执行。') : '。'}</p></div><button className="icon-btn" disabled={busy || completing} aria-label="关闭确认框" onClick={() => setCompleteConfirm(null)}><X /></button></div>
          <div className="assign-list">
            {completeConfirm.items.map((item) => {
              const fresh = p?.items.find((i) => i.id === item.id);
              const executor = fresh?.executor || 'ai';
              return (
                <div className="assign-row" key={item.id}>
                  <div className="assign-row-info">
                    <code>{item.number}</code>
                    {fresh?.title && <span className="assign-title" title={fresh.title}>{fresh.title}</span>}
                    <span className={'assign-state' + (executor === 'ai' ? '' : ' assigned')}>{executorLabel(executor)}</span>
                  </div>
                  {assignEnabled && !completeConfirm.bulk && <div className="assign-row-actions">
                    {/* REQ-206/207/216：指派 Codex / pi / Claude Code / DeepSeek Harness 立即执行这条需求（REQ-205：指派后进入执行中）；仅在实验室开启「指派」后显示 */}
                    {TERMINAL_AGENTS.map(id => localAgents?.includes(id) && (
                      <button key={id} className="btn sm" disabled={codexBusy || busy || completing || !p?.dir || !bridge.startAgent || executor !== 'ai' || !fresh || executing(fresh)}
                        title={'在项目目录启动 ' + agentName(id) + (agentLogOnly(id) ? ' 任务执行日志，由插件领取需求后执行' : ' 交互终端执行这条需求')}
                        onClick={() => { if (fresh) void startAgentSession([fresh], id); }}>{agentName(id)}</button>
                    ))}
                    {(localAgents || []).filter(id => !TERMINAL_AGENTS.includes(id)).map((id) => (
                      <button key={id} className="btn sm" disabled={busy || completing || executor === 'agent:' + id}
                        title={executor === 'agent:' + id ? '当前已指派给 ' + agentName(id) : '指派给 ' + agentName(id) + ' 执行'}
                        onClick={() => void assignItems([item.id], 'agent:' + id)}>{agentName(id)}</button>
                    ))}
                    {executor !== 'ai' && (
                      <button className="btn sm" disabled={busy || completing} title="取消指派，恢复默认 AI 执行"
                        onClick={() => void assignItems([item.id], 'ai')}>取消指派</button>
                    )}
                  </div>}
                </div>
              );
            })}
          </div>
          {assignEnabled && completeConfirm.bulk && <div className="settings-actions">
            {TERMINAL_AGENTS.filter(id => localAgents?.includes(id)).map(id => <button key={id} className="btn" disabled={codexBusy || busy || completing || !p?.dir || !bridge.startAgent || completeConfirm.items.some(item => { const fresh = p?.items.find(i => i.id === item.id); return !fresh || (fresh.executor || 'ai') !== 'ai' || executing(fresh); })}
              onClick={() => void startAgentSession(completeConfirm.items, id)} title={'合并本次需求并指派给 ' + agentName(id)}>{agentName(id)}</button>)}
            {(localAgents || []).filter(id => !TERMINAL_AGENTS.includes(id)).map(id => <button key={id} className="btn" disabled={busy || completing} onClick={() => void assignItems(completeConfirm.items.map(item => item.id), 'agent:' + id)}>{agentName(id)}</button>)}
            {completeConfirm.items.some(item => (p?.items.find(i => i.id === item.id)?.executor || 'ai') !== 'ai') && <button className="btn" disabled={busy || completing} onClick={() => void assignItems(completeConfirm.items.map(item => item.id), 'ai')}>全部取消指派</button>}
          </div>}
          {assignEnabled && localAgents && localAgents.length === 0 && <p className="settings-hint">还没有已配置的 Agent，可先在「设置 → Local Agent」配置。</p>}
          {assignEnabled && !!localAgents?.length && <p className="settings-hint">Codex / Pi / Claude Code / DeepSeek Harness / Antigravity (agy) 使用交互终端；ZCode 使用只读任务日志（headless 一次执行），不支持继续沟通，缺少登录、模型配置或需要人工操作时请先在官方客户端处理。DeepSeek Harness 的交互终端先执行指派任务，之后可在同一终端继续输入，需在 headless profile 安装 reqflow-agent-dsh 插件并配置模型。指派在项目目录执行本次需求（列表入口合并为一份 Prompt）；「指派给」由对应 Agent 之后领取时生效。取消指派恢复默认 AI 执行。</p>}
          {!assignEnabled && <p className="settings-hint">实验室未开启「指派」，这里只确认是否完成。需要 Agent 执行时，先在「插件 / MOD / AGENT → 实验室」打开「指派」，再回到这里选择 Codex / pi / Claude Code / DeepSeek Harness / Antigravity (agy)。</p>}
          <div className="settings-actions"><button className="btn" disabled={busy || completing} onClick={() => setCompleteConfirm(null)}>取消</button><button className="btn primary" disabled={busy || completing} onClick={() => void confirmComplete()}>确认已完成，提交验证</button>{assignEnabled && <button className="btn plain" disabled={busy || completing} onClick={() => { setCompleteConfirm(null); setSettingsTab('agents'); setMode('SETTINGS'); setNewMenu(false); }}>配置 Agent</button>}</div>
        </div></div>}
      {assignModal && p && assignModal.project === p.id && (() => {
        const pickedItems = assignModal.items
          .map(item => p.items.find(i => i.id === item.id) || item)
          .filter(item => assignModal.selectedIds.includes(item.id));
        const terminalAgentsReady = TERMINAL_AGENTS.filter(id => localAgents?.includes(id));
        const nonTerminalAgentsReady = (localAgents || []).filter(id => !TERMINAL_AGENTS.includes(id));
        const hasAssigned = pickedItems.some(item => (item.executor || 'ai') !== 'ai');
        const canLaunchTerminal = !codexBusy && !busy && !!p.dir && !!bridge.startAgent && pickedItems.length > 0 && pickedItems.every(item => (item.executor || 'ai') === 'ai' && !executing(item));
        return (
          <div className="overlay" role="dialog" aria-modal="true" aria-label="指派 Agent 执行"
            onClick={e => { if (!busy && !codexBusy && e.target === e.currentTarget) setAssignModal(null); }}>
            <div className="dialog assign-picker-dialog">
              <div className="dialog-head">
                <div>
                  <h3>指派 Agent 执行</h3>
                  <p>勾选排期表中的需求，选择 Agent 在项目目录启动终端或指派领取。</p>
                </div>
                <button type="button" className="icon-btn" disabled={busy || codexBusy} aria-label="关闭指派浮层" onClick={() => setAssignModal(null)}><X /></button>
              </div>

              <div className="assign-list">
                {assignModal.items.map(raw => {
                  const fresh = p.items.find(i => i.id === raw.id) || raw;
                  const checked = assignModal.selectedIds.includes(fresh.id);
                  const executor = fresh.executor || 'ai';
                  return (
                    <label className="assign-row assign-pick-row" key={fresh.id}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || codexBusy}
                        onChange={e => setAssignModal(prev => prev ? {
                          ...prev,
                          selectedIds: e.target.checked
                            ? [...new Set([...prev.selectedIds, fresh.id])]
                            : prev.selectedIds.filter(id => id !== fresh.id),
                        } : null)}
                      />
                      <div className="assign-row-info">
                        <code>{fresh.number}</code>
                        {fresh.title && <span className="assign-title" title={fresh.title}>{fresh.title}</span>}
                        {!fresh.title && <span className="assign-title" title={fresh.body}>{fresh.body}</span>}
                        <span className={'assign-state' + (executor === 'ai' ? '' : ' assigned')}>{executorLabel(executor)}</span>
                      </div>
                    </label>
                  );
                })}
              </div>

              {localAgents === null ? (
                <p className="settings-hint">正在读取已配置的 Local Agent…</p>
              ) : localAgents.length === 0 ? (
                <p className="settings-hint">还没有已配置的 Local Agent，请先前往「设置 → Local Agent」启用后再指派。</p>
              ) : (
                <div className="assign-agent-section">
                  <div className="assign-agent-grid" role="group" aria-label="选择要指派的 Agent">
                    {terminalAgentsReady.map(id => (
                      <button
                        key={id}
                        type="button"
                        className="btn assign-agent-btn"
                        disabled={!canLaunchTerminal}
                        title={`合并已选 ${pickedItems.length} 条需求并在项目目录启动 ${agentName(id)}`}
                        onClick={() => void startAgentSession(pickedItems, id)}
                      >
                        <Terminal size={14} />
                        <span>{agentName(id)}</span>
                      </button>
                    ))}
                    {nonTerminalAgentsReady.map(id => (
                      <button
                        key={id}
                        type="button"
                        className="btn assign-agent-btn"
                        disabled={busy || !pickedItems.length}
                        title={`指派给 ${agentName(id)} 领取执行`}
                        onClick={async () => {
                          await assignItems(pickedItems.map(i => i.id), 'agent:' + id);
                        }}
                      >
                        <Terminal size={14} />
                        <span>{agentName(id)}</span>
                      </button>
                    ))}
                    {hasAssigned && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || !pickedItems.length}
                        onClick={() => void assignItems(pickedItems.map(i => i.id), 'ai')}
                      >
                        取消指派
                      </button>
                    )}
                  </div>
                  <p className="settings-hint">
                    Codex / Pi / Claude Code / DeepSeek Harness / Antigravity (agy) 启动交互终端执行；ZCode 启动只读任务日志。{!p.dir && '（当前项目未关联本地目录，需先关联目录后才可启动终端。）'}
                  </p>
                </div>
              )}

              <div className="dialog-actions">
                <button type="button" className="btn plain" disabled={busy || codexBusy} onClick={() => { setAssignModal(null); setSettingsTab('agents'); setMode('SETTINGS'); }}>
                  <Settings size={14} />配置 Agent
                </button>
                <button type="button" className="btn" disabled={busy || codexBusy} onClick={() => setAssignModal(null)}>关闭</button>
              </div>
            </div>
          </div>
        );
      })()}
      {publishConfirm && (pendingVerifyItems.length > 0 || versionFileChanged) && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label={pendingVerifyItems.length ? '还有未验证的功能' : '确认发布'}
          onClick={(e) => { if (!publishing && e.target === e.currentTarget) setPublishConfirm(false); }}>
          <div className="dialog">
            <div className="dialog-head">
              <div>
                <h3>{pendingVerifyPublished ? '确认重新发布' : pendingVerifyItems.length ? '还有未验证的功能' : '确认发布'}</h3>
                <p>{pendingVerifyPublished ? `当前项目有 ${pendingVerifyItems.length} 条待验证需求均已发布成功，确认是否重新发布。` : pendingVerifyItems.length ? `当前项目有 ${pendingVerifyItems.length} 条需求处于待验证，发布前建议先完成验证。` : `检测到版本文件 ${publishVersionSource} 有变化。确认后将执行项目发布脚本。`}</p>
              </div>
              <button className="icon-btn" aria-label="关闭确认框" onClick={() => setPublishConfirm(false)}><X size={18} /></button>
            </div>
            {pendingVerifyItems.length > 0 && <p className="detail-body">{pendingVerifyItems.map((i) => (i.title ? `${i.number} · ${i.title}` : i.number)).join('、')}</p>}
            <div className="settings-actions">
              <button className="btn" onClick={() => setPublishConfirm(false)}>取消</button>
              <button className={pendingVerifyItems.length ? 'btn' : 'btn primary'} disabled={publishing} onClick={() => void runPublish()}>{pendingVerifyPublished ? '重新发布' : pendingVerifyItems.length ? '仍要发布' : '发布'}</button>
              {pendingVerifyItems.length > 0 && <button className="btn primary" onClick={() => { setPublishConfirm(false); if (mode !== 'CHAT') changeTab('pending_verification'); }}>去验证</button>}
            </div>
          </div>
        </div>
      )}
      {/* REQ-146：从资源管理器打开项目目录前的确认浮层 */}
      {dirConfirm && !!p?.dir && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label="打开项目目录"
          onClick={(e) => { if (e.target === e.currentTarget) setDirConfirm(false); }}>
          <div className="dialog">
            <div className="dialog-head">
              <div>
                <h3>打开项目目录</h3>
                <p>选择资源管理器、VS Code 编辑器或终端 CLI。</p>
              </div>
              <button className="icon-btn" aria-label="关闭确认框" onClick={() => setDirConfirm(false)}><X size={18} /></button>
            </div>
            <p className="detail-body">{p.dir}</p>
            <div className="settings-actions">
              <button className="btn" onClick={() => setDirConfirm(false)}>取消</button>
              <button className="btn" disabled={terminalOpening || !bridge.openProjectTerminal} title="单击选择 CLI，双击直接打开默认 CLI" onClick={pickTerminalCli} onDoubleClick={openDefaultTerminalCli}>打开终端 CLI</button>
              <button className="btn" disabled={editorOpening || !bridge.openProjectEditor} title="使用 VS Code 打开项目文件夹" onClick={() => void openProjectEditor()}>{editorOpening ? '打开中…' : '从编辑器打开'}</button>
              <button className="btn primary" onClick={() => void openProjectDir()}>打开目录</button>
            </div>
          </div>
        </div>
      )}
      {publishResult && !(terminalEnabled && terminalSession?.terminalRunId) && (
        <div className="overlay" role="dialog" onClick={(e) => { if (e.target === e.currentTarget) setPublishResult(null); }}>
          <div className="dialog publish-dialog">
            <div className="dialog-head">
              <div>
                <h3>{publishResult.ok ? '发布完成' : '发布失败'}</h3>
                <p>{publishResult.ok ? '发布脚本已执行完毕，产物位置见输出末尾。' : (publishResult.error || '发布脚本执行失败') + '，修正后可重试。'}</p>
              </div>
              <button className="icon-btn" aria-label="关闭" onClick={() => setPublishResult(null)}><X size={18} /></button>
            </div>
            <pre className="publish-output">{publishResult.output || publishResult.error || '（脚本无输出）'}</pre>
          </div>
        </div>
      )}
      {bodyExpanded && modal === 'item' && (
        <div className="overlay body-expand-overlay" role="dialog" aria-label="放大编辑需求说明" onClick={(e) => { if (e.target === e.currentTarget) setBodyExpanded(false); }}>
          <div className="dialog body-expand-dialog">
            <div className="dialog-head">
              <div>
                <h3>需求说明</h3>
                <p>放大编辑需求正文，改动即时同步回表单并自动保存。</p>
              </div>
              <button className="icon-btn" aria-label="收起放大编辑" onClick={() => setBodyExpanded(false)}><X size={18} /></button>
            </div>
            <FileMentionTextarea root={p?.dir || ''} label="需求说明" wrapClassName="body-expand-mention" className="body-expand-input" autoFocus value={form.body} onChange={(body) => change({ ...form, body })}
              placeholder={form.type === 'bug' ? '复现步骤、实际表现与预期行为' : '描述要实现的行为、约束或目标指标'} />
          </div>
        </div>
      )}
      {/* 弹窗上方仅保留透明窗口拖动层。 */}
      {modal === 'item' && bridge.windowControl && (
        <div className="modal-window-bar" aria-hidden="true" />
      )}
      {deleteRulesConfirm && modal === 'guide' && p && <div className="overlay" style={{ zIndex: 70 }}><div className="dialog" role="dialog" aria-modal="true" aria-labelledby="delete-rules-title"><div className="dialog-head"><h3 id="delete-rules-title">删除项目守则？</h3></div><p>删除后，守则将不再加入后续排期 Prompt。关联的上下文文档保留，可在此重新生成守则。</p><div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => setDeleteRulesConfirm(false)}>取消</button><button className="btn danger" disabled={busy} onClick={async () => { if (await act({ op: 'guidance', text: p.guidance, contextRulesDisabled: true }, true)) setDeleteRulesConfirm(false); }}>确认删除</button></div></div></div>}
      {modal && (
        <div className="overlay" role="dialog" onClick={(e) => { if (e.target === e.currentTarget) void closeModal(); }}>
          <div key={modal === 'review' ? editing?.id : modal} className={'dialog' + (modal === 'item' ? ' requirement-dialog' : modal === 'guide' ? ' settings-dialog project-guide-dialog' : modal === 'review' ? ' review-dialog' : '')}>
            <div className="dialog-head">
              <div>
                <h3>{({ item: editing ? '编辑需求' : '记录新需求', project: '创建项目', guide: '项目与交付设置', review: `审阅 ${reviewTotal - reviewIds.length + 1}/${reviewTotal} · ${editing?.number}${editing?.title ? ' · ' + editing.title : ''}`, detail: editing ? (editing.title ? editing.number + ' · ' + editing.title : editing.number) : '', verify: editing ? '未通过退回 · ' + (editing.title ? editing.number + ' · ' + editing.title : editing.number) : '记录未通过的问题', regress: editing ? '重新打开 · ' + (editing.title ? editing.number + ' · ' + editing.title : editing.number) : '重新打开归档需求', deleteProject: '删除项目', deleteFolder: '删除文件夹', moveItem: '迁移需求', deleteItem: '删除需求' } as any)[modal]}</h3>
                <p>{modal === 'item' ? editing ? '标题与验收条件选填；已有需求编辑后自动保存。' : '关闭窗口会保留当前项目草稿；点击保存需求后加入需求池。'
                  : modal === 'review' ? '核对实现说明与变更文件；通过将直接归档，未通过可填写问题退回。'
                  : modal === 'verify' ? '未通过的内容会显示在需求卡片中，并带入下一轮 Prompt。'
                  : modal === 'deleteProject' ? '删除会一并移除该项目全部需求、批次与历史，且不可恢复。'
                  : modal === 'deleteFolder' ? '文件夹会被移除，其中的项目自动迁移到 default，需求不受影响。'
                  : modal === 'moveItem' ? '保留需求内容、设置与历史，在目标项目中分配新编号。'
                  : modal === 'deleteItem' ? '删除后无法恢复该需求；已有批次中的历史快照仍会保留。'
                  : '修改与操作记录会保留在工作区。'}</p>
              </div>
              <button className="icon-btn" disabled={busy || guideSaving} aria-label="关闭" onClick={() => void closeModal()}><X size={18} /></button>
            </div>

            {(modal === 'moveItem' || modal === 'deleteItem') && editing && (
              <form onSubmit={async (e) => {
                e.preventDefault();
                const moving = modal === 'moveItem';
                const r = await act({ op: moving ? 'moveItem' : 'deleteItem', id: editing.id, targetProject }, true);
                if (r) {
                  setSelected((ids) => ids.filter((id) => id !== editing.id));
                  setModal(''); setEditing(null);
                  notify(moving ? '需求已迁移到目标项目' : '需求已删除');
                }
              }}>
                <p>{editing.number}{editing.title ? ' · ' + editing.title : ''}</p>
                {modal === 'moveItem' && (
                  data.projects.length > 1 ? <div className="field">目标项目
                    <details className="move-project-picker" onBlur={e => {
                      if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
                    }} onKeyDown={e => {
                      if (e.key !== 'Escape' || !e.currentTarget.open) return;
                      e.stopPropagation();
                      e.currentTarget.open = false;
                      e.currentTarget.querySelector('summary')?.focus();
                    }}>
                      <summary>{data.projects.find(pr => pr.id === targetProject)?.name || '选择项目'}<ChevronDown size={16} /></summary>
                      <div role="group" aria-label="目标项目">
                        {data.projects.filter(pr => pr.id !== p?.id).map(pr =>
                          <button key={pr.id} type="button" aria-pressed={pr.id === targetProject} title={pr.dir} onClick={e => {
                            setTargetProject(pr.id);
                            const picker = e.currentTarget.closest('details')!;
                            picker.open = false;
                            picker.querySelector('summary')?.focus();
                          }}>{pr.name}{pr.id === targetProject && <Check size={16} />}</button>)}
                      </div>
                    </details>
                  </div> : <p>还没有其他项目，请先在侧边栏新建项目。</p>
                )}
                <div className="card-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => setModal('')}>取消</button>
                  <button className={'btn ' + (modal === 'deleteItem' ? 'danger' : 'primary')} disabled={busy || (modal === 'moveItem' && !targetProject)}>
                    {modal === 'moveItem' ? '确认迁移' : '确认删除'}
                  </button>
                </div>
              </form>
            )}

            {modal === 'project' && (
              <ProjectCreate disabled={busy} folders={data.folders || [{ id: 'default', name: 'default' }]} submit={async (input) => {
                const r = await act({ op: 'project', ...input });
                if (!r) return false;
                setPid(r.createdProjectId || r.projects[r.projects.length - 1].id); setSelected([]); setBatchId(''); setModal('');
                return true;
              }} />
            )}

            {modal === 'item' && (
              <form onSubmit={async (e) => {
                e.preventDefault();
                clearTimeout(autoRef.current);
                const r = await act({ op: 'item', ...itemAction(form), id: editing?.id, clearDraft: !editing });
                if (r) {
                  setModal(''); setTab('feature');
                  const pr = r.projects.find((x) => x.id === p?.id)!;
                  const item = editing ? pr.items.find((i) => i.id === editing.id) : pr.items[pr.items.length - 1];
                  if (item) setSelected((ids) => [...new Set([...ids, item.id])]);
                  notify('需求已待执行，可直接排期');
                }
              }}>
                {editing && unresolvedFailures(editing).map(f => <label className="field" key={f.time}>退回理由<textarea value={form.failureNotes?.[f.time] ?? f.note} onChange={e => change({ ...form, failureNotes: { ...form.failureNotes, [f.time]: e.target.value } })} /></label>)}
                <div className="choice-row">
                  <div className="field inline"><span>类型</span>
                    <div className="segmented" role="group" aria-label="需求类型">
                      {[['feature', '新需求'], ['improvement', '优化'], ['bug', '修复']].map(([v, l]) => (
                        <button type="button" key={v} aria-pressed={form.type === v} className={form.type === v ? 'on' : ''} onClick={() => change({ ...form, type: v })}>{l}</button>
                      ))}
                    </div>
                  </div>
                  <div className="field inline"><span>优先级</span>
                    <div className="segmented" role="group" aria-label="优先级">
                      {[['P0', 'P0 紧急'], ['P1', 'P1 重要'], ['P2', 'P2 常规']].map(([v, l]) => (
                        <button type="button" key={v} aria-pressed={form.priority === v} className={form.priority === v ? 'on' : ''} onClick={() => change({ ...form, priority: v })}>{l}</button>
                      ))}
                    </div>
                  </div>
                  <label className="field requirement-date"><span>日期</span><input type="date" aria-label="需求计划日期" value={form.scheduledDate || ''} onChange={e => change({ ...form, scheduledDate: e.target.value })} /></label>
                </div>
                <div className="field"><span>执行方式</span><div className="segmented" role="group" aria-label="需求执行方式">{[['ai', 'AI 执行'], ['human', '人工执行'], ['other', '其他执行器']].map(([id, label]) => <button type="button" key={id} aria-pressed={id === 'other' ? !['ai', 'human'].includes(form.executor || 'ai') : (form.executor || 'ai') === id} className={(id === 'other' ? !['ai', 'human'].includes(form.executor || 'ai') : (form.executor || 'ai') === id) ? 'on' : ''} onClick={() => change({ ...form, executor: id === 'other' ? 'agent:custom' : id })}>{label}</button>)}</div></div>
                {!['ai', 'human'].includes(form.executor || 'ai') && <label className="field">执行器标识<input value={form.executor} onChange={e => change({ ...form, executor: e.target.value })} placeholder="plugin:名称 或 agent:名称" /></label>}
                <label className="field">需求说明 · Ctrl+V 可粘贴截图
                  <FileMentionTextarea inputRef={bodyInput} root={p?.dir || ''} label="需求说明" rows={4} value={form.body} onChange={(body) => change({ ...form, body })}
                    onPaste={(e) => {
                      const images = pastedImages(e);
                      if (!images.length) return;
                      setAdvanced(true); void uploadImages(images);
                    }}
                    placeholder={form.type === 'bug' ? '复现步骤、实际表现与预期行为' : '描述要实现的行为、约束或目标指标'} />
                </label>
                <div className="advanced-row">
                  <button type="button" className="btn secondary advanced-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}><ChevronDown size={16} />{advanced ? '收起更多设置' : '展开更多设置 · 图片、标题与验收'}</button>
                  {bodyOverflows && <button type="button" className="btn secondary body-expand-toggle" aria-label="放大编辑需求说明" title="需求说明较长，打开更大的输入框编辑" onClick={() => setBodyExpanded(true)}><Maximize2 size={16} />放大编辑</button>}
                </div>
                {advanced && <div className="requirement-advanced">
                <div className="image-settings"><input className="visually-hidden" ref={imageInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple disabled={uploading} onChange={(e) => { uploadImages(e.target.files); e.target.value = ''; }} /><button type="button" className="btn sm" disabled={uploading} onClick={() => imageInput.current?.click()}><ImageIcon />{uploading ? '读取中…' : '选择参考图片'}</button>
                <p>最多 12 张，每张 10MB；正文可引用“图片1”等标识。</p>
                <div className="attachment-grid">{(form.attachments || []).map((a: any) => <figure key={a.id}><AttachmentImage attachment={a} alt={a.label + ' ' + a.name} /><figcaption>{a.label} · {a.name}</figcaption><button type="button" className="btn sm" onClick={() => change({ ...form, attachments: form.attachments.filter((x: any) => x.id !== a.id) })}>移除 {a.label}</button></figure>)}</div>
                </div>
                <label className="field">标题（选填）<input value={form.title} onChange={(e) => change({ ...form, title: e.target.value })} /></label>
                <label className="field">验收条件（选填）· 每行一项
                  <textarea rows={2} value={form.criteria} onChange={(e) => change({ ...form, criteria: e.target.value })} />
                </label>
                </div>}
                <div className="editor-footer">
                  <span>{editing ? saved : '关闭时保留草稿'}</span>
                  {!editing && <button type="button" className="btn" disabled={busy || uploading} onClick={() => void clearRequirement()}>清空需求</button>}
                  <button className="btn primary" disabled={busy || uploading}>保存需求</button>
                </div>
              </form>
            )}

            {modal === 'guide' && (
              <>
                {/* REQ-151：内容较多，按功能分 tab；保存按钮固定在底部，一次保存全部标签页的修改 */}
                <div className="settings-tabs" role="tablist" aria-label="项目设置分类">
                  {[['guide', '引导词'], ['template', '基线模板'], ['run', '验证与发布'], ['sync', '远程同步'], ['history', '版本历史']].map(([id, title]) => (
                    <button key={id} role="tab" aria-selected={guideTab === id} disabled={busy} className={guideTab === id ? 'on' : ''} onClick={() => setGuideTab(id)}>{title}</button>
                  ))}
                </div>
                <div className="settings-body">
                  {guideTab === 'guide' && <>
                    <GuidanceField label="项目引导词" value={guide} onChange={setGuide} root={p!.dir || ''} projectId={p!.id} kind="guidance" rows={6} disabled={busy} />
                    <GuidanceField label="默认交付引导" value={delivery} onChange={setDelivery} root={p!.dir || ''} projectId={p!.id} kind="delivery" rows={4} placeholder="填写希望 AI 交付时提供的内容" disabled={busy} />
                    <div className="settings-actions guide-rules-row">
                      <span className="guide-rules-title">项目守则{p!.contextRulesDisabled ? ' · 已删除' : ''}</span>
                      <label className="field inline guide-rules-limit" title="项目守则自动生成时的字数上限">字数上限
                        <input type="number" min={MIN_CONTEXT_RULES_LIMIT} max={MAX_CONTEXT_RULES_LIMIT} step={50} value={rulesLimit} disabled={busy}
                          onChange={e => setRulesLimit(Number(e.target.value))} />
                      </label>
                      {p!.contextRulesDisabled
                        ? <button className="btn" disabled={busy} onClick={() => void act({ op: 'guidance', text: p!.guidance, contextRulesDisabled: false }, true)}>重新生成</button>
                        : <button className="btn" disabled={busy || !p!.contextRules} onClick={() => setDeleteRulesConfirm(true)}><Trash />删除守则</button>}
                    </div>
                    <p className="settings-hint">关联上下文自动生成的项目守则最多保留 {Number.isFinite(rulesLimit) ? rulesLimit : DEFAULT_CONTEXT_RULES_LIMIT} 字，超出部分省略；默认 {DEFAULT_CONTEXT_RULES_LIMIT} 字。守则会加入后续排期 Prompt。</p>
                    <p className="settings-hint">{p!.dir ? '输入 @ 可补全项目内文件或目录（↑↓ 选择、回车确认、Esc 关闭）；「AI 优化」会结合最近提交与变更差异给出对比稿。' : '关联项目目录后，可在引导词中输入 @ 引用项目文件；「AI 优化」会结合最近提交与变更差异给出对比稿。'}</p>
                  </>}
                  {guideTab === 'template' && <>
                    <label className="field">基线需求模板（选填）<textarea rows={8} value={baselineTpl} onChange={(e) => setBaselineTpl(e.target.value)} placeholder={data?.baselineTemplate || DEFAULT_BASELINE_TEMPLATE} /></label>
                    <p className="settings-hint">「记录新需求 → 基线需求」以此模板预填一条需求；留空时优先使用设置里的全局模板，再回退到占位中的默认模板。</p>
                  </>}
                  {guideTab === 'run' && <>
 <div className="field"><span>项目终端 CLI</span><div className="segmented" role="group" aria-label="项目终端 CLI">{TERMINAL_CLIS.map(([id, label]) => <button type="button" key={id} aria-pressed={terminalCli === id} className={terminalCli === id ? 'on' : ''} onClick={() => setTerminalCli(id)}>{label}</button>)}</div></div>
 <label className="field inline"><input type="checkbox" checked={terminalFullAccess} onChange={e => setTerminalFullAccess(e.target.checked)} />完整控制权限启动</label>
 <label className="field">版本号定位文件<input value={versionFile} onChange={e => setVersionFile(e.target.value)} placeholder="默认 VERSION，也可填 package.json、release-versions.json 或 release-versions.json#components.frontend" /></label>
 <p className="settings-hint">默认读取项目根 VERSION（留空也读取 VERSION），可按需修改为 package.json 等路径；支持单行版本文本或 JSON 的 version。多组件清单的 components 可填版本字符串或含 version 的对象，待验证同时显示交付与组件版本。仅验证某组件可用 文件路径#components.frontend（也可指定 .version）；读取失败不使用 ReqFlow 版本。版本在完成需求时记录，修改配置不追溯更新旧需求。</p>
                    <div className="field"><span>验证源</span>
                      <div className="segmented" role="group" aria-label="验证源类型">
                        {[['none', '不使用'], ['exe', '本地程序'], ['url', '网页地址']].map(([v, l]) => (
                          <button type="button" key={v} aria-pressed={verifyKind === v} className={verifyKind === v ? 'on' : ''}
                            onClick={() => { setVerifyKind(v as 'none' | 'exe' | 'url'); if (v === 'none') setVerifyValue(''); }}>{l}</button>
                        ))}
                      </div>
                    </div>
                    {verifyKind !== 'none' && (
                      <label className="field">{verifyKind === 'exe' ? '验证程序路径' : '验证网页地址'}
                        <div className="input-action">
                          <input value={verifyValue} onChange={(e) => setVerifyValue(e.target.value)}
                            placeholder={verifyKind === 'exe' ? '选择或填写可执行程序的绝对路径' : 'https://example.com/preview'} />
                          {verifyKind === 'exe' && (
                            <button type="button" className="icon-btn" aria-label="选择验证程序" title="浏览本地验证程序"
                              disabled={!bridge.pickVerifyProgram}
                              onClick={async () => { const r = await bridge.pickVerifyProgram?.(); if (r?.path) setVerifyValue(r.path); }}>
                              <FolderOpen />
                            </button>
                          )}
                        </div>
                      </label>
                    )}
                    <p className="settings-hint">配置验证源后，顶部「浏览项目」旁会出现绿色「运行」按钮，一键打开验证程序或网页。</p>
                    <div className="field"><span>发布脚本</span><div className="segmented" role="group" aria-label="发布设置">{[['auto', '自动检测'], ['script', '指定脚本'], ['none', '不使用']].map(([id, label]) => <button type="button" key={id} className={publishMode === id ? 'on' : ''} aria-pressed={publishMode === id} onClick={() => setPublishMode(id)}>{label}</button>)}</div></div>
                    {publishMode === 'script' && <label className="field">发布脚本路径<input value={publishPath} onChange={e => setPublishPath(e.target.value)} placeholder="项目内相对路径，如 scripts/deploy.mjs" /></label>}
                    <p className="settings-hint">支持 mjs、js、cjs、bat、cmd、ps1、sh、py。自动检测 publish 脚本；指定脚本后，顶部「发布」按钮执行该脚本。</p>
                  </>}
                  {guideTab === 'sync' && <>
                    {!bridge.getServerAgents && <p className="settings-hint">远程同步仅桌面版可用。</p>}
                    {bridge.getServerAgents && <>
                      <label className="field">关联 Server Agent
                        <select value={guideSyncServer} onChange={e => setGuideSyncServer(e.target.value)}>
                          <option value="">不关联（仅使用本地数据）</option>
                          {serverAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.host}:{agent.port}{agent.status?.state === 'connected' ? '（已连接）' : ''}</option>)}
                        </select>
                      </label>
                      {!serverAgents.length && <p className="settings-hint">还没有服务端配置；先在「插件 / MOD / AGENT → Server Agent」新增或通过 SSH 自动安装。</p>}
                      {(guideSyncServer || p?.serverAgent) && (() => {
                        const agent = serverAgents.find(a => a.id === (guideSyncServer || p?.serverAgent?.id));
                        const syncState = agent?.status?.state || 'disconnected';
                        const lastSyncAt = agent?.status?.lastSync?.[p!.id];
                        return <>
                          <p className="settings-hint">当前状态：{syncState === 'connected' ? '已连接' : syncState === 'cert_error' ? '证书异常，连接被阻断' : syncState === 'need_trust' ? '待确认证书指纹' : '未连接'}；最近备份 {lastSyncAt ? new Date(lastSyncAt).toLocaleString('zh-CN') : '—'}{agent?.status?.lastSyncError ? '；上次失败：' + agent.status.lastSyncError : ''}</p>
                          {p?.serverAgent && <div className="settings-actions">
                            <button type="button" className="btn" disabled={busy} onClick={async () => {
                              if (await act({ op: 'projectSync', server: null }, true)) {
                                setGuideSyncServer('');
                                notify('已中断远程同步，继续使用本地备份');
                              }
                            }}>中断远程同步</button>
                          </div>}
                        </>;
                      })()}
                      <p className="settings-hint">关联后，所有 flow 操作由远程服务器执行，本地只保存已确认结果的备份。远程不可用时请先中断远程同步，再使用本地备份；发布等本机操作仍在本地执行。</p>
                    </>}
                  </>}
                  {guideTab === 'history' && <>
                    <p className="settings-hint">项目引导词每次保存都会记录版本；载入历史版本会替换「引导词」标签页中的两个输入框，确认后仍需保存设置。</p>
                    {p!.guideHistory.length === 0 && <p className="settings-hint">还没有历史版本。</p>}
                    {p!.guideHistory.map((g: any) => (
                      <details key={g.version} className="guide-version">
                        <summary>v{g.version} · {new Date(g.time).toLocaleString('zh-CN')}</summary>
                        <pre>{g.text + (g.deliveryGuidance ? '\n\n交付引导：\n' + g.deliveryGuidance : '')}</pre>
                        <button className="btn" onClick={() => {
                          setGuide(g.text);
                          if (g.deliveryGuidance !== undefined) setDelivery(g.deliveryGuidance);
                          setGuideTab('guide');
                        }}>载入此版本</button>
                      </details>
                    ))}
                  </>}
                </div>
                <div className="settings-footer">
                  <span className="guide-footer-note">保存会应用全部标签页的修改</span>
                  <button className="btn primary" disabled={busy || guideSaving || !guide.trim() || !delivery.trim() || !Number.isInteger(rulesLimit) || rulesLimit < MIN_CONTEXT_RULES_LIMIT || rulesLimit > MAX_CONTEXT_RULES_LIMIT || (verifyKind !== 'none' && !verifyValue.trim()) || (publishMode === 'script' && !publishPath.trim())}
                    onClick={async () => {
                      if (guideSavingRef.current || busyRef.current) return;
                      guideSavingRef.current = true; setGuideSaving(true); setGuideSaveMessage('');
                      // Snapshot only changed settings: a normal save used to hash, transfer,
                      // write and rerender the entire workspace up to six times.
                      const current = p!;
                      const script = publishMode === 'auto' ? undefined : publishMode === 'none' ? '' : publishPath.trim().replaceAll('\\', '/');
                      const source = verifyKind === 'none' ? undefined : { kind: verifyKind, value: verifyValue.trim() };
                      const operations: any[] = [];
                      const nextVersionFile = versionFile.trim() || 'VERSION';
                      const currentVersionFile = current.versionFile || 'VERSION';
                      if (terminalCli !== (current.terminalCli || 'codex') || terminalFullAccess !== (current.terminalFullAccess !== false) || nextVersionFile !== currentVersionFile) operations.push({ op: 'projectRuntime', cli: terminalCli, fullAccess: terminalFullAccess, versionFile: nextVersionFile });
                      if (script !== current.publishScript) operations.push({ op: 'publishScript', script: script ?? null });
                      if (source?.kind !== current.verifySource?.kind || source?.value !== current.verifySource?.value) operations.push({ op: 'verifySource', source: source ?? null });
                      if (baselineTpl.trim() !== (current.baselineTemplate || '')) operations.push({ op: 'baselineTemplate', text: baselineTpl });
                      if ((current.serverAgent?.id || '') !== guideSyncServer) operations.push({ op: 'projectSync', server: guideSyncServer || null });
                      const changed = guide.trim() !== current.guidance || delivery.trim() !== current.deliveryGuidance;
                      if (changed || rulesLimit !== (current.contextRulesLimit ?? DEFAULT_CONTEXT_RULES_LIMIT)) operations.push({ op: 'guidance', text: guide, deliveryGuidance: delivery, contextRulesLimit: rulesLimit });
                      try {
                        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
                        for (const operation of operations) {
                          if (!await act({ project: current.id, ...operation }, true, true)) return;
                        }
                        setDeleteRulesConfirm(false);
                        setGuideSaveMessage('');
                        setModal('');
                        notify(changed ? '引导词已更新，仅影响下次执行，本轮继续使用原引导词' : '设置已保存');
                      } finally { guideSavingRef.current = false; setGuideSaving(false); }
                    }}>
                    {guideSaving ? '保存中…' : '保存设置'}
                  </button>
                </div>
                {guideSaveMessage && <p className="settings-message" role="status">{guideSaveMessage}</p>}
              </>
            )}

            {modal === 'review' && editing && (() => {
              const reviewFailures = unresolvedFailures(editing).slice().reverse();
              const canDiff = !!p?.dir && !isSSH(p.dir);
              return (
                <div key={editing.id} className="review-content">
                  <div className="review-meta-bar">
                    <span className={'badge ' + editing.type}>{labels[editing.type]}</span>
                    <span className="priority">{editing.priority}</span>
                    <span className={'status ' + editing.status}>{labels[editing.status]}</span>
                    <span className="revision">v{editing.version}</span>
                    {editing.link && <a className="review-link" href={editing.link} target="_blank" rel="noreferrer">{editing.link}</a>}
                  </div>

                  <VerificationVersions item={editing} />

                  {reviewFailures.length > 0 && (
                    <section className="review-returned-issues" role="region" aria-label="回退待核对问题">
                      <div className="review-returned-head">
                        <strong><ShieldAlert size={15} />回退后需重点核对（{reviewFailures.length} 项）</strong>
                        <span className="review-returned-tip">请逐项确认本次实现已解决</span>
                      </div>
                      <div className="review-returned-list">
                        {reviewFailures.map((f, idx) => (
                          <div key={idx} className={'review-returned-item' + (f.current ? ' is-current' : '')}>
                            <div className="review-returned-item-head">
                              <span className={'review-returned-tag' + (f.current ? ' current' : '')}>
                                {f.current ? '回退新问题' : '此前未修复'}
                              </span>
                              {f.time && <time dateTime={f.time}>{new Date(f.time).toLocaleString('zh-CN')}</time>}
                            </div>
                            <p>{f.note}</p>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  <section className="review-section">
                    <h4 className="review-section-title">需求说明</h4>
                    <p className="detail-body">{editing.body || '暂无详细说明'}</p>
                    {!!editing.attachments?.length && (
                      <div className="attachment-grid">
                        {editing.attachments.map((a) => (
                          <figure key={a.id}><AttachmentImage attachment={a} alt={a.label} /><figcaption>{a.label} · {a.name}</figcaption></figure>
                        ))}
                      </div>
                    )}
                  </section>

                  {!!editing.criteria?.length && (
                    <section className="review-section">
                      <h4 className="review-section-title">验收条件</h4>
                      <div className="criteria review-criteria" tabIndex={0} role="region" aria-label="验收条件">
                        {editing.criteria.map((c, idx) => <p key={idx}><Check size={13} /><span>{c}</span></p>)}
                      </div>
                    </section>
                  )}

                  {editing.completionNote && editing.completionNoteVersion === editing.version && (
                    <section className="review-section review-completion">
                      <h4 className="review-section-title">开发完成说明</h4>
                      <p className="review-completion-body" tabIndex={0}>{editing.completionNote}</p>
                    </section>
                  )}

                  <details className="review-history">
                    <summary>操作与验证历史（{editing.history.length} 条）</summary>
                    <div className="history-list">
                      {editing.history.map((h: any, n: number) => (
                        <div className="history-entry" key={n}>
                          <strong>{h.event}</strong>
                          <small>{new Date(h.time).toLocaleString('zh-CN')}</small>
                          <p>{[h.note, h.link, h.reason].filter(Boolean).join(' · ')}</p>
                          {h.snapshot && (
                            <details><summary>历史内容</summary>
                              <pre>{h.snapshot.title + '\n' + h.snapshot.body + '\n' + (h.snapshot.criteria || []).join('\n')}</pre>
                            </details>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>

                  <div className="editor-footer review-footer">
                    <div className="review-footer-left">
                      <button type="button" className="btn" disabled={busy} title="保留待验证状态" onClick={() => showReview(reviewIds.slice(1), p)}>下一个</button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!canDiff}
                        title={canDiff ? '对比当前工作区与 Git 变更文件' : '请先关联本地项目目录'}
                        onClick={() => setDiffOpen(true)}
                      >
                        <GitBranch size={14} />文件对比
                      </button>
                    </div>
                    <div className="review-footer-right">
                      <button type="button" className="btn" disabled={busy} onClick={() => openReturnDialog(editing, 'verify')}>回退</button>
                      <button type="button" className="btn primary" disabled={busy} onClick={() => void recordPass(editing)}>通过</button>
                    </div>
                  </div>
                </div>
              );
            })()}

            {modal === 'detail' && editing && (
              <div key={editing.id}>
                <p className="detail-body">{editing.body}</p><div className="attachment-grid">{editing.attachments?.map((a) => <figure key={a.id}><AttachmentImage attachment={a} alt={a.label} /><figcaption>{a.label} · {a.name}</figcaption></figure>)}</div>
                <p className="detail-meta">{labels[editing.type]} · {editing.priority} · 状态：{labels[editing.status]} · 版本 v{editing.version}</p>
                {editing.archived && <p className="detail-meta">归档时间：{archivedDate(editing)}</p>}
                {editing.link && <p className="detail-meta">实现关联：<a href={editing.link} target="_blank" rel="noreferrer">{editing.link}</a></p>}
                <h4 className="modal-section">操作与验证历史</h4>
                <div className="history-list">
                  {editing.history.map((h: any, n: number) => (
                    <div className="history-entry" key={n}>
                      <strong>{h.event}</strong>
                      <small>{new Date(h.time).toLocaleString('zh-CN')}</small>
                      <p>{[h.note, h.link, h.reason].filter(Boolean).join(' · ')}</p>
                      {h.snapshot && (
                        <details><summary>历史内容</summary>
                          <pre>{h.snapshot.title + '\n' + h.snapshot.body + '\n' + (h.snapshot.criteria || []).join('\n')}</pre>
                        </details>
                      )}
                    </div>
                  ))}
                </div>
                {!editing.archived && editing.status !== 'in_progress' && (
                  <button className="btn secondary" disabled={busy}
                    onClick={async () => { if (await act({ op: 'archive', id: editing.id })) setModal(''); }}>
                    归档需求（保留历史快照）
                  </button>
                )}
              </div>
            )}

            {modal === 'verify' && editing && (
              <>
                {unresolvedFailures(editing).length > 0 && (
                  <div className="prior-failures">
                    <div className="prior-failures-head">
                      <strong>之前的未解决问题</strong>
                      <span>请确认修复状态：确认已修复的问题不再带入下一轮 Prompt，仍未修复的会标注「此前问题未修复」</span>
                    </div>
                    {unresolvedFailures(editing).map((f, n) => (
                      <div className="prior-failure" key={n}>
                        <p>{f.note}<small>{new Date(f.time).toLocaleString('zh-CN')}</small></p>
                        <div className="prior-failure-choice">
                          <label><input type="radio" name={'fixed-' + n} checked={!fixedIdx.includes(n)}
                            onChange={() => setFixedIdx(fixedIdx.filter((x) => x !== n))} />仍未修复</label>
                          <label><input type="radio" name={'fixed-' + n} checked={fixedIdx.includes(n)}
                            onChange={() => setFixedIdx([...fixedIdx, n])} />已修复</label>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {(modal === 'verify' || modal === 'regress') && editing && (
              <>
                <label className="field">
                  {modal === 'regress' ? '回归问题' : unresolvedFailures(editing).length ? '新增问题' : '未通过的内容'}（选填）
                  <textarea rows={3} value={note} onChange={e => setNote(e.target.value)} onPaste={pasteReturnImages}
                    placeholder="描述问题，也可按 Ctrl+V 粘贴截图" />
                </label>
                {readingReturnImages && <p className="settings-hint" role="status">正在读取截图…</p>}
                {returnImages.length > 0 && <div className="requirement-advanced">
                  <div className="attachment-grid">{returnImages.map(image => <figure key={image.id}>
                    <AttachmentImage attachment={image} alt={image.label + ' · ' + image.name} />
                    <figcaption title={image.name}>{image.label} · {image.name}</figcaption>
                    <button type="button" className="btn sm" disabled={busy || readingReturnImages}
                      onClick={() => setReturnImages(images => images.filter(entry => entry.id !== image.id))}>移除 {image.label}</button>
                  </figure>)}</div>
                </div>}
                <div className="editor-footer">
                  <button type="button" className="btn" disabled={busy} onClick={() => void closeModal()}>取消</button>
                  <button className="btn" disabled={busy || readingReturnImages} onClick={() => void returnFromVerification('pool')}>退回需求池</button>
                  <button className="btn primary" disabled={busy || readingReturnImages} onClick={() => void returnFromVerification('schedule')}>退回排期表</button>
                </div>
              </>
            )}

            {modal === 'deleteFolder' && deletingFolder && (
              <>
                <p className="detail-body">
                  即将删除文件夹「<strong>{deletingFolder.name}</strong>」，其中 {data.projects.filter((pr) => (pr.folderId || 'default') === deletingFolder.id).length} 个项目将迁移到 default 文件夹。
                </p>
                <p className="detail-body">项目与需求不受影响，可随时拖拽回其他文件夹。</p>
                <div className="editor-footer">
                  <button className="btn" disabled={busy} onClick={() => { setDeletingFolder(null); setModal(''); }}>取消</button>
                  <button className="btn danger" disabled={busy}
                    onClick={async () => {
                      if (await act({ op: 'deleteFolder', folderId: deletingFolder.id })) {
                        setDeletingFolder(null); setModal('');
                        notify('文件夹已删除，项目已迁移到 default');
                      }
                    }}>
                    <Trash size={14} />确认删除
                  </button>
                </div>
              </>
            )}

            {modal === 'deleteProject' && deleting && (
              <>
                <p className="detail-body">
                  即将删除项目「<strong>{deleting.name}</strong>」，包含 {deleting.items.length} 条需求（含已归档与验证历史）
                  和 {deleting.batches.length} 个 Prompt 批次。
                </p>
                <p className="delete-warning">删除后无法恢复。如需保留备份，请先在「设置 → 数据」导出全部数据。</p>
                <p className="muted">这里只删除 ReqFlow 中的项目记录，不会删除项目的源文件或目录。</p>
                <div className="editor-footer">
                  <button className="btn" disabled={busy} onClick={() => { setDeleting(null); setModal(''); }}>取消</button>
                  <button className="btn danger" disabled={busy}
                    onClick={async () => {
                      const r = await act({ op: 'deleteProject', project: deleting.id });
                      if (r) {
                        setDeleting(null); setModal('');
                        // 删除的是当前项目时，切换到剩余的第一个项目
                        if (!r.projects.some((x) => x.id === pid)) switchProject(r.projects[0]?.id || '');
                        notify('项目已删除');
                      }
                    }}>
                    <Trash size={14} />确认删除
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {diffOpen && p?.dir && <FileDiff root={p.dir} close={() => setDiffOpen(false)} />}
      {helpOpen && <HelpOverlay onClose={() => setHelpOpen(false)} />}
      {cliPicker !== null && p && <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !terminalOpening) setCliPicker(null); }} onKeyDown={e => { if (e.key === 'Escape' && !terminalOpening) { e.stopPropagation(); setCliPicker(null); } }}>
        <div className="dialog cli-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="cli-picker-title">
          <div className="dialog-head"><div><h3 id="cli-picker-title">选择终端 CLI</h3><p>在项目目录打开所选 CLI；默认项来自项目设置，双击终端按钮可直接打开默认 CLI。</p></div><button className="icon-btn" aria-label="关闭" disabled={terminalOpening} onClick={() => setCliPicker(null)}><X size={18} /></button></div>
          <p className="detail-body" title={p.dir}>{p.dir}</p>
          <div className="segmented cli-picker-options" role="group" aria-label="终端 CLI">{TERMINAL_CLIS.map(([id, label]) => <button type="button" key={id} autoFocus={cliPicker === id} aria-pressed={cliPicker === id} className={cliPicker === id ? 'on' : ''} onClick={() => setCliPicker(id)} onDoubleClick={() => void openTerminalCli(id)}>{label}{(p.terminalCli || 'codex') === id ? ' · 默认' : ''}</button>)}</div>
          <div className="dialog-actions"><button className="btn" disabled={terminalOpening} onClick={() => setCliPicker(null)}>取消</button><button className="btn primary" disabled={terminalOpening || !bridge.openProjectTerminal} onClick={() => void openTerminalCli(cliPicker)}>{terminalOpening ? '打开中…' : '打开'}</button></div>
        </div>
      </div>}
      {browserOpen && p && (
        <ProjectBrowser
          project={p}
          onClose={() => setBrowserOpen(false)}
          onDirChange={async (dir) => { if (!await act({ op: 'projectDir', dir }, true)) throw Error('目录未保存，请检查提示后重试'); }}
          notify={notify}
          onCommitted={load}
          saveRemote={async (remote, expectedDir) => !!await act({ op: 'projectRemote', remote, expectedDir }, true)}
        />
      )}
    </div>
  );
}

function ExecutionInfo({ item: i, session, project, now }: { item: Item; session?: AgentSession; project?: Project; now: number }) {
  return <> {i.aiExecution && <div className="execution-info">
    <strong>{clientLabels[i.aiExecution.client]} {activeAIExecution(i) ? '正在执行' : i.aiExecution.outcome === 'completed' ? '执行完成' : '任务已释放'}</strong>
    <span>开始 {new Date(i.aiExecution.startedAt).toLocaleString('zh-CN')}</span>
    <span>{activeAIExecution(i) ? '已执行 ' + executionDuration(i.aiExecution.startedAt, now) : '用时 ' + executionDuration(i.aiExecution.startedAt, Date.parse(i.aiExecution.endedAt || i.aiExecution.startedAt))}</span>
  </div>}
  {!activeAIExecution(i) && session && sessionOwnsItem(i, session, project) && <div className="execution-info"><strong>{agentName(session.agent)} 终端执行中{session.needsInput ? ' · 可能等待输入' : ''}</strong><span>开始 {new Date(session.startedAt).toLocaleString('zh-CN')}</span><span>已执行 {executionDuration(new Date(session.startedAt).toISOString(), now)}</span></div>}</>;
}
