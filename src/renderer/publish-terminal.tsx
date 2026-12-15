import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { bridge, type TerminalSession, type TerminalPeer } from './api';
import { agentLogOnly, agentName } from './assignment';
import { Check, ExternalLink, Minus, Maximize2, Minimize2, RefreshCw, X } from './icons';
import { useTerminalClipboard } from './terminal-clipboard';
import { attachTerminalIME } from './terminal-ime';

// REQ-369：聊天模式下终端配色跟随当前界面主题（经典/奶油/暗色），普通模式保持原有深色终端
const DEFAULT_TERMINAL_THEME: ITheme = {
  background: '#1c1917',
  foreground: '#e7e5e4',
  cursor: '#a8a29e',
  selectionBackground: '#57534e',
};

function chatTerminalTheme(): ITheme {
  const mode = typeof document !== 'undefined' ? document.documentElement.dataset.theme : '';
  if (mode === 'dark') {
    return {
      background: '#1e1e1f',
      foreground: '#d4d4d4',
      cursor: '#d0611f',
      cursorAccent: '#1e1e1f',
      selectionBackground: '#3a2a1f',
      black: '#1e1e1f',
      red: '#f14c4c',
      green: '#4ec98a',
      yellow: '#e0b54a',
      blue: '#6aa9ff',
      magenta: '#c586c0',
      cyan: '#4ec9b0',
      white: '#cccccc',
      brightBlack: '#8b8b8b',
      brightRed: '#f48771',
      brightGreen: '#73d99f',
      brightYellow: '#f2cc60',
      brightBlue: '#8cc0ff',
      brightMagenta: '#d6a0d1',
      brightCyan: '#6ee7d4',
      brightWhite: '#f0f0f0',
    };
  }
  if (mode === 'cream') {
    return {
      background: '#f8f1e2',
      foreground: '#3a2e1f',
      cursor: '#b4500f',
      cursorAccent: '#f8f1e2',
      selectionBackground: '#f3d3a5',
      black: '#3a2e1f',
      red: '#b42318',
      green: '#2e6f40',
      yellow: '#9a6700',
      blue: '#1e4ea1',
      magenta: '#6e3482',
      cyan: '#0f6b7d',
      white: '#6b5b45',
      brightBlack: '#7b6a54',
      brightRed: '#c92a2a',
      brightGreen: '#2f855a',
      brightYellow: '#b7791f',
      brightBlue: '#2b6cb0',
      brightMagenta: '#805ad5',
      brightCyan: '#0b7285',
      brightWhite: '#3a2e1f',
    };
  }
  return {
    background: '#faf9f7',
    foreground: '#1c1917',
    cursor: '#c2410c',
    cursorAccent: '#faf9f7',
    selectionBackground: '#fed7aa',
    black: '#1c1917',
    red: '#b91c1c',
    green: '#15803d',
    yellow: '#a16207',
    blue: '#1d4ed8',
    magenta: '#7e22ce',
    cyan: '#0e7490',
    white: '#57534e',
    brightBlack: '#78716c',
    brightRed: '#dc2626',
    brightGreen: '#16a34a',
    brightYellow: '#ca8a04',
    brightBlue: '#2563eb',
    brightMagenta: '#9333ea',
    brightCyan: '#0891b2',
    brightWhite: '#1c1917',
  };
}

function resolveTerminalTheme(chatThemed?: boolean): ITheme {
  return chatThemed ? chatTerminalTheme() : DEFAULT_TERMINAL_THEME;
}

const settingKey = 'reqflow-lab-terminal';
const settingEvent = 'reqflow-terminal-changed';
function readSetting() { try { return localStorage.getItem(settingKey) === 'true'; } catch { return false; } }
function subscribe(listener: () => void) {
  window.addEventListener(settingEvent, listener);
  window.addEventListener('storage', listener);
  return () => { window.removeEventListener(settingEvent, listener); window.removeEventListener('storage', listener); };
}
let terminalLoaded = false;
let terminalSaving = false;
async function loadTerminalSetting() {
  if (terminalLoaded || !bridge.getTerminalSetting) return;
  terminalLoaded = true;
  try {
    const r = await bridge.getTerminalSetting();
    if (!r.ok) throw Error('读取 Terminal 设置失败');
    if (terminalSaving) return;
    if (r.settings) localStorage.setItem(settingKey, String(r.settings.enabled));
    else await bridge.saveTerminalSetting?.(readSetting());
    window.dispatchEvent(new Event(settingEvent));
  } catch { terminalLoaded = false; }
}
export function useTerminalSetting(): [boolean, (enabled: boolean) => Promise<void>] {
  useEffect(() => { void loadTerminalSetting(); }, []);
  const enabled = useSyncExternalStore(subscribe, readSetting);
  return [enabled, async value => {
    terminalSaving = true;
    const result = await bridge.saveTerminalSetting?.(value);
    if (result && !result.ok) throw Error(result.error || '无法保存 Terminal 设置');
    localStorage.setItem(settingKey, String(value));
    window.dispatchEvent(new Event(settingEvent));
  }];
}

type PublishSession = Pick<TerminalSession, 'running' | 'step' | 'startedAt' | 'endedAt' | 'idle'> & { result: { ok: boolean; output?: string; error?: string } | null };
function elapsedTime(start: number, end: number) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return (seconds >= 3600 ? String(Math.floor(seconds / 3600)).padStart(2, '0') + ':' : '') + String(Math.floor(seconds / 60) % 60).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}
type TerminalLayout = { expanded: boolean; onToggle(): void };

function TerminalLayoutButton({ expanded, onToggle }: TerminalLayout) {
  const label = expanded ? '恢复底部终端' : '最大化到聊天区';
  return <button type="button" className="icon-btn" aria-label={label} title={label} onClick={onToggle}>
    {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
  </button>;
}

function useTerminalRenderer(xterm: { current: Terminal | null }, enabled: boolean, runId: string) {
  useEffect(() => {
    const terminal = xterm.current;
    if (!enabled || !terminal) return;
    let addon: WebglAddon | undefined;
    try {
      addon = new WebglAddon();
      addon.onContextLoss(() => addon?.dispose());
      terminal.loadAddon(addon);
    } catch {
      addon?.dispose();
      return;
    }
    return () => addon?.dispose();
  }, [xterm, enabled, runId]);
}

export function PublishTerminal({ runId, project, session, onClose, onDetach, tabs, chatThemed = false, gpuEnabled = false, layout }: { runId: string; project: string; session: PublishSession; tabs?: ReactNode; chatThemed?: boolean; gpuEnabled?: boolean; layout?: TerminalLayout; onClose?(): void; onDetach?(): Promise<void> }) {
  const container = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const veilApi = useRef<{ show(): void; hide(): void } | null>(null);
  const detachingRef = useRef(false);
  const current = useRef(session);
  current.current = session;
  const [readError, setReadError] = useState('');
  const xterm = useRef<Terminal>(null);
  const { bind, message: copyMessage, onContextMenu, onMouseDown, onMouseUp } = useTerminalClipboard(xterm);
  const [detachError, setDetachError] = useState(''), [detaching, setDetaching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!session.running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [session.running, session.startedAt]);
  async function detach() {
    if (!onDetach || detaching) return;
    detachingRef.current = true;
    veilApi.current?.show();
    setDetaching(true); setDetachError('');
    try { await onDetach(); } catch (error: any) { setDetachError(error.message || '无法打开独立终端'); }
    finally {
      detachingRef.current = false;
      setDetaching(false);
      veilApi.current?.hide();
    }
  }
  useLayoutEffect(() => {
    const content = container.current!, overlay = veil.current!;
    let veilHideTimer: ReturnType<typeof setTimeout> | undefined;
    // Keep the opaque veil on top for the whole gesture. The terminal stays
    // hidden until xterm has reflowed and painted at the settled size, so a
    // maximize (or a continuous drag-resize) never exposes an intermediate
    // frame or an old canvas stretched to the new box.
    const showVeil = () => {
      clearTimeout(veilHideTimer);
      content.style.visibility = 'hidden';
      overlay.style.visibility = 'visible';
      overlay.style.opacity = '1';
    };
    const hideVeil = () => {
      if (detachingRef.current) return;
      content.style.visibility = '';
      overlay.style.opacity = '0';
      clearTimeout(veilHideTimer);
      veilHideTimer = setTimeout(() => {
        if (!detachingRef.current && overlay.isConnected && overlay.style.opacity === '0') overlay.style.visibility = 'hidden';
      }, 180);
    };
    veilApi.current = { show: showVeil, hide: hideVeil };
    showVeil();
    const terminal = new Terminal({
      convertEol: true, disableStdin: true, cursorBlink: false, scrollback: 5000, screenReaderMode: true,
      fontFamily: '"Cascadia Code", Consolas, "Microsoft YaHei", monospace', fontSize: 12,
      theme: resolveTerminalTheme(chatThemed),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(content);
    xterm.current = terminal;
    const selectionSub = bind(terminal);
    let disposed = false, timer: ReturnType<typeof setTimeout>, offset = 0;
    let cycleTimer: ReturnType<typeof setTimeout> | undefined, drainTimer: ReturnType<typeof setTimeout> | undefined, frame = 0;
    let renderSub: { dispose(): void } | undefined, renderFallback: ReturnType<typeof setTimeout> | undefined;
    let generation = 0, replayReady = false;
    let stableWidth = 0, stableHeight = 0, stableSince = 0, cycleStarted = 0;
    const paintAt = (ticket: number) => {
      if (disposed || ticket !== generation || !replayReady) return;
      if (!content.clientWidth || !content.clientHeight) return;
      renderSub?.dispose(); renderSub = undefined;
      clearTimeout(renderFallback); clearTimeout(drainTimer);
      let done = false, painted = false;
      const finish = () => {
        if (done || disposed || ticket !== generation) return;
        done = true;
        renderSub?.dispose(); renderSub = undefined;
        clearTimeout(renderFallback);
        // Two frames after xterm's own paint: the canvas is complete before
        // the veil is faded out, so the reveal is a clean transition.
        frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => {
          if (disposed || ticket !== generation) return;
          setLoading(false);
          hideVeil();
        }); });
      };
      const paint = () => {
        if (disposed || ticket !== generation || done || painted) return;
        painted = true;
        renderSub?.dispose();
        clearTimeout(renderFallback);
        renderSub = terminal.onRender(finish);
        fit.fit();
        terminal.refresh(0, terminal.rows - 1);
        renderFallback = setTimeout(finish, 250);
      };
      // Let every queued write (replay or live output) finish parsing before
      // reflowing, so the reveal always shows the complete log.
      drainTimer = setTimeout(paint, 400);
      terminal.write('', () => { clearTimeout(drainTimer); paint(); });
    };
    // Wait for the container to keep its size for a full beat. This also
    // absorbs the successive WM_SIZE reports a Windows maximize emits.
    const waitForSettledSize = () => {
      const ticket = ++generation;
      showVeil();
      setLoading(true);
      clearTimeout(cycleTimer); clearTimeout(drainTimer); clearTimeout(renderFallback); cancelAnimationFrame(frame);
      renderSub?.dispose(); renderSub = undefined;
      cycleStarted = performance.now();
      stableWidth = 0; stableHeight = 0; stableSince = cycleStarted;
      const tick = () => {
        if (disposed || ticket !== generation) return;
        const at = performance.now(), width = content.clientWidth, height = content.clientHeight;
        if (!width || !height) { clearTimeout(cycleTimer); cycleTimer = setTimeout(tick, 50); return; }
        if (width !== stableWidth || height !== stableHeight) {
          stableWidth = width; stableHeight = height; stableSince = at;
        }
        const stableFor = at - stableSince, aliveFor = at - cycleStarted;
        // Keep the veil up for at least one Windows maximize animation, so a
        // trailing WM_SIZE cannot make the content flash back for a few frames.
        if (stableFor < 360 || aliveFor < 360) {
          clearTimeout(cycleTimer);
          cycleTimer = setTimeout(tick, Math.max(20, Math.min(50, 360 - aliveFor, 360 - stableFor)));
          return;
        }
        paintAt(ticket);
      };
      clearTimeout(cycleTimer);
      cycleTimer = setTimeout(tick, 50);
    };
    const resize = new ResizeObserver(waitForSettledSize);
    resize.observe(content);
    window.addEventListener('resize', waitForSettledSize);
    fit.fit();
    terminal.writeln(current.current.idle ? '终端已就绪，启动项目发布后将在这里显示输出。' : '发布 · ' + project);
    const poll = async () => {
      let streamRunning = false;
      try {
        const output = await bridge.getPublishOutput!(runId, offset);
        if (disposed) return;
        if (!output.ok) throw Error(output.error || '无法读取发布输出');
        setReadError('');
        if (output.truncated) terminal.writeln('\r\n…（前文已截断）…');
        if (output.data) terminal.write(Uint8Array.from(atob(output.data), char => char.charCodeAt(0)));
        offset = output.offset;
        streamRunning = output.started && !output.done;
      } catch (error: any) {
        if (disposed) return;
        setReadError(error.message || '无法读取发布输出');
      }
      if (disposed) return;
      if (!replayReady) { replayReady = true; waitForSettledSize(); }
      if (!current.current.running && !streamRunning) {
        const result = current.current.result;
        if (offset === 0 && result?.output) terminal.write(result.output);
        if (!current.current.idle) terminal.writeln('\r\n' + (result?.ok ? '发布完成' : '发布失败：' + (result?.error || '执行失败')));
        return;
      }
      timer = setTimeout(poll, 250);
    };
    if (current.current.idle) { replayReady = true; waitForSettledSize(); } else void poll();
    return () => {
      disposed = true; generation++;
      clearTimeout(timer); clearTimeout(cycleTimer); clearTimeout(drainTimer); clearTimeout(renderFallback); clearTimeout(veilHideTimer);
      cancelAnimationFrame(frame); renderSub?.dispose(); resize.disconnect(); window.removeEventListener('resize', waitForSettledSize); selectionSub.dispose(); terminal.dispose();
      veilApi.current = null;
      xterm.current = null;
    };
  }, [runId, project]);
  useTerminalRenderer(xterm, gpuEnabled, runId);
  useEffect(() => {
    const applyTheme = () => { if (xterm.current) xterm.current.options.theme = resolveTerminalTheme(chatThemed); };
    applyTheme();
    if (!chatThemed) return;
    const observer = new MutationObserver(applyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [chatThemed]);
  return <section className="publish-terminal" aria-label="终端" aria-busy={session.running || loading || detaching} data-run-id={runId}>
    <header><strong>Terminal · {project}</strong>
      {!session.idle && <span className={'terminal-indicator ' + (session.running ? 'running' : session.result?.ok ? 'success' : 'failure')} aria-label={session.running ? '发布运行中' : session.result?.ok ? '发布成功' : '发布失败'}>{session.running ? <RefreshCw size={14} className="terminal-spinner" /> : session.result?.ok ? <Check size={14} /> : <X size={14} />}</span>}
      <span className="terminal-status" role="status">{copyMessage || detachError || readError || (session.idle ? '就绪 · 等待发布' : session.running ? '运行中 · ' + (session.step || '准备发布…') : session.result?.ok ? '发布完成' : '发布失败')}</span>
      {!session.idle && <time className="terminal-elapsed" aria-label={session.running ? '运行时间' : '总用时'} dateTime={'PT' + Math.max(0, Math.floor(((session.endedAt || now) - session.startedAt) / 1000)) + 'S'}>{session.running ? '运行 ' : '用时 '}{elapsedTime(session.startedAt, session.endedAt || now)}</time>}
      {layout && <TerminalLayoutButton {...layout} />}
      {onDetach && <button className="icon-btn" aria-label="在独立窗口打开终端" title="在独立窗口打开终端" disabled={detaching} onClick={() => void detach()}>{layout ? <ExternalLink size={16} /> : <Maximize2 size={16} />}</button>}
      {onClose && <button className="icon-btn" aria-label="收起终端" title="收起终端" onClick={onClose}><Minus size={16} /></button>}</header>{tabs}
    <div className="publish-terminal-body" onContextMenuCapture={onContextMenu} onMouseDownCapture={onMouseDown} onMouseUp={onMouseUp}>
      <div className="publish-terminal-content" ref={container} />
      <div className="terminal-loading" ref={veil} role="status" aria-hidden={!loading && !detaching}>
        <RefreshCw size={20} className="terminal-loading-spinner" /><span>{detaching ? '正在打开独立终端…' : '正在加载终端…'}</span>
      </div>
    </div>
  </section>;
}

export function PublishTerminalWindow({ runId, tabs }: { runId: string; tabs?: ReactNode }) {
  const [session, setSession] = useState<TerminalSession | null>(null), [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await bridge.getPublishTerminal?.(runId);
        if (cancelled) return;
        if (!result?.ok || !result.session) throw Error(result?.error || '终端会话不可用');
        setSession(result.session); setError(''); document.title = 'Terminal · ' + result.session.project;
      } catch (e: any) { if (!cancelled) setError(e.message); }
      finally { if (!cancelled) timer = setTimeout(poll, 250); }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [runId]);
  return <div className="publish-terminal-window">{error && <p className="terminal-window-error" role="alert">{error}</p>}{session ? <PublishTerminal tabs={tabs} runId={runId} project={session.project} session={session} /> : <div className="terminal-loading" role="status"><RefreshCw size={20} className="terminal-loading-spinner" /><span>{error ? '正在重试…' : '正在加载终端…'}</span></div>}</div>;
}

// Interactive agent sessions use the same dock as publish output, but remain
// alive in the backend while the user switches projects or collapses the dock.
// REQ-205：会话产生过输出后连续静默超过该时长且未结束，视为可能在等待用户输入。
export const AGENT_INPUT_IDLE_MS = 45000;
export function agentNeedsInput(done: boolean | undefined, idleMs: number | undefined) {
  return !done && (idleMs || 0) >= AGENT_INPUT_IDLE_MS;
}
export function AgentTerminal({ runId, project, agent, onClose, onMinimize, onDetach, onState, tabs, chatThemed = false, gpuEnabled = false, layout }: { runId: string; project: string; agent: string; tabs?: ReactNode; chatThemed?: boolean; gpuEnabled?: boolean; layout?: TerminalLayout; onMinimize?(): void; onClose?(): void | Promise<void>; onDetach?(): Promise<void>; onState?(state: { needsInput: boolean; done: boolean }): void }) {
  // ZCode 使用只读任务日志；DeepSeek Harness 由后端嵌入的聊天客户端提供交互终端
  const logOnly = agentLogOnly(agent);
  const container = useRef<HTMLDivElement>(null);
  const historyScroll = useRef<HTMLDivElement>(null);
  const historySize = useRef<HTMLDivElement>(null);
  const historyView = useRef<HTMLPreElement>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const xterm = useRef<Terminal>(null);
  const { bind, message: copyMessage, onContextMenu, onMouseDown, onMouseUp } = useTerminalClipboard(xterm);
  const [stopping, setStopping] = useState(false);
  // REQ-212：最大化到独立窗口时不中断会话，窗口关闭后主界面恢复停靠终端。
  const [detaching, setDetaching] = useState(false);
  async function detach() {
    if (!onDetach || detaching) return;
    setDetaching(true);
    try { await onDetach(); } catch (e: any) { setError(e.message || '无法打开独立终端'); }
    finally { setDetaching(false); }
  }
  const reportState = useRef(onState);
  reportState.current = onState;
  const activate = useRef<(() => void) | null>(null);
  useEffect(() => {
    let disposed = false, finishedSession = false, offset = 0, timer: ReturnType<typeof setTimeout>;
    let inputQueue = Promise.resolve(), pendingInput = 0;
    let reportedNeedsInput: boolean | undefined, reportedDone: boolean | undefined;
    const terminal = new Terminal({ cols: 100, rows: 24, windowsPty: logOnly ? {} : { backend: 'conpty' },
      disableStdin: logOnly, cursorBlink: !logOnly, scrollback: 5000, fontSize: 13, screenReaderMode: false, fontFamily: 'Consolas, "Microsoft YaHei", monospace', theme: resolveTerminalTheme(chatThemed) });
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(container.current!);
    const ime = logOnly ? null : attachTerminalIME(terminal);
    xterm.current = terminal;
    const selectionSub = bind(terminal, ime?.acceptKey);
    // Use a single scrollbar for normal scrollback and alternate-screen snapshots.
    const scrollbar = historyScroll.current!, spacer = historySize.current!;
    let syncingTop = -1;
    const frames: string[] = [];
    let historyLength = 0, previousFrame = '', selectedFrame: number | null = null;
    const history = historyView.current!;
    const showHistory = (index: number | null) => {
      const frame = index === null ? undefined : frames[index];
      history.hidden = frame === undefined;
      if (frame !== undefined && history.textContent !== frame) history.textContent = frame;
    };
    const setScrollGeometry = (height: number, top: number, overflow: boolean) => {
      const nextHeight = `${height}px`;
      if (spacer.style.height !== nextHeight) spacer.style.height = nextHeight;
      if (Math.abs(scrollbar.scrollTop - top) > 1) { syncingTop = top; scrollbar.scrollTop = top; }
      const tabIndex = overflow ? 0 : -1;
      if (scrollbar.tabIndex !== tabIndex) scrollbar.tabIndex = tabIndex;
    };
    const syncScroll = () => {
      const buffer = terminal.buffer.active;
      const range = scrollbar.clientHeight;
      if (buffer.type === 'alternate') {
        const frame = Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(row)?.translateToString(true) || '').join('\n');
        if (frame !== previousFrame) {
          if (previousFrame) {
            frames.push(previousFrame);
            historyLength += previousFrame.length;
          }
          while (historyLength > 512 * 1024 || frames.length > 1000) {
            historyLength -= frames.shift()!.length;
            if (selectedFrame !== null) selectedFrame = Math.max(0, selectedFrame - 1);
          }
          previousFrame = frame;
        }
        if (range) setScrollGeometry(range * (frames.length + 1), (selectedFrame ?? frames.length) * range, frames.length > 0);
        showHistory(selectedFrame);
      } else if (range) {
        selectedFrame = null;
        showHistory(null);
        const line = range / Math.max(1, terminal.rows);
        setScrollGeometry(range + buffer.baseY * line, buffer.viewportY * line, buffer.baseY > 0);
      }
    };
    const scrollHistory = () => {
      const { scrollTop, clientHeight } = scrollbar;
      if (!clientHeight) return;
      const programmatic = Math.abs(scrollTop - syncingTop) <= 1;
      syncingTop = -1;
      if (programmatic) return;
      if (terminal.buffer.active.type === 'alternate') {
        const index = Math.round(scrollTop / clientHeight);
        selectedFrame = index < frames.length ? index : null;
        showHistory(selectedFrame);
      } else terminal.scrollToLine(Math.round(scrollTop * Math.max(1, terminal.rows) / clientHeight));
    };
    scrollbar.addEventListener('scroll', scrollHistory);
    const scrollSub = terminal.onScroll(syncScroll);
    const writeSub = terminal.onWriteParsed(syncScroll);
    const report = (message: string) => { if (!disposed) setError(message); };
    // Replay at the original grid before allowing a new window to resize the PTY.
    let replaying = !logOnly, frame = 0, lastGrid = '', focusPending = true;
    let settle: ReturnType<typeof setTimeout>;
    const fitVisible = () => {
      if (disposed || replaying || !container.current?.clientWidth || !container.current.clientHeight) return;
      const dims = fit.proposeDimensions();
      if (!dims || dims.rows < 2 || dims.cols < 2) return;
      const cols = Math.min(500, dims.cols), rows = Math.min(200, dims.rows);
      const grid = cols + 'x' + rows;
      if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows);
      terminal.refresh(0, rows - 1);
      syncScroll();
      if (focusPending && !logOnly && !finishedSession) terminal.focus();
      focusPending = false;
      if (finishedSession || logOnly || grid === lastGrid) return;
      lastGrid = grid;
      // Serialize with keystrokes so a delayed resize cannot undo a newer one.
      inputQueue = inputQueue.then(async () => {
        if (disposed || finishedSession || grid !== lastGrid) return;
        const result = await bridge.resizeAgent?.(runId, cols, rows);
        if (!result?.ok) throw Error(result?.error || '终端尺寸同步失败');
      }).catch(e => { if (grid === lastGrid) { lastGrid = ''; report(e.message); } });
    };
    activate.current = () => {
      focusPending = true;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitVisible);
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(settle);
      settle = setTimeout(fitVisible, 80);
    });
    observer.observe(container.current!);
    const input = terminal.onData(data => {
      if (logOnly || finishedSession) return;
      if (selectedFrame !== null) { selectedFrame = null; syncScroll(); }
      if (pendingInput + data.length > 256 * 1024) {
        report('终端输入积压，请稍后重试');
        return;
      }
      pendingInput += data.length;
      inputQueue = inputQueue.then(async () => {
        if (finishedSession) return;
        const result = await bridge.writeAgent?.(runId, data);
        if (!result?.ok) throw Error(result?.error || '终端输入失败');
      }).catch(e => report(e.message)).finally(() => { pendingInput -= data.length; });
    });
    const poll = async () => {
      try {
        const r = await bridge.readAgent!(runId, offset, 64 * 1024);
        if (disposed) return;
        if (!r.ok) throw Error(r.error || '读取终端失败');
        // Schedule the next read only after xterm parses this chunk.
        if (r.truncated && offset !== 0) { terminal.reset(); replaying = !logOnly; }
        if (replaying && r.cols && r.rows) terminal.resize(r.cols, r.rows);
        if (r.data) {
          const bytes = Uint8Array.from(atob(r.data), c => c.charCodeAt(0));
          await new Promise<void>(resolve => terminal.write(bytes, resolve));
          if (disposed) return;
        }
        offset = r.offset || 0;
        const finished = !!r.done;
        finishedSession = finished;
        if (r.more) { timer = setTimeout(() => void poll(), 0); return; }
        if (replaying) { replaying = false; fitVisible(); }
        const needsInput = !logOnly && agentNeedsInput(finished, r.idleMs);
        setDone(previous => previous === finished ? previous : finished);
        setWaiting(previous => previous === needsInput ? previous : needsInput);
        // 仅在状态变化时上报，避免高频轮询触发整页重渲染
        if (needsInput !== reportedNeedsInput || finished !== reportedDone) {
          reportedNeedsInput = needsInput; reportedDone = finished;
          reportState.current?.({ needsInput, done: finished });
        }
        if (finished) { terminal.options.disableStdin = true; terminal.options.cursorBlink = false; return; }
      } catch (e: any) { report(e.message); }
      if (!disposed) timer = setTimeout(() => void poll(), 100);
    };
    void poll();
    return () => {
      disposed = true; activate.current = null; cancelAnimationFrame(frame); clearTimeout(settle);
      clearTimeout(timer); observer.disconnect(); scrollbar.removeEventListener('scroll', scrollHistory); scrollSub.dispose(); writeSub.dispose(); input.dispose(); selectionSub.dispose(); ime?.dispose(); terminal.dispose(); xterm.current = null;
    };
  }, [runId]);
  useTerminalRenderer(xterm, gpuEnabled, runId);
  useEffect(() => { activate.current?.(); }, [runId, layout?.expanded, gpuEnabled]);
  useEffect(() => {
    const applyTheme = () => { if (xterm.current) xterm.current.options.theme = resolveTerminalTheme(chatThemed); };
    applyTheme();
    if (!chatThemed) return;
    const observer = new MutationObserver(applyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [chatThemed]);
  async function close() {
    setStopping(true);
    try { await onClose?.(); }
    catch (e: any) { setError(e.message); }
    finally { setStopping(false); }
  }
  return <section className="publish-terminal" aria-label={agent + (logOnly ? ' 任务日志' : ' 交互终端')} data-run-id={runId}>
    <header>
      <strong>Terminal · {project} · {agent}</strong>
      <span className={'terminal-status' + (waiting && !done ? ' waiting' : '')} role="status">{copyMessage || error || (done ? '会话已结束' : logOnly ? '任务执行日志 · 不支持输入 · 结果以待验证回写为准' : waiting ? '可能等待输入，请在终端处理交互' : '可在终端输入，与 ' + agent + ' 沟通')}</span>
      {layout && <TerminalLayoutButton {...layout} />}
      {onDetach && <button className="icon-btn" aria-label={'在独立窗口打开 ' + agent + ' 终端'} title="在独立窗口打开终端" disabled={detaching} onClick={() => void detach()}>{layout ? <ExternalLink size={16} /> : <Maximize2 size={16} />}</button>}
      {onMinimize && <button className="icon-btn" aria-label={'收起 ' + agent + ' 终端'} title="收起终端" onClick={onMinimize}><Minus size={16} /></button>}
      {onClose && <button className="icon-btn" aria-label={'关闭 ' + agent + ' 终端'} title="停止进程并关闭终端" disabled={stopping || detaching} onClick={() => void close()}><X size={16} /></button>}
    </header>
    {tabs}
    <div className="publish-terminal-body" onContextMenuCapture={onContextMenu} onMouseDownCapture={onMouseDown} onMouseUp={onMouseUp}>
      <div className="publish-terminal-content agent-terminal-content" ref={container} />
      <pre className="agent-history-view" ref={historyView} hidden />
      <div className="agent-history-scroll" ref={historyScroll} role="region" aria-label="Agent 执行历史滚动条" tabIndex={-1}><div ref={historySize} /></div>
    </div>
  </section>;
}

export function TerminalWindow({ runId, project, agent }: { runId: string; project: string; agent: string }) {
  const [peers, setPeers] = useState<TerminalPeer[]>([{ runId, agent }]);
  const [active, setActive] = useState(runId);
  const [projectName, setProjectName] = useState(project);
  const peerRevision = useRef(0);
  useEffect(() => {
    let disposed = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const revision = peerRevision.current;
      try {
        const published = agent ? undefined : await bridge.getPublishTerminal?.(runId);
        const result = agent ? await bridge.agentTerminalStatus?.(runId) : published;
        if (!disposed && revision === peerRevision.current && result?.ok) {
          if (result.peers) setPeers(result.peers);
          if (published?.session?.project) setProjectName(published.session.project);
        }
      } catch { /* Keep the existing tabs while the backend reconnects. */ }
      finally { if (!disposed) timer = setTimeout(poll, 500); }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [runId, agent]);
  async function closeTab(peerId: string) {
    const result = await bridge.dismissAgent?.(peerId);
    if (!result?.ok) throw Error(result?.error || '无法停止终端进程');
    peerRevision.current++;
    const status = agent ? await bridge.agentTerminalStatus?.(runId) : await bridge.getPublishTerminal?.(runId);
    if (!status?.ok) throw Error(status?.error || '无法同步终端标签');
    const remaining = (status.peers ?? []).filter(peer => peer.runId !== peerId);
    if (agent && !remaining.length) {
      const closed = await bridge.closeAgentTerminal?.(runId);
      if (!closed?.ok) throw Error(closed?.error || '无法关闭终端窗口');
    }
    setPeers(remaining);
  }
  const selected = peers.find(peer => peer.runId === active) || peers[0];
  const tabs = <div className="terminal-tabs" role="tablist" aria-label="终端会话">{peers.map(peer => <button key={peer.runId} className="terminal-tab" role="tab" aria-selected={selected?.runId === peer.runId} onClick={() => setActive(peer.runId)}>{peer.agent ? agentName(peer.agent) : '发布'}</button>)}</div>;
  return <div className="terminal-group-window">{selected && <div key={selected.runId} className="terminal-window-panel" role="tabpanel" aria-label={selected.agent ? agentName(selected.agent) : '发布'}>
    {selected.agent
      ? <div className="publish-terminal-window"><AgentTerminal runId={selected.runId} project={projectName} agent={agentName(selected.agent)} tabs={tabs} onClose={() => closeTab(selected.runId)} /></div>
      : <PublishTerminalWindow runId={selected.runId} tabs={tabs} />}
  </div>}</div>;
}
