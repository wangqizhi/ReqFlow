import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { bridge, type MemoryInfo, type MemorySettings } from './api';
import { MemorySettingsPanel, emptyMemory } from './memory-settings';
import { defaultChatContextTokens, minChatContextTokens, maxChatContextTokens, type AISettings, type AIRequestLog, type AICLIStatus, type AIProviderCLI, type AIReasoningEffort } from '../core/ai';
import type { PublishRequestLog } from '../core/publish-log';
import { emptyBackup, type BackupSettings, type BackupStatus, type RemoteSettings } from '../core/remote';
import { DEFAULT_BASELINE_TEMPLATE, DEFAULT_PUBLISH_TEMPLATE, DEFAULT_CORE_PROMPT_TEMPLATE, type CustomPromptTemplate } from '../core/domain';
import { Eye, FolderOpen, Download, Plus, Trash } from './icons';
import { AI_SETTINGS_EVENT } from './agent-usage';
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  loadShortcutSettingsFromBridge,
  normalizeShortcutSettings,
  publishShortcutSettings,
  shortcutFromKeyboardEvent,
  validateShortcut,
  type ShortcutActionId,
  type ShortcutSettings,
} from './shortcuts';
import { DEFAULT_PREFERENCES, THEMES, loadPreferencesFromBridge, savePreferences, type Preferences } from './preferences';

export const settingsTabs = [['ai', 'AI 供应商'], ['template', '提示词模板'], ['shortcuts', '快捷键'], ['general', '通用'], ['memory', '全局记忆'], ['backup', '同步备份'], ['logs', '请求日志'], ['data', '数据']] as const;
const cliNames = { codex: 'Codex', zcode: 'ZCode', pi: 'Pi', claude: 'Claude Code' };

type DataUsage = { dataDir: string; backend: string; dirSize: number; databasePath: string; databaseSize: number };

function formatSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return (unit === 0 ? String(value) : value.toFixed(1)) + ' ' + units[unit];
}

/** 数据用量与归档（REQ-112）：大小每 2 秒刷新，归档后立即能看到清理效果。 */
type ChatProject = { id: string; name: string };

function ChatHistoryCleanup({ project }: { project?: ChatProject }) {
  const [target, setTarget] = useState<ChatProject | 'all'>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const scope = target === 'all' ? '全部项目' : target?.name;

  async function clear() {
    if (!target || busy) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await bridge.clearAIChatHistory?.(target === 'all' ? null : target.id);
      if (!result?.ok) throw Error(result?.error || '本地历史记录不可用');
      setTarget(undefined);
      setMessage({ text: `已清理「${scope}」的聊天历史。` });
    } catch (e) { setMessage({ text: `清理聊天历史失败：${(e as Error).message}`, error: true }); }
    finally { setBusy(false); }
  }

  return <div className="data-archive-section">
    <h3>AI 需求聊天历史</h3>
    <p className="settings-hint">历史记录保存在本机。清理范围仅包括历史消息，当前会话草稿和需求池继续保留。</p>
    {target && <p className="settings-message" role="status">将永久清理「{scope}」的 AI 需求聊天历史。请确认范围。</p>}
    <div className="settings-actions">
      {target ? <>
        <button className="btn" disabled={busy} onClick={() => setTarget(undefined)}>取消</button>
        <button className="btn danger" disabled={busy} onClick={() => void clear()}>{busy ? '清理中…' : '确认清理聊天历史'}</button>
      </> : <>
        <button className="btn" disabled={!project || !bridge.clearAIChatHistory} onClick={() => { setMessage(undefined); setTarget(project); }}>清理当前项目历史…</button>
        <button className="btn" disabled={!bridge.clearAIChatHistory} onClick={() => { setMessage(undefined); setTarget('all'); }}>清理全部聊天历史…</button>
      </>}
    </div>
    {message && <p className={message.error ? 'error' : 'settings-message'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </div>;
}

function DataSettings({ notify, onArchived, onExport, project }: { notify(text: string, kind?: 'ok' | 'err'): void; onArchived?(): void; onExport(): Promise<void>; project?: ChatProject }) {
  const [contextDir, setContextDir] = useState('');
  const [contextMoving, setContextMoving] = useState(false);
  useEffect(() => { void bridge.getContextSettings?.().then(r => { if (r.ok) setContextDir(r.dir || ''); }); }, []);
  const [usage, setUsage] = useState<DataUsage | null>(null);
  const [usageError, setUsageError] = useState('');
  const [date, setDate] = useState('');
  const [preview, setPreview] = useState<{ items: number; batches: number } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [message, setMessage] = useState('');
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    if (!bridge.getDataUsage) { setUsageError('数据大小统计仅桌面版可用'); return; }
    const refresh = () => bridge.getDataUsage!().then((r) => {
      if (!r.ok) throw Error(r.error || '统计数据大小失败');
      setUsage({ dataDir: r.dataDir!, backend: r.backend!, dirSize: r.dirSize || 0, databasePath: r.databasePath!, databaseSize: r.databaseSize || 0 });
      setUsageError('');
    }).catch((e: any) => setUsageError(e.message));
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setConfirming(false);
    setMessage(''); setPreview(null);
    if (!date) { setPreview(null); return; }
    if (!bridge.previewDataArchive) return;
    let cancelled = false;
    bridge.previewDataArchive(date).then((r) => {
      if (cancelled) return;
      if (!r.ok) { setPreview(null); setMessage(r.error || '统计归档数据失败'); return; }
      setPreview({ items: r.items || 0, batches: r.batches || 0 });
    }).catch(() => { if (!cancelled) setPreview(null); });
    return () => { cancelled = true; };
  }, [date]);
  async function archive(mode: 'export' | 'clear') {
    const operation = mode === 'export' ? bridge.exportArchivedData : bridge.clearArchivedData;
    if (archiving || !date || !operation) return;
    setArchiving(true); setMessage('');
    try {
      const r = await operation(date);
      if (!r.ok) throw Error(r.error || '数据归档失败');
      if (!('canceled' in r && r.canceled)) {
        setConfirming(false);
        const counts = `${r.items || 0} 条需求、${r.batches || 0} 个批次`;
        setMessage(mode === 'export' ? ('file' in r && r.file ? `已导出 ${counts} 到 ${r.file}。` : '没有可导出的归档数据。') : `已清理 ${counts}。`);
        notify(mode === 'export' ? '归档导出完成' : '归档清理完成');
        if (mode === 'clear') { setPreview({ items: 0, batches: 0 }); onArchived?.(); }
      }
    } catch (e: any) { setMessage(e.message); notify(e.message, 'err'); }
    finally { setArchiving(false); }
  }
  return <>
    <div className="data-archive-section"><h3>上下文数据目录</h3><label className="field">目录<input value={contextDir} disabled={contextMoving} onChange={e => setContextDir(e.target.value)} /></label><p className="settings-hint">每条上下文保存在此目录下的独立文件夹中，总结使用 Markdown，相关代码保留原始文件；系统存在 Git 时每次更新自动提交。迁移到空目录，原目录保留为恢复副本，工作区保留关联索引。</p><div className="settings-actions"><button className="btn" disabled={contextMoving || !bridge.pickDir} onClick={async () => { const dir = await bridge.pickDir?.(); if (dir?.ok && dir.dir) setContextDir(dir.dir); }}><FolderOpen size={16} />选择目录</button><button className="btn primary" disabled={contextMoving || !contextDir.trim() || !bridge.saveContextSettings} onClick={async () => { setContextMoving(true); try { const r = await bridge.saveContextSettings!(contextDir); if (!r.ok) throw Error(r.error || '迁移失败'); setContextDir(r.dir || contextDir); notify('上下文目录已迁移，原目录保留为恢复副本'); } catch (e: any) { notify(e.message, 'err'); } finally { setContextMoving(false); } }}>{contextMoving ? '迁移中…' : '保存并迁移上下文'}</button></div></div>
    <div className="data-export-section"><div><h3>完整数据备份</h3><p className="settings-hint">导出全部项目、需求、上下文与历史记录为 JSON 文件，便于备份或迁移。</p></div><button className="btn primary" disabled={exporting} onClick={async () => { setExporting(true); try { await onExport(); } catch (e: any) { notify(e.message, 'err'); } finally { setExporting(false); } }}><Download size={16} />{exporting ? '正在导出…' : '导出全部数据'}</button></div>
    <ChatHistoryCleanup project={project} />
    <p className="settings-hint" title={usage?.dataDir}>{usage?.dataDir || usageError || '读取中…'}</p>
    <div className="validation-setting"><div><label>数据目录总大小</label><p>目录内全部文件（含图片附件、日志与备份配置）</p></div><span>{usage ? formatSize(usage.dirSize) : '—'}</span></div>
    <div className="validation-setting"><div><label>{usage?.backend === 'sqlite' ? 'SQLite 数据库大小' : '工作区文件大小'}</label><p title={usage?.databasePath}>{usage?.backend === 'sqlite' ? 'requirements.sqlite 实时大小，清理后立即变小' : 'workspace.json 当前大小'}</p></div><span>{usage ? formatSize(usage.databaseSize) : '—'}</span></div>
    <div className="data-archive-section">
      <div className="validation-setting"><div><label>数据归档</label><p>处理归档时间早于所选日期的已归档需求（含历史）与不再被排期引用的历史批次。导出会保存 JSON 文件，清理会从工作区删除这些内容。</p></div></div>
      <div className="settings-actions data-archive-actions">
        <label className="field archive-date"><input type="date" aria-label="归档日期" disabled={archiving} value={date} onChange={(e) => setDate(e.target.value)} max={new Date().toISOString().slice(0, 10)} /></label>
        <button className="btn primary" disabled={!date || archiving || !bridge.exportArchivedData} onClick={() => void archive('export')}>导出归档</button>
        {!confirming ? <button className="btn danger" disabled={!date || archiving || !bridge.clearArchivedData} onClick={() => setConfirming(true)}>清理归档…</button>
          : <>
            <button className="btn danger" disabled={archiving} onClick={() => void archive('clear')}>{archiving ? '处理中…' : '确认清理'}</button>
            <button className="btn" disabled={archiving} onClick={() => setConfirming(false)}>取消</button>
          </>}
      </div>
      {date && preview && <p className="settings-hint">所选范围内有 {preview.items} 条已归档需求、{preview.batches} 个历史批次；没有可归档数据时不会生成文件。</p>}
      {confirming && <p className="settings-message" role="alert">清理后无法恢复，请先导出需要保留的归档数据，再确认清理。</p>}
      {message && <p className="settings-message" role="status">{message}</p>}
    </div>
  </>;
}

export function RemoteFields({ value, change, disabled }: { value: RemoteSettings; change(v: RemoteSettings): void; disabled: boolean }) {
  return <fieldset className="remote-fields" disabled={disabled}>
    <div className="segmented" role="group" aria-label="仓库平台">{(['github', 'gitlab'] as const).map((provider) => <button key={provider} type="button" aria-pressed={value.provider === provider} className={value.provider === provider ? 'on' : ''} onClick={() => change({ ...value, provider })}>{provider === 'github' ? 'GitHub' : 'GitLab'}</button>)}</div>
    <label className="field">仓库地址<input value={value.url} onChange={(e) => change({ ...value, url: e.target.value })} placeholder="git@github.com:owner/repo.git 或 HTTPS 地址" /></label>
    <div className="settings-columns"><label className="field">分支<input value={value.branch} onChange={(e) => change({ ...value, branch: e.target.value })} /></label>
      <label className="field">SSH Key 文件<div className="input-action"><input value={value.sshKeyPath} onChange={(e) => change({ ...value, sshKeyPath: e.target.value })} placeholder="留空使用系统 SSH 配置" /><button type="button" className="icon-btn" aria-label="选择 SSH 私钥" disabled={!bridge.pickSSHKey} onClick={async () => { const r = await bridge.pickSSHKey?.(); if (r?.path) change({ ...value, sshKeyPath: r.path }); }}><FolderOpen /></button></div></label></div>
  </fieldset>;
}

export type SettingsPageHandle = { requestLeave(): void };
function fingerprint(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
}
export const SettingsPage = forwardRef<SettingsPageHandle, { tab: string; project?: ChatProject; notify(text: string, kind?: 'ok' | 'err'): void; onArchived?(): void; onExport(): Promise<void>; onBusyChange(busy: boolean): void; onLeave(): void }>(function SettingsPage({ tab, project, notify, onArchived, onExport, onBusyChange, onLeave }, ref) {
  const [form, setForm] = useState<AISettings>({ provider: '', url: '', apiKey: '' });
  const [backup, setBackup] = useState<BackupSettings>({ ...emptyBackup });
  const [status, setStatus] = useState<BackupStatus>({ running: false });
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [messageKind, setMessageKind] = useState<'info' | 'ok' | 'err'>('info');
  const [templateConflict, setTemplateConflict] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [backupLoaded, setBackupLoaded] = useState(false);
  const [importConfirm, setImportConfirm] = useState(false);
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState('');
  const [cliStatuses, setCLIStatuses] = useState<AICLIStatus[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState('');
  const [modelPicker, setModelPicker] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  const [savedAI, setSavedAI] = useState('');
  const [savedBackup, setSavedBackup] = useState('');
  const [savedTemplates, setSavedTemplates] = useState({ baseline: '', publish: '', core: '' });
  const [savedPublishLogging, setSavedPublishLogging] = useState(true);
  const [memory, setMemory] = useState<MemorySettings>(emptyMemory);
  const [memoryInfo, setMemoryInfo] = useState<MemoryInfo | null>(null);
  const [savedMemory, setSavedMemory] = useState('');
  const [memoryLoaded, setMemoryLoaded] = useState(false);
  const [memoryError, setMemoryError] = useState('');
  const [shortcuts, setShortcuts] = useState<ShortcutSettings>(DEFAULT_SHORTCUTS);
  const [savedShortcuts, setSavedShortcuts] = useState('');
  const [shortcutsLoaded, setShortcutsLoaded] = useState(false);
  const [prefs, setPrefs] = useState<Preferences>(DEFAULT_PREFERENCES);
  const [savedPrefs, setSavedPrefs] = useState('');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [capturingShortcut, setCapturingShortcut] = useState<ShortcutActionId | null>(null);
  const [shortcutErrors, setShortcutErrors] = useState<Partial<Record<ShortcutActionId, string>>>({});
  function acceptMemory(info: MemoryInfo, payload?: MemorySettings) {
    setMemoryInfo(info); setSavedMemory(fingerprint(payload || info.settings));
    // 保存期间没有继续编辑时才回填服务端规范化后的设置（REQ-288）。
    if (!payload) setMemory(info.settings);
    else setMemory(current => fingerprint(current) === fingerprint(payload) ? info.settings : current);
    setMemoryLoaded(true);
  }
  useEffect(() => {
    if (tab !== 'memory') return;
    if (!bridge.getMemory) { setMemoryError('全局记忆仅桌面版可用'); return; }
    bridge.getMemory().then((r) => {
      if (!r.ok) throw Error(r.error || '读取全局记忆失败');
      setMemoryError('');
      if (memoryLoaded) setMemoryInfo(r); else acceptMemory(r);
    }).catch((e: any) => setMemoryError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  const profiles = form.profiles || [];
  function draftProfiles(): AISettings[] {
    const { profiles: _, activeProfileId: __, chatContextTokens: ___, ...current } = form;
    return profiles.map(profile => profile.id === form.activeProfileId ? current : profile);
  }
  function configuration(): AISettings { return { ...form, profiles: draftProfiles() }; }
  // 保存后通知顶栏用量浮层刷新已开启观测的供应商。
  async function persistAI(payload: AISettings) {
    const r = await bridge.saveAISettings(payload);
    if (r.ok) {
      setSavedAI(fingerprint(payload));
      window.dispatchEvent(new Event(AI_SETTINGS_EVENT));
    }
    return r;
  }
  const selectedCLI = cliStatuses.find(status => status.id === form.cli);
  const cliModels = selectedCLI?.models || [];
  const selectedModel = cliModels.find(model => model.id === form.model);
  const reasoningLabels: Record<AIReasoningEffort, string> = { none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' };
  const reasoningLevels = selectedModel?.reasoningEfforts || [];
  function chooseProfile(id: string) {
    const drafts = draftProfiles(); const profile = drafts.find(profile => profile.id === id);
    if (profile) { setForm({ ...profile, profiles: drafts, activeProfileId: id, requestLogging: form.requestLogging, chatContextTokens: form.chatContextTokens }); setVisible(false); setMessage(''); }
  }
  function addProfile() {
    const profile: AISettings = { id: crypto.randomUUID(), provider: '新配置', kind: 'api', url: '', apiKey: '', format: 'openai', model: '' };
    setForm({ ...profile, profiles: [...draftProfiles(), profile], activeProfileId: profile.id, requestLogging: form.requestLogging, chatContextTokens: form.chatContextTokens }); setVisible(false);
  }
  function removeProfile() {
    const remaining = draftProfiles().filter(profile => profile.id !== form.activeProfileId);
    if (remaining.length) { setForm({ ...remaining[0], profiles: remaining, activeProfileId: remaining[0].id, requestLogging: form.requestLogging, chatContextTokens: form.chatContextTokens }); setVisible(false); }
  }
  async function detectCLIs() {
    if (!bridge.detectAIProviderCLIs || detecting) return;
    setDetecting(true); setDetectError('');
    try { const r = await bridge.detectAIProviderCLIs(); if (!r.ok) throw Error(r.error || 'CLI 检测失败'); setCLIStatuses(r.agents || []); }
    catch (e: any) { setDetectError(e.message); }
    finally { setDetecting(false); }
  }
  useEffect(() => { void detectCLIs(); }, []);
  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false); }, [busy, onBusyChange]);
  useEffect(() => { setMessage(''); setImportConfirm(false); setTemplateConflict(false); setCapturingShortcut(null); }, [tab]);
  useEffect(() => {
    if (!capturingShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setCapturingShortcut(null);
        setShortcutErrors(prev => ({ ...prev, [capturingShortcut]: '' }));
        return;
      }
      if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        setShortcuts(prev => ({ ...prev, [capturingShortcut]: '' }));
        setShortcutErrors(prev => ({ ...prev, [capturingShortcut]: '' }));
        setCapturingShortcut(null);
        return;
      }
      const captured = shortcutFromKeyboardEvent(event);
      if (captured.error) {
        setShortcutErrors(prev => ({ ...prev, [capturingShortcut]: captured.error }));
        return;
      }
      if (!captured.shortcut) return;
      setShortcuts(prev => ({ ...prev, [capturingShortcut]: captured.shortcut! }));
      setShortcutErrors(prev => ({ ...prev, [capturingShortcut]: '' }));
      setCapturingShortcut(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturingShortcut]);
  useEffect(() => {
    if (!importConfirm || busy) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setImportConfirm(false); } };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [importConfirm, busy]);
  const [logs, setLogs] = useState<AIRequestLog[]>([]);
  const [logError, setLogError] = useState('');
  const [logKind, setLogKind] = useState('ai');
  const [publishLogs, setPublishLogs] = useState<PublishRequestLog[]>([]);
  const [publishLogError, setPublishLogError] = useState('');
  const [publishLogging, setPublishLogging] = useState(true);
  const [publishLogLoaded, setPublishLogLoaded] = useState(false);
  const [baselineTpl, setBaselineTpl] = useState(''); // 全局基准需求模板（REQ-071）
  const [publishTpl, setPublishTpl] = useState('');
  const [coreTpl, setCoreTpl] = useState('');
  const templateOp = (kind: string) => kind === 'core' ? 'globalCorePromptTemplate' : kind === 'publish' ? 'globalPublishTemplate' : 'globalBaselineTemplate';
  const [templateKind, setTemplateKind] = useState('baseline');
  const [customTemplates, setCustomTemplates] = useState<CustomPromptTemplate[]>([]);
  const [customTemplate, setCustomTemplate] = useState<CustomPromptTemplate>({ id: '', name: '', content: '' });
  const savedCustomTemplate = customTemplates.find(template => template.id === customTemplate.id) || { id: '', name: '', content: '' };
  const customTemplateDirty = fingerprint(customTemplate) !== fingerprint(savedCustomTemplate);
  const templateText = templateKind === 'core' ? coreTpl : templateKind === 'publish' ? publishTpl : baselineTpl;
  const [templateVersion, setTemplateVersion] = useState<number | null>(null); // 保存时做乐观并发校验
  useEffect(() => {
    bridge.getWorkspace().then((r) => {
      if (!r.ok) return;
      // REQ-071 验证退回：默认模板要直接预填成可编辑的正文，而不是灰色占位文字
      setBaselineTpl(r.state.baselineTemplate || DEFAULT_BASELINE_TEMPLATE);
      setPublishTpl(r.state.publishTemplate || DEFAULT_PUBLISH_TEMPLATE);
      setCoreTpl(r.state.corePromptTemplate || DEFAULT_CORE_PROMPT_TEMPLATE);
      setCustomTemplates(r.state.customPromptTemplates || []);
      setSavedTemplates({ baseline: r.state.baselineTemplate || DEFAULT_BASELINE_TEMPLATE, publish: r.state.publishTemplate || DEFAULT_PUBLISH_TEMPLATE, core: r.state.corePromptTemplate || DEFAULT_CORE_PROMPT_TEMPLATE });
      setTemplateVersion(r.version);
    }).catch(() => { /* 读取失败时模板tab仍可查看，保存时报错 */ });
  }, []);
  useEffect(() => {
    if (tab !== 'logs') return;
    let cancelled = false;
    const refresh = async () => {
      await Promise.allSettled([
        (async () => {
          try { const r = await bridge.getAIRequestLogs?.(); if (cancelled) return; if (!r?.ok) throw Error(r?.error || '请求日志仅桌面版可用'); setLogs(r.entries || []); setLogError(''); }
          catch (e: any) { if (!cancelled) setLogError(e.message); }
        })(),
        (async () => {
          try { const r = await bridge.getPublishRequestLogs?.(); if (cancelled) return; if (!r?.ok) throw Error(r?.error || '发布日志仅桌面版可用'); setPublishLogs(r.entries || []); setPublishLogError(''); }
          catch (e: any) { if (!cancelled) setPublishLogError(e.message); }
        })(),
      ]);
    };
    void refresh(); const timer = setInterval(refresh, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [tab]);
  useEffect(() => {
    bridge.getAISettings().then((r) => {
      if (!r.ok) throw Error(r.error);
      const settings = r.settings;
      let next = settings;
      if (!settings.profiles?.length) { const id = settings.id || crypto.randomUUID(); const profile = { ...settings, id }; next = { ...profile, profiles: [profile], activeProfileId: id }; }
      setForm(next);
      const { profiles: _, activeProfileId: __, chatContextTokens: ___, ...current } = next;
      setSavedAI(fingerprint({ ...next, profiles: next.profiles!.map(profile => profile.id === next.activeProfileId ? current : profile) }));
      setLoaded(true);
    }).catch((e) => notify(e.message, 'err'));
    bridge.getPublishLogSettings?.().then((r) => { if (!r.ok || !r.settings) throw Error(r.error || '读取发布日志设置失败'); setPublishLogging(r.settings.enabled); setSavedPublishLogging(r.settings.enabled); setPublishLogLoaded(true); }).catch((e) => notify(e.message, 'err'));
    bridge.getBackupSettings?.().then((r) => { if (r.ok) { setBackup(r.settings); setSavedBackup(fingerprint(r.settings)); setStatus(r.status); setBackupLoaded(true); } }).catch((e) => notify(e.message, 'err'));
    loadShortcutSettingsFromBridge().then((loadedShortcuts) => {
      setShortcuts(loadedShortcuts);
      setSavedShortcuts(fingerprint(loadedShortcuts));
      setShortcutsLoaded(true);
    }).catch((e) => {
      setSavedShortcuts(fingerprint(DEFAULT_SHORTCUTS));
      setShortcutsLoaded(true);
      notify(e.message, 'err');
    });
    loadPreferencesFromBridge().then((loadedPrefs) => {
      setPrefs(loadedPrefs); setSavedPrefs(fingerprint(loadedPrefs)); setPrefsLoaded(true);
    }).catch((e) => { setSavedPrefs(fingerprint(DEFAULT_PREFERENCES)); setPrefsLoaded(true); notify(e.message, 'err'); });
    const timer = setInterval(() => bridge.getBackupSettings?.().then((r) => { if (r.ok) setStatus(r.status); }).catch(() => {}), 3000);
    return () => clearInterval(timer);
  }, []);
  // REQ-288：保存走独立的 saving 状态，不锁定输入与滚动；只有阻塞性操作才使用 busy。
  // 保存成功只更新当前面板的已保存快照，避免触发项目列表与 Flow 的无关重算。
  async function perform(action: () => Promise<any>, success: string, kind: 'save' | 'action' = 'action'): Promise<boolean> {
    if (kind === 'save') {
      if (savingRef.current || busy) return false;
      savingRef.current = true; setSaving(true); setMessage(''); setMessageKind('info');
      try {
        // Let the saving state paint before serialization or a native bridge call.
        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        const r = await action();
        if (!r?.ok) throw Error(r?.error || '操作失败');
        setMessage(success); setMessageKind('ok');
        return true;
      } catch (e: any) {
        setMessage(e.message); setMessageKind('err');
        return false;
      } finally { savingRef.current = false; setSaving(false); }
    }
    if (savingRef.current) { setMessage('设置正在保存，请稍候…'); setMessageKind('info'); return false; }
    setBusy(true); setMessage(''); setMessageKind('info');
    try { const r = await action(); if (!r?.ok) throw Error(r?.error || '操作失败'); setMessage(success); setMessageKind('ok'); notify(success); return true; }
    catch (e: any) { setMessage(e.message); setMessageKind('err'); notify(e.message, 'err'); return false; }
    finally { setBusy(false); }
  }
  async function importRemoteBackup() {
    if (busy || !bridge.importBackup) return;
    let summary = '';
    const success = await perform(async () => {
      const result = await bridge.importBackup!(backup);
      if (result.settings) { setBackup(result.settings); setSavedBackup(fingerprint(result.settings)); }
      if (result.status) setStatus(result.status);
      if (result.ok) summary = '已从远端导入 ' + (result.projects || 0) + ' 个新项目、' + (result.items || 0) + ' 条新需求；已有内容保留。';
      return result;
    }, '远端备份导入完成');
    if (success) { setImportConfirm(false); setMessage(summary); onArchived?.(); }
  }
  // 各分类共用固定底部保存按钮，保存后继续停留在设置工作台。
  // 数据 tab（REQ-112）无保存项，操作即时生效
  const tabReady = tab === 'ai' ? loaded
    : tab === 'template' ? templateVersion !== null
    : tab === 'shortcuts' ? shortcutsLoaded
    : tab === 'general' ? prefsLoaded
    : tab === 'logs' ? loaded && (!bridge.savePublishLogSettings || publishLogLoaded)
    : tab === 'memory' ? memoryLoaded
    : tab === 'server' || tab === 'data' ? true
    : backupLoaded && !status.running;
  function validateAllShortcuts(draft: ShortcutSettings): { ok: true; value: ShortcutSettings } | { ok: false; error: string } {
    const errors: Partial<Record<ShortcutActionId, string>> = {};
    const next: ShortcutSettings = { ...DEFAULT_SHORTCUTS };
    let firstError = '';
    for (const def of SHORTCUT_DEFINITIONS) {
      const checked = validateShortcut(draft[def.id] || '');
      if (!checked.valid) {
        errors[def.id] = checked.error || '快捷键格式无效';
        if (!firstError) firstError = `${def.label}：${errors[def.id]}`;
      } else {
        next[def.id] = checked.normalized;
      }
    }
    setShortcutErrors(errors);
    if (firstError) return { ok: false, error: firstError };
    return { ok: true, value: next };
  }
  async function saveShortcutsPayload(draft: ShortcutSettings) {
    const checked = validateAllShortcuts(draft);
    if (!checked.ok) return { ok: false, error: checked.error };
    const normalized = normalizeShortcutSettings(checked.value);
    const result = bridge.saveShortcutSettings ? await bridge.saveShortcutSettings(normalized) : { ok: true, settings: normalized };
    if (!result.ok) return result;
    publishShortcutSettings(normalized);
    setShortcuts(current => fingerprint(current) === fingerprint(draft) ? normalized : current);
    setSavedShortcuts(fingerprint(normalized));
    return result;
  }
  async function savePrefsPayload(draft: Preferences) {
    const r = await savePreferences(draft);
    if (r.ok) setSavedPrefs(fingerprint({ ...draft, defaultProjectDir: draft.defaultProjectDir.trim() }));
    return r;
  }
  async function saveCustomTemplate(draft: CustomPromptTemplate, expectedVersion: number | null) {
    const result = await bridge.apply({ op: 'customPromptTemplate', id: draft.id || undefined, name: draft.name, content: draft.content, expectedVersion });
    if (!result.ok) {
      if (result.code === 'VERSION_CONFLICT') setTemplateConflict(true);
      return result;
    }
    const templates = result.state.customPromptTemplates || [];
    const saved = templates.find(template => draft.id ? template.id === draft.id : template.name === draft.name.trim());
    setCustomTemplates(templates);
    setTemplateVersion(result.version);
    if (saved) setCustomTemplate(current => fingerprint(current) === fingerprint(draft) ? saved : { ...current, id: saved.id });
    return result;
  }
  async function saveCurrentTab(): Promise<boolean> {
    if (savingRef.current) return false;
    // 保存前固定本次写入的编辑态快照；保存期间的新输入不会被误标为已保存（REQ-288）。
    if (tab === 'ai') {
      const payload = configuration();
      return perform(() => persistAI(payload), 'AI 配置已保存，当前供应商已生效', 'save');
    }
    if (tab === 'template') {
      const kind = templateKind, text = templateText, version = templateVersion;
      setTemplateConflict(false);
      if (kind === 'custom') return perform(() => saveCustomTemplate(customTemplate, version), '自定义模板已保存', 'save');
      return perform(async () => {
        const r = await bridge.apply({ op: templateOp(kind), text, expectedVersion: version === null ? undefined : version });
        if (!r.ok) {
          if (r.code === 'VERSION_CONFLICT') setTemplateConflict(true);
          throw Error(r.error || '保存失败');
        }
        setTemplateVersion(r.version);
        const effective = text.trim() || (kind === 'core' ? DEFAULT_CORE_PROMPT_TEMPLATE : kind === 'publish' ? DEFAULT_PUBLISH_TEMPLATE : DEFAULT_BASELINE_TEMPLATE);
        // 保存期间没有继续编辑时才回填规范化文本，避免覆盖新的输入与光标位置。
        if (kind === 'core') setCoreTpl(current => current === text ? effective : current);
        else if (kind === 'publish') setPublishTpl(current => current === text ? effective : current);
        else setBaselineTpl(current => current === text ? effective : current);
        setSavedTemplates(previous => ({ ...previous, [kind]: effective }));
        return r;
      }, kind === 'core' ? '核心需求模板已保存' : kind === 'publish' ? '全局发布模板已保存' : '全局基准模板已保存', 'save');
    }
    if (tab === 'logs') {
      const payloadAI = configuration();
      const payloadLogging = publishLogging;
      return perform(async () => {
        const aiResult = await persistAI(payloadAI);
        if (!aiResult.ok) return aiResult;
        const r = bridge.savePublishLogSettings ? await bridge.savePublishLogSettings({ enabled: payloadLogging }) : aiResult;
        if (r.ok) setSavedPublishLogging(payloadLogging);
        return r;
      }, '日志设置已保存', 'save');
    }
    if (tab === 'memory') {
      const payload = memory;
      return perform(async () => { const r = await bridge.saveMemory!(payload); if (r.ok) acceptMemory(r, payload); return r; }, '全局记忆已保存，后续开发 Prompt 会引用最新记忆', 'save');
    }
    if (tab === 'general') {
      const payload = prefs;
      return perform(() => savePrefsPayload(payload), '通用设置已保存并立即生效', 'save');
    }
    if (tab === 'shortcuts') {
      const payload = shortcuts;
      return perform(() => saveShortcutsPayload(payload), '快捷键设置已保存并立即生效', 'save');
    }
    if (tab === 'server' || tab === 'data') return true;
    const payload = backup;
    return perform(async () => { const r = await bridge.saveBackupSettings!(payload); if (r.ok) setSavedBackup(fingerprint(payload)); return r; }, '备份设置已保存', 'save');
  }
  async function saveAndFinish() {
    await saveCurrentTab();
  }
  // REQ-288：版本冲突保留当前输入，只刷新并发版本号供重试。
  async function refreshTemplateVersion() {
    if (saving || busy) return;
    try {
      const r = await bridge.getWorkspace();
      if (!r.ok) throw Error(r.error || '刷新失败');
      setTemplateVersion(r.version);
      setCustomTemplates(r.state.customPromptTemplates || []);
      setTemplateConflict(false);
      setMessage('已刷新到最新版本，请重新保存'); setMessageKind('ok');
    } catch (e: any) { setMessage(e.message); setMessageKind('err'); }
  }
  const aiDirty = loaded && fingerprint(configuration()) !== savedAI;
  const backupDirty = backupLoaded && fingerprint(backup) !== savedBackup;
  const templateDirty = templateVersion !== null && (baselineTpl !== savedTemplates.baseline || publishTpl !== savedTemplates.publish || coreTpl !== savedTemplates.core);
  const logDirty = publishLogLoaded && publishLogging !== savedPublishLogging;
  const memoryDirty = memoryLoaded && fingerprint(memory) !== savedMemory;
  const shortcutsDirty = shortcutsLoaded && fingerprint(shortcuts) !== savedShortcuts;
  const prefsDirty = prefsLoaded && fingerprint({ ...prefs, defaultProjectDir: prefs.defaultProjectDir.trim() }) !== savedPrefs;
  const dirty = aiDirty || backupDirty || templateDirty || customTemplateDirty || logDirty || memoryDirty || shortcutsDirty || prefsDirty;
  useImperativeHandle(ref, () => ({ requestLeave() { if (savingRef.current) { setMessage('设置正在保存，请稍候…'); setMessageKind('info'); return; } if (busy) return; if (dirty) setLeaveConfirm(true); else onLeave(); } }));
  useEffect(() => {
    if (!leaveConfirm || busy || saving) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setLeaveConfirm(false); } };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [leaveConfirm, busy, saving]);
  async function saveAllAndLeave() {
    if (busy || savingRef.current) return;
    setTemplateConflict(false);
    const payloadAI = configuration();
    const payloadBackup = backup;
    const payloadLogging = publishLogging;
    const payloadMemory = memory;
    const payloadShortcuts = shortcuts;
    const payloadPrefs = prefs;
    const templateTexts: Record<string, string> = { baseline: baselineTpl, publish: publishTpl, core: coreTpl };
    const success = await perform(async () => {
      if (aiDirty) { const r = await persistAI(payloadAI); if (!r.ok) return r; }
      if (templateDirty || customTemplateDirty) {
        let version = templateVersion;
        for (const [kind, text, saved] of [['baseline', templateTexts.baseline, savedTemplates.baseline], ['publish', templateTexts.publish, savedTemplates.publish], ['core', templateTexts.core, savedTemplates.core]]) {
          if (text === saved) continue;
          const r = await bridge.apply({ op: templateOp(kind), text, expectedVersion: version });
          if (!r.ok) { if (r.code === 'VERSION_CONFLICT') setTemplateConflict(true); return r; }
          version = r.version; setTemplateVersion(version); setSavedTemplates(previous => ({ ...previous, [kind]: text }));
        }
        if (customTemplateDirty) { const r = await saveCustomTemplate(customTemplate, version); if (!r.ok) return r; }
      }
      if (backupDirty) { const r = await bridge.saveBackupSettings!(payloadBackup); if (!r.ok) return r; setSavedBackup(fingerprint(payloadBackup)); }
      if (logDirty) { const r = await bridge.savePublishLogSettings!({ enabled: payloadLogging }); if (!r.ok) return r; setSavedPublishLogging(payloadLogging); }
      if (memoryDirty) { const r = await bridge.saveMemory!(payloadMemory); if (!r.ok) return r; acceptMemory(r, payloadMemory); }
      if (shortcutsDirty) { const r = await saveShortcutsPayload(payloadShortcuts); if (!r.ok) return r; }
      if (prefsDirty) { const r = await savePrefsPayload(payloadPrefs); if (!r.ok) return r; }
      return { ok: true };
    }, '设置已保存', 'save');
    if (success) onLeave();
  }
  return <section className="settings-page" aria-label="设置" data-saving={saving ? 'true' : undefined}>
      <div className="settings-page-head"><div className="eyebrow">SETTINGS</div><h1>{settingsTabs.find(([id]) => id === tab)?.[1]}</h1><p>配置 AI、提示词模板、快捷键、配色与默认目录、全局记忆、远程同步服务端、备份与本机数据</p></div>
      <div className="settings-body">
        {tab === 'ai' && <form onSubmit={(e) => { e.preventDefault(); if (!busy && !saving && tabReady) void saveAndFinish(); }}>
          <p className="settings-hint">用于 AI 需求整理、建议讨论与 Git 提交文案。AI 配置独立保存在本机，不同步到远程仓库。</p>
          <div className="ai-profile-toolbar"><div className="ai-profile-list" role="group" aria-label="AI 配置">{profiles.map(profile => <button className={'tag-btn' + (form.activeProfileId === profile.id ? ' on' : '')} type="button" key={profile.id} disabled={busy || !loaded} aria-pressed={form.activeProfileId === profile.id} onClick={() => chooseProfile(profile.id!)}>{form.activeProfileId === profile.id ? form.provider || '未命名配置' : profile.provider || '未命名配置'}</button>)}</div><button type="button" className="btn" disabled={busy || !loaded || profiles.length >= 50} onClick={addProfile}><Plus size={16} />新增配置</button><button type="button" className="btn" disabled={busy || !loaded || profiles.length < 2} onClick={removeProfile}><Trash size={16} />删除配置</button></div>
          <p className="settings-hint">选择配置后点击「保存设置」切换供应商；切换前的编辑会保留在本页，返回项目菜单前请保存。</p>
          <label className="field">配置名称<input value={form.provider} disabled={busy || !loaded} onChange={(e) => setForm({ ...form, provider: e.target.value })} placeholder="如工作 API、个人 Codex" /></label>
          <div className="field"><span>调用方式</span><div className="segmented" role="group" aria-label="AI 调用方式">{(['api', 'cli'] as const).map(kind => <button key={kind} type="button" disabled={busy || !loaded} aria-pressed={(form.kind || 'api') === kind} className={(form.kind || 'api') === kind ? 'on' : ''} onClick={() => setForm({ ...form, kind, model: kind !== form.kind ? '' : form.model, cli: form.cli || 'codex' })}>{kind === 'api' ? 'API 服务' : '本地 CLI'}</button>)}</div></div>
          {form.kind !== 'cli' ? <>
          <div className="field"><span>API 格式</span><div className="segmented" role="group" aria-label="API 格式" data-api-format="true">{(['openai', 'anthropic'] as const).map((format) => <button key={format} type="button" disabled={busy || !loaded} aria-pressed={(form.format || 'openai') === format} className={(form.format || 'openai') === format ? 'on' : ''} onClick={() => setForm({ ...form, format })}>{format === 'openai' ? 'OpenAI' : 'Anthropic'}</button>)}</div></div>
          <label className="field">调用 URL<input type="url" value={form.url} disabled={busy || !loaded} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://api.example.com/v1" /></label>
          <label className="field">模型名称 · 可填写或修改<input aria-label="模型名称" value={form.model || ''} disabled={busy || !loaded} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="例如 deepseek-flash" /></label>
          <label className="field">API Key<div className="input-action"><input autoComplete="off" type={visible ? 'text' : 'password'} value={form.apiKey} disabled={busy || !loaded} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} /><button type="button" className="icon-btn" aria-label={visible ? '隐藏 API Key' : '显示 API Key'} aria-pressed={visible} onClick={() => setVisible(!visible)}><Eye />{visible && <span className="eye-slash" />}</button></div></label>
          <div className="validation-setting"><div><label htmlFor="ai-observe-usage">观测用量</label><p>在顶栏「用量与余额」浮层显示此配置的 API 余额或套餐额度；按调用 URL 识别 DeepSeek、OpenRouter、OpenCode Go 与智谱 BigModel，保存后生效。</p></div><label className="switch"><input id="ai-observe-usage" type="checkbox" checked={form.observeUsage ?? false} disabled={busy || !loaded} onChange={e => setForm({ ...form, observeUsage: e.target.checked })} /><span className="slider" /><span className="switch-state">{form.observeUsage ? '已开启' : '已关闭'}</span></label></div>
          </> : <>
            <div className="cli-detection-head"><h3>本地 CLI</h3><button className="btn" type="button" disabled={detecting || !bridge.detectAIProviderCLIs} onClick={() => void detectCLIs()}>{detecting ? '检测中…' : '重新检测'}</button></div>
            {!bridge.detectAIProviderCLIs && <p className="settings-hint">本地 CLI 检测与生成仅桌面版可用。</p>}
            {detectError && <p className="settings-message" role="alert">{detectError}</p>}
            <div className="cli-provider-list" role="group" aria-label="CLI 供应商">{(Object.keys(cliNames) as AIProviderCLI[]).map(id => {
              const status = cliStatuses.find(status => status.id === id);
              return <button type="button" className={'cli-provider-card' + (form.cli === id ? ' on' : '')} key={id} disabled={busy || !loaded} aria-pressed={form.cli === id} onClick={() => { if (id !== form.cli) { setForm({ ...form, cli: id, model: '', reasoningEffort: 'none' }); setModelPicker(false); } }}><strong>{cliNames[id]}</strong><span>{status?.installed ? `已安装 ${status.version || ''}` : detecting ? '检测中…' : status?.error || '尚未检测'}</span>{status?.path && <small title={status.path}>{status.path}</small>}{status?.usage?.map(usage => <small key={usage.label}>{usage.label}：{usage.usedPercent.toFixed(1)}% · 本地快照 {new Date(usage.updatedAt).toLocaleString('zh-CN')} · 重置 {new Date(usage.resetsAt * 1000).toLocaleString('zh-CN')}</small>)}</button>;
            })}</div>
            <label className="field">模型名称 · 可选<input aria-label="CLI 模型名称" value={form.model || ''} disabled={busy || !loaded} onChange={e => setForm({ ...form, model: e.target.value, reasoningEffort: 'none' })} placeholder="留空使用 CLI 默认模型" /></label>
            {!!cliModels.length && <div className="cli-model-picker" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setModelPicker(false); }}>
              <button className="btn" type="button" disabled={busy || !loaded} aria-expanded={modelPicker} aria-controls="cli-model-list" onClick={() => { setModelSearch(''); setModelPicker(!modelPicker); }}>选择可用模型（{cliModels.length}）</button>
              {modelPicker && <div className="cli-model-list" id="cli-model-list" role="group" aria-label="可用 CLI 模型" onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setModelPicker(false); } }}>
                <label className="field"><input autoFocus aria-label="筛选 CLI 模型" placeholder="输入模型或供应商名称筛选" value={modelSearch} onChange={e => setModelSearch(e.target.value)} /></label>
                <button type="button" className="tag-btn" aria-pressed={!form.model} onClick={() => { setForm({ ...form, model: '', reasoningEffort: 'none' }); setModelPicker(false); }}>CLI 默认模型</button>
                {cliModels.filter(model => !modelSearch || (model.id + ' ' + model.name).toLowerCase().includes(modelSearch.toLowerCase())).map(model => <button type="button" className="tag-btn" key={model.id} aria-pressed={form.model === model.id} title={model.id} onClick={() => { setForm({ ...form, model: model.id, reasoningEffort: 'none' }); setModelPicker(false); }}>{model.name}</button>)}
              </div>}
            </div>}
            <p className="settings-hint">{detecting ? '正在读取可用模型…' : selectedCLI?.modelsNote || '未读取到模型列表，可留空使用 CLI 默认模型或手工填写。'}</p>
            {!!reasoningLevels.length && <div className="field"><span>思考等级</span><div className="segmented" role="group" aria-label="CLI 思考等级">{(['none', ...reasoningLevels.filter(level => level !== 'none')] as AIReasoningEffort[]).map(level => <button key={level} className={(form.reasoningEffort || 'none') === level ? 'on' : ''} type="button" disabled={busy || !loaded} aria-pressed={(form.reasoningEffort || 'none') === level} onClick={() => setForm({ ...form, reasoningEffort: level })}>{reasoningLabels[level]}</button>)}</div>{!reasoningLevels.includes('none') && <p className="settings-hint">此模型不能完全关闭思考；选择关闭时使用模型支持的最低等级。</p>}</div>}
            <p className="settings-hint">复用本机 CLI 登录与供应商配置。请先在终端完成登录；选择后保存即可用于所有 AI 优化与内容生成。仅显示可读取的周/月额度快照。</p>
          </>}
          <label className="field">需求聊天室上下文容量（Token）
            <input type="number" min={minChatContextTokens} max={maxChatContextTokens} step={1}
              aria-describedby="ai-chat-context-capacity-hint" disabled={busy || !loaded}
              value={form.chatContextTokens === 0 ? '' : form.chatContextTokens ?? defaultChatContextTokens}
              onChange={e => setForm({ ...form, chatContextTokens: Number(e.target.value) })} />
          </label>
          <p className="settings-hint" id="ai-chat-context-capacity-hint">默认 256,000。可填 8,192–2,000,000 之间的整数，建议按供应商模型的上下文窗口配置。</p>
          <div className="settings-actions"><button type="button" className="btn" disabled={busy || !loaded || !bridge.testAISettings} onClick={() => void perform(() => bridge.testAISettings!(form), '连接成功，模型已回复 OK')}>测试连接</button></div>
        </form>}
        {tab === 'template' && <form onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !saving && tabReady) void saveAndFinish();
        }}>
          <div className="segmented" role="group" aria-label="提示词模板类型">{[['baseline', '基线需求'], ['publish', '发布功能需求'], ['core', '核心需求'], ['custom', '自定义模板']].map(([id, label]) => <button type="button" key={id} disabled={busy} aria-pressed={templateKind === id} className={templateKind === id ? 'on' : ''} onClick={() => { setTemplateKind(id); setMessage(''); setTemplateConflict(false); }}>{label}</button>)}</div>
          {templateKind === 'custom' ? <>
            <div className="custom-template-list" role="group" aria-label="自定义模板列表">
              <button type="button" className="btn sm" disabled={busy || saving || customTemplateDirty} onClick={() => setCustomTemplate({ id: '', name: '', content: '' })}>新建模板</button>
              {customTemplates.map(template => <button type="button" className="tag-btn" key={template.id} title={template.name}
                aria-pressed={customTemplate.id === template.id} disabled={busy || saving || customTemplateDirty} onClick={() => setCustomTemplate(template)}>{template.name}</button>)}
              {customTemplateDirty && <button type="button" className="btn sm plain" disabled={busy || saving} onClick={() => setCustomTemplate(savedCustomTemplate)}>放弃修改</button>}
            </div>
            <label className="field">模板名称<input value={customTemplate.name} disabled={!tabReady || busy} maxLength={80} required onChange={event => setCustomTemplate({ ...customTemplate, name: event.target.value })} /></label>
            <label className="field">模板内容<textarea value={customTemplate.content} disabled={!tabReady || busy} maxLength={20000} rows={8} required onChange={event => setCustomTemplate({ ...customTemplate, content: event.target.value })} /></label>
          </> : <>
          <p className="settings-hint">{templateKind === 'core' ? '指派给 CLI 时使用此核心提示词。占位词：{{requirement_count}} 数量、{{requirement_ids}} 编号及 ID、{{project_name}} 名称、{{project_dir}} 目录、{{project_description}} 背景、{{guidance_version}} 引导词版本、{{guidance}} 引导词、{{context_rules}} 项目守则、{{requirements}} 需求及验收、{{delivery_guidance}} 交付引导。保存后对下一次指派生效。' : templateKind === 'publish' ? '「记录新需求 → 发布功能需求」使用这里的模板。发布入口应调用用户部署脚本；没有部署配置时先确认目标位置和部署细节。' : '「记录新需求 → 基线需求」用这里的模板预填一条需求。优先级：项目模板 > 全局模板 > 内置默认模板。'}</p>
          <label className="field">{templateKind === 'core' ? '核心需求模板' : templateKind === 'publish' ? '全局发布需求模板' : '全局基准需求模板'}<textarea rows={8} value={templateText} disabled={busy || templateVersion === null} onChange={(e) => templateKind === 'core' ? setCoreTpl(e.target.value) : templateKind === 'publish' ? setPublishTpl(e.target.value) : setBaselineTpl(e.target.value)} placeholder="清空并保存即可恢复内置默认模板" /></label>
          <p className="settings-hint">{templateKind === 'baseline' ? '每个项目可在「编辑设置 → 基线需求模板」里单独覆盖；' : ''}清空并保存则恢复内置默认模板。修改完成后点击右下角「保存设置」。</p>
          </>}
          {templateConflict && <div className="settings-message err settings-conflict" role="alert"><span>设置已被其他方式修改，请刷新版本后重试。</span><button type="button" className="btn sm" disabled={saving || busy} onClick={() => void refreshTemplateVersion()}>刷新版本</button></div>}
        </form>}
        {tab === 'shortcuts' && <form onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !saving && tabReady && !capturingShortcut) void saveAndFinish();
        }}>
          <p className="settings-hint">配置应用内快捷键。点击「捕获按键」后直接按下目标组合键，也可在输入框手动编辑（如 Ctrl+N、Ctrl+Shift+N、Alt+N）；留空可禁用，修改后点击右下角「保存设置」立即生效。</p>
          <div className="shortcut-list">
            {SHORTCUT_DEFINITIONS.map(def => {
              const value = shortcuts[def.id] || '';
              const capturing = capturingShortcut === def.id;
              const fieldError = shortcutErrors[def.id];
              return <div className={'shortcut-card' + (capturing ? ' capturing' : '')} key={def.id} data-shortcut-capture={capturing ? 'true' : undefined}>
                <div className="shortcut-row">
                  <div className="shortcut-info">
                    <strong>{def.label}</strong>
                    <p>{def.description}</p>
                  </div>
                  <div className="shortcut-controls">
                    <label className="field shortcut-input-field">
                      <input
                        aria-label={def.label + '快捷键'}
                        className={capturing ? 'shortcut-capturing-input' : undefined}
                        value={capturing ? '请按下组合键…' : value}
                        readOnly={capturing}
                        disabled={busy || !shortcutsLoaded}
                        placeholder="未设置（留空禁用）"
                        onChange={e => {
                          const raw = e.target.value;
                          setShortcuts(prev => ({ ...prev, [def.id]: raw }));
                          if (fieldError) setShortcutErrors(prev => ({ ...prev, [def.id]: '' }));
                        }}
                        onBlur={() => {
                          if (capturing) return;
                          const checked = validateShortcut(shortcuts[def.id] || '');
                          if (!checked.valid) {
                            setShortcutErrors(prev => ({ ...prev, [def.id]: checked.error }));
                          } else {
                            setShortcuts(prev => ({ ...prev, [def.id]: checked.normalized }));
                            setShortcutErrors(prev => ({ ...prev, [def.id]: '' }));
                          }
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className={'btn' + (capturing ? ' primary' : '')}
                      disabled={busy || !shortcutsLoaded}
                      aria-pressed={capturing}
                      onClick={() => {
                        setShortcutErrors(prev => ({ ...prev, [def.id]: '' }));
                        setCapturingShortcut(capturing ? null : def.id);
                      }}
                    >{capturing ? '按 Esc 取消' : '捕获按键'}</button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || !shortcutsLoaded || (!capturing && value === def.defaultKey)}
                      onClick={() => {
                        setCapturingShortcut(null);
                        setShortcuts(prev => ({ ...prev, [def.id]: def.defaultKey }));
                        setShortcutErrors(prev => ({ ...prev, [def.id]: '' }));
                      }}
                    >恢复默认</button>
                  </div>
                </div>
                {capturing && <p className="settings-hint shortcut-capture-hint" role="status">正在捕获按键：请直接按下目标组合键（如 Ctrl+N）；按 Esc 取消，按 Backspace 清除。</p>}
                {fieldError && <p className="settings-message err shortcut-error" role="alert">{fieldError}</p>}
              </div>;
            })}
          </div>
        </form>}
        {tab === 'general' && <form onSubmit={(e) => { e.preventDefault(); if (!busy && !saving && tabReady) void saveAndFinish(); }}>
          <div className="field"><span>配色</span>
            <div className="segmented theme-options" role="group" aria-label="配色">
              {THEMES.map(theme => <button type="button" key={theme.id} title={theme.description} aria-pressed={prefs.theme === theme.id} className={prefs.theme === theme.id ? 'on' : ''} disabled={busy || !prefsLoaded} onClick={() => setPrefs(prev => ({ ...prev, theme: theme.id }))}><span className={'theme-swatch ' + theme.id} aria-hidden="true" />{theme.label}</button>)}
            </div>
          </div>
          <p className="settings-hint">{THEMES.find(theme => theme.id === prefs.theme)?.description}。保存后整个应用（含独立终端与浏览窗口）立即切换。</p>
          <div className="field"><span>默认项目目录</span>
            <div className="default-dir-row">
              <label className="field"><input aria-label="默认项目目录" value={prefs.defaultProjectDir} disabled={busy || !prefsLoaded} placeholder="未设置（新建项目时目录留空）" onChange={e => setPrefs(prev => ({ ...prev, defaultProjectDir: e.target.value }))} /></label>
              <button type="button" className="btn" disabled={busy || !prefsLoaded || !bridge.pickDir} onClick={async () => { const r = await bridge.pickDir!(); if (!r.ok) { notify(r.error || '选择目录失败', 'err'); return; } if (r.dir) setPrefs(prev => ({ ...prev, defaultProjectDir: r.dir! })); }}><FolderOpen />选择文件夹</button>
              {prefs.defaultProjectDir && <button type="button" className="btn" disabled={busy || !prefsLoaded} onClick={() => setPrefs(prev => ({ ...prev, defaultProjectDir: '' }))}>清除</button>}
            </div>
          </div>
          <p className="settings-hint">配置后，新建项目时填写项目名称会自动把目录补全为「默认项目目录\项目名称」，仍可手动修改；未配置时目录保持留空。</p>
        </form>}
        {tab === 'logs' && <>
          <div className="validation-setting"><div><label htmlFor="ai-request-logging">记录 AI 请求日志</label><p>默认开启，记录请求时间、模型、响应状态和耗时；关闭后停止新增记录。</p></div><label className="switch"><input id="ai-request-logging" type="checkbox" checked={form.requestLogging ?? true} disabled={busy || !loaded} onChange={(e) => setForm({ ...form, requestLogging: e.target.checked })} /><span className="slider" /><span className="switch-state">{form.requestLogging === false ? '已关闭' : '已开启'}</span></label></div>
          <div className="validation-setting"><div><label htmlFor="publish-request-logging">记录发布请求日志</label><p>默认开启，实时记录构建、打包、Git 推送与附件上传阶段、脚本输出和耗时。</p></div><label className="switch"><input id="publish-request-logging" type="checkbox" checked={publishLogging} disabled={busy || !publishLogLoaded} onChange={(e) => setPublishLogging(e.target.checked)} /><span className="slider" /><span className="switch-state">{publishLogging ? '已开启' : '已关闭'}</span></label></div>
          <p className="settings-hint">开关修改完成后，点击右下角「保存设置」统一保存。</p>
          <div className="segmented request-log-kind" role="group" aria-label="请求日志类型">{[['ai', 'AI 请求'], ['publish', '发布请求']].map(([id, label]) => <button key={id} type="button" aria-pressed={logKind === id} className={logKind === id ? 'on' : ''} onClick={() => setLogKind(id)}>{label}</button>)}</div>
          <p className="settings-hint">{logKind === 'ai' ? 'AI 日志仅保存请求元数据，保留最近 500 条；不记录密钥、URL、需求正文和响应文案。' : '发布日志仅保存在本机，保留最近 2000 条（最多约 512 KB）；记录阶段、累计/阶段耗时、脚本输出及结果，隐藏常见密钥字段。关闭后停止新增，已有记录保留。'}每 2 秒刷新。</p>
          {logKind === 'ai' ? <div className="ai-log-terminal" role="region" aria-label="AI 请求日志" tabIndex={0}><pre>{logError || (logs.length ? logs.slice().reverse().map((entry) => '[' + new Date(entry.time).toLocaleString('zh-CN', { hour12: false }) + '] ' + entry.requestId + ' ' + ({ request: 'SEND', response: 'RESPONSE', complete: 'DONE', error: 'ERROR' }[entry.phase]) + ' ' + entry.format + ' model=' + entry.model + (entry.reasoningEffort ? ' reasoning=' + entry.reasoningEffort : '') + (entry.status ? ' HTTP ' + entry.status : '') + ' +' + entry.elapsedMs + 'ms').join('\n') : '$ 暂无请求日志，生成提交文案后将显示请求与耗时。')}</pre></div>
          : <div className="ai-log-terminal publish-log-terminal" role="region" aria-label="发布请求日志" tabIndex={0}><pre>{publishLogError || (publishLogs.length ? publishLogs.slice().reverse().map(entry => '[' + new Date(entry.time).toLocaleString('zh-CN', { hour12: false }) + '] ' + entry.requestId + ' ' + entry.project + ' ' + ({ request: '开始', stage_start: '阶段开始', stage_complete: '阶段完成', output: '输出', progress: '执行中', complete: '成功', error: '失败' }[entry.phase]) + ' · ' + entry.stage + ' · 累计 ' + (entry.elapsedMs / 1000).toFixed(1) + 's' + (entry.durationMs !== undefined ? ' · 阶段 ' + (entry.durationMs / 1000).toFixed(1) + 's' : '') + (entry.text ? '\n  ' + entry.text : '')).join('\n') : '$ 暂无发布日志，通过项目的发布按钮运行脚本后，将实时显示阶段、输出和耗时。')}</pre></div>}
        </>}
        {tab === 'backup' && <>
          <p className="settings-hint">使用专用 GitHub / GitLab 仓库保存配置、全部需求、历史和参考图片。</p>
          <RemoteFields value={backup} change={(v) => setBackup({ ...backup, ...v })} disabled={busy || !backupLoaded} />
          <div className="validation-setting"><div><label htmlFor="backup-auto">自动同步 · 每 1 分钟</label><p>默认关闭，可手动同步或按需开启；已保存的开关设置继续生效。</p></div><label className="switch"><input id="backup-auto" type="checkbox" checked={backup.autoSync} disabled={busy || !backupLoaded} onChange={(e) => setBackup({ ...backup, autoSync: e.target.checked })} /><span className="slider" /><span className="switch-state">{backup.autoSync ? '已开启' : '已关闭'}</span></label></div>
          <p className="settings-hint">AI 配置（含供应商、URL、模型和密钥）与私钥文件不上传。备份文件中的 workspace 可作为完整工作区导入。</p>
          <div className="settings-actions"><button className="btn" disabled={busy || !backupLoaded || !backup.url || status.running} onClick={() => perform(async () => { const saved = await bridge.saveBackupSettings!(backup); if (!saved.ok) return saved; setSavedBackup(fingerprint(backup)); const r = await bridge.syncBackup!(); setStatus(r.status); return r; }, '备份同步完成')}>立即同步</button><button className="btn" disabled={busy || !backupLoaded || !backup.url || !bridge.testRemote} onClick={() => perform(() => bridge.testRemote!(backup), '备份仓库连接成功')}>测试连接</button></div>
          <div className="settings-actions"><button className="btn" disabled={busy || !backupLoaded || !backup.url || status.running || !bridge.importBackup} onClick={() => setImportConfirm(true)}><Download size={16} />从远端导入</button></div>
          <p className="settings-hint">导入会读取远端备份，补充缺失项目、需求与历史；相同 ID 保留本机内容。导入前保留本机恢复副本，不上传本机数据。</p>
          <p className="backup-status" role="status">{!backupLoaded ? '同步备份仅桌面版可用' : status.running ? '正在同步…' : status.error ? '同步失败：' + status.error : status.lastSuccess ? '最近同步：' + new Date(status.lastSuccess).toLocaleString('zh-CN') : '尚未同步'}</p>
        </>}
        {tab === 'memory' && <form onSubmit={(e) => { e.preventDefault(); if (!busy && !saving && tabReady) void saveAndFinish(); }}>
          <MemorySettingsPanel value={memory} change={setMemory} info={memoryInfo} disabled={busy || !memoryLoaded} error={memoryError} notify={notify} />
        </form>}
        {tab === 'data' && <DataSettings project={project} notify={notify} onArchived={onArchived} onExport={onExport} />}
      </div>
      {message && <p className={'settings-message' + (messageKind === 'err' ? ' err' : '')} role={messageKind === 'err' ? 'alert' : 'status'}>{message}</p>}
      <div className="settings-footer"><button className="btn open-config-dir" disabled={busy || !bridge.openConfigDir} title={bridge.openConfigDir ? '从资源管理器打开当前配置与数据目录' : '仅桌面版可用'} onClick={() => perform(() => bridge.openConfigDir!(), '已打开配置目录')}><FolderOpen />打开配置目录</button>{tab !== 'data' && tab !== 'server' && <button className="btn primary" disabled={busy || saving || !tabReady} onClick={() => void saveAndFinish()}>{saving ? '保存中…' : '保存设置'}</button>}</div>
      {importConfirm && <div className="overlay"><div className="dialog" role="dialog" aria-modal="true" aria-labelledby="remote-import-title"><div className="dialog-head"><h2 id="remote-import-title">从远端导入备份</h2></div><p>将先保存当前备份仓库设置，再读取所选分支的备份。仅补充本机缺失内容，相同 ID 的项目设置与需求保留本机版本；远端执行锁不会恢复。</p><p>导入前的本机工作区会保存在数据目录的 before-remote-import.json 中。</p>{message && <p role="alert">{message}</p>}<div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => setImportConfirm(false)}>取消</button><button className="btn primary" disabled={busy || saving || status.running} onClick={() => void importRemoteBackup()}>{busy ? '正在导入…' : '确认导入'}</button></div></div></div>}
      {leaveConfirm && <div className="overlay"><div className="dialog" role="dialog" aria-modal="true" aria-labelledby="unsaved-settings-title"><div className="dialog-head"><h2 id="unsaved-settings-title">设置尚未保存</h2></div><p>存在未保存的设置，是否保存后返回项目菜单？</p>{message && <p role="alert">{message}</p>}<div className="dialog-actions"><button className="btn" disabled={busy || saving} onClick={() => setLeaveConfirm(false)}>继续编辑</button><button className="btn" disabled={busy || saving} onClick={onLeave}>放弃更改</button><button className="btn primary" disabled={busy || saving || (backupDirty && status.running)} onClick={() => void saveAllAndLeave()}>{busy || saving ? '保存中…' : '保存并返回'}</button></div></div></div>}
  </section>;
});
