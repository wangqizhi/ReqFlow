import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const built = await esbuild.build({
  entryPoints: [path.join(root, 'src/renderer/terminal-ime.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  target: 'es2022',
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
const { attachTerminalIME, imeControlSequence } = mod;

// Minimal DOM event target supporting capture/bubble order like a browser.
class MockNode {
  constructor(tag, parent = null) {
    this.tag = tag;
    this.parent = parent;
    this.children = [];
    this.value = '';
    this.textContent = '';
    this.style = {};
    this.clientWidth = 800;
    this.clientHeight = 360;
    this._classes = new Set();
    this.classList = {
      add: name => this._classes.add(name),
      remove: name => this._classes.delete(name),
      contains: name => this._classes.has(name),
    };
    this._listeners = { capture: new Map(), bubble: new Map() };
    if (parent) parent.children.push(this);
  }
  getBoundingClientRect() {
    return { width: this.textContent.length * 8, height: 18 };
  }
  addEventListener(type, fn, capture = false) {
    const bucket = capture ? this._listeners.capture : this._listeners.bubble;
    const list = bucket.get(type) || [];
    list.push(fn);
    bucket.set(type, list);
  }
  removeEventListener(type, fn, capture = false) {
    const bucket = capture ? this._listeners.capture : this._listeners.bubble;
    const list = bucket.get(type) || [];
    bucket.set(type, list.filter(item => item !== fn));
  }
  querySelector(selector) {
    if (selector === '.composition-view') return this.children.find(c => c._classes.has('composition-view')) || null;
    if (selector === '.xterm-screen') return this.children.find(c => c._classes.has('xterm-screen')) || null;
    return null;
  }
  dispatch(type, props = {}) {
    const event = {
      type,
      target: this,
      stoppedImmediate: false,
      defaultPrevented: false,
      stopImmediatePropagation() { this.stoppedImmediate = true; },
      preventDefault() { this.defaultPrevented = true; },
      ...props,
    };
    const chain = [];
    for (let node = this; node; node = node.parent) chain.unshift(node);
    for (const node of chain) {
      for (const fn of [...(node._listeners.capture.get(type) || [])]) {
        fn(event);
        if (event.stoppedImmediate) return event;
      }
    }
    for (const node of chain.slice().reverse()) {
      for (const fn of [...(node._listeners.bubble.get(type) || [])]) {
        fn(event);
        if (event.stoppedImmediate) return event;
      }
    }
    return event;
  }
}

function createHarness() {
  const rootEl = new MockNode('div');
  const screen = new MockNode('div', rootEl);
  screen.classList.add('xterm-screen');
  const compositionView = new MockNode('div', rootEl);
  compositionView.classList.add('composition-view');
  const textarea = new MockNode('textarea', rootEl);

  const sent = [];
  const xtermNativeHits = [];
  let customHandler = null;
  let scrolledToBottom = 0;

  // Simulate xterm.js listeners registered BEFORE attachTerminalIME.
  textarea.addEventListener('compositionstart', () => xtermNativeHits.push('compositionstart'));
  textarea.addEventListener('compositionupdate', () => xtermNativeHits.push('compositionupdate'));
  textarea.addEventListener('compositionend', () => xtermNativeHits.push('compositionend'));
  textarea.addEventListener('input', e => xtermNativeHits.push(`input:${e.inputType}:${e.data || ''}`), true);

  const terminal = {
    element: rootEl,
    textarea,
    cols: 100,
    rows: 20,
    options: {
      disableStdin: false,
      scrollOnUserInput: true,
      fontFamily: 'Consolas, monospace',
      fontSize: 13,
      theme: { background: '#1e1e1f', foreground: '#d4d4d4', cursor: '#d0611f' },
    },
    modes: { applicationCursorKeysMode: false },
    buffer: { active: { baseY: 0, viewportY: 0, cursorX: 4, cursorY: 2 } },
    input(data) { sent.push(data); },
    scrollToBottom() { scrolledToBottom++; },
    onRender() { return { dispose() {} }; },
    attachCustomKeyEventHandler(fn) { customHandler = fn; },
  };

  const ime = attachTerminalIME(terminal);
  terminal.attachCustomKeyEventHandler(ime.acceptKey);

  // Helper simulating xterm's _keyDown / _keyPress / _keyUp routing.
  const key = (type, props) => {
    const ev = { type, key: '', code: '', keyCode: 0, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, ...props };
    return customHandler(ev);
  };

  return { rootEl, screen, compositionView, textarea, sent, xtermNativeHits, terminal, ime, key, getScrolled: () => scrolledToBottom };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 15));

// 1. Composition with Backspace + retype + Space commit + trailing keypress suppression + deferred textarea clear.
{
  const h = createHarness();
  globalThis.document = { activeElement: h.textarea };
  assert.equal(h.key('keydown', { key: 'Process', code: 'KeyN', keyCode: 229 }), false);
  h.textarea.dispatch('compositionstart', { data: '' });
  assert.equal(h.compositionView.classList.contains('active'), true);
  assert.equal(h.compositionView.style.background, '#1e1e1f');
  h.textarea.value = "ni'hao";
  h.textarea.dispatch('compositionupdate', { data: "ni'hao" });
  assert.equal(h.compositionView.textContent, "ni'hao");
  // Ordinary Backspace keyCode during composition must stay with IME.
  assert.equal(h.key('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8 }), false);
  h.textarea.value = "ni'ha";
  h.textarea.dispatch('compositionupdate', { data: "ni'ha" });
  assert.equal(h.key('keydown', { key: 'o', code: 'KeyO', keyCode: 79 }), false);
  h.textarea.value = "ni'hao";
  h.textarea.dispatch('compositionupdate', { data: "ni'hao" });
  // Commit with Space (keyCode 32) followed by trailing keypress(' ').
  assert.equal(h.key('keydown', { key: ' ', code: 'Space', keyCode: 32 }), false);
  h.textarea.value = '你好';
  h.textarea.dispatch('compositionend', { data: '你好' });
  assert.equal(h.key('keypress', { key: ' ', code: 'Space', keyCode: 32 }), false);
  assert.equal(h.key('keyup', { key: ' ', code: 'Space', keyCode: 32 }), false);
  // Duplicate insertText right after compositionend must be suppressed.
  h.textarea.dispatch('input', { inputType: 'insertText', data: '你好', isComposing: false });
  assert.deepEqual(h.sent, ['你好']);
  assert.equal(h.compositionView.classList.contains('active'), false);
  await tick();
  assert.equal(h.textarea.value, '');
  assert.deepEqual(h.xtermNativeHits, []);
  h.ime.dispose();
}

// 2. Partial continuous commit (nihaoma -> 你好 + immediately composing ma -> 吗).
{
  const h = createHarness();
  h.textarea.dispatch('compositionstart', { data: '' });
  h.textarea.value = "ni'hao'ma";
  h.textarea.dispatch('compositionupdate', { data: "ni'hao'ma" });
  h.textarea.value = '你好';
  h.textarea.dispatch('compositionend', { data: '你好' });
  h.textarea.dispatch('compositionstart', { data: '' });
  h.textarea.value = '你好ma';
  h.textarea.dispatch('compositionupdate', { data: 'ma' });
  h.textarea.value = '你好吗';
  h.textarea.dispatch('compositionend', { data: '吗' });
  await tick();
  assert.deepEqual(h.sent, ['你好', '吗']);
  assert.equal(h.textarea.value, '');
  h.ime.dispose();
}

// 3. Cancelled composition (Escape or Backspace to empty) sends nothing.
{
  const h = createHarness();
  h.textarea.dispatch('compositionstart', { data: '' });
  h.textarea.value = "d'd'd";
  h.textarea.dispatch('compositionupdate', { data: "d'd'd" });
  assert.equal(h.key('keydown', { key: 'Escape', code: 'Escape', keyCode: 27 }), false);
  h.textarea.value = '';
  h.textarea.dispatch('compositionend', { data: '' });
  assert.equal(h.key('keyup', { key: 'Escape', code: 'Escape', keyCode: 27 }), false);
  await tick();
  assert.deepEqual(h.sent, []);
  h.ime.dispose();
}

// 4. Direct Chinese punctuation via keyCode 229 + insertText, and repeated punctuation.
{
  const h = createHarness();
  assert.equal(h.key('keydown', { key: 'Process', code: 'Comma', keyCode: 229 }), false);
  h.textarea.value = '，';
  h.textarea.dispatch('input', { inputType: 'insertText', data: '，', isComposing: false });
  h.key('keyup', { key: ',', code: 'Comma', keyCode: 188 });
  assert.equal(h.key('keydown', { key: 'Process', code: 'Comma', keyCode: 229 }), false);
  h.textarea.value = '，，';
  h.textarea.dispatch('input', { inputType: 'insertText', data: '，', isComposing: false });
  h.key('keyup', { key: ',', code: 'Comma', keyCode: 188 });
  await tick();
  assert.deepEqual(h.sent, ['，', '，']);
  assert.equal(h.textarea.value, '');
  h.ime.dispose();
}

// 5. Non-composing keyCode 229 control keys (Backspace, Enter, Space, Arrows) are forwarded cleanly.
{
  const h = createHarness();
  assert.equal(h.key('keydown', { key: 'Process', code: 'Backspace', keyCode: 229 }), false);
  h.key('keyup', { key: 'Backspace', code: 'Backspace', keyCode: 8 });
  await tick();
  assert.equal(h.key('keydown', { key: 'Process', code: 'Enter', keyCode: 229 }), false);
  h.key('keyup', { key: 'Enter', code: 'Enter', keyCode: 13 });
  await tick();
  assert.equal(h.key('keydown', { key: 'Process', code: 'ArrowLeft', keyCode: 229 }), false);
  h.key('keyup', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 });
  await tick();
  // IME switch modifier (Ctrl+Space with 229) must NOT emit Space.
  assert.equal(h.key('keydown', { key: 'Process', code: 'Space', keyCode: 229, ctrlKey: true }), false);
  h.key('keyup', { key: ' ', code: 'Space', keyCode: 32, ctrlKey: true });
  await tick();
  assert.deepEqual(h.sent, ['\x7f', '\r', '\x1b[D']);
  h.ime.dispose();
}

// 6. Uppercase English Shift+A (handled by xterm keypress) must not be duplicated by insertText.
{
  const h = createHarness();
  assert.equal(h.key('keydown', { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true }), true);
  assert.equal(h.key('keypress', { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true }), true);
  h.textarea.value = 'A';
  h.textarea.dispatch('input', { inputType: 'insertText', data: 'A', isComposing: false });
  assert.equal(h.key('keyup', { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true }), true);
  await tick();
  assert.deepEqual(h.sent, []);
  assert.equal(h.textarea.value, '');
  h.ime.dispose();
}

// 7. Composition followed immediately by Chinese punctuation (nihao, -> 你好，).
{
  const h = createHarness();
  h.textarea.dispatch('compositionstart', { data: '' });
  h.textarea.dispatch('compositionupdate', { data: "ni'hao" });
  assert.equal(h.key('keydown', { key: 'Process', code: 'Comma', keyCode: 229 }), false);
  h.textarea.dispatch('compositionend', { data: '你好' });
  h.textarea.dispatch('input', { inputType: 'insertText', data: '，', isComposing: false });
  h.key('keyup', { key: ',', code: 'Comma', keyCode: 188 });
  await tick();
  assert.deepEqual(h.sent, ['你好', '，']);
  h.ime.dispose();
}

// 8. Control sequence mapping (normal vs application cursor mode).
assert.equal(imeControlSequence('ArrowUp', false, false), '\x1b[A');
assert.equal(imeControlSequence('ArrowUp', false, true), '\x1bOA');
assert.equal(imeControlSequence('Tab', true, false), '\x1b[Z');
assert.equal(imeControlSequence('KeyA', false, false), '');

console.log('PASS: 终端中文输入法（组字回退、提交键抑制、连续分段上屏、取消、标点、非组字229控制键、英文大写去重）全部通过。');
