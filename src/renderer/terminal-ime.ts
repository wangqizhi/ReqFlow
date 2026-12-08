import type { Terminal } from '@xterm/xterm';

export interface TerminalIMEController {
  acceptKey(event: KeyboardEvent): boolean;
  dispose(): void;
}

type PendingImeKey = {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  beforeValue: string;
  handled: boolean;
  timer: ReturnType<typeof setTimeout>;
};

export function imeControlSequence(code: string, shiftKey: boolean, applicationCursorKeys: boolean): string {
  switch (code) {
    case 'Backspace': return '\x7f';
    case 'Enter':
    case 'NumpadEnter': return '\r';
    case 'Space': return ' ';
    case 'Tab': return shiftKey ? '\x1b[Z' : '\t';
    case 'Escape': return '\x1b';
    case 'Delete': return '\x1b[3~';
    case 'ArrowUp': return applicationCursorKeys ? '\x1bOA' : '\x1b[A';
    case 'ArrowDown': return applicationCursorKeys ? '\x1bOB' : '\x1b[B';
    case 'ArrowRight': return applicationCursorKeys ? '\x1bOC' : '\x1b[C';
    case 'ArrowLeft': return applicationCursorKeys ? '\x1bOD' : '\x1b[D';
    case 'Home': return applicationCursorKeys ? '\x1bOH' : '\x1b[H';
    case 'End': return applicationCursorKeys ? '\x1bOF' : '\x1b[F';
    case 'PageUp': return '\x1b[5~';
    case 'PageDown': return '\x1b[6~';
    default: return '';
  }
}

// Replace xterm's textarea-diffing CompositionHelper for interactive terminals.
// On Windows WebView2, Chinese IMEs (Microsoft Pinyin, WeChat Input, Sogou,
// etc.) can fire regular keyCodes during composition, emit keyCode 229 for
// punctuation or control keys outside composition, and mutate stale textarea
// contents via TSF, causing leaked pinyin, extra spaces, dropped Backspace, or
// duplicated commits.
export function attachTerminalIME(terminal: Terminal): TerminalIMEController {
  const root = terminal.element;
  const textarea = terminal.textarea;
  if (!root || !textarea) {
    return { acceptKey: () => true, dispose() {} };
  }

  const compositionView = root.querySelector<HTMLElement>('.composition-view');
  let disposed = false;
  let composing = false;
  let blockedKeyDown = false;
  let handledByKeyPress = false;
  let pendingImeKey: PendingImeKey | null = null;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  let recentCommitText = '';
  let recentCommitTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelPendingImeKey = () => {
    if (!pendingImeKey) return;
    pendingImeKey.handled = true;
    clearTimeout(pendingImeKey.timer);
    pendingImeKey = null;
  };

  const scheduleClearTextarea = () => {
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
      clearTimer = undefined;
      if (!disposed && !composing && textarea.value) {
        textarea.value = '';
      }
    }, 0);
  };

  const send = (data: string) => {
    if (disposed || !data || terminal.options.disableStdin) return;
    terminal.input(data, true);
  };

  const hideCompositionView = () => {
    if (!compositionView) return;
    compositionView.classList.remove('active');
    compositionView.textContent = '';
  };

  const syncPosition = (showView: boolean) => {
    if (disposed) return;
    const screen = root.querySelector<HTMLElement>('.xterm-screen');
    if (!screen || terminal.cols <= 0 || terminal.rows <= 0) return;
    const buffer = terminal.buffer.active;
    const row = buffer.baseY + buffer.cursorY - buffer.viewportY;
    if (row < 0 || row >= terminal.rows) return;
    const cellWidth = screen.clientWidth / terminal.cols;
    const cellHeight = screen.clientHeight / terminal.rows;
    if (!cellWidth || !cellHeight) return;
    const col = Math.min(Math.max(0, buffer.cursorX), Math.max(0, terminal.cols - 1));
    const left = col * cellWidth;
    const top = row * cellHeight;
    if (showView && compositionView) {
      const theme = terminal.options.theme;
      compositionView.style.left = `${left}px`;
      compositionView.style.top = `${top}px`;
      compositionView.style.height = `${cellHeight}px`;
      compositionView.style.lineHeight = `${cellHeight}px`;
      compositionView.style.maxWidth = `${Math.max(cellWidth, screen.clientWidth - left)}px`;
      compositionView.style.overflow = 'hidden';
      compositionView.style.fontFamily = terminal.options.fontFamily || '';
      compositionView.style.fontSize = `${terminal.options.fontSize || 13}px`;
      compositionView.style.background = theme?.background || '#1c1917';
      compositionView.style.color = theme?.foreground || '#e7e5e4';
      compositionView.style.borderBottom = `1px solid ${theme?.cursor || theme?.foreground || '#a8a29e'}`;
    }
    const viewRect = showView && compositionView ? compositionView.getBoundingClientRect() : null;
    const width = Math.max(viewRect?.width || 0, 1);
    const height = Math.max(viewRect?.height || cellHeight, 1);
    textarea.style.left = `${Math.min(left, Math.max(0, screen.clientWidth - 1))}px`;
    textarea.style.top = `${top}px`;
    textarea.style.width = `${width}px`;
    textarea.style.height = `${height}px`;
    textarea.style.lineHeight = `${height}px`;
  };

  const onCompositionStart = (event: Event) => {
    if (event.target !== textarea) return;
    event.stopImmediatePropagation();
    cancelPendingImeKey();
    clearTimeout(clearTimer);
    clearTimer = undefined;
    clearTimeout(recentCommitTimer);
    recentCommitTimer = undefined;
    recentCommitText = '';
    composing = true;
    if (terminal.options.scrollOnUserInput && terminal.buffer.active.baseY !== terminal.buffer.active.viewportY) {
      terminal.scrollToBottom();
    }
    if (compositionView) {
      compositionView.textContent = '';
      compositionView.classList.add('active');
    }
    syncPosition(true);
  };

  const onCompositionUpdate = (event: Event) => {
    if (event.target !== textarea) return;
    event.stopImmediatePropagation();
    const comp = event as CompositionEvent;
    if (!composing) {
      composing = true;
      compositionView?.classList.add('active');
    }
    if (compositionView) {
      compositionView.textContent = comp.data || '';
    }
    syncPosition(true);
  };

  const onCompositionEnd = (event: Event) => {
    if (event.target !== textarea) return;
    event.stopImmediatePropagation();
    const comp = event as CompositionEvent;
    composing = false;
    cancelPendingImeKey();
    hideCompositionView();
    const committed = typeof comp.data === 'string' ? comp.data : '';
    if (committed) {
      recentCommitText = committed;
      clearTimeout(recentCommitTimer);
      recentCommitTimer = setTimeout(() => {
        recentCommitText = '';
        recentCommitTimer = undefined;
      }, 0);
      send(committed);
    }
    scheduleClearTextarea();
  };

  const onInput = (event: Event) => {
    if (event.target !== textarea) return;
    const inputEvent = event as InputEvent;
    const inputType = inputEvent.inputType || '';
    if (
      composing ||
      inputEvent.isComposing ||
      inputType === 'insertCompositionText' ||
      inputType === 'insertFromComposition' ||
      inputType === 'deleteCompositionText'
    ) {
      event.stopImmediatePropagation();
      return;
    }
    if (inputType === 'insertFromPaste') {
      scheduleClearTextarea();
      return;
    }
    if (inputType === 'deleteContentBackward') {
      if (pendingImeKey && !pendingImeKey.handled) {
        event.stopImmediatePropagation();
        cancelPendingImeKey();
        send('\x7f');
        scheduleClearTextarea();
      }
      return;
    }
    if (inputType === 'insertText') {
      event.stopImmediatePropagation();
      if (handledByKeyPress) {
        scheduleClearTextarea();
        return;
      }
      const text = inputEvent.data || '';
      cancelPendingImeKey();
      if (text && text === recentCommitText) {
        recentCommitText = '';
        scheduleClearTextarea();
        return;
      }
      if (text) {
        send(text);
      }
      scheduleClearTextarea();
    }
  };

  const onBlur = () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = undefined;
      if (disposed || document.activeElement === textarea) return;
      composing = false;
      blockedKeyDown = false;
      handledByKeyPress = false;
      cancelPendingImeKey();
      hideCompositionView();
      if (textarea.value) textarea.value = '';
    }, 0);
  };

  const onFocus = () => {
    clearTimeout(blurTimer);
    blurTimer = undefined;
  };

  root.addEventListener('compositionstart', onCompositionStart, true);
  root.addEventListener('compositionupdate', onCompositionUpdate, true);
  root.addEventListener('compositionend', onCompositionEnd, true);
  root.addEventListener('input', onInput, true);
  textarea.addEventListener('blur', onBlur);
  textarea.addEventListener('focus', onFocus);
  const renderSub = terminal.onRender(() => {
    if (composing) syncPosition(true);
  });

  const acceptKey = (event: KeyboardEvent): boolean => {
    const isProcessKey = event.keyCode === 229 || event.key === 'Process';
    const isImeEvent = composing || event.isComposing || isProcessKey;

    if (event.type === 'keydown') {
      handledByKeyPress = false;
      if (isImeEvent) {
        blockedKeyDown = true;
        if (!composing && !event.isComposing && isProcessKey) {
          cancelPendingImeKey();
          syncPosition(false);
          const beforeValue = textarea.value;
          const pending: PendingImeKey = {
            code: event.code,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            metaKey: event.metaKey,
            shiftKey: event.shiftKey,
            beforeValue,
            handled: false,
            timer: setTimeout(() => {
              if (disposed || pending.handled || composing) return;
              if (pendingImeKey === pending) pendingImeKey = null;
              const afterValue = textarea.value;
              if (afterValue !== pending.beforeValue) {
                if (afterValue.length > pending.beforeValue.length && afterValue.startsWith(pending.beforeValue)) {
                  send(afterValue.slice(pending.beforeValue.length));
                } else if (afterValue.length < pending.beforeValue.length) {
                  send('\x7f');
                } else if (afterValue) {
                  send(afterValue);
                }
                scheduleClearTextarea();
                return;
              }
              if (!pending.ctrlKey && !pending.altKey && !pending.metaKey) {
                const sequence = imeControlSequence(pending.code, pending.shiftKey, !!terminal.modes?.applicationCursorKeysMode);
                if (sequence) send(sequence);
              }
            }, 0),
          };
          pendingImeKey = pending;
        }
        return false;
      }
      blockedKeyDown = false;
      return true;
    }

    if (event.type === 'keypress') {
      if (isImeEvent || blockedKeyDown) return false;
      handledByKeyPress = true;
      return true;
    }

    if (event.type === 'keyup') {
      const wasBlocked = isImeEvent || blockedKeyDown;
      blockedKeyDown = false;
      handledByKeyPress = false;
      return !wasBlocked;
    }

    return true;
  };

  return {
    acceptKey,
    dispose() {
      disposed = true;
      cancelPendingImeKey();
      clearTimeout(clearTimer);
      clearTimeout(blurTimer);
      clearTimeout(recentCommitTimer);
      root.removeEventListener('compositionstart', onCompositionStart, true);
      root.removeEventListener('compositionupdate', onCompositionUpdate, true);
      root.removeEventListener('compositionend', onCompositionEnd, true);
      root.removeEventListener('input', onInput, true);
      textarea.removeEventListener('blur', onBlur);
      textarea.removeEventListener('focus', onFocus);
      renderSub.dispose();
    },
  };
}
