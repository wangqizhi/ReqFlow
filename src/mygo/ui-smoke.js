(async () => {
  const checks = {};
  try {
  const waitFor = async (predicate, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw Error('UI check timed out after ' + lastAction + '; completed checks: ' + Object.keys(checks).join(','));
  };
  const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text);
  // 保存按钮在保存中会变成「保存中…」，等待时先确认按钮已恢复。
  const saveButtonReady = () => !!button('保存设置') && !button('保存设置').disabled;
  const leaveSaveReady = () => !!button('保存并返回') && !button('保存并返回').disabled;
  let lastAction = 'initialization';
  const click = async el => {
    if (!el) throw Error('UI control missing after ' + lastAction);
    lastAction = el.textContent.trim() || el.getAttribute('aria-label');
    el.click();
    await new Promise(resolve => setTimeout(resolve, 60));
  };
  let completionProject;
  await waitFor(() => document.querySelector('.desktop-app'));
  for (const channel of ['app:info', 'workspace:get', 'ai:settings:get', 'storage:status']) {
    const result = await window.mygo.call('ReqFlow.Invoke', channel, []);
    checks[channel] = { ok: !!result && result.ok !== false };
    if (channel === 'app:info') checks[channel] = { ok: result.version === __REQFLOW_VERSION__ && result.backend === 'go', version: result.version, backend: result.backend };
    if (channel === 'workspace:get') {
      checks[channel].count = result.state.projects.filter(p => !p.hidden).length;
      completionProject = result.state.projects.find(p => p.items.some(i => i.title === '完成说明UI检查'));
    }
  }
  const expected = checks['workspace:get'].count;
  await waitFor(() => document.querySelectorAll('.side-project[role="button"]').length === expected);
  const sidebarProjects = expected;
  const controls = document.querySelectorAll('.window-controls button').length;
  const dragRegion = getComputedStyle(document.querySelector('.window-bar')).getPropertyValue('--app-region').trim();
  const controlsDragRegion = getComputedStyle(document.querySelector('.window-controls')).getPropertyValue('--app-region').trim();
  const rightGap = innerWidth - document.querySelector('.window-close').getBoundingClientRect().right;
  checks.windowSpacing = { ok: Math.abs(rightGap - 8) < 1, rightGap };
  await click(document.querySelector('.window-controls [aria-label="最大化窗口"]'));
  const maximized = await window.reqflow.windowControl('isMaximized');
  await waitFor(() => document.querySelector('.window-controls [aria-label="还原窗口"]'));
  await click(document.querySelector('.window-controls [aria-label="还原窗口"]'));
  const restored = !(await window.reqflow.windowControl('isMaximized'));
  checks.mainWindowMaximize = { ok: maximized && restored };
  const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
  document.body.dispatchEvent(contextEvent);
  const contextInput = document.createElement('input');
  document.body.appendChild(contextInput);
  const inputContextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
  contextInput.dispatchEvent(inputContextEvent);
  const zoomBlocked = ['=', '+', '-', '_', '0'].every(key => !contextInput.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true })));
  const typingAllowed = contextInput.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
  contextInput.remove();
  checks.nativeContextMenuDisabled = { ok: contextEvent.defaultPrevented && inputContextEvent.defaultPrevented };
  checks.zoomShortcutsDisabled = { ok: zoomBlocked && typingAllowed };
  const wheel = ctrlKey => new WheelEvent('wheel', { ctrlKey, deltaY: 120, bubbles: true, cancelable: true });
  checks.wheelZoomDisabled = { ok: !document.body.dispatchEvent(wheel(true)) && document.body.dispatchEvent(wheel(false)) };
  // REQ-138：顶部窗口栏横贯主区整条且为拖动区
  const topBar = document.querySelector('.desktop-app .top');
  checks.topDragStrip = { ok: getComputedStyle(topBar).getPropertyValue('--app-region').trim() === 'drag' && Math.abs(topBar.getBoundingClientRect().width - document.querySelector('.main').getBoundingClientRect().width) < 1 };

  async function checkAIWorkspace() {
    // Exercise the production chat bridge and workspace with deterministic AI replies.
    const originalChat = window.reqflow.aiRequirements;
    const originalOpen = window.reqflow.openAIWorkspace;
    const originalProgress = window.reqflow.getAIRequirementProgress;
    const originalApply = window.reqflow.apply;
    const requests = [];
    const held = new Map();
    const markdownReply = '### 对话检查回复 2\n\n- **讨论要点**\n- `候选保留`';
    const chatDrafts = [
      { title: '校园蜂箱温度提醒', body: '检测育蜂箱的夜间低温并提醒管理员。', type: 'feature', priority: 'P1', criteria: ['夜间低温时显示提醒'] },
      { title: '电池回收登记', body: '待确认：启用范围。', type: 'feature', priority: 'P1', criteria: [] },
      { title: '', body: '待补充的正文', type: 'feature', priority: 'P2', criteria: [] },
    ];
    let referenceItem;
    let submitAttempts = 0;
    window.reqflow.apply = async (action, ...args) => {
      if (action.op !== 'aiCandidateSubmit') return originalApply(action, ...args);
      submitAttempts++;
      if (submitAttempts === 1) return { ok: false, error: '模拟写入失败' };
      const result = await originalApply(action, ...args);
      if (submitAttempts === 2 && result.ok) throw Error('模拟提交结果超时');
      return result;
    };
    window.reqflow.aiRequirements = async (...args) => {
      requests.push(args);
      const turn = requests.length;
      if (turn >= 2) await new Promise(resolve => held.set(turn, resolve));
      if (turn === 4) return { ok: false, error: '模拟回复失败' };
      if (turn === 1) {
        const workspace = await window.reqflow.getWorkspace();
        const project = workspace.state.projects.find(project => project.id === args[0]);
        referenceItem = project.items.find(item => item.title?.length >= 7 && item.body.trim().length >= 12);
        if (referenceItem) Object.assign(chatDrafts[2], { title: referenceItem.title, body: referenceItem.body });
      }
      const items = turn === 1 ? chatDrafts : turn === 3 ? args[6].slice().reverse()
        .map(item => item.title === chatDrafts[1].title ? { ...item, title: 'AI 建议标题', body: 'AI 修改的说明' } : item) : null;
      return { ok: true, reply: turn === 1 ? '第二条候选应在哪些项目启用？' : turn === 2 ? markdownReply : '对话检查回复 ' + turn, items,
        reasoning: '模型返回的思考摘要', toolCalls: [{ name: 'edit_requirement_drafts', operations: ['update'] }],
        model: { provider: 'UI Test', model: 'test-chat' }, sourceCounts: { overview: 2, images: args[4].length },
        usage: { capacity: 256000, contextTokens: 205000, inputTokens: 100, outputTokens: 20, tps: 10, compressedMessages: turn === 3 ? 2 : 0 } };
    };
    window.reqflow.getAIRequirementProgress = async id => requests.some(args => args[8] === id)
      ? { phase: 'reasoning', text: '正在比较两条需求的适用范围' } : {};
    try {
      const openChat = async () => {
        await click(document.querySelector('[aria-label="选择记录需求方式"]'));
        window.reqflow.openAIWorkspace = undefined;
        try { await click(button('AI 需求')); }
        finally { window.reqflow.openAIWorkspace = originalOpen; }
        const node = document.querySelector('.ai-requirements-dialog');
        await waitFor(() => !node.querySelector('.ai-chat-compose textarea').readOnly);
        return node;
      };
      let chat = await openChat();
      const input = () => chat.querySelector('.ai-chat-compose textarea');
      const rows = () => [...chat.querySelectorAll('.ai-candidate-row')];
      const field = name => chat.querySelector(`[data-field="${name}"]`);
      const closeChat = async () => {
        await click(chat.querySelector('[aria-label="关闭 AI 需求"]'));
        await waitFor(() => !document.querySelector('.ai-requirements-dialog'));
      };
      const type = async (control, text) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value').set.call(control, text);
        control.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 60));
      };
      const currentHistory = () => chat.querySelector('.ai-workspace-body .ai-chat-history');
      await waitFor(() => chat.querySelector('.ai-chat-context summary').textContent.includes('类'));
      const data = new DataTransfer();
      const image = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMr8AAAAASUVORK5CYII='), c => c.charCodeAt(0));
      data.items.add(new File([image], '聊天室.png', { type: 'image/png' }));
      input().dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      await waitFor(() => !!chat.querySelector('.ai-chat-compose img'));
      input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '中文' }));
      const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
      input().dispatchEvent(ime);
      checks.aiChatIME = { ok: !ime.defaultPrevented && requests.length === 0 };
      input().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
      const newline = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      input().dispatchEvent(newline);
      const sendKey = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      input().dispatchEvent(sendKey);
      checks.aiChatSendKeys = { ok: !newline.defaultPrevented && sendKey.defaultPrevented };
      const addButtons = () => [...chat.querySelectorAll('button[aria-label^="加入候选："]')];
      await waitFor(() => addButtons().length === 3 && !button('聊天历史').disabled);
      const initiallyEmpty = rows().length === 0;
      for (const control of addButtons()) await click(control);
      checks.aiChatProposals = { ok: initiallyEmpty && rows().length === 3 && addButtons().length === 0 };
      await click(rows()[1].querySelector('.ai-candidate-title'));
      const clarificationWithDraft = currentHistory().textContent.includes('第二条候选应在哪些项目启用？') &&
        field('body').value.includes('待确认：启用范围');
      await click(rows()[1].querySelector('input'));
      await click(button('待补充'));
      const filtered = rows().length === 2;
      await click(chat.querySelector('.ai-batch summary'));
      const scope = chat.querySelector('.ai-option-panel p').textContent.includes('2 条');
      await click(button('取消筛选结果勾选'));
      await click(chat.querySelector('[aria-label="筛选候选"] button'));
      const preservedSelection = rows()[0].querySelector('input').checked && !rows()[1].querySelector('input').checked && !rows()[2].querySelector('input').checked;
      await click(rows()[2].querySelector('input'));
      checks.aiChatFilterSelection = { ok: filtered && scope && preservedSelection };
      const plainMessage = '**先讨论图中细节**';
      await type(input(), plainMessage);
      await click(button('发送'));
      await waitFor(() => held.has(2));
      await waitFor(() => chat.querySelector('.ai-chat-progress-line')?.textContent === '正在比较两条需求的适用范围');
      checks.aiChatLiveProgress = { ok: getComputedStyle(chat.querySelector('.ai-chat-progress-line')).whiteSpace === 'nowrap' };
      const canEditWhileSending = !input().readOnly && input().value === '';
      await type(input(), '第一版暂存');
      await click(button('暂存下一条'));
      const revisedMessage = '第二条只对当前项目启用';
      await type(input(), revisedMessage);
      const noParallelRequest = requests.length === 2;
      held.get(2)();
      await waitFor(() => currentHistory().textContent.includes('对话检查回复 2'));
      const message = [...currentHistory().querySelectorAll('.ai-discussion.assistant')].at(-1);
      const previewOK = () => message.querySelector('h3')?.textContent === '对话检查回复 2' && !!message.querySelector('li strong') && !!message.querySelector('li code');
      const initiallyRendered = previewOK();
      await click(message.querySelector('button'));
      const rawOK = message.querySelector('.ai-discussion-source')?.textContent === markdownReply;
      await click(message.querySelector('button'));
      const userMessage = [...currentHistory().querySelectorAll('.ai-discussion.user')].find(node => node.textContent === plainMessage);
      checks.aiChatMarkdown = { ok: initiallyRendered && rawOK && previewOK() && userMessage?.textContent === plainMessage && !userMessage.querySelector('button, strong') };
      checks.aiChatProcess = { ok: message.querySelector('.ai-chat-trace')?.textContent.includes('模型返回的思考摘要') &&
        [...message.querySelectorAll('.ai-chat-trace')].some(trace => trace.textContent.includes('edit_requirement_drafts') && trace.textContent.includes('修改候选')) };
      await waitFor(() => held.has(3));
      checks.aiChatQueueOrder = { ok: canEditWhileSending && noParallelRequest &&
        requests[2][2] === revisedMessage && requests[2][3].at(-1).content === markdownReply };
      await type(field('body'), '手动填写：当前项目启用');
      held.get(3)();
      await waitFor(() => currentHistory().textContent.includes('对话检查回复 3') && !button('聊天历史').disabled);
      const chatRect = chat.querySelector('.ai-chat').getBoundingClientRect();
      const draftRect = chat.querySelector('.ai-drafts').getBoundingClientRect();
      const layoutOK = chatRect.right < draftRect.left && chat.querySelector('.ai-candidate-footer').getBoundingClientRect().bottom < innerHeight;
      const link = currentHistory().querySelector('.ai-discussion.assistant:last-child .ai-chat-change-link');
      await click(link);
      const review = chat.querySelector('.ai-review');
      const synchronized = link.textContent.includes('修改') && review.contains(document.activeElement) &&
        review.textContent.includes('AI 修改的说明') && review.textContent.includes('手动填写：当前项目启用') && field('body').value === '手动填写：当前项目启用';
      checks.aiChatClarification = { ok: clarificationWithDraft && synchronized && requests[1][6][1].id === requests[2][6][1].id };
      await type(input(), '关闭后恢复的输入');
      await closeChat();
      chat = await openChat();
      checks.aiChatDraftRecovery = { ok: input().value === '关闭后恢复的输入' && rows().length === 3 &&
        !!chat.querySelector('.ai-review') && currentHistory().textContent.includes('对话检查回复 3') };
      await click(button('采用 AI 版本'));
      await type(field('title'), '用户最终标题');
      await click(button('撤回本轮'));
      checks.aiChatRevert = { ok: field('body').value === '手动填写：当前项目启用' && field('title').value === '用户最终标题' && !chat.querySelector('.ai-review') };
      const usage = chat.querySelector('.ai-chat-context [aria-label="会话 Token 用量"]');
      await click(usage.parentElement.querySelector('summary'));
      checks.aiChatUsageRecovery = { ok: usage.parentElement.open && usage.textContent.includes('容量接近上限') &&
        usage.textContent.includes('输入 300 · 输出 60') && usage.textContent.includes('10.0 TPS') &&
        usage.textContent.includes('test-chat') && usage.textContent.includes('已压缩 2 条历史消息') };
      await click(button('聊天历史'));
      await waitFor(() => !!chat.querySelector('.ai-chat-history-entry'));
      await click(chat.querySelector('.ai-chat-history-entry'));
      await waitFor(() => chat.querySelector('[aria-label="历史消息"]').textContent.includes('对话检查回复 3'));
      checks.aiChatLocalHistory = { ok: chat.querySelectorAll('[aria-label="历史消息"] time').length === 6 && input().closest('[inert]') !== null };
      await click(button('返回会话'));
      await click(chat.querySelector('.ai-chat-context summary'));
      const imageToggle = () => [...chat.querySelectorAll('.ai-chat-source-row input')].at(-1);
      await click(imageToggle());
      await waitFor(() => !imageToggle().checked && !imageToggle().disabled && !button('发送').disabled);
      const preferences = await window.reqflow.getAIChatState(requests[0][0]);
      checks.aiChatSourceSettings = { ok: preferences.sources.images === false && !!requests[0][7] && chat.textContent.includes('来源 · 项目说明') };
      await click(chat.querySelector('.ai-chat-context summary'));
      await click(button('发送'));
      await waitFor(() => held.has(4));
      await type(input(), '失败后保留');
      await click(button('暂存下一条'));
      held.get(4)();
      await waitFor(() => currentHistory().textContent.includes('此消息未收到回复') && !button('聊天历史').disabled);
      checks.aiChatQueueFailure = { ok: requests.length === 4 && input().value === '失败后保留' && chat.textContent.includes('模拟回复失败') };
      await click(button('发送'));
      await waitFor(() => held.has(5));
      await type(input(), '关闭时保留暂存');
      await click(button('暂存下一条'));
      await closeChat();
      held.get(5)();
      chat = await openChat();
      checks.aiChatQueueClose = { ok: requests.length === 5 && input().value === '关闭时保留暂存' && chat.textContent.includes('已恢复暂存消息') };
      // Missing body links focus the exact editor field and preserve all selections.
      await click(rows()[0].querySelector('.ai-candidate-title'));
      await type(field('body'), '');
      await click(button('预览入池 · 2 条'));
      const invalidPreview = button('确认提交 · 2 条').disabled && !!button('填写正文');
      await click(button('填写正文'));
      const fieldFocused = document.activeElement === field('body');
      await type(field('body'), chatDrafts[0].body);
      await click(button('预览入池 · 2 条'));
      checks.aiChatMissingBody = { ok: invalidPreview && fieldFocused };
      const similarCard = [...chat.querySelectorAll('.ai-preview-card')].find(card => card.textContent.includes(referenceItem?.number || '___'));
      const similarButton = similarCard?.querySelector('.ai-match button');
      if (similarButton) {
        await click(similarButton);
        const originalVisible = chat.querySelector('.ai-original h5').textContent.includes(referenceItem.number);
        await click(button('返回入池预览'));
        checks.aiChatSimilarity = { ok: originalVisible && button('确认提交 · 2 条').disabled && similarCard.textContent.includes('标题相同') };
      } else checks.aiChatSimilarity = { ok: false, error: 'missing project match' };
      for (const checkbox of chat.querySelectorAll('.ai-similar input')) await click(checkbox);
      const beforeSave = await window.reqflow.getWorkspace();
      const totalBeforeSave = beforeSave.state.projects.find(project => project.id === requests[0][0]).items.length;
      await click(button('确认提交 · 2 条'));
      await waitFor(() => chat.querySelector('.ai-workspace-alerts')?.textContent.includes('提交失败'));
      const retainedAfterFailure = rows().length === 3 && chat.querySelectorAll('.ai-preview-card').length === 2;
      await click(button('确认提交 · 2 条'));
      await waitFor(() => submitAttempts === 2 && !button('确认提交 · 2 条')?.disabled && chat.querySelector('.ai-workspace-alerts')?.textContent.includes('提交失败'));
      await click(button('确认提交 · 2 条'));
      await waitFor(() => chat.querySelectorAll('.ai-candidate-receipts button').length === 2 && !chat.querySelector('.ai-candidate-receipts button').disabled, 10000);
      const afterSubmit = (await window.reqflow.getAIChatState(requests[0][0])).draft;
      checks.aiChatPartialSubmit = { ok: retainedAfterFailure && (submitAttempts === 3 || submitAttempts === 4) && afterSubmit.queued && afterSubmit.input === '关闭时保留暂存' &&
        afterSubmit.drafts.length === 1 && afterSubmit.drafts[0].item.title === '用户最终标题' && afterSubmit.messages.length >= 6,
      retainedAfterFailure, submitAttempts, queued: afterSubmit.queued, candidates: afterSubmit.drafts.length, messages: afterSubmit.messages.length };
      const saved = await window.reqflow.getWorkspace();
      const project = saved.state.projects.find(project => project.id === requests[0][0]);
      const receipt = chat.querySelector('.ai-candidate-receipts button');
      const number = receipt.textContent;
      await click(receipt);
      await waitFor(() => !document.querySelector('.ai-requirements-dialog'));
      checks.aiChatLocate = { ok: document.activeElement?.classList.contains('req-card') && document.activeElement?.querySelector('code')?.textContent === number };
      await click(button('数据看板'));
      await click(button('Token 消耗'));
      await click(document.querySelector('[aria-label="Token 消耗类型"] button:nth-child(2)'));
      const usageRows = Array.from(document.querySelectorAll('.token-usage-block > details tbody tr'));
      const workbenchRows = usageRows.filter(row => row.cells[3].textContent === 'test-chat');
      checks.aiChatCreationTokens = { ok: workbenchRows.length === 1 && workbenchRows[0].cells[0].textContent.includes(number) &&
        workbenchRows[0].cells[0].textContent.includes('同轮生成') && workbenchRows[0].cells[5].textContent === '120' &&
        usageRows.some(row => row.cells[3].textContent === 'reqflow-creation-ui' && row.cells[5].textContent === '202') };
      await click(button('返回项目'));
      const search = document.querySelector('[aria-label="搜索需求"]');
      await type(search, '');
      chat = await openChat();
      checks.aiRequirementChat = { ok: layoutOK && synchronized && rows().length === 1 && input().value === '关闭时保留暂存' &&
        requests[0][1] === 'chat' && requests[0][4][0].startsWith('data:image/png;base64,') && requests[0][5] === 'current' &&
        requests[1][4][0] === requests[0][4][0] && requests[1][5] === 'previous' && project.items.length === totalBeforeSave + 2 &&
        project.items.some(item => item.title === chatDrafts[0].title && item.status === 'ready') &&
        !project.items.some(item => item.title === '用户最终标题') };
      await click(chat.querySelector('[aria-label^="删除候选"]'));
      await click(button('确认删除'));
      await waitFor(() => rows().length === 0);
      checks.aiChatCandidateDeletion = { ok: currentHistory().textContent.includes('对话检查回复 3') };
      await closeChat();
      window.reqflowCheckAIWorkspaceLayout = async narrow => {
        await click([...document.querySelectorAll('.navtab')].find(node => node.textContent.startsWith('需求池')));
        const project = requests[0][0];
        const existing = (await window.reqflow.getAIChatState(project)).draft;
        const long = '导出报表时保留选中的日期范围。'.repeat(120);
        const candidates = Array.from({ length: 18 }, (_, index) => ({ selected: index === 1, item: {
          id: `layout-${index}`, title: `历史草稿 ${index + 1}`, body: long, type: 'feature', priority: 'P1', criteria: [long],
        } }));
        const saved = await window.reqflow.saveAIChatDraft(project, {
          id: 'legacy-layout', input: '保留发送前的输入', images: [],
          messages: [{ role: 'assistant', content: Array(24).fill(long).join('\n\n') }], drafts: candidates,
        });
        if (!saved.ok) throw Error(saved.error);
        try {
          chat = await openChat();
          await waitFor(() => rows().length === 18 && !chat.querySelector('.ai-send').disabled);
          const chatSection = input().closest('section');
          const candidateSection = chat.querySelector('.ai-candidate-pane');
          const list = candidateSection.querySelector('.ai-draft-list');
          const details = () => candidateSection.querySelector('.ai-candidate-detail');
          const detailButton = candidateSection.querySelector('.ai-candidate-footer button');
          const bottom = node => node.getBoundingClientRect().bottom;
          const accessible = node => bottom(node) <= innerHeight && node.getBoundingClientRect().top >= 0 && node.getBoundingClientRect().height > 0;
          const reachableInput = accessible(input()) && accessible(chat.querySelector('.ai-send'));
          if (narrow) await click(chat.querySelector('.ai-workspace-tabs button:last-child'));
          const reachableCandidate = accessible(detailButton) && list.clientHeight > 0 && list.scrollHeight > list.clientHeight;
          let retained = true;
          if (narrow) {
            await click(rows()[1].querySelector('.ai-candidate-title'));
            await type(field('body'), long + '编辑后的草稿正文');
            list.scrollTop = 120;
            details().scrollTop = 90;
            const listTop = list.scrollTop;
            const detailTop = details().scrollTop;
            await click(chat.querySelector('.ai-workspace-tabs button:first-child'));
            currentHistory().scrollTop = 100;
            const chatTop = currentHistory().scrollTop;
            await click(chat.querySelector('.ai-workspace-tabs button:last-child'));
            retained = retained && listTop > 0 && detailTop > 0 && list.scrollTop === listTop && details().scrollTop === detailTop &&
              field('body').value.endsWith('编辑后的草稿正文') && rows()[1].dataset.active === 'true';
            await click(chat.querySelector('.ai-workspace-tabs button:first-child'));
            retained = retained && chatTop > 0 && currentHistory().scrollTop === chatTop && input().value === '保留发送前的输入' && candidateSection.inert;
          }
          const contrast = (left, right) => {
            const light = color => color.match(/[\d.]+/g).slice(0, 3).map(v => Number(v) / 255)
              .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
              .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
            const levels = [light(left), light(right)].sort((a, b) => b - a);
            return (levels[0] + 0.05) / (levels[1] + 0.05);
          };
          const root = document.documentElement;
          const originalTheme = root.dataset.theme;
          const themes = [];
          try {
            for (const theme of ['classic', 'cream', 'dark']) {
              root.dataset.theme = theme;
              input().focus();
              await new Promise(resolve => setTimeout(resolve, 150));
              const inputStyle = getComputedStyle(input());
              const send = chat.querySelector('.ai-send');
              const sendStyle = getComputedStyle(send);
              const outline = inputStyle.outlineStyle !== 'none';
              const focused = document.activeElement === input();
              const documentFocused = document.hasFocus();
              const textContrast = contrast(inputStyle.color, inputStyle.backgroundColor);
              const buttonContrast = contrast(sendStyle.color, sendStyle.backgroundColor);
              const last = narrow ? send : detailButton;
              last.focus();
              last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
              const wrapped = document.activeElement === chat.querySelector('.dialog-head button');
              themes.push({ theme, outline, focused, documentFocused, textContrast, buttonContrast, wrapped });
            }
          } finally {
            if (originalTheme) root.dataset.theme = originalTheme;
            else delete root.dataset.theme;
          }
          const layout = narrow ? chatSection.getBoundingClientRect().left === candidateSection.getBoundingClientRect().left
            : chatSection.getBoundingClientRect().right < candidateSection.getBoundingClientRect().left;
          return { ok: layout && reachableInput && reachableCandidate && retained &&
            currentHistory().scrollHeight > currentHistory().clientHeight &&
            themes.every(theme => theme.outline && theme.textContrast >= 4.5 && theme.buttonContrast >= 4.5 && theme.wrapped),
          width: innerWidth, height: innerHeight, layout, reachableInput, reachableCandidate, retained, themes };
        } finally {
          if (document.querySelector('.ai-requirements-dialog')) await closeChat();
          await window.reqflow.saveAIChatDraft(project, existing || null);
        }
      };
    } finally {
      window.reqflow.aiRequirements = originalChat;
      window.reqflow.apply = originalApply;
      window.reqflow.getAIRequirementProgress = originalProgress;
    }
  }

  function checkPoolHeading() {
    const poolHead = document.querySelector('.stage-pool .chat-flow-stage-head');
    poolHead.style.width = '278px';
    const poolTitle = poolHead.querySelector('strong');
    const titleLines = document.createRange();
    titleLines.selectNodeContents(poolTitle);
    const batch = document.querySelector('.stage-pool .chat-flow-stage-body > :first-child.chat-flow-batch-bar button.primary');
    checks.chatPoolHeading = { ok: titleLines.getClientRects().length === 1 && poolHead.scrollWidth <= poolHead.clientWidth + 1 &&
      !!batch && !poolHead.querySelector('.chat-flow-batch-bar') };
    poolHead.style.width = '';
  }

  async function checkChatActions(input) {
    await waitFor(() => !input.disabled);
    const create = document.querySelector('.harness-composer [aria-label="创建需求"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '聊天直接创建检查');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !create.disabled);
    await click(create);
    await waitFor(() => !input.value && document.querySelector('.stage-pool')?.textContent.includes('聊天直接创建检查'));
    const directCard = [...document.querySelectorAll('.stage-pool .chat-flow-card')].find(el => el.textContent.includes('聊天直接创建检查'));
    await click(directCard.querySelector('.chat-flow-check'));
    checkPoolHeading();
    await click(directCard.querySelector('.chat-flow-check'));
    await click([...directCard.querySelectorAll('button')].find(el => el.textContent === '迁移'));
    await click(document.querySelector('.move-project-picker summary'));
    checks.chatDirectCreateAndMove = { ok: !!document.querySelector('.move-project-picker[open] button[aria-pressed="true"]') };
    await click(document.querySelector('.move-project-picker button[aria-pressed="true"]'));
    await click(button('确认迁移'));
    await waitFor(() => !document.querySelector('.dialog'));
    const moved = (await window.reqflow.getWorkspace()).state.projects.find(p => p.items.some(i => i.body === '聊天直接创建检查'));
    checks.chatDirectCreateAndMove.ok &&= !!moved && moved.id !== completionProject.id;

    const flowFilter = document.querySelector('.chat-flow-search input');
    function filterReview(value) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(flowFilter, value);
      flowFilter.dispatchEvent(new Event('input', { bubbles: true }));
    }
    filterReview('连续审阅UI检查');
    const reviewAction = label => [...document.querySelectorAll('.dialog button, .stage-verify button')].find(el => el.textContent === label);
    await waitFor(() => document.querySelector('.stage-verify .chat-flow-count')?.textContent === '3');
    await click(reviewAction('审阅'));
    await waitFor(() => document.querySelector('.review-content')?.textContent.includes('审阅说明1'));
    await click(reviewAction('下一个'));
    await waitFor(() => document.querySelector('.review-content')?.textContent.includes('审阅说明2'));
    await click(reviewAction('通过'));
    await waitFor(() => document.querySelector('.review-content')?.textContent.includes('审阅说明3'));
    await click(reviewAction('回退'));
    await click(reviewAction('取消'));
    await click(reviewAction('回退'));
    await click(reviewAction('退回需求池'));
    await waitFor(() => !document.querySelector('.dialog') && document.querySelector('.stage-verify .chat-flow-count')?.textContent === '1');
    const reviewed = (await window.reqflow.getWorkspace()).state.projects.find(p => p.id === completionProject.id).items;
    const reviewItem = n => reviewed.find(item => item.title === '连续审阅UI检查' + n);
    checks.chatReview = { ok: reviewItem(1).status === 'pending_verification' && !!reviewItem(2).archived && reviewItem(3).status === 'ready' };
    const verifyToggle = document.querySelector('.stage-verify .chat-flow-stage-toggle');
    if (verifyToggle.getAttribute('aria-expanded') !== 'true') await click(verifyToggle);
    const verifyBar = document.querySelector('.stage-verify .chat-flow-stage-body > .chat-flow-batch-bar:first-child');
    await click(verifyBar.querySelector('input'));
    await click(verifyBar.querySelector('.primary'));
    await click(button('确认通过'));
    await waitFor(() => !document.querySelector('.dialog') && document.querySelector('.stage-verify .chat-flow-count')?.textContent === '0');
    const after = (await window.reqflow.getWorkspace()).state.projects.find(p => p.id === completionProject.id);
    checks.chatBatchVerify = { ok: !!after.items.find(i => i.id === reviewItem(1).id)?.archived };
    // REQ-451：待验证卡片同行显示验证版本，窄面板下不产生新的换行
    filterReview('完成说明UI检查');
    const panel = document.querySelector('.chat-flow-panel');
    panel.style.width = '290px';
    await waitFor(() => !!document.querySelector('.stage-verify .chat-flow-card .chat-flow-ver'));
    const verifyCard = document.querySelector('.stage-verify .chat-flow-card');
    const verifyTop = verifyCard.querySelector('.chat-flow-card-top');
    const verifyCode = verifyTop.querySelector('code');
    const verifyVer = verifyTop.querySelector('.chat-flow-ver');
    checks.chatVerifyVersion = {
      ok: verifyVer.textContent.includes('v3.0.0') && verifyTop.scrollWidth <= verifyTop.clientWidth + 1 &&
        Math.abs(verifyVer.getBoundingClientRect().top - verifyCode.getBoundingClientRect().top) < 3,
      text: verifyVer.textContent,
    };
    panel.style.width = '';
    filterReview('');
  }

  async function checkEnterCreation(input) {
    const panel = document.querySelector('.chat-flow-panel');
    panel.style.width = '290px';
    const type = text => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const enter = options => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }));
    const findCard = text => [...panel.querySelectorAll('.chat-flow-card')].find(card => card.textContent.includes(text));
    const action = (card, label) => [...card.querySelectorAll('button')].find(btn => btn.textContent === label);
    const singleRow = card => {
      const row = card.querySelector('.chat-flow-card-actions');
      return !action(card, '编辑') && row.scrollWidth <= row.clientWidth + 1 &&
        [...row.querySelectorAll('button')].every(btn => Math.abs(btn.getBoundingClientRect().top - row.getBoundingClientRect().top) < 2);
    };
    const title = '回车创建发布说明检查';
    type(title);
    await waitFor(() => !document.querySelector('[aria-label="创建需求"]').disabled);
    const ignored = enter({ shiftKey: true }) && enter({ isComposing: true });
    enter({});
    await waitFor(() => !input.value && findCard(title));
    const receipt = () => [...document.querySelectorAll('.chat-direct-requirement')].find(el => el.textContent.includes(title));
    const card = findCard(title);
    const poolBox = receipt().querySelector('.chat-submitted-requirement');
    const poolBorder = getComputedStyle(poolBox).borderLeftColor;
    const poolStageOk = poolBox?.dataset.stage === 'pool' && !!poolBox.querySelector('.chat-req-stage-badge.stage-pool svg');
    checks.chatEnter = { ok: ignored && poolStageOk && !!action(receipt(), '删除') && singleRow(card) && !!action(card, '删除') };
    // REQ-452：聊天区顶部钉住项目背景与信息栏，支持收起/展开
    const pin = document.querySelector('.chat-project-pin');
    const feedRect = document.querySelector('.chat-feed').getBoundingClientRect();
    const pinAboveFeed = !!pin && pin.getBoundingClientRect().bottom <= feedRect.top + 2 && !document.querySelector('.chat-pane-head');
    await click(pin.querySelector('.chat-project-pin-toggle'));
    const pinCollapsedOk = !pin.querySelector('.chat-project-pin-body');
    await click(pin.querySelector('.chat-project-pin-toggle'));
    await waitFor(() => !!pin.querySelector('.chat-project-pin-body'));
    checks.chatProjectPin = { ok: pinAboveFeed && pinCollapsedOk && !!pin.querySelector('.chat-project-pin-desc') };
    // REQ-450：聊天模式需求池支持延迟与取消延迟，且窄面板保持单行操作区
    await click(action(card, '延迟'));
    await waitFor(() => !!action(findCard(title), '取消延迟'));
    const deferredSingleRow = singleRow(findCard(title)) && findCard(title).textContent.includes('延迟');
    await click(action(findCard(title), '取消延迟'));
    await waitFor(() => !!action(findCard(title), '延迟'));
    checks.chatPoolDefer = { ok: deferredSingleRow && !!action(findCard(title), '延迟') };
    await click(action(receipt(), '排期'));
    await waitFor(() => action(receipt(), '退回需求池') && receipt()?.querySelector('.chat-req-status-trail')?.textContent.includes('需求池 → 排期表'));
    const schedBox = receipt().querySelector('.chat-submitted-requirement');
    const schedBorder = getComputedStyle(schedBox).borderLeftColor;
    const schedStageOk = schedBox?.dataset.stage === 'schedule' && !!schedBox.querySelector('.chat-req-stage-badge.stage-schedule svg') &&
      schedBorder !== poolBorder && !!receipt().querySelector('.chat-req-status-trail')?.textContent.includes('需求池 → 排期表');
    await click(receipt().querySelector('.chat-req-item-title'));
    await waitFor(() => findCard(title) && action(findCard(title), '提交验证')?.disabled === false);
    checks.chatScheduleRow = { ok: singleRow(findCard(title)) && !!action(findCard(title), '详情') };
    // REQ-448：引导词变化后排期表展示过期警告并支持一键重新排期
    const wsBeforeGuide = await window.reqflow.getWorkspace();
    const guideRes = await window.reqflow.apply({ op: 'guidance', project: completionProject.id, text: '触发排期过期提示检查', expectedVersion: wsBeforeGuide.version });
    await click(document.querySelector('[aria-label="刷新数据"]'));
    await waitFor(() => !!panel.querySelector('.stage-schedule .chat-flow-stale-warning button'));
    const staleWarnVisible = !!panel.querySelector('.stage-schedule .chat-flow-stale-warning')?.textContent.includes('重新排期');
    await click(panel.querySelector('.stage-schedule .chat-flow-stale-warning button'));
    await waitFor(() => !panel.querySelector('.stage-schedule .chat-flow-stale-warning'));
    checks.chatScheduleStale = { ok: !!guideRes?.ok && staleWarnVisible && !panel.querySelector('.stage-schedule .chat-flow-stale-warning') };
    const bar = panel.querySelector('.stage-schedule .chat-flow-stage-body > .chat-flow-batch-bar:first-child');
    const waiting = findCard(title).querySelector('.chat-flow-check');
    const running = panel.querySelector('.stage-schedule [aria-label^="选择释放"]');
    await click(waiting);
    const revertMode = bar.querySelector('.primary')?.textContent.includes('批量退回');
    await click(running);
    const releaseMode = !waiting.checked && bar.querySelector('.primary')?.textContent.includes('批量释放');
    await click(bar.querySelector('input'));
    const releaseAll = panel.querySelectorAll('.stage-schedule .chat-flow-check:checked').length;
    await click(bar.querySelector('.primary'));
    await click(document.querySelector('[aria-labelledby="chat-release-title"] .btn:not(.primary)'));
    await click(waiting);
    checks.chatBatchSwitch = { ok: revertMode && releaseMode && releaseAll > 1 && !running.checked &&
      bar.querySelectorAll('.primary').length === 1 && bar.querySelector('.primary').textContent.includes('批量退回 (1)') };
    await click(bar.querySelector('.primary'));
    await click(document.querySelector('[aria-labelledby="chat-batch-title"] .btn:not(.primary)'));
    await click(bar.querySelector('.chat-flow-clear-sel'));
    const headers = [...panel.querySelectorAll('.chat-flow-stage-head')];
    const headerStyles = headers.map(header => {
      const title = getComputedStyle(header.querySelector('strong'));
      return [title.fontSize, title.fontWeight, header.offsetHeight].join('/');
    });
    checks.chatFlowHeaders = { ok: new Set(headerStyles).size === 1 && !panel.querySelector('.chat-flow-stage-head .chat-flow-batch-bar'), headerStyles };
    type('确认删除检查');
    enter({});
    await waitFor(() => findCard('确认删除检查'));
    // REQ-447：多条直接需求时展示状态概览条；早先需求状态更新后自动移至聊天区底部并同步配色/图标/变更轨迹
    const summaryBefore = document.querySelector('.chat-direct-summary');
    const hasSummaryPills = !!summaryBefore?.querySelector('.chat-direct-summary-pill.stage-schedule svg') &&
      !!summaryBefore?.querySelector('.chat-direct-summary-pill.stage-pool svg');
    const beforeLastIsSecond = [...document.querySelectorAll('.chat-direct-requirement')].at(-1)?.textContent.includes('确认删除检查');
    await click(action(receipt(), '退回需求池'));
    await waitFor(() => receipt()?.querySelector('.chat-submitted-requirement')?.dataset.stage === 'pool' &&
      [...document.querySelectorAll('.chat-direct-requirement')].at(-1)?.textContent.includes(title));
    const movedToBottom = [...document.querySelectorAll('.chat-direct-requirement')].at(-1)?.textContent.includes(title);
    const revertTrailOk = !!receipt().querySelector('.chat-req-status-trail')?.textContent.includes('排期表 → 需求池');
    await click(document.querySelector('.chat-direct-summary-pill.stage-pool'));
    checks.chatDirectStatus = {
      ok: schedStageOk && hasSummaryPills && beforeLastIsSecond && movedToBottom && revertTrailOk,
      schedStageOk, hasSummaryPills, beforeLastIsSecond, movedToBottom, revertTrailOk, poolBorder, schedBorder,
    };
    const remove = () => action([...document.querySelectorAll('.chat-direct-requirement')].find(el => el.textContent.includes('确认删除检查')), '删除');
    await click(remove());
    await click(document.querySelector('.dialog .card-actions button[type="button"]'));
    await click(remove());
    await click(button('确认删除'));
    await waitFor(() => !findCard('确认删除检查') && !document.querySelector('.dialog'));
    checks.chatDelete = { ok: document.querySelector('.chat-feed').textContent.includes('已移出当前项目或删除') &&
      !!document.querySelector('.chat-direct-requirement .stage-removed svg') };
    // REQ-449：审阅中提供文件对比按钮，并突出显示回退后的新问题
    await click(action(receipt(), '排期'));
    await waitFor(() => action(receipt(), '退回需求池'));
    await click(receipt().querySelector('.chat-req-item-title'));
    await waitFor(() => findCard(title) && action(findCard(title), '提交验证'));
    await click(action(findCard(title), '提交验证'));
    await click(button('确认已完成，提交验证'));
    await waitFor(() => !document.querySelector('.dialog'));
    const verifyHeadBtn = () => [...document.querySelectorAll('.stage-verify button')].find(el => el.textContent === '审阅');
    const flowSearch = document.querySelector('.chat-flow-search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(flowSearch, title);
    flowSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !!verifyHeadBtn());
    await click(verifyHeadBtn());
    await waitFor(() => !!document.querySelector('.review-dialog'));
    await click([...document.querySelectorAll('.review-dialog button')].find(el => el.textContent === '回退'));
    const noteBox = document.querySelector('.dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(noteBox, '回退后新问题高亮验证');
    noteBox.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 40));
    await click(button('退回排期表'));
    await waitFor(() => !document.querySelector('.dialog'));
    await click(receipt().querySelector('.chat-req-item-title'));
    await waitFor(() => findCard(title) && action(findCard(title), '提交验证'));
    await click(action(findCard(title), '提交验证'));
    await click(button('确认已完成，提交验证'));
    await waitFor(() => !document.querySelector('.dialog') && !!verifyHeadBtn());
    await click(verifyHeadBtn());
    await waitFor(() => !!document.querySelector('.review-dialog .review-returned-issues'));
    const diffBtn = [...document.querySelectorAll('.review-dialog button')].find(el => el.textContent === '文件对比');
    const returnedTag = document.querySelector('.review-returned-tag.current')?.textContent;
    const returnedText = document.querySelector('.review-returned-issues')?.textContent || '';
    checks.chatReviewDiffAndIssues = {
      ok: !!diffBtn && returnedTag === '回退新问题' && returnedText.includes('回退后新问题高亮验证'),
      hasDiffBtn: !!diffBtn, returnedTag,
    };
    await click(document.querySelector('.review-dialog [aria-label="关闭"]'));
    await waitFor(() => !document.querySelector('.dialog'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(flowSearch, '');
    flowSearch.dispatchEvent(new Event('input', { bubbles: true }));
    panel.style.width = '';
  }

  async function checkChatMode() {
    const toggle = document.querySelector('.mode-switch-btn');
    if (!toggle) throw Error('chat mode toggle button missing');
    await click(toggle);
    await waitFor(() => !!document.querySelector('.chat-mode-grid'));
    const stages = [...document.querySelectorAll('.chat-flow-stage-toggle strong')].map(el => el.textContent.trim());
    const has3Panes = !!document.querySelector('.side') && !!document.querySelector('.chat-pane') && !!document.querySelector('.chat-flow-panel');
    const hasStages = stages.join('|') === '需求池|排期表|待验证|归档';
    const hasHarness = !!document.querySelector('.harness-composer') && !!document.querySelector('.harness-pill') && !!document.querySelector('.harness-metrics');
    const origReq = window.reqflow.aiRequirements;
    const origProg = window.reqflow.getAIRequirementProgress;
    const origCancel = window.reqflow.cancelAIRequirements;
    let cancelCalled = false;
    let calls = 0;
    let releaseFirst;
    window.reqflow.aiRequirements = async () => {
      calls++;
      if (calls === 1) {
        await new Promise(resolve => { releaseFirst = resolve; });
        return { ok: false, canceled: true, error: 'AI 请求已中断' };
      }
      return {
        ok: true,
        reply: '已结合项目整理以下建议：\n\n- [ ] 校验清单条目示例',
        reasoning: '先核对项目现状与目标流程',
        items: [{ title: '三屏聊天测试需求', body: '在聊天中讨论后实时点击加入右侧需求池。', type: 'feature', priority: 'P1', criteria: ['右侧需求池即时出现'] }],
        model: { provider: 'UI Test', model: 'chat-mode-model' },
        usage: { capacity: 256000, contextTokens: 1200, inputTokens: 900, outputTokens: 300, tps: 30, tpm: 72000, elapsedMs: 1000, estimated: false },
      };
    };
    window.reqflow.getAIRequirementProgress = async () => calls >= 1
      ? { phase: 'reasoning', text: '正在思考…', reasoning: '实时思考流文本' } : {};
    window.reqflow.cancelAIRequirements = async () => { cancelCalled = true; releaseFirst?.(); return { ok: true, canceled: true }; };
    try {
      const textarea = document.querySelector('.harness-input');
      const setVal = async text => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 40));
      };
      await waitFor(() => document.querySelector('[data-popover-trigger="model"]')?.title.includes('类'));
      await setVal('先聊聊第一轮想法');
      await click(document.querySelector('.harness-composer button[type="submit"]'));
      await waitFor(() => calls === 1 && !!document.querySelector('.chat-reasoning.live') && document.querySelector('.chat-reasoning.live').textContent.includes('实时思考流文本'));
      await setVal('打断一下，直接整理成需求');
      await click(document.querySelector('.harness-composer button[type="submit"]'));
      await waitFor(() => !!document.querySelector('.chat-req-checklist') && document.querySelector('.chat-feed').textContent.includes('三屏聊天测试需求'));
      const metricsText = document.querySelector('.harness-metrics').textContent;
      const hasTokenAndTpm = metricsText.includes('入') && metricsText.includes('出') && metricsText.includes('TPM');
      let targetCard = [...document.querySelectorAll('.chat-req-item')].find(el => el.textContent.includes('三屏聊天测试需求'));
      const addBtn = targetCard?.querySelector('.chat-req-item-cta button');
      await click(addBtn);
      await waitFor(() => document.querySelector('.chat-flow-stage.stage-pool').textContent.includes('三屏聊天测试需求'));
      targetCard = [...document.querySelectorAll('.chat-submitted-requirement')].find(el => el.textContent.includes('三屏聊天测试需求'));
      const hasAddedBadge = targetCard.textContent.includes('排期') && targetCard.textContent.includes('删除');
      const collapsedCandidate = !targetCard.querySelector('.chat-submitted-details');
      await click(targetCard.querySelector('[aria-expanded="false"]'));
      const expandedCandidate = targetCard.querySelector('.chat-submitted-details')?.textContent.includes('右侧需求池即时出现');
      await click(targetCard.querySelector('[aria-expanded="true"]'));
      checks.submittedCandidate = { ok: collapsedCandidate && expandedCandidate && !targetCard.querySelector('.chat-submitted-details') };

      // REQ-371：思考模式默认显示一行预览，点击「展开」显示完整思考内容，点击「收起」恢复单行
      const reasoningBlock = [...document.querySelectorAll('.chat-msg.assistant .chat-reasoning')].at(-1);
      const reasoningStartsCollapsed = !!reasoningBlock && !reasoningBlock.querySelector('.chat-reasoning-body') && !!reasoningBlock.querySelector('.chat-reasoning-preview');
      await click(reasoningBlock.querySelector('.chat-reasoning-toggle'));
      await waitFor(() => !!reasoningBlock.querySelector('.chat-reasoning-body'));
      const reasoningExpandedOk = reasoningBlock.querySelector('.chat-reasoning-body').textContent.includes('先核对项目现状');
      await click(reasoningBlock.querySelector('.chat-reasoning-toggle'));
      await waitFor(() => !reasoningBlock.querySelector('.chat-reasoning-body'));
      const reasoningSingleLineOk = reasoningStartsCollapsed && reasoningExpandedOk;

      // REQ-366 / REQ-373 / REQ-374：无顶部工具行、底部无历史/新建按钮、工具栏单行不折行、模型按钮紧凑并上拉展示模型与来源
      const noTopHeader = !document.querySelector('.chat-pane-head');
      const barLeftText = document.querySelector('.harness-bar-left').textContent;
      const noSessionButtonsOk = !barLeftText.includes('历史') && !barLeftText.includes('新建会话');
      const leftRect = document.querySelector('.harness-bar-left').getBoundingClientRect();
      const rightRect = document.querySelector('.harness-bar-right').getBoundingClientRect();
      const modelTrigger = document.querySelector('[data-popover-trigger="model"]');
      const singleRowBarOk = Math.abs(leftRect.top - rightRect.top) < 6 && modelTrigger.getBoundingClientRect().width <= 145;

      // REQ-365 / REQ-373：紧凑模型按钮弹出含模型与来源的浮层，点击外部（含输入框）可关闭，点击触发器可切换
      await click(modelTrigger);
      await waitFor(() => !!document.querySelector('.harness-model-popover'));
      const popoverHasModelAndSources = document.querySelector('.harness-model-popover').textContent.includes('AI 模型') &&
        document.querySelector('.harness-model-popover').textContent.includes('本轮上下文来源');
      textarea.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await waitFor(() => !document.querySelector('.harness-popover'));
      await click(modelTrigger);
      await waitFor(() => !!document.querySelector('.harness-popover'));
      await click(modelTrigger);
      await waitFor(() => !document.querySelector('.harness-popover'));
      const popoverOutsideCloseOk = popoverHasModelAndSources;

      // REQ-363：消息无外边框，输入框与消息区无硬分隔线（使用渐变过渡）
      const assistantStyle = getComputedStyle(document.querySelector('.chat-msg.assistant'));
      const composerWrapStyle = getComputedStyle(document.querySelector('.harness-composer-wrap'));
      const seamlessChatOk = assistantStyle.borderTopWidth === '0px' &&
        (assistantStyle.backgroundColor === 'rgba(0, 0, 0, 0)' || assistantStyle.backgroundColor === 'transparent') &&
        composerWrapStyle.borderTopWidth === '0px';

      // REQ-362：侧栏数据看板与上方项目列表之间无硬分隔线（使用渐变过渡），抽屉功能已回退
      const sideFootStyle = getComputedStyle(document.querySelector('.app.chat-shell > .side .side-foot'));
      const sidebarGradientOk = sideFootStyle.borderTopWidth === '0px' && !document.querySelector('.chat-drawer-panel');

      // REQ-357 / REQ-358 / REQ-364：验证弱化分割线、经典亮色侧栏、三主题中右统一色调及暗色勾选列表无绿底
      const root = document.documentElement;
      const origTheme = root.dataset.theme;
      const themeChecks = {};
      let darkChecklistNoGreen = false;
      let darkSubmittedBg = '';
      try {
        for (const theme of ['classic', 'cream', 'dark']) {
          if (theme === 'classic') delete root.dataset.theme;
          else root.dataset.theme = theme;
          const chatBg = getComputedStyle(document.querySelector('.chat-pane')).backgroundColor;
          const flowBg = getComputedStyle(document.querySelector('.chat-flow-panel')).backgroundColor;
          const sideBg = getComputedStyle(document.querySelector('.side')).backgroundColor;
          const resizerBg = getComputedStyle(document.querySelector('.chat-mode-resizer')).backgroundColor;
          const rgb = sideBg.match(/\d+/g).map(Number);
          const sideIsLight = (rgb[0] + rgb[1] + rgb[2]) / 3 > 200;
          if (theme === 'dark') {
            darkSubmittedBg = getComputedStyle(targetCard).backgroundColor;
            const subRgb = (darkSubmittedBg.match(/\d+/g) || [0, 0, 0]).map(Number);
            darkChecklistNoGreen = darkSubmittedBg !== 'rgb(29, 51, 38)' && !(subRgb[1] > subRgb[0] + 10 && subRgb[1] > subRgb[2] + 5);
          }
          themeChecks[theme] = {
            ok: chatBg === flowBg && (theme !== 'classic' || sideIsLight) && (resizerBg === 'rgba(0, 0, 0, 0)' || resizerBg === 'transparent'),
            chatBg, flowBg, sideBg, resizerBg,
          };
        }
      } finally {
        if (origTheme) root.dataset.theme = origTheme;
        else delete root.dataset.theme;
      }

      // REQ-360：验证右侧 Flow 卡片点击弹出浮层编辑并保存（不原地编辑、不丢失聊天上下文）
      const poolCard = [...document.querySelectorAll('.chat-flow-stage.stage-pool .chat-flow-card')].find(el => el.textContent.includes('三屏聊天测试需求'));
      await click(poolCard.querySelector('.chat-flow-card-text'));
      await waitFor(() => !!document.querySelector('.requirement-dialog'));
      const noInlineEditor = !document.querySelector('.chat-flow-inline-editor');
      const modalBody = document.querySelector('.requirement-dialog textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(modalBody, '浮层编辑后的需求说明');
      modalBody.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 40));
      await click(button('保存需求'));
      await waitFor(() => !document.querySelector('.requirement-dialog') && document.querySelector('.chat-flow-stage.stage-pool').textContent.includes('浮层编辑后的需求说明'));
      const modalEditKeptChat = noInlineEditor && document.querySelector('.chat-feed').textContent.includes('三屏聊天测试需求');

      // REQ-359：验证右侧 Flow 需求池支持多选并批量排期
      const poolCheckboxes = [...document.querySelectorAll('.chat-flow-stage.stage-pool .chat-flow-check')];
      await click(poolCheckboxes[0]);
      if (poolCheckboxes.length > 1) await click(poolCheckboxes[1]);
      await waitFor(() => !!document.querySelector('.chat-flow-batch-bar button.primary'));
      checkPoolHeading();
      await click(document.querySelector('.chat-flow-batch-bar button.primary'));
      await waitFor(() => document.querySelector('.chat-flow-stage.stage-schedule').textContent.includes('三屏聊天测试需求'));

      // REQ-372：右侧 Flow「待验证」标题行右侧出现发布按钮且不遮挡标题与数量
      const verifyHead = document.querySelector('.chat-flow-stage.stage-verify .chat-flow-stage-head');
      const verifyPublishBtn = verifyHead?.querySelector('.chat-flow-publish-btn');
      const verifyToggleRect = verifyHead?.querySelector('.chat-flow-stage-toggle')?.getBoundingClientRect();
      const verifyBtnRect = verifyPublishBtn?.getBoundingClientRect();
      const verifyPublishBtnOk = !!verifyPublishBtn && !verifyPublishBtn.disabled && verifyPublishBtn.textContent.includes('发布') &&
        !!verifyToggleRect && !!verifyBtnRect && verifyBtnRect.left >= verifyToggleRect.right - 1;

      // REQ-375：右侧 Flow「排期表」除 Prompt 外增加「指派」按钮，点击弹出浮层选择 Agent
      const scheduleHead = document.querySelector('.chat-flow-stage.stage-schedule .chat-flow-stage-head');
      const getAssignBtn = () => [...(scheduleHead?.querySelectorAll('button') || [])].find(el => el.textContent.trim() === '指派');
      await waitFor(() => !!getAssignBtn() && !getAssignBtn().disabled);
      await click(getAssignBtn());
      await waitFor(() => !!document.querySelector('.assign-picker-dialog'));
      const assignDialog = document.querySelector('.assign-picker-dialog');
      const assignDialogOk = assignDialog.textContent.includes('指派 Agent 执行') && assignDialog.textContent.includes('三屏聊天测试需求');
      const assignRow = [...assignDialog.querySelectorAll('.assign-pick-row')].find(row => row.textContent.includes('三屏聊天测试需求'));
      assignDialog.style.width = '280px';
      const code = assignRow.querySelector('code'), label = assignRow.querySelector('.assign-title'), status = assignRow.querySelector('.assign-state');
      const range = document.createRange();
      range.selectNodeContents(code);
      const narrowRow = range.getClientRects().length === 1 && label.title.includes('三屏聊天测试需求') &&
        label.getBoundingClientRect().right <= status.getBoundingClientRect().left &&
        status.getBoundingClientRect().right <= assignRow.getBoundingClientRect().right;
      checks.narrowAssignmentRow = { ok: narrowRow };
      await click(document.querySelector('.assign-picker-dialog [aria-label="关闭指派浮层"]'));
      await waitFor(() => !document.querySelector('.assign-picker-dialog'));

      // REQ-370：中间与右侧分割线悬停/点击箭头收起 Flow，且不改变分割线宽度（6px）
      const resizerEl = document.querySelector('.chat-mode-resizer');
      const resizerWidthBefore = Math.round(resizerEl.getBoundingClientRect().width);
      await click(resizerEl.querySelector('.chat-flow-collapse-btn'));
      await waitFor(() => !document.querySelector('.chat-flow-panel'));
      const resizerWidthCollapsed = Math.round(resizerEl.getBoundingClientRect().width);
      await click(resizerEl.querySelector('.chat-flow-collapse-btn'));
      await waitFor(() => !!document.querySelector('.chat-flow-panel'));
      const flowCollapseOk = resizerWidthBefore === 6 && resizerWidthCollapsed === 6;

      // REQ-369：聊天模式终端仅占中间聊天区宽度且配色与聊天界面一致（非固定黑色）
      const wsNow = await window.reqflow.getWorkspace();
      const activeProject = wsNow.state.projects.find(pr => pr.items.some(i => i.title === '三屏聊天测试需求'));
      let chatTerminalOk = true;
      if (activeProject?.dir && !activeProject.dir.startsWith('ssh://')) {
        await waitFor(() => !!document.querySelector('.chat-pane .chat-terminal-host .terminal-collapsed-bar'));
        const termHost = document.querySelector('.chat-pane .chat-terminal-host');
        const paneRect = document.querySelector('.chat-pane').getBoundingClientRect();
        const termRect = termHost.getBoundingClientRect();
        const barBg = getComputedStyle(termHost.querySelector('.terminal-collapsed-bar')).backgroundColor;
        const paneBg = getComputedStyle(document.querySelector('.chat-pane')).backgroundColor;
        chatTerminalOk = termRect.right <= paneRect.right + 1 && barBg === paneBg && barBg !== 'rgb(28, 25, 23)';

        const readAgent = window.reqflow.readAgent;
        const getContext = HTMLCanvasElement.prototype.getContext;
        let output = '', webglAttempts = 0, denyWebgl = false;
        window.reqflow.readAgent = async (_id, offset) => ({ ok: true, data: btoa(output.slice(offset)), offset: output.length });
        HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
          if (kind === 'webgl2') { webglAttempts++; if (denyWebgl) return null; }
          return getContext.call(this, kind, ...args);
        };
        try {
          await click(termHost.querySelector('.publish-terminal-reopen'));
          await waitFor(() => termHost.querySelector('.xterm') && webglAttempts > 0);
          const xterm = termHost.querySelector('.xterm');
          const scroll = termHost.querySelector('.agent-history-scroll');
          const emptyHasNoScrollbar = scroll.clientHeight === scroll.scrollHeight && scroll.tabIndex === -1;
          const gpuActive = !!xterm.querySelector('.xterm-screen > canvas');
          output = Array.from({ length: 400 }, (_, index) => `Terminal line ${index}\r\n`).join('');
          await waitFor(() => scroll.scrollHeight > scroll.clientHeight && scroll.tabIndex === 0);
          const dockedHeight = termHost.clientHeight;
          const defaultProtected = !termHost.querySelector('button[aria-label="关闭 PowerShell 终端"]');
          const dockedOnly = !document.querySelector('.chat-pane-tabs') && document.querySelectorAll('.chat-terminal-host').length === 1;
          await setVal('切换终端时保留的草稿');
          await click(termHost.querySelector('button[aria-label="最大化到聊天区"]'));
          const fillMiddle = termHost.clientHeight > dockedHeight && termHost.getBoundingClientRect().right <= paneRect.right + 1 && !!document.querySelector('.chat-flow-panel');
          await click(document.getElementById('chat-view-tab-chat'));
          const chatPreserved = termHost.hidden && textarea.value === '切换终端时保留的草稿' && document.querySelector('.chat-feed').textContent.includes('三屏聊天测试需求');
          denyWebgl = true;
          const previousAttempts = webglAttempts;
          await click(document.getElementById('chat-view-tab-terminal'));
          output += 'Renderer fallback stays live';
          await waitFor(() => webglAttempts > previousAttempts && xterm.querySelector('.xterm-rows')?.textContent.includes('Renderer fallback stays live'));
          await click(termHost.querySelector('button[aria-label="恢复底部终端"]'));
          const terminalPreserved = !termHost.classList.contains('expanded') && termHost.querySelector('.xterm') === xterm && textarea.value === '切换终端时保留的草稿';
          checks.chatTerminalLayout = { ok: dockedOnly && fillMiddle && chatPreserved && terminalPreserved && !document.querySelector('.chat-pane-tabs') };
          checks.chatTerminalRenderer = { ok: true, gpuActive, fallback: true };
          checks.chatTerminalScrollbar = { ok: emptyHasNoScrollbar && Math.abs(scroll.scrollTop - (scroll.scrollHeight - scroll.clientHeight)) < 2 };
          const defaultId = termHost.querySelector('[data-run-id]').dataset.runId;
          await click(termHost.querySelector('[aria-label="新建 PowerShell 终端"]'));
          await waitFor(() => termHost.querySelector('[aria-label="关闭 PowerShell 终端"]'));
          const extraId = termHost.querySelector('[data-run-id]').dataset.runId;
          await click(termHost.querySelector('[aria-label="关闭 PowerShell 终端"]'));
          await waitFor(() => termHost.querySelector('[data-run-id]')?.dataset.runId === defaultId);
          const extraStatus = await window.reqflow.agentStatus(extraId);
          checks.chatTerminalTabs = { ok: defaultProtected && defaultId !== extraId && extraStatus.closed === true };
          await click(termHost.querySelector('[aria-label="收起 PowerShell 终端"]'));
        } finally {
          window.reqflow.readAgent = readAgent;
          HTMLCanvasElement.prototype.getContext = getContext;
        }
      }

      // REQ-360：验证聊天框增删改需求池、显示状态及已排期需求锁定提示
      const scheduledItem = activeProject.items.find(i => i.title === '三屏聊天测试需求');
      window.reqflow.aiRequirements = async () => ({
        ok: true,
        reply: `已处理请求，涉及 ${scheduledItem.number}（排期表）。`,
        poolActions: [
          { action: 'create', allowed: true, stage: 'pool', stageLabel: '需求池', editable: true, draft: { title: '聊天直建需求', body: '聊天框直接写入需求池', type: 'feature', priority: 'P1', criteria: [] } },
          { action: 'update', found: true, allowed: false, blocked: true, targetId: scheduledItem.id, number: scheduledItem.number, title: scheduledItem.title, stage: 'schedule', stageLabel: '排期表', editable: false, blockReason: `${scheduledItem.number} 当前处于「排期表」（已排期之后），不可通过聊天修改，请先在右侧 Flow 回退到需求池后再操作。` },
        ],
        model: { provider: 'UI Test', model: 'chat-mode-model' },
        usage: { capacity: 256000, contextTokens: 1400, inputTokens: 200, outputTokens: 100, tps: 30, tpm: 30000, elapsedMs: 600, estimated: false },
      });
      await setVal('帮我新建一条需求，再改一下已排期的条目');
      await click(document.querySelector('.harness-composer button[type="submit"]'));
      await waitFor(() => document.querySelector('.chat-flow-stage.stage-pool').textContent.includes('聊天直建需求'));
      const hasLockedHint = document.querySelector('.chat-feed').textContent.includes('不可通过聊天修改');
      const hasStagePill = [...document.querySelectorAll('.chat-stage-pill')].some(el => el.textContent.trim() === '排期表');

      // REQ-367 / REQ-374：验证 @ 搜索当前项目文件，以及 / 命令激活历史会话与新建会话
      const setValWithCaret = async text => {
        textarea.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, text);
        textarea.setSelectionRange(text.length, text.length);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 60));
      };
      await setValWithCaret('看看 @');
      await waitFor(() => !!document.querySelector('.harness-suggest-menu'));
      let atFileSearchOk = true;
      if (activeProject.dir && !activeProject.dir.startsWith('ssh://')) {
        await waitFor(() => document.querySelectorAll('.harness-suggest-item').length > 0);
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await waitFor(() => !document.querySelector('.harness-suggest-menu'));
        atFileSearchOk = /看看 @[^\s]+ $/.test(textarea.value);
      } else {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await waitFor(() => !document.querySelector('.harness-suggest-menu'));
      }
      await setValWithCaret('/');
      await waitFor(() => !!document.querySelector('.harness-suggest-menu'));
      const slashMenuText = document.querySelector('.harness-suggest-menu').textContent;
      const slashListsBothOk = slashMenuText.includes('/history') && slashMenuText.includes('/new');
      await setValWithCaret('/history');
      await waitFor(() => !!document.querySelector('.harness-suggest-menu'));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await waitFor(() => !!document.querySelector('.chat-history-view'));
      await click(document.querySelector('.chat-history-bar button'));
      await waitFor(() => !document.querySelector('.chat-history-view') && !!document.querySelector('.harness-input'));
      const textareaAfterHistory = document.querySelector('.harness-input');
      textareaAfterHistory.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textareaAfterHistory, '/new');
      textareaAfterHistory.setSelectionRange(4, 4);
      textareaAfterHistory.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor(() => !!document.querySelector('.harness-suggest-menu') && document.querySelector('.harness-suggest-menu').textContent.includes('/new'));
      textareaAfterHistory.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('.harness-suggest-menu') && !!document.querySelector('.chat-empty') && textareaAfterHistory.value === '');
      const slashCommandsOk = slashListsBothOk && !!document.querySelector('.chat-empty') && textareaAfterHistory.value === '';

      checks.chatMode = {
        ok: has3Panes && hasStages && hasHarness && cancelCalled && calls === 2 && hasTokenAndTpm && hasAddedBadge &&
          reasoningSingleLineOk && noTopHeader && noSessionButtonsOk && singleRowBarOk && popoverOutsideCloseOk &&
          seamlessChatOk && sidebarGradientOk && darkChecklistNoGreen && Object.values(themeChecks).every(v => v.ok) &&
          modalEditKeptChat && verifyPublishBtnOk && assignDialogOk && flowCollapseOk && chatTerminalOk &&
          hasLockedHint && hasStagePill && atFileSearchOk && slashCommandsOk,
        stages, cancelCalled, calls, metricsText, hasAddedBadge, reasoningSingleLineOk, noTopHeader,
        noSessionButtonsOk, singleRowBarOk, popoverOutsideCloseOk, seamlessChatOk, sidebarGradientOk,
        darkChecklistNoGreen, darkSubmittedBg, themeChecks, modalEditKeptChat, verifyPublishBtnOk,
        assignDialogOk, flowCollapseOk, chatTerminalOk, hasLockedHint, hasStagePill, atFileSearchOk, slashCommandsOk,
      };

      const scheduleToggle = document.querySelector('.stage-schedule .chat-flow-stage-toggle');
      const waiting = scheduleToggle.querySelector('[aria-label$="条未执行"]');
      const executing = scheduleToggle.querySelector('[aria-label$="条执行中"]');
      await click(scheduleToggle);
      const openStage = [...document.querySelectorAll('.chat-flow-stage-toggle[aria-expanded="true"]')];
      checks.flowAccordionAndCounts = { ok: openStage.length === 1 && openStage[0] === scheduleToggle && !!waiting && !!executing?.classList.contains('has-pending') };
      const executingCard = document.querySelector('.stage-schedule .chat-flow-card:has(.status.executing)');
      const executionBadge = executingCard?.querySelector('.chat-flow-card-top .status.executing');
      const executionButtons = [...(executingCard?.querySelectorAll('.chat-flow-card-actions button') || [])];
      checks.flowExecutionCard = { ok: !!executionBadge?.querySelector('.chat-flow-exec-elapsed')?.textContent.trim()
        && executionButtons.some(button => button.textContent.trim() === '详情')
        && executionButtons.some(button => button.textContent.trim() === '释放任务')
        && executionButtons.every(button => Math.abs(button.getBoundingClientRect().y - executionButtons[0].getBoundingClientRect().y) < 3) };

      document.querySelector('.side-project.active[data-project-id]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 200 }));
      await waitFor(() => document.querySelector('.sidebar-project-menu'));
      await click([...document.querySelectorAll('.sidebar-project-menu button')].find(el => el.textContent === '项目设置'));
      const projectDialog = document.querySelector('.project-guide-dialog');
      checks.chatProjectSettings = { ok: !!projectDialog };
      await click(projectDialog.querySelector('[aria-label="关闭"]'));

      const linkedProject = wsNow.state.projects.find(project => project.name === '发布终端UI检查');
      const sidebarTarget = document.querySelector(`.side-project[data-project-id="${linkedProject.id}"]`);
      let cliLaunches = 0;
      let launchedCli = '';
      const openCLI = window.reqflow.openProjectTerminal;
      window.reqflow.openProjectTerminal = async (id, cli) => { cliLaunches++; launchedCli = cli || ''; return { ok: id === linkedProject.id }; };
      try {
        sidebarTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 200 }));
        await waitFor(() => document.querySelector('.sidebar-project-menu'));
        const actions = [...document.querySelectorAll('.sidebar-project-menu button')];
        const labels = actions.map(action => action.textContent.trim());
        await click(actions.find(action => action.textContent.trim() === '在 CLI 中打开'));
        const confirmation = document.querySelector('[aria-label="确认在 CLI 中打开"]');
        const cliButtons = [...(confirmation?.querySelectorAll('.cli-picker-options button') || [])];
        const piBtn = cliButtons.find(el => el.textContent.startsWith('pi'));
        const safe = !!confirmation && cliLaunches === 0 && cliButtons.length === 4 && !!piBtn;
        if (piBtn) await click(piBtn);
        await click([...confirmation.querySelectorAll('button')].find(el => el.textContent === '确认'));
        await waitFor(() => !document.querySelector('[aria-label="确认在 CLI 中打开"]'));
        checks.sidebarProjectContextMenu = { ok: safe && cliLaunches === 1 && launchedCli === 'pi' && labels.join('|') === '在资源管理器中打开|项目设置|在编辑器中打开|在 CLI 中打开|浏览项目|运行|发布|删除' };
      } finally { window.reqflow.openProjectTerminal = openCLI; }

      const add = document.querySelector('[data-popover-trigger="add"]');
      const send = document.querySelector('.harness-composer button[type="submit"]');
      await click(add);
      const menu = document.querySelector('.harness-add-popover');
      const showTemplate = [...menu.querySelectorAll('button')].find(el => el.textContent === '模板');
      await click(showTemplate);
      const templateMenu = document.querySelector('.harness-template-menu');
      checks.chatAddMenu = { ok: add.getBoundingClientRect().left >= send.getBoundingClientRect().right && menu.textContent.includes('添加图片') && !menu.textContent.includes('新增需求') && send.textContent.includes('发送AI') && send.previousElementSibling.textContent.includes('创建需求') && templateMenu.textContent.includes('功能转上下文') && templateMenu.textContent.includes('发布功能需求') };
      const chatPane = document.querySelector('.chat-pane');
      chatPane.style.width = '206px';
      checks.chatAddMenu.narrow = add.getBoundingClientRect().right <= chatPane.getBoundingClientRect().right && menu.getBoundingClientRect().left >= chatPane.getBoundingClientRect().left;
      checks.chatAddMenu.ok &&= checks.chatAddMenu.narrow;
      chatPane.style.width = '';
      await click(add);

      await checkChatActions(textareaAfterHistory);
      const templateName = '聊天测试模板';
      window.reqflow.aiRequirements = async () => ({ ok: true, reply: '已拟好模板', promptTemplate: { name: templateName, content: '检查指定功能并记录结果。' } });
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textareaAfterHistory, '创建一个自定义模板');
      textareaAfterHistory.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor(() => !send.disabled);
      await click(send);
      await waitFor(() => !!document.querySelector('.chat-prompt-template button'));
      const beforeSave = !(await window.reqflow.getWorkspace()).state.customPromptTemplates?.some(template => template.name === templateName);
      await click(document.querySelector('.chat-prompt-template button'));
      await waitFor(() => document.querySelector('.chat-prompt-template')?.textContent.includes('模板已保存'));
      await click(add);
      await click([...document.querySelectorAll('.harness-add-popover button')].find(el => el.textContent === '模板'));
      const custom = [...document.querySelectorAll('.harness-template-menu button')].find(el => el.textContent === templateName);
      await click(custom);
      const customPrefilled = document.querySelector('.requirement-dialog textarea')?.value === '检查指定功能并记录结果。';
      await click(document.querySelector('.requirement-dialog [aria-label="关闭"]'));
      checks.chatCustomTemplate = { ok: beforeSave && customPrefilled };

      await click(add);
      await click([...document.querySelectorAll('.harness-add-popover button')].find(el => el.textContent === '模板'));
      await click([...document.querySelectorAll('.harness-template-menu button')].find(el => el.textContent === '配置模板'));
      await waitFor(() => document.querySelector('.settings-page-head h1')?.textContent === '提示词模板');
      await click(button('自定义模板'));
      const form = document.querySelector('.custom-template-list').closest('form');
      const customName = form.querySelector('input'), customContent = form.querySelector('textarea');
      await waitFor(() => !customName.disabled && saveButtonReady());
      for (const [input, value] of [[customName, '设置测试模板'], [customContent, '在设置中维护的模板正文。']]) {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      await click(button('保存设置'));
      await waitFor(() => document.querySelector('.settings-message')?.textContent.includes('自定义模板已保存'));
      const templates = (await window.reqflow.getWorkspace()).state.customPromptTemplates;
      checks.settingsCustomTemplate = { ok: templates.some(template => template.name === '设置测试模板' && template.content === '在设置中维护的模板正文。') };
      await click(button('返回项目菜单'));
      await waitFor(() => document.querySelector('.chat-mode-grid'));
    } finally {
      window.reqflow.aiRequirements = origReq;
      window.reqflow.getAIRequirementProgress = origProg;
      window.reqflow.cancelAIRequirements = origCancel;
    }
    await click(document.querySelector('.mode-switch-btn'));
    await waitFor(() => !document.querySelector('.chat-mode-grid'));
  }

  if (__REQFLOW_CHAT_ONLY__) {
    await click(document.querySelector(`.side-project[data-project-id="${completionProject.id}"]`));
    if (!document.querySelector('.chat-mode-grid')) await click(document.querySelector('.mode-switch-btn'));
    await waitFor(() => document.querySelector('.harness-input'));
    const send = document.querySelector('.harness-composer button[type="submit"]');
    const create = send.previousElementSibling;
    checks.chatActions = { ok: send.textContent.includes('发送AI') && !send.classList.contains('primary') && create.textContent.includes('创建需求')
      && getComputedStyle(create).backgroundColor !== getComputedStyle(send).backgroundColor };
    await checkChatActions(document.querySelector('.harness-input'));
    await checkEnterCreation(document.querySelector('.harness-input'));
    document.querySelector('.side-project.active[data-project-id]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 200 }));
    await waitFor(() => document.querySelector('.sidebar-project-menu'));
    await click([...document.querySelectorAll('.sidebar-project-menu button')].find(el => el.textContent === '项目设置'));
    checks.chatProjectSettings = { ok: !!document.querySelector('.project-guide-dialog') && !document.querySelector('.chat-flow-tools [aria-label="项目设置"]') };
    await click(document.querySelector('.project-guide-dialog [aria-label="关闭"]'));
    const idleProject = (await window.reqflow.getWorkspace()).state.projects.find(p => p.name === '聊天测试');
    if (idleProject) {
      await click(document.querySelector(`.side-project[data-project-id="${idleProject.id}"]`));
      await waitFor(() => document.querySelector('.chat-project-pin-title strong')?.textContent === '聊天测试');
      await click(document.querySelector('.chat-project-pin-desc'));
      const descArea = document.querySelector('.chat-project-pin textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(descArea, '钉住区域项目背景检查');
      descArea.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 40));
      await click(button('保存背景'));
      await waitFor(() => document.querySelector('.chat-project-pin-desc')?.textContent === '钉住区域项目背景检查');
      checks.chatProjectPin.edited = true;
    }
    const target = (await window.reqflow.getWorkspace()).state.projects.find(p => p.name === '发布终端UI检查');
    await click(document.querySelector(`.side-project[data-project-id="${target.id}"]`));
    await waitFor(() => document.querySelector('.chat-flow-publish-btn'));
    checks.chatPublish = { ok: !document.querySelector('.chat-flow-publish-btn').disabled && document.querySelector('.stage-verify .chat-flow-count').textContent === '0' };
    return { ok: Object.values(checks).every(check => check.ok), checks, title: document.title };
  }

  if (__REQFLOW_AI_ONLY__) {
    if (completionProject) {
      const project = Array.from(document.querySelectorAll('.side-project')).find(row => row.dataset.projectId === completionProject.id);
      if (project) await click(project);
    }
    await click(Array.from(document.querySelectorAll('.navtab')).find(node => node.textContent.startsWith('需求池')));
    await checkAIWorkspace();
    await checkChatMode();
    return { ok: Object.values(checks).every(check => check.ok), checks, title: document.title };
  }

  if (__REQFLOW_INTERACTIONS__) {
    const showClose = () => window.dispatchEvent(new CustomEvent('reqflow-close-request', { detail: { tasks: 3 } }));
    showClose();
    await waitFor(() => !!document.querySelector('#shutdown-title'));
    let closeDialog = document.querySelector('#shutdown-title').closest('[role="dialog"]');
    checks.shutdownDialog = { ok: closeDialog.classList.contains('update-confirm-overlay') && closeDialog.textContent.includes('运行记录会保留') && document.activeElement.textContent === '取消' };
    await click([...closeDialog.querySelectorAll('button')].find(el => el.textContent === '取消'));
    checks.shutdownDialog.ok &&= !document.querySelector('#shutdown-title');
    showClose();
    await waitFor(() => !!document.querySelector('#shutdown-title'));
    closeDialog = document.querySelector('#shutdown-title').closest('[role="dialog"]');
    closeDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !document.querySelector('#shutdown-title'));
    const control = window.reqflow.windowControl;
    let confirmations = 0, finishClose;
    window.reqflow.windowControl = async action => {
      if (action === 'confirmClose') { confirmations++; await new Promise(resolve => { finishClose = resolve; }); }
    };
    showClose();
    await waitFor(() => !!document.querySelector('#shutdown-title'));
    closeDialog = document.querySelector('#shutdown-title').closest('[role="dialog"]');
    await click([...closeDialog.querySelectorAll('button')].find(el => el.textContent === '仍然关闭'));
    checks.shutdownDialog.ok &&= confirmations === 1 && [...closeDialog.querySelectorAll('button')].every(el => el.disabled);
    finishClose();
    window.reqflow.windowControl = control;
    window.dispatchEvent(new CustomEvent('reqflow-close-request', { detail: { error: '关闭检查失败，请重试' } }));
    await waitFor(() => !!button('知道了'));
    checks.shutdownDialog.ok &&= !button('仍然关闭');
    await click(button('知道了'));
    const showPublishClose = () => window.dispatchEvent(new CustomEvent('reqflow-close-request', { detail: { publishes: 2 } }));
    const closeActions = [];
    window.reqflow.windowControl = async action => { closeActions.push(action); };
    try {
      showPublishClose();
      await waitFor(() => !!button('取消关闭'));
      const defaultCancel = document.activeElement === button('取消关闭');
      await click(button('取消关闭'));
      checks.publishShutdownDialog = { ok: defaultCancel && !document.querySelector('#shutdown-title') && !closeActions.length };
      showPublishClose();
      await waitFor(() => !!button('终止发布并关闭'));
      checks.publishShutdownDialog.ok &&= document.querySelector('#shutdown-title').textContent.includes('2 个项目');
      await click(button('终止发布并关闭'));
      checks.publishShutdownDialog.ok &&= closeActions.join() === 'confirmStopPublish';
      window.dispatchEvent(new CustomEvent('reqflow-close-request', { detail: { error: '关闭检查失败，请重试' } }));
      await waitFor(() => !!button('知道了'));
      await click(button('知道了'));
    } finally {
      window.reqflow.windowControl = control;
    }
    const footer = document.querySelector('.side-foot');
    const originalProject = document.querySelector('.main h1').textContent;
    const initialProject = document.querySelector('.side-project[role="button"].active') || document.querySelector('.side-project[role="button"]');
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('待验证')));
    const otherProject = [...document.querySelectorAll('.side-project[role="button"]')].find(el => el !== initialProject);
    if (otherProject) { await click(otherProject); await click(initialProject); }
    checks.rememberFlowTab = { ok: document.querySelector('.navtab.active')?.textContent.startsWith('待验证') };
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('需求池')));

    // REQ-153: exercise the actual persisted project controls on the isolated copy.
    const sidebarFirst = document.querySelector('.side-project[role="button"]');
    const firstName = sidebarFirst.querySelector('.project-name').textContent;
    await click(sidebarFirst.querySelector('.side-project-hide'));
    await waitFor(() => document.querySelectorAll('.side-project[role="button"]').length === expected - 1);
    await click(document.querySelector('[aria-label="管理项目"]'));
    await waitFor(() => !!document.querySelector('.project-manager'));
    const manager = document.querySelector('.project-manager');
    let firstRow = [...manager.querySelectorAll('.project-manager-row')].find(row => row.querySelector('strong').textContent === firstName);
    const firstID = firstRow.dataset.projectId;
    const findRow = () => [...manager.querySelectorAll('.project-manager-row')].find(row => row.dataset.projectId === firstID);
    await click([...firstRow.querySelectorAll('button')].find(el => el.textContent === '取消隐藏'));
    await waitFor(() => document.querySelectorAll('.side-project[role="button"]').length === expected);
    firstRow = findRow();
    const dragProject = async (source, target, after = false) => {
      const transfer = new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: after ? rect.bottom - 1 : rect.top + 1 }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: after ? rect.bottom - 1 : rect.top + 1 }));
      await new Promise(resolve => setTimeout(resolve, 100));
    };
    let orderOK = !manager.querySelector('[aria-label^="下移 "], [aria-label^="上移 "]');
    const nextID = firstRow.nextElementSibling?.dataset.projectId;
    if (nextID) {
      const nextRow = manager.querySelector(`[data-project-id="${nextID}"]`);
      await dragProject(firstRow, nextRow, true);
      await waitFor(() => findRow().previousElementSibling?.dataset.projectId === nextID);
      await click(findRow().querySelector('[aria-label^="置顶 "]'));
      await waitFor(() => findRow().nextElementSibling?.dataset.projectId === nextID);
    }
    const groupButtons = [...findRow().querySelectorAll('.project-manager-folders button')];
    const originalGroup = groupButtons.find(el => el.getAttribute('aria-pressed') === 'true').textContent;
    const otherGroup = groupButtons.find(el => el.getAttribute('aria-pressed') === 'false');
    if (otherGroup) {
      await click(otherGroup);
      await waitFor(() => findRow().closest('section').querySelector('h4').textContent === otherGroup.textContent);
      await click([...findRow().querySelectorAll('.project-manager-folders button')].find(el => el.textContent === originalGroup));
      await waitFor(() => findRow().closest('section').querySelector('h4').textContent === originalGroup);
    }
    const persisted = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.projectManagement = { ok: orderOK && persisted.state.projects.find(project => project.id === firstID).hidden === false && manager.getBoundingClientRect().bottom <= innerHeight, grouping: !!otherGroup };
    await click(document.querySelector('[aria-label="关闭项目管理"]'));
    await waitFor(() => !document.querySelector('.project-manager'));
    if (nextID) {
      const sideRow = id => document.querySelector(`.side-project[data-project-id="${id}"]`);
      await dragProject(sideRow(firstID), sideRow(nextID), true);
      await waitFor(() => sideRow(firstID).previousElementSibling?.dataset.projectId === nextID);
      await dragProject(sideRow(firstID), sideRow(nextID), false);
      await waitFor(() => sideRow(firstID).nextElementSibling?.dataset.projectId === nextID);
      checks.sidebarProjectOrder = { ok: true };
    }

    await click([...document.querySelectorAll('.side-project[role="button"]')].find(el => el.querySelector('.project-name').textContent === originalProject));
    const projects = [...document.querySelectorAll('.side-project[role="button"]')];
    checks.projectSwitcher = { ok: !document.querySelector('[aria-label="切换项目"]') && projects.length === expected };
    const switchProject = async name => {
      await click([...document.querySelectorAll('.side-project[role="button"]')].find(el => el.querySelector('.project-name').textContent === name));
      await waitFor(() => document.querySelector('.main h1')?.textContent === name);
    };
    if (projects.length > 1) {
      await switchProject(projects.find(el => !el.classList.contains('active')).querySelector('.project-name').textContent);
      await switchProject(originalProject);
    }
    await click(document.querySelector('[aria-label="选择记录需求方式"]'));
    document.querySelector('.main h1').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await waitFor(() => !document.querySelector('.new-requirement-menu'));
    await click(document.querySelector('[aria-label="选择记录需求方式"]'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !document.querySelector('.new-requirement-menu'));
    checks.newMenuDismiss = { ok: true };
    // Settings occupy the main workspace; exercise profile persistence on this isolated copy.
    const originalAI = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    await click(button('设置'));
    await waitFor(() => document.querySelector('.settings-page') && !button('新增配置').disabled);
    const settingsNav = document.querySelector('[aria-label="设置功能菜单"]');
    checks.settingsWorkspace = { ok: settingsNav.querySelectorAll('button').length === 7 && !document.querySelector('.overlay') && !footer.textContent.includes('导出全部数据') && document.querySelector('.settings-page').getBoundingClientRect().width > 900 };
    const profileCount = document.querySelectorAll('.ai-profile-list button').length;
    await click(button('新增配置'));
    await click(button('本地 CLI'));
    await waitFor(() => document.querySelectorAll('.cli-provider-card').length === 4);
    await click([...document.querySelectorAll('.cli-provider-card')].find(el => el.querySelector('strong').textContent === 'Pi'));
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    const savedAI = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    checks.aiProfiles = { ok: savedAI.ok && savedAI.settings.kind === 'cli' && savedAI.settings.cli === 'pi' && savedAI.settings.profiles.length === profileCount + 1 && !!document.querySelector('.settings-page') && !document.querySelector('.input-action input') };
    await click(button('返回项目菜单'));
    await click(button('设置'));
    await waitFor(() => document.querySelector('.cli-provider-card[aria-pressed="true"]'));
    checks.aiProfiles.ok &&= document.querySelector('.cli-provider-card[aria-pressed="true"] strong').textContent === 'Pi';
    await click(document.querySelector('.ai-profile-list button'));
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    const switchedAI = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    checks.aiProfiles.ok &&= switchedAI.settings.activeProfileId === switchedAI.settings.profiles[0].id;
    const detectCLI = window.reqflow.detectAIProviderCLIs;
    window.reqflow.detectAIProviderCLIs = async () => ({ ok: true, agents: [{ id: 'codex', installed: true, models: [{ id: 'test-model', name: '测试模型', reasoningEfforts: ['none', 'low', 'high'] }] }, { id: 'pi', installed: true }] });
    await click(button('本地 CLI'));
    await waitFor(() => button('重新检测') && !button('重新检测').disabled);
    await click(button('重新检测'));
    await click([...document.querySelectorAll('.cli-provider-card')].find(el => el.querySelector('strong').textContent === 'Codex'));
    await click([...document.querySelectorAll('button')].find(el => el.textContent.startsWith('选择可用模型')));
    await click(button('测试模型'));
    const effortGroup = document.querySelector('[aria-label="CLI 思考等级"]');
    checks.cliModels = { ok: document.querySelector('[aria-label="CLI 模型名称"]').value === 'test-model' && effortGroup.querySelector('[aria-pressed="true"]').textContent === '关闭' };
    await click([...effortGroup.querySelectorAll('button')].find(el => el.textContent === '高'));
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    const modelSettings = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    checks.cliModels.ok &&= modelSettings.settings.model === 'test-model' && modelSettings.settings.reasoningEffort === 'high';
    await click([...document.querySelectorAll('.cli-provider-card')].find(el => el.querySelector('strong').textContent === 'Pi'));
    checks.cliModels.ok &&= !document.querySelector('[aria-label="CLI 模型名称"]').value && !document.querySelector('[aria-label="CLI 思考等级"]');
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    window.reqflow.detectAIProviderCLIs = detectCLI;
    const edit = async (element, value) => {
      const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
    };
    const settingsTab = text => [...document.querySelectorAll('[aria-label="设置功能菜单"] button')].find(el => el.textContent === text);
    const capacityInput = document.querySelector('input[aria-describedby="ai-chat-context-capacity-hint"]');
    await edit(capacityInput, '100');
    await click(button('保存设置'));
    await waitFor(() => document.querySelector('.settings-message.err')?.textContent.includes('8192'));
    const invalidCapacityPreserved = capacityInput.value === '100';
    await edit(capacityInput, '128000');
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    const savedCapacity = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    checks.aiChatCapacitySetting = { ok: invalidCapacityPreserved && savedCapacity.settings.chatContextTokens === 128000 };
    // REQ-294：全局记忆可在设置中配置预留大小与手动记忆，保存后生成文件并拼接进开发 Prompt。
    await click(settingsTab('全局记忆'));
    await waitFor(() => document.querySelectorAll('.memory-note-preview').length === 6 && !document.querySelector('.memory-settings input[type="number"]').disabled);
    const memoryLimit = [...document.querySelectorAll('.memory-settings input[type="number"]')][0];
    await edit(memoryLimit, '120');
    // REQ-295：预览框打开详情弹窗，顶部页签切换到编辑；AI 填写的发送与回复打印在底部终端「AI 交互」。
    await click(document.querySelector('.memory-note-preview'));
    await waitFor(() => document.querySelector('.memory-detail'));
    await click([...document.querySelectorAll('.memory-detail [role="tab"]')].find(el => el.textContent.includes('编辑')));
    await waitFor(() => document.querySelector('.memory-detail textarea'));
    await edit(document.querySelector('.memory-detail textarea'), '- UI冒烟：使用 Go + React 技术方案');
    await click([...document.querySelectorAll('.memory-detail [role="tab"]')].find(el => el.textContent.includes('预览')));
    const detailPreview = !!document.querySelector('.memory-detail .memory-md li')?.textContent.includes('UI冒烟');
    await click([...document.querySelectorAll('.memory-detail button')].find(el => el.textContent === '完成'));
    const originalPrepareMemory = window.reqflow.prepareMemoryFill, originalFillMemory = window.reqflow.fillMemory;
    window.reqflow.prepareMemoryFill = async () => ({ ok: true, system: 'UI冒烟系统提示', payload: JSON.stringify({ section: { title: 'UI 设计要求' } }), contextNote: '冒烟上下文' });
    window.reqflow.fillMemory = async () => { await new Promise(resolve => setTimeout(resolve, 200)); return { ok: true, text: '- 冒烟生成', raw: '- 冒烟生成' }; };
    await click([...document.querySelectorAll('.memory-note')[1].querySelectorAll('button')].find(el => el.textContent.includes('AI 填写')));
    await waitFor(() => document.querySelector('.ai-console .ai-console-entry.recv') && document.querySelector('.memory-note .guidance-compare'));
    const consoleText = document.querySelector('.ai-console').textContent;
    checks.memoryDetailAndAIConsole = { ok: detailPreview && !document.querySelector('.memory-detail') && document.querySelector('.memory-note-preview').textContent.includes('UI冒烟') && consoleText.includes('UI冒烟系统提示') && consoleText.includes('→ 发送') && consoleText.includes('← 收到') && consoleText.includes('冒烟生成') && !!document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.includes('AI 交互') };
    await click([...document.querySelectorAll('.memory-note .guidance-compare button')].find(el => el.textContent === '放弃'));
    await click(document.querySelector('.ai-console [aria-label="清空 AI 交互记录"]'));
    await click(document.querySelector('.ai-console [aria-label="收起 AI 交互终端"]'));
    window.reqflow.prepareMemoryFill = originalPrepareMemory; window.reqflow.fillMemory = originalFillMemory;
    await click(document.querySelector('.settings-footer .primary'));
    await waitFor(() => !document.querySelector('.settings-page').dataset.saving);
    const memory = await window.mygo.call('ReqFlow.Invoke', 'memory:get', []);
    checks.globalMemory = { ok: memory.ok && memory.settings.limitKB === 120 && memory.limit === 120 * 1024 && memory.files.some(f => f.key === 'tech' && f.content.includes('UI冒烟')) && memory.files.some(f => f.key === 'projects') && memory.prompt.includes('tech-solutions.md') && memory.used <= memory.limit && !!document.querySelector('.memory-preview'), used: memory.used };
    await click(settingsTab('AI 供应商'));
    // REQ-288：保存期间不锁定输入与滚动；重复提交只写入一次，完成后保持焦点和滚动位置。
    const originalSaveAI = window.reqflow.saveAISettings;
    let asyncSaves = 0;
    window.reqflow.saveAISettings = async () => { asyncSaves++; await new Promise(resolve => setTimeout(resolve, 350)); return { ok: true }; };
    const asyncInput = document.querySelector('.settings-page form input');
    await edit(asyncInput, '异步保存检查');
    asyncInput.focus();
    const settingsBody = document.querySelector('.settings-page .settings-body');
    settingsBody.scrollTop = Math.min(120, Math.max(0, settingsBody.scrollHeight - settingsBody.clientHeight));
    const asyncScroll = settingsBody.scrollTop;
    const asyncForm = document.querySelector('.settings-page form');
    asyncForm.requestSubmit();
    asyncForm.requestSubmit();
    await waitFor(() => document.querySelector('.settings-page').dataset.saving === 'true');
    const saveButton = () => document.querySelector('.settings-footer .primary');
    const savingState = {
      inputEnabled: !asyncInput.disabled,
      focused: document.activeElement === asyncInput,
      scrollBefore: asyncScroll, scrollDuring: settingsBody.scrollTop,
      savingButton: !!saveButton() && saveButton().disabled && saveButton().textContent.includes('保存中'),
      duplicateBlocked: asyncSaves === 1,
    };
    await waitFor(() => !document.querySelector('.settings-page').dataset.saving);
    await waitFor(() => !!button('保存设置') && !button('保存设置').disabled);
    savingState.scrollAfter = settingsBody.scrollTop;
    savingState.focusedAfter = document.activeElement === asyncInput;
    savingState.saves = asyncSaves;
    checks.settingsAsyncSave = { ok: savingState.inputEnabled && savingState.focused && savingState.scrollDuring === asyncScroll && savingState.scrollAfter === asyncScroll && savingState.focusedAfter && savingState.savingButton && savingState.duplicateBlocked && asyncSaves === 1, ...savingState };
    window.reqflow.saveAISettings = originalSaveAI;
    await click(button('保存设置'));
    await waitFor(() => !!button('保存设置') && !button('保存设置').disabled);
    // Dirty state spans tabs. Failed saves keep the dialog and all drafts.
    await edit(document.querySelector('.settings-page form input'), '未保存配置测试');
    await click(settingsTab('提示词模板'));
    await click(button('核心需求'));
    const coreInput = document.querySelector('.settings-page textarea');
    const coreDefault = coreInput.value;
    checks.corePromptTemplate = { ok: coreDefault.includes('{{requirements}}') && coreDefault.includes('{{guidance}}') && coreDefault.includes('{{requirement_ids}}') };
    await edit(coreInput, coreDefault + '\n核心模板保存检查');
    await click(button('保存设置'));
    await waitFor(saveButtonReady);
    const coreSaved = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.corePromptTemplate.ok &&= coreSaved.state.corePromptTemplate.endsWith('核心模板保存检查');
    await edit(coreInput, '');
    await click(button('保存设置'));
    await waitFor(() => saveButtonReady() && coreInput.value === coreDefault);
    const coreReset = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.corePromptTemplate.ok &&= !coreReset.state.corePromptTemplate && coreInput.getBoundingClientRect().bottom < innerHeight;
    await click(button('基线需求'));
    const templateText = document.querySelector('.settings-page textarea').value;
    await edit(document.querySelector('.settings-page textarea'), templateText + '\n跨页保存检查');
    await click(button('返回项目菜单'));
    await waitFor(() => button('保存并返回'));
    await click(button('继续编辑'));
    checks.settingsUnsaved = { ok: !document.querySelector('[aria-labelledby="unsaved-settings-title"]') && document.querySelector('.settings-page textarea').value.endsWith('跨页保存检查') };
    await click(button('返回项目菜单'));
    const saveAI = window.reqflow.saveAISettings;
    window.reqflow.saveAISettings = async () => ({ ok: false, error: '保存失败测试' });
    await click(button('保存并返回'));
    await waitFor(leaveSaveReady);
    checks.settingsUnsaved.ok &&= !!document.querySelector('[aria-labelledby="unsaved-settings-title"]') && document.querySelector('.settings-page textarea').value.endsWith('跨页保存检查');
    window.reqflow.saveAISettings = saveAI;
    await click(button('保存并返回'));
    await waitFor(() => !document.querySelector('.settings-page'));
    const persistedAI = await window.mygo.call('ReqFlow.Invoke', 'ai:settings:get', []);
    const persistedTemplates = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.settingsUnsaved.ok &&= persistedAI.settings.provider === '未保存配置测试' && persistedTemplates.state.baselineTemplate.endsWith('跨页保存检查');
    await click(button('设置'));
    await waitFor(() => document.querySelector('.settings-page textarea') && !document.querySelector('.settings-page textarea').disabled);
    await edit(document.querySelector('.settings-page textarea'), '放弃草稿检查');
    await click(button('返回项目菜单'));
    await click(button('放弃更改'));
    await waitFor(() => !document.querySelector('.settings-page'));
    const afterDiscard = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.settingsUnsaved.ok &&= afterDiscard.state.baselineTemplate.endsWith('跨页保存检查');
    await click(button('设置'));
    await waitFor(() => document.querySelector('.settings-page'));
    await click(settingsTab('同步备份'));
    await waitFor(() => document.querySelector('#backup-auto') && !document.querySelector('#backup-auto').disabled);
    const backupURL = document.querySelector('.remote-fields input');
    checks.backupDefaults = { ok: !document.querySelector('#backup-auto').checked && button('从远端导入').disabled };
    await edit(backupURL, 'https://example.invalid/backup.git');
    await click(button('从远端导入'));
    checks.backupImportConfirm = { ok: !!document.querySelector('[aria-labelledby="remote-import-title"]') && !button('确认导入').disabled };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !document.querySelector('[aria-labelledby="remote-import-title"]'));
    const importBackup = window.reqflow.importBackup;
    const saveBackup = window.reqflow.saveBackupSettings;
    let importSettings;
    window.reqflow.saveBackupSettings = async () => { throw Error('导入不能先单独保存配置'); };
    window.reqflow.importBackup = async settings => { importSettings = settings; return { ok: false, error: '远端导入失败测试', status: { running: false } }; };
    try {
      await click(button('从远端导入'));
      await click(button('确认导入'));
      await waitFor(() => !button('确认导入').disabled);
      checks.backupImportFailure = { ok: importSettings?.url === 'https://example.invalid/backup.git' && !!document.querySelector('[aria-labelledby="remote-import-title"]') && document.querySelector('[aria-labelledby="remote-import-title"]').textContent.includes('远端导入失败测试') && backupURL.value === importSettings.url };
      await click(button('取消'));
    } finally { window.reqflow.importBackup = importBackup; window.reqflow.saveBackupSettings = saveBackup; }
    await edit(backupURL, '');
    await click([...document.querySelectorAll('[aria-label="设置功能菜单"] button')].find(el => el.textContent === '数据'));
    await waitFor(() => button('导出全部数据'));
    const anchorClick = HTMLAnchorElement.prototype.click;
    const createURL = URL.createObjectURL;
    let exportURL = '';
    let exportedBlob;
    URL.createObjectURL = function(blob) { exportedBlob = blob; return createURL(blob); };
    HTMLAnchorElement.prototype.click = function() { exportURL = this.href; };
    const revokeURL = URL.revokeObjectURL;
    URL.revokeObjectURL = () => {};
    try {
      await click(button('导出全部数据'));
      await waitFor(() => exportURL);
      const exported = JSON.parse(await exportedBlob.text());
      const latest = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
      checks.settingsExport = { ok: exported.projects.length === latest.state.projects.length && !document.querySelector('.settings-page .settings-footer .primary') };
    } finally { HTMLAnchorElement.prototype.click = anchorClick; URL.createObjectURL = createURL; URL.revokeObjectURL = revokeURL; if (exportURL) revokeURL(exportURL); }
    await window.mygo.call('ReqFlow.Invoke', 'ai:settings:save', [originalAI.settings]);
    await click(button('返回项目菜单'));
    const contextButton = button('上下文管理');
    const newProject = button('新建项目');
    const collaboration = [...document.querySelectorAll('.side-label')].find(el => el.textContent === '协作项目');
    // REQ-167：远程项目并入「我的项目」文件夹，「远程项目」独立分组不再存在
    const remoteHeading = [...document.querySelectorAll('.side-label')].find(el => el.textContent === '远程项目');
    checks.remoteProjectSection = { ok: !remoteHeading && !collaboration };
    await click(newProject);
    // REQ-340：新建项目直接显示详情表单，导入项目作为表单内的入口
    await waitFor(() => !!document.querySelector('.project-create'));
    checks.projectCreateChoices = { ok: !button('从本地创建') && !!button('导入项目') && !!document.querySelector('.project-create input[required]') };
    await click(button('连接远程服务器'));
    await waitFor(() => !!document.querySelector('.ssh-directory'));
    const sshDialog = document.querySelector('.ssh-directory');
    checks.sshDirectoryPicker = { ok: sshDialog.getBoundingClientRect().bottom <= innerHeight && !sshDialog.querySelector('input[type="password"]') && button('绑定当前目录').disabled && sshDialog.textContent.includes('免密') };
    await click(document.querySelector('[aria-label="关闭远程目录"]'));
    await waitFor(() => !document.querySelector('.ssh-directory'));
    const projectDialog = document.querySelector('.project-create').closest('.dialog');
    await click(projectDialog.querySelector('[aria-label="关闭"]'));
    await waitFor(() => !document.querySelector('.project-create'));

    const labelStyle = getComputedStyle(document.querySelector('.side-label'));
    const contextStyle = getComputedStyle(contextButton);
    checks.contextEntry = { ok: contextButton.getBoundingClientRect().top >= document.querySelector('.side-project-section').getBoundingClientRect().bottom && contextButton.getBoundingClientRect().top < document.querySelector('.side-foot').getBoundingClientRect().top && contextStyle.fontSize === labelStyle.fontSize && contextStyle.color === labelStyle.color && contextStyle.letterSpacing === labelStyle.letterSpacing };
    await click(contextButton);
    checks.contentMenu = { ok: !!document.querySelector('.content-workspace') && !!document.querySelector('.context-git-bar') && !document.querySelector('.switcher') && !document.querySelector('.project-folder') && footer === document.querySelector('.side-foot') };
    await click(button('新建提示词'));
    const markdownForm = document.querySelector('.content-dialog form');
    const titleField = markdownForm.querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(titleField, 'Markdown 预览回归');
    titleField.dispatchEvent(new Event('input', { bubbles: true }));
    const bodyField = markdownForm.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(bodyField, '# 标题\n\n**强调**\n\n- 列表\n\n```js\nconst x = 1;\n```');
    bodyField.dispatchEvent(new Event('input', { bubbles: true }));
    await click(button('保存提示词'));
    await waitFor(() => !document.querySelector('.content-dialog'));
    const markdownCard = [...document.querySelectorAll('.content-card')].find(el => el.querySelector('h2').textContent === 'Markdown 预览回归');
    checks.contextMarkdownPreview = { ok: !!markdownCard?.querySelector('.md-preview h1') && !!markdownCard.querySelector('.md-preview strong') && !!markdownCard.querySelector('.md-preview li') && !!markdownCard.querySelector('.md-preview pre code') };
    await click(button('返回项目菜单'));
    checks.contentReturn = { ok: !document.querySelector('[aria-label="切换项目"]') && !!document.querySelector('.project-folder') && document.querySelector('.main h1').textContent === originalProject };
    // REQ-169：统计移到侧栏，实验室不再显示；检查日历筛选和键盘导航。
    // REQ-213：打开面板即主动检测 Agent 安装状态与版本，不点击检测按钮。
    const probe = { calls: 0 };
    const detectApi = window.reqflow?.detectLocalAgents;
    if (typeof detectApi === 'function') window.reqflow.detectLocalAgents = (...args) => { probe.calls += 1; return detectApi.apply(window.reqflow, args); };
    // REQ-335：插件/MOD/AGENT 并入设置，「插件 / MOD 说明」移入帮助的标签页
    checks.modsMerged = { ok: !button('插件/MOD/AGENT') };
    await click(button('帮助 · CLI 参考'));
    await waitFor(() => !!document.querySelector('.help-panel [role="tablist"]'));
    await click([...document.querySelectorAll('.help-panel [role="tab"]')].find(el => el.textContent === '插件 / MOD 说明'));
    checks.modsProtocolInHelp = { ok: !!document.querySelector('.help-panel .help-body.mod-document h1, .help-panel .help-body.mod-document h2') };
    await click(document.querySelector('[aria-label="关闭帮助"]'));
    const openModsSettings = async () => { await click(button('设置')); await waitFor(() => !!document.querySelector('[aria-label="设置功能菜单"]')); };
    const modsNav = () => document.querySelector('[aria-label="设置功能菜单"]');
    const modsMenu = label => [...modsNav().querySelectorAll('button')].find(el => el.textContent.startsWith(label));
    await openModsSettings();
    checks.modsWorkspace = { ok: !!modsMenu('Local Agent') && !!modsMenu('Server Agent') && !!modsMenu('实验室') };
    await new Promise(resolve => setTimeout(resolve, 250));
    await click(modsMenu('Local Agent'));
    const detectStatus = document.querySelector('[role="status"].agent-detect-status')?.textContent || '';
    const detectAlert = [...document.querySelectorAll('.local-agent-body [role="alert"]')].map(el => el.textContent).join(' · ');
    checks.localAgentAutoDetect = { ok: probe.calls > 0 && detectStatus !== '' && (detectStatus !== '尚未检测' || detectAlert !== ''), calls: probe.calls, status: detectStatus, alert: detectAlert };
    if (typeof detectApi === 'function') window.reqflow.detectLocalAgents = detectApi;
    await click(modsMenu('实验室'));
    checks.statsMoved = { ok: !document.querySelector('.stats-panel') };
    checks.modsWorkspace.ok &&= modsMenu('实验室').getAttribute('aria-current') === 'page';
    await click(modsMenu('AI 供应商'));
    await click(button('返回项目菜单'));
    checks.modsWorkspace.ok &&= !document.querySelector('.mods-page') && document.querySelector('.main h1').textContent === originalProject;
    const terminalSetting = async enabled => {
      await openModsSettings();
      await click(modsMenu('实验室'));
      const toggle = document.querySelector('[aria-label="启用 Terminal"]');
      if (!toggle) throw Error('terminalSetting(' + enabled + ') toggle missing after ' + lastAction + '; completed checks: ' + Object.keys(checks).join(','));
      if (toggle.checked !== enabled) await click(toggle);
      await waitFor(() => toggle.checked === enabled && localStorage.getItem('reqflow-lab-terminal') === String(enabled));
      checks.terminalSetting = { ok: toggle.checked === enabled && localStorage.getItem('reqflow-lab-terminal') === String(enabled) };
      await click(modsMenu('AI 供应商'));
      await click(button('返回项目菜单'));
    };
    const terminalVeil = () => document.querySelector('.publish-terminal-body > .terminal-loading');
    const veilVisible = () => { const el = terminalVeil(); return !!el && getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0'; };
    await terminalSetting(true);
    // REQ-258：PowerShell 与发布终端合并为一个「终端」按钮，默认展开 PowerShell；启动发布前不出现发布页签
    await switchProject('发布终端UI检查');
    await waitFor(() => !!document.querySelector('.publish-terminal-reopen'));
    checks.terminalDefaultCollapsed = { ok: !document.querySelector('.publish-terminal') };
    await click(document.querySelector('.publish-terminal-reopen'));
    await waitFor(() => !!document.querySelector('.publish-terminal .xterm'));
    const publishTabPanel = () => document.querySelector('.terminal-tab-panel[aria-label="发布"]');
    const publishTabButton = () => [...document.querySelectorAll('.terminal-tab')].find(el => el.textContent.startsWith('发布'));
    const rightClick = () => new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    checks.terminalImmediate = { ok: !!document.querySelector('.terminal-tab-panel[aria-label="PowerShell"] .xterm') && !document.querySelector('.terminal-elapsed') && !document.querySelector('.terminal-indicator.failure') };
    checks.terminalPublishTabOnDemand = { ok: !publishTabPanel() && !publishTabButton() };
    const originalReadClipboard = window.reqflow.readTerminalClipboard;
    const originalWriteClipboard = window.reqflow.writeTerminalClipboard;
    const originalWriteAgent = window.reqflow.writeAgent;
    const pasted = [];
    window.reqflow.readTerminalClipboard = async () => ({ ok: true, text: '粘贴测试\n下一行' });
    window.reqflow.writeTerminalClipboard = async () => ({ ok: true });
    window.reqflow.writeAgent = async (_run, text) => { pasted.push(text); return { ok: true }; };
    try {
      const shell = document.querySelector('.terminal-tab-panel[aria-label="PowerShell"] .xterm');
      const textarea = shell.querySelector('textarea');
      const noMenu = !shell.dispatchEvent(rightClick());
      await waitFor(() => pasted.some(text => text.includes('粘贴测试\r下一行')));
      const key = (letter, shiftKey = false) => new KeyboardEvent('keydown', {
        key: letter, code: 'Key' + letter.toUpperCase(), keyCode: letter.toUpperCase().charCodeAt(0), ctrlKey: true, shiftKey, bubbles: true, cancelable: true,
      });
      textarea.dispatchEvent(key('v'));
      await waitFor(() => pasted.filter(text => text.includes('粘贴测试\r下一行')).length === 2);
      textarea.dispatchEvent(key('v', true));
      await waitFor(() => pasted.filter(text => text.includes('粘贴测试\r下一行')).length === 3);
      textarea.dispatchEvent(key('c'));
      await waitFor(() => pasted.includes('\x03'));
      checks.terminalPaste = { ok: noMenu && !document.querySelector('.terminal-copy-menu') };
      pasted.length = 0;
      const imeWait = () => new Promise(resolve => setTimeout(resolve, 20));
      textarea.focus();
      textarea.value = "ni'hao";
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: "ni'hao" }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: "ni'ha" }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', keyCode: 79, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: "ni'hao" }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, bubbles: true, cancelable: true }));
      textarea.value = '你好';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      textarea.dispatchEvent(new KeyboardEvent('keypress', { key: ' ', code: 'Space', charCode: 32, keyCode: 32, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', keyCode: 32, bubbles: true, cancelable: true }));
      await imeWait();
      const clearedAfterCommit = textarea.value === '';
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: "ni'hao'ma" }));
      textarea.value = '你好';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ma' }));
      textarea.value = '你好吗';
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '吗' }));
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'dd' }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      await imeWait();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'Comma', keyCode: 229, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '，' }));
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: ',', code: 'Comma', keyCode: 188, bubbles: true, cancelable: true }));
      await imeWait();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'Backspace', keyCode: 229, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'Backspace', code: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }));
      await imeWait();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent('keypress', { key: 'A', code: 'KeyA', charCode: 65, keyCode: 65, shiftKey: true, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'A' }));
      textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true, bubbles: true, cancelable: true }));
      await imeWait();
      checks.terminalIME = {
        ok: clearedAfterCommit && textarea.value === '' && pasted.join('|') === '你好|你好|吗|，|\x7f|A',
        sent: pasted.slice(),
        clearedAfterCommit,
        remainingValue: textarea.value,
      };
      if (!checks.terminalIME.ok) throw Error('terminalIME failed: ' + JSON.stringify(checks.terminalIME));
    } finally {
      window.reqflow.readTerminalClipboard = originalReadClipboard;
      window.reqflow.writeTerminalClipboard = originalWriteClipboard;
      window.reqflow.writeAgent = originalWriteAgent;
    }
    // Cancel a real script from the product button, then retry successfully below.
    await waitFor(() => button('发布') && !button('发布').disabled);
    await click(button('发布'));
    await waitFor(() => publishTabPanel()?.querySelector('.xterm')?.textContent.includes('stream-first'));
    const cancelledRunId = publishTabPanel().querySelector('.publish-terminal').dataset.runId;
    await click(button('中断发布'));
    await waitFor(() => !!button('发布'));
    await waitFor(() => publishTabPanel()?.querySelector('.xterm')?.textContent.includes('发布已中断'));
    const cancelledOutput = await window.reqflow.getPublishOutput(cancelledRunId, 0);
    checks.publishCancellation = { ok: cancelledOutput.done && !publishTabPanel().querySelector('.xterm').textContent.includes('stream-last') && !document.querySelector('.publish-dialog') };
    await waitFor(() => button('发布') && !button('发布').disabled);
    await click(button('发布'));
    await waitFor(() => !!publishTabPanel()?.querySelector('.publish-terminal'));
    checks.terminalPublishAutoOpen = { ok: !document.querySelector('.publish-terminal-reopen') };
    const terminalText = () => publishTabPanel()?.querySelector('.xterm')?.textContent || '';
    await waitFor(() => terminalText().includes('stream-first'));
    checks.terminalLive = { ok: publishTabPanel().querySelector('[role="status"]').textContent !== '发布完成' && !terminalText().includes('stream-last') };
    const terminalRunId = publishTabPanel().querySelector('.publish-terminal').dataset.runId;
    const elapsedStart = document.querySelector('.terminal-elapsed').textContent;
    await new Promise(resolve => setTimeout(resolve, 1100));
    checks.terminalRunning = { ok: !!publishTabPanel().querySelector('.terminal-spinner') && publishTabPanel().querySelector('.publish-terminal').getAttribute('aria-busy') === 'true' && document.querySelector('.terminal-elapsed').textContent !== elapsedStart };
    // REQ-266: a single minimize action collapses every terminal tab.
    await click(publishTabPanel().querySelector('[aria-label="收起终端"]'));
    checks.terminalCollapseFallback = { ok: !document.querySelector('.terminal-tab-panel') && !!document.querySelector('.terminal-collapsed-bar') };
    await click(document.querySelector('.publish-terminal-reopen'));
    await waitFor(() => !!publishTabButton());
    // Reopening while publishing selects the publish tab. Open PowerShell too
    // before checking that detaching publish falls back to another open tab.
    await click([...document.querySelectorAll('.terminal-tab')].find(el => el.textContent === 'PowerShell'));
    await waitFor(() => !!document.querySelector('.terminal-tab-panel[aria-label="PowerShell"] .xterm'));
    await click(publishTabButton());
    await waitFor(() => !!publishTabPanel()?.querySelector('.publish-terminal'));
    const dockHeight = document.querySelector('.main').getBoundingClientRect().height;
    await click(publishTabPanel().querySelector('[aria-label="在独立窗口打开终端"]'));
    await waitFor(() => !publishTabPanel());
    const detached = await window.reqflow.getPublishTerminal(terminalRunId);
    checks.terminalDetached = { ok: detached.ok && detached.detached && !publishTabPanel() && !!document.querySelector('.terminal-tab-panel[aria-label="PowerShell"] .xterm') };
    await window.reqflow.closePublishTerminal(terminalRunId);
    await waitFor(() => !!publishTabPanel()?.querySelector('.publish-terminal'));
    checks.terminalReattached = { ok: !button('终端') && !!document.querySelector('.terminal-elapsed') };
    await click(publishTabPanel().querySelector('[aria-label="收起终端"]'));
    checks.terminalCollapse = { ok: !publishTabPanel() && [...document.querySelectorAll('.publish-terminal-reopen')].map(el => el.textContent).join('|') === '终端|发布输出' };
    await terminalSetting(false);
    await terminalSetting(true);
    await waitFor(() => !!document.querySelector('.publish-terminal-reopen'));
    checks.terminalReenable = { ok: !document.querySelector('.publish-terminal') };
    // REQ-258：重新展开默认回到 PowerShell，再切「发布」页签查看输出
    // While a script is running the product intentionally opens its publish tab.
    // Wait for completion rather than relying on the duration of the toggle steps.
    await waitFor(() => !!button('发布'));
    await click(document.querySelector('.publish-terminal-reopen'));
    await waitFor(() => !!document.querySelector('.terminal-tab-panel[aria-label="PowerShell"] .xterm'));
    await waitFor(() => !!publishTabButton());
    await click(publishTabButton());
    await waitFor(() => !!publishTabPanel()?.querySelector('.publish-terminal'));
    await waitFor(() => terminalText().includes('stream-last') && terminalText().includes('stream-stderr'));
    await waitFor(() => publishTabPanel().querySelector('[role="status"]').textContent === '发布完成');
    checks.terminalComplete = { ok: !document.querySelector('.publish-dialog') && terminalText().includes('stream-first') };
    const elapsedEnd = document.querySelector('.terminal-elapsed').textContent;
    await new Promise(resolve => setTimeout(resolve, 1100));
    checks.terminalTimerStopped = { ok: !publishTabPanel().querySelector('.terminal-spinner') && publishTabPanel().querySelector('.publish-terminal').getAttribute('aria-busy') === 'false' && document.querySelector('.terminal-elapsed').textContent === elapsedEnd };
    const terminalBody = publishTabPanel().querySelector('.publish-terminal-body');
    terminalBody.style.maxWidth = 'calc(100% - 40px)';
    await waitFor(() => veilVisible());
    const contentHidden = () => getComputedStyle(publishTabPanel().querySelector('.publish-terminal-content')).visibility === 'hidden';
    checks.terminalResizeLoading = { ok: contentHidden() };
    // 连续多次尺寸变化（类似窗口最大化时的多帧 WM_SIZE）期间，遮罩必须持续覆盖，不能露出中间帧。
    for (const width of ['calc(100% - 28px)', 'calc(100% - 56px)', 'calc(100% - 84px)']) {
      terminalBody.style.maxWidth = width;
      await new Promise(resolve => setTimeout(resolve, 60));
      checks.terminalResizeLoading.ok &&= veilVisible() && contentHidden();
    }
    await waitFor(() => !veilVisible());
    checks.terminalResizeLoading.ok &&= !contentHidden() && terminalText().includes('stream-first') && terminalText().includes('stream-last');
    terminalBody.style.maxWidth = '';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await waitFor(() => !veilVisible());
    const terminalScreen = terminalBody.querySelector('.xterm-screen');
    const clipboardWrites = [];
    window.reqflow.writeTerminalClipboard = async text => { clipboardWrites.push(text); return { ok: true }; };
    let reads = 0;
    window.reqflow.readTerminalClipboard = async () => { reads++; return { ok: true, text: '只读终端不会接收此内容' }; };
    try {
      const noSelectionCopy = !terminalScreen.dispatchEvent(rightClick());
      await waitFor(() => clipboardWrites.some(text => text.includes('stream-first') && text.includes('stream-last')));
      const rows = [...terminalBody.querySelectorAll('.xterm-accessibility-tree > div')];
      const row = rows.find(el => el.textContent.trim() === 'stream-last').getBoundingClientRect();
      const point = { bubbles: true, button: 0, clientX: row.left + 10, clientY: row.top + row.height / 2 };
      terminalScreen.dispatchEvent(new MouseEvent('mousedown', { ...point, detail: 3 }));
      document.dispatchEvent(new MouseEvent('mouseup', point));
      await waitFor(() => clipboardWrites.some(text => text.trim() === 'stream-last'));
      clipboardWrites.length = 0;
      terminalScreen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }));
      const copyWithoutMenu = !terminalScreen.dispatchEvent(rightClick());
      await waitFor(() => clipboardWrites.some(text => text.trim() === 'stream-last'));
      checks.terminalRightClickCopy = { ok: noSelectionCopy && copyWithoutMenu && reads === 0 && !document.querySelector('.terminal-copy-menu') };
    } finally {
      window.reqflow.readTerminalClipboard = originalReadClipboard;
      window.reqflow.writeTerminalClipboard = originalWriteClipboard;
    }
    await switchProject(originalProject);
    // REQ-258：未启动发布的项目没有发布页签，发布输出不跨项目泄漏
    checks.terminalIsolation = { ok: !publishTabPanel() && !publishTabButton() && !terminalText().includes('stream-first') && !terminalText().includes('stream-last') };
    await switchProject('发布终端UI检查');
    await waitFor(() => terminalText().includes('stream-last'));
    checks.terminalIsolation.ok &&= terminalText().includes('stream-first');
    // 收起隐藏中的 PowerShell，让发布面板成为唯一终端，实验室开关与后续 surface 检查只针对发布终端
    const shellCollapse = document.querySelector('[aria-label="收起 PowerShell 终端"]');
    if (shellCollapse) await click(shellCollapse);
    await terminalSetting(false);
    checks.terminalOff = { ok: !document.querySelector('.publish-terminal') && !!document.querySelector('.publish-dialog') };
    await click(document.querySelector('.publish-dialog [aria-label="关闭"]'));
    await switchProject(originalProject);
    window.__reqflowShowTerminal = async () => {
      document.querySelector('.overlay')?.click();
      if (button('返回项目菜单')) await click(button('返回项目菜单'));
      if (button('返回项目')) await click(button('返回项目'));
      await terminalSetting(true);
      await switchProject('发布终端UI检查');
      if (document.querySelector('.publish-terminal-reopen')) await click(document.querySelector('.publish-terminal-reopen'));
      await waitFor(() => !!publishTabButton());
      await click(publishTabButton());
      await waitFor(() => terminalText().includes('stream-last'));
      await waitFor(() => !veilVisible());
      if (publishTabPanel().querySelector('[role="status"]').textContent !== '发布完成') throw Error('Terminal lost completed result');
    };
    window.__reqflowHideTerminal = async () => {
      await terminalSetting(false);
      await switchProject(originalProject);
    };
    const dashboardEntry = button('数据看板');
    checks.statsMoved.ok &&= !!dashboardEntry.nextElementSibling?.textContent.includes('设置') && !!dashboardEntry.querySelector('svg');
    await click(dashboardEntry);
    await waitFor(() => !!document.querySelector('.stats-page .stats-panel'));
    // REQ-331：数据看板分标签显示；整页不出现竖向滚动，切换标签时内容区高度保持不变
    const statsPage = document.querySelector('.stats-page');
    const statsTab = label => [...document.querySelectorAll('.stats-tabs [role="tab"]')].find(el => el.textContent === label);
    const tabHeights = [], pageOverflow = [];
    const openStatsTab = async label => {
      await click(statsTab(label));
      await waitFor(() => statsTab(label).getAttribute('aria-selected') === 'true');
      tabHeights.push(Math.round(document.querySelector('.stats-tab-panel').getBoundingClientRect().height));
      pageOverflow.push(statsPage.scrollHeight > statsPage.clientHeight + 1);
    };
    const statsPanel = document.querySelector('.stats-panel');
    const kpis = statsPanel.querySelectorAll('.stats-kpi').length;
    await openStatsTab('需求趋势');
    let lines = statsPanel.querySelectorAll('.stats-plot svg path').length;
    const projectTag = [...statsPanel.querySelectorAll('.stats-project-tags .tag-btn')].find(el => el.textContent !== '全部');
    const projectTagName = projectTag?.textContent;
    await openStatsTab('AI 执行');
    lines += statsPanel.querySelectorAll('.stats-plot svg path').length;
    const barRows = statsPanel.querySelectorAll('.stats-bar-row').length;
    await openStatsTab('每日明细');
    const tableRows = document.querySelectorAll('.stats-table tbody tr').length;
    await openStatsTab('Token 消耗');
    await openStatsTab('项目分布');
    checks.statsTabsStable = { ok: tabHeights.length === 5 && new Set(tabHeights).size === 1 && pageOverflow.every(v => !v), heights: tabHeights, overflow: pageOverflow };
    const projectBars = [...statsPanel.querySelectorAll('.stats-chart-block')].find(el => el.querySelector('h4')?.textContent === '各项目需求量');
    await click([...projectBars.querySelectorAll('button')].find(el => el.textContent.includes(projectTagName)));
    await waitFor(() => !!document.querySelector('.milestone-view'));
    const milestone = document.querySelector('.milestone-view');
    checks.projectMilestones = { ok: !!milestone && !!milestone.querySelector('.milestone-hero h2') && milestone.querySelectorAll('.milestone-stat').length === 4 && (!milestone.querySelector('.milestone-timeline') || milestone.querySelectorAll('.milestone-item').length > 0) };
    const milestoneBack = [...milestone.querySelectorAll('button')].find(el => el.textContent.trim() === '返回统计');
    if (milestoneBack) await click(milestoneBack);
    await waitFor(() => !!document.querySelector('.stats-panel .stats-tabs'));
    await click(statsTab('需求趋势'));
    await waitFor(() => !!document.querySelector('.stats-panel .activity-calendar'));
    const restoredPanel = document.querySelector('.stats-panel');
    const tagAgain = [...restoredPanel.querySelectorAll('.stats-project-tags .tag-btn')].find(el => el.textContent === projectTagName);
    if (tagAgain) await click(tagAgain);
    const calendar = restoredPanel.querySelector('.activity-calendar');
    const calendarCells = [...calendar.querySelectorAll('button.activity-day')];
    const calendarProject = (await window.mygo.call('ReqFlow.Invoke', 'workspace:get', [])).state.projects.find(p => p.name === projectTagName);
    const created = new Map();
    for (const item of calendarProject?.items || []) {
      const time = item.history.find(e => e.event === '创建')?.time || item.flowEvents?.[0]?.time;
      if (!time) continue;
      const date = new Date(time), day = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
      created.set(day, (created.get(day) || 0) + 1);
    }
    const todayCell = calendarCells.at(-1);
    todayCell.focus();
    todayCell.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    const navigated = document.activeElement === calendarCells.at(-8);
    await click(calendarCells[0]);
    checks.activityCalendar = { ok: calendarCells.length === 365 && new Set(calendarCells.map(cell => cell.dataset.date)).size === 365 && navigated && calendarCells[0].getAttribute('aria-pressed') === 'true' && calendarCells.every(cell => cell.getAttribute('aria-label').includes(`新建 ${created.get(cell.dataset.date) || 0} 条`)) };
    const todayRange = [...restoredPanel.querySelectorAll('.stats-filters button')].find(el => el.textContent === '今日');
    await click(todayRange);
    const todayPlotsOk = [...restoredPanel.querySelectorAll('.stats-plot')].every(el => el.getAttribute('aria-label').includes('共 1 天'));
    await click(statsTab('Token 消耗'));
    await waitFor(() => !!restoredPanel.querySelector('.token-usage-block'));
    const tokenBlock = restoredPanel.querySelector('.token-usage-block');
    const localUsage = tokenBlock.querySelector('input[type="checkbox"]');
    const unchecked = !localUsage.checked;
    await click(localUsage);
    await waitFor(() => tokenBlock.textContent.includes('本地会话按实际用量日期统计'));
    const loaded = localUsage.checked;
    await click(localUsage);
    checks.statsTodayAndLocalUsage = { ok: todayRange.getAttribute('aria-pressed') === 'true' && todayPlotsOk && unchecked && loaded && !localUsage.checked };
    const rangeButton = [...restoredPanel.querySelectorAll('.stats-filters .segmented button')].find(el => el.textContent === '全部');
    if (rangeButton) await click(rangeButton);
    checks.statsPanel = { ok: kpis === 5 && lines === 3 && barRows > 0 && tableRows > 0 && restoredPanel.querySelectorAll('.token-usage-block .segmented button').length === 3 && restoredPanel.querySelector('.token-usage-block').textContent.includes('未采集不代表零消耗') };
    await click(button('返回项目'));
    await waitFor(() => !document.querySelector('.stats-panel'));
    // 独立浏览窗口由 smokeUI 在主窗口脚本结束后单独检查。
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('排期')));
    const toolbar = document.querySelector('.workspace-toolbar');
    const actionsBottom = toolbar.querySelector('.workspace-actions').getBoundingClientRect().bottom;
    const searchBottom = toolbar.querySelector('.search').getBoundingClientRect().bottom;
    checks.scheduleToolbar = { ok: toolbar.getBoundingClientRect().top >= document.querySelector('.list-scroll').getBoundingClientRect().bottom && [...toolbar.querySelectorAll('button')].every(el => el.getBoundingClientRect().bottom < innerHeight) };
    // REQ-139：批次与日期筛选在列表上方；2.13.4 起排期页操作键多于一行宽度，操作组可换行到筛选组下方，但不得高于筛选组或越出窗口
    const scheduleHeader = document.querySelector('.requirements > .list-header');
    const headerRect = scheduleHeader?.getBoundingClientRect();
    checks.listHeader = { ok: !!scheduleHeader && !!scheduleHeader.querySelector('.gen-count') && !!scheduleHeader.querySelector('[aria-label="排期日期范围"]') && headerRect.bottom <= document.querySelector('.list-scroll').getBoundingClientRect().top + 1 && !toolbar.querySelector('.workspace-schedule-filters') && toolbar.querySelector('.workspace-actions').getBoundingClientRect().top >= toolbar.querySelector('.workspace-filters').getBoundingClientRect().top - 1 && toolbar.querySelector('.workspace-actions').getBoundingClientRect().bottom <= innerHeight, header: !!scheduleHeader, genCount: !!scheduleHeader?.querySelector('.gen-count'), dateRange: !!scheduleHeader?.querySelector('[aria-label="排期日期范围"]'), above: scheduleHeader ? headerRect.bottom <= document.querySelector('.list-scroll').getBoundingClientRect().top + 1 : null, scheduleFilters: !!toolbar.querySelector('.workspace-schedule-filters') };
    checks.workspaceHeading = { ok: document.querySelector('.eyebrow').getBoundingClientRect().top <= 16 && document.querySelector('.title-actions > button').getBoundingClientRect().top >= document.querySelector('.top').getBoundingClientRect().bottom };
    // 工具栏底部在各页签保持稳定；排期页操作组可换行，其余页签单行不得低于排期页基线
    checks.sharedToolbar = { ok: true, failures: [] };
    for (const phase of ['需求池', '待验证', '归档', '排期']) {
      await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith(phase)));
      const current = document.querySelector('.workspace-toolbar');
      const rowAligned = Math.abs(current.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().bottom) < 1 && current.querySelector('.search').getBoundingClientRect().bottom <= current.getBoundingClientRect().bottom && current.getBoundingClientRect().top >= document.querySelector('.list-scroll').getBoundingClientRect().bottom;
      if (!rowAligned) checks.sharedToolbar.failures.push({ phase, toolbarBottom: current.getBoundingClientRect().bottom, baselineBottom: toolbar.getBoundingClientRect().bottom, searchBottom: current.querySelector('.search').getBoundingClientRect().bottom, toolbarTop: current.getBoundingClientRect().top, listBottom: document.querySelector('.list-scroll').getBoundingClientRect().bottom });
      checks.sharedToolbar.ok &&= rowAligned;
      // REQ-140：需求池排序固定在列表上方，滚动列表时位置不变
      if (phase === '需求池') {
        const sort = document.querySelector('.requirement-sort');
        const scroll = document.querySelector('.list-scroll');
        const fixed = sort && sort.parentElement.classList.contains('list-header') && sort.getBoundingClientRect().bottom <= scroll.getBoundingClientRect().top + 1;
        const before = sort.getBoundingClientRect().top;
        scroll.scrollTop = 160;
        const stable = Math.abs(sort.getBoundingClientRect().top - before) < 1;
        scroll.scrollTop = 0;
        checks.poolSort = { ok: !!fixed && stable };
      }
    }
    if (completionProject.name !== originalProject) {
      await switchProject(completionProject.name);
      await waitFor(() => document.querySelector('.main h1')?.textContent === completionProject.name);
    }
    // REQ-280：需求池长正文卡片在卡片内滚动，滚动条占用宽度且可实际滚动
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('需求池')));
    const longCard = [...document.querySelectorAll('.req-card')].find(card => card.querySelector('.item-title')?.textContent === '长正文滚动UI检查');
    const longBody = longCard?.querySelector('.body-copy');
    if (longBody) longBody.scrollTop = longBody.scrollHeight;
    const longStyle = longBody && getComputedStyle(longBody);
    checks.requirementBodyScroll = {
      ok: !!longBody && longBody.scrollHeight > longBody.clientHeight && longBody.offsetWidth > longBody.clientWidth && longBody.scrollTop > 0 && longStyle.overflowY === 'auto' && parseFloat(longStyle.maxHeight) > 0 && longStyle.webkitLineClamp === 'none',
      clientHeight: longBody?.clientHeight, scrollHeight: longBody?.scrollHeight, clientWidth: longBody?.clientWidth, offsetWidth: longBody?.offsetWidth,
      maxHeight: longStyle?.maxHeight, upperBound: longCard ? longCard.getBoundingClientRect().height : 0, scrollTop: longBody?.scrollTop
    };
    const scrollCheck = element => {
      if (!element) return { ok: false };
      element.scrollTop = element.scrollHeight;
      const style = getComputedStyle(element);
      const scrollbarWidth = element.offsetWidth - element.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
      return { ok: element.scrollTop > 0 && element.scrollHeight > element.clientHeight && scrollbarWidth >= 8 && ['auto', 'scroll'].includes(style.overflowY) && style.textOverflow !== 'ellipsis' && style.webkitLineClamp === 'none', scrollTop: element.scrollTop, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight, scrollbarWidth, overflowY: style.overflowY, scrollbarColor: style.scrollbarColor };
    };
    checks.requirementTitleScroll = scrollCheck([...document.querySelectorAll('.item-title')].find(el => el.textContent.startsWith('长标题滚动UI检查')));
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('排期')));
    const scheduledLongCard = [...document.querySelectorAll('.req-card')].find(card => card.querySelector('.item-title')?.textContent.startsWith('排期长标题滚动UI检查'));
    checks.scheduledTitleScroll = scrollCheck(scheduledLongCard?.querySelector('.item-title'));
    checks.scheduledBodyScroll = scrollCheck(scheduledLongCard?.querySelector('.body-copy'));
    const completeRegion = (element, endText) => {
      const scrolling = scrollCheck(element);
      if (!element) return scrolling;
      const paragraphs = [...element.querySelectorAll('p')];
      const last = paragraphs.find(p => p.textContent.endsWith(endText));
      const rect = element.getBoundingClientRect();
      const lastRect = last?.getBoundingClientRect();
      const unclamped = paragraphs.every(p => getComputedStyle(p).webkitLineClamp === 'none' && p.scrollHeight <= p.clientHeight + 1);
      const wrapped = element.scrollWidth <= element.clientWidth;
      const lastVisible = !!lastRect && lastRect.bottom <= rect.bottom + 1 && lastRect.bottom > rect.top;
      element.focus({ preventScroll: true });
      return { ...scrolling, ok: scrolling.ok && unclamped && wrapped && lastVisible && document.activeElement === element, unclamped, wrapped, lastVisible, paragraphs: paragraphs.length };
    };
    window.__reqflowCheckCardOverflow = async phase => {
      if (!document.querySelector('.navtab')) {
        await click(button('返回项目菜单') || button('返回项目'));
        if (button('放弃更改')) await click(button('放弃更改'));
        await waitFor(() => !!document.querySelector('.navtab'));
      }
      if (document.querySelector('.main h1')?.textContent !== completionProject.name) await switchProject(completionProject.name);
      await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith(phase)));
      const card = [...document.querySelectorAll('.req-card')].find(card => phase === '需求池'
        ? card.querySelector('.item-title')?.textContent === '长正文滚动UI检查'
        : card.querySelector('.item-title')?.textContent.startsWith('排期长标题滚动UI检查'));
      const criteria = completeRegion(card?.querySelector('.criteria'), '验收条件末尾可见');
      const failures = completeRegion(card?.querySelector('.failure-content'), '未通过说明末尾可见');
      let threeCriteria = { ok: true };
      if (phase === '需求池') {
        const short = [...document.querySelectorAll('.req-card')].find(card => card.querySelector('.item-title')?.textContent === '三条验收条件UI检查')?.querySelector('.criteria');
        const rows = short && [...short.querySelectorAll('p')];
        threeCriteria = { ok: !!short && rows.length === 3 && short.scrollHeight <= short.clientHeight && rows.at(-1).getBoundingClientRect().bottom <= short.getBoundingClientRect().bottom + 1, rows: rows?.length };
      }
      card?.querySelector('.criteria')?.scrollIntoView({ block: 'center' });
      return { ok: criteria.ok && failures.ok && threeCriteria.ok, phase, height: innerHeight, criteria, failures, threeCriteria };
    };
    checks.poolCardOverflow = await window.__reqflowCheckCardOverflow('需求池');
    checks.scheduleCardOverflow = await window.__reqflowCheckCardOverflow('排期');
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('执行中')));
    const executionCards = [...document.querySelectorAll('.req-card')];
    checks.executionCriteriaScroll = completeRegion(executionCards[0]?.querySelector('.criteria'), '验收条件末尾可见');
    checks.executionTab = { ok: executionCards.length === 5 && ['Codex', 'ZCode', 'Pi', 'Claude Code', 'OpenCode'].every(client => executionCards.some(card => card.querySelector('.execution-info strong')?.textContent.includes(client))) && executionCards.every(card => card.querySelector('.execution-info').textContent.includes('已执行')) };
    const projectExecutionCards = executionCards.map(card => card.querySelector('code').textContent);
    await click([...document.querySelectorAll('.side-label-action')].find(el => el.textContent.startsWith('执行中')));
    await waitFor(() => !!document.querySelector('.execution-page'));
    const globalCards = [...document.querySelectorAll('.execution-list .req-card')];
    checks.globalExecutionCriteriaScroll = completeRegion(globalCards.find(card => card.querySelector('.item-title')?.textContent.startsWith('领取状态UI检查'))?.querySelector('.criteria'), '验收条件末尾可见');
    const executingWorkspace = (await window.mygo.call('ReqFlow.Invoke', 'workspace:get', [])).state;
    const running = executingWorkspace.projects.flatMap(project => project.items.filter(i => !i.archived && i.status !== 'pending_verification' && i.aiExecution?.runId && !i.aiExecution.endedAt).map(item => ({ project, item })));
    checks.globalExecutionList = { ok: globalCards.length === running.length && running.every(({project,item}) => globalCards.some(card => card.querySelector('code').textContent === item.number && card.querySelector('.meta button').textContent === project.name && card.querySelector('.execution-info').textContent.includes('已执行'))) };
    const globalTime = document.querySelector('.execution-info').textContent;
    await new Promise(resolve => setTimeout(resolve, 1100));
    checks.globalExecutionList.ok &&= document.querySelector('.execution-info').textContent !== globalTime;
    await click([...document.querySelectorAll('.execution-page .segmented button')].find(el => el.textContent.startsWith('待验证')));
    const globalVersionCard = [...document.querySelectorAll('.execution-list .req-card')].find(card => card.querySelector('.body-copy')?.textContent === '完成说明UI检查');
    checks.globalComponentVersions = { ok: globalVersionCard?.querySelector('.verification-version')?.textContent.includes('3.0.0') && globalVersionCard.querySelector('.verification-components')?.textContent.includes('frontend：1.2.3') && globalVersionCard.querySelector('.verification-components')?.textContent.includes('backend：2.3.4') };
    await click([...document.querySelectorAll('.execution-page .segmented button')].find(el => el.textContent.startsWith('执行中')));
    const executionCard = [...document.querySelectorAll('.execution-list .req-card')].find(card => projectExecutionCards.includes(card.querySelector('code').textContent));
    const actions = [...executionCard.querySelectorAll('.card-actions button')];
    await click(actions.find(action => action.textContent === '进入项目'));
    await waitFor(() => !!document.querySelector('.navtab.active')?.textContent.startsWith('执行中'));
    checks.globalExecutionList.ok &&= !document.querySelector('.execution-page') && document.querySelectorAll('.req-card').length === 5;
    const timeBefore = document.querySelector('.execution-info').textContent;
    await new Promise(resolve => setTimeout(resolve, 1200));
    checks.executionClock = { ok: document.querySelector('.execution-info').textContent !== timeBefore };
    for (let n = 0; n < 5; n++) {
      await click(button('释放任务'));
      await click(button('确认释放'));
      await waitFor(() => !document.querySelector('[aria-label="释放 AI 任务"]'));
    }
    checks.executionRelease = { ok: ![...document.querySelectorAll('.navtab')].some(el => el.textContent.startsWith('执行中')) };
    // Release the second project's isolated fixture before the application exits.
    await switchProject('发布终端UI检查');
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('执行中')));
    await click(button('释放任务'));
    await click(button('确认释放'));
    await waitFor(() => !document.querySelector('[aria-label="释放 AI 任务"]'));
    await switchProject(completionProject.name);

    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('待验证')));
    const reportCard = [...document.querySelectorAll('.card-body')].find(el => el.querySelector('.item-title')?.textContent === '完成说明UI检查');
    const completionNote = reportCard?.querySelector('.completion-note');
    const noteText = completionNote?.querySelector('p');
    checks.completionNoteFull = { ok: !!noteText && noteText.textContent.includes('第20行：完整说明不截断') && noteText.scrollHeight > noteText.clientHeight && getComputedStyle(noteText).overflowY === 'auto', length: noteText?.textContent.length };
    checks.completionNote = { ok: completionNote?.querySelector('p').textContent.startsWith('已补齐完成说明，CLI检查通过') && !!(completionNote.compareDocumentPosition(reportCard.querySelector('.next-step')) & Node.DOCUMENT_POSITION_FOLLOWING), project: originalProject, titles: [...document.querySelectorAll('.item-title')].map(el => el.textContent), text: completionNote?.textContent || '', card: !!reportCard };
    const versions = reportCard?.querySelector('.verification-version');
    const componentRows = [...(versions?.querySelectorAll('.verification-components span') || [])];
    checks.componentVersions = { ok: versions?.textContent.includes('3.0.0') && componentRows.length === 2 && componentRows.some(el => el.textContent === 'frontend：1.2.3') && componentRows.some(el => el.textContent === 'backend：2.3.4') && componentRows.every(el => el.getBoundingClientRect().right <= reportCard.getBoundingClientRect().right), text: versions?.textContent };
    if (completionProject.name !== originalProject) {
      await switchProject(originalProject);
      await waitFor(() => document.querySelector('.main h1')?.textContent === originalProject);
    }
    await click([...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('归档')));
    const archiveNav = document.querySelector('.archive-folders');
    if (archiveNav) {
      // REQ-131：进入归档页即展开最新年/月，年份可折叠，点击日文件夹筛选、全部日期还原
      const yearButton = [...archiveNav.querySelectorAll('.archive-row')].find(el => /^\d{4} 年$/.test(el.querySelector('strong')?.textContent || ''));
      const monthsOnEntry = archiveNav.querySelectorAll('.archive-month').length;
      const openOnEntry = yearButton?.getAttribute('aria-expanded') === 'true';
      let collapsed = false;
      if (yearButton) {
        if (yearButton.getAttribute('aria-expanded') !== 'true') await click(yearButton);
        await click(yearButton);
        collapsed = archiveNav.querySelectorAll('.archive-month').length === 0;
        await click(yearButton);
      }
      const dayButton = archiveNav.querySelector('.archive-day');
      const total = document.querySelector('.list-foot span').textContent;
      if (dayButton) await click(dayButton);
      const dayCount = dayButton ? parseInt(dayButton.querySelector('span').textContent, 10) : 0;
      const dayFilter = dayButton
        ? dayButton.classList.contains('chosen') && document.querySelector('.list-foot span').textContent.startsWith(`${dayCount} 条需求`) && document.querySelector('.list-foot span').textContent !== total
        : true;
      checks.archiveFolders = { ok: !!openOnEntry && monthsOnEntry > 0 && collapsed && dayFilter, openOnEntry, monthsOnEntry, collapsed, dayFilter };
    } else checks.archiveFolders = { ok: true, note: 'no archived dates' };
    await click(document.querySelector('.navtab'));

    const deletion = document.querySelector('.side-project-del');
    if (deletion) {
      await click(deletion);
      checks.deleteMessage = { ok: document.querySelector('.dialog').textContent.includes('不会删除项目的源文件或目录') };
      await click(button('取消'));
    }
    // Delay marks persist, bulk selection skips them, manual selection remains available.
    const delayState = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    const delayPid = delayState.state.projects.find(project => project.name === originalProject).id;
    for (const title of ['延迟回归-普通', '延迟回归-延迟']) {
      const added = await window.mygo.call('ReqFlow.Invoke', 'workspace:apply', [{ op: 'item', project: delayPid, title, body: '延迟回归测试' }]);
      if (!added.ok) throw Error(JSON.stringify(added));
    }
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => [...document.querySelectorAll('.req-card')].some(el => el.textContent.includes('延迟回归-延迟')));
    const delaySearch = document.querySelector('[aria-label="搜索需求"]');
    const searchDelay = value => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(delaySearch, value);
      delaySearch.dispatchEvent(new Event('input', { bubbles: true }));
    };
    searchDelay('延迟回归-');
    await waitFor(() => document.querySelectorAll('.req-card').length === 2);
    const delayedCard = () => [...document.querySelectorAll('.req-card')].find(el => el.textContent.includes('延迟回归-延迟'));
    const delayButton = text => [...delayedCard().querySelectorAll('button')].find(el => el.textContent === text);
    await click(delayButton('延迟'));
    await waitFor(() => !!delayButton('取消延迟'));
    const persistedDelay = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.delayPersisted = { ok: persistedDelay.state.projects.find(project => project.id === delayPid).items.find(item => item.title === '延迟回归-延迟').deferred === true };
    const bulkDelay = () => [...document.querySelectorAll('.check-label')].find(el => el.textContent === '全选需求').querySelector('input');
    await click(bulkDelay());
    checks.delayBulkSkip = { ok: !delayedCard().querySelector('input[type="checkbox"]').checked && [...document.querySelectorAll('.req-card input[type="checkbox"]')].filter(el => el.checked).length === 1 && bulkDelay().checked };
    await click(delayedCard().querySelector('input[type="checkbox"]'));
    checks.delayManualSelection = { ok: delayedCard().querySelector('input[type="checkbox"]').checked };
    await click(bulkDelay());
    await click(delayButton('取消延迟'));
    await waitFor(() => !!delayButton('延迟'));
    await click(bulkDelay());
    checks.delayResume = { ok: [...document.querySelectorAll('.req-card input[type="checkbox"]')].every(el => el.checked) };
    await click(bulkDelay());
    searchDelay('');
    await new Promise(resolve => setTimeout(resolve, 60));
    await click(button('记录新需求'));
    const modalBar = document.querySelector('.modal-window-bar');
    // 记录需求弹窗只保留透明拖动层，不再重复渲染窗口按钮。
    checks.modalDragStrip = {
      ok: !!modalBar && !modalBar.querySelector('.window-controls')
        && getComputedStyle(modalBar).getPropertyValue('--app-region').trim() === 'drag'
        && Math.abs(modalBar.getBoundingClientRect().width - innerWidth) < 1
        && modalBar.getBoundingClientRect().bottom <= document.querySelector('.requirement-dialog').getBoundingClientRect().top + 1
    };
    // External Agent completes work while the new-requirement modal holds
    // stale project concurrency metadata. Saving and closing must both recover.
    const invokeAction = async action => {
      const result = await window.mygo.call('ReqFlow.Invoke', 'workspace:apply', [action]);
      if (!result.ok) throw Error(JSON.stringify(result));
      return result.state.projects.find(project => project.name === originalProject);
    };
    const currentState = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    const concurrentPid = currentState.state.projects.find(project => project.name === originalProject).id;
    let concurrent = await invokeAction({ op: 'item', project: concurrentPid, title: '并发完成测试', body: 'fixture' });
    const concurrentItem = concurrent.items.find(item => item.title === '并发完成测试');
    await invokeAction({ op: 'generate', project: concurrentPid, ids: [concurrentItem.id] });
    await invokeAction({ op: 'complete', project: concurrentPid, id: concurrentItem.id, summary: '模拟 Agent 回写' });
    const expectedPending = (await window.mygo.call('ReqFlow.Invoke', 'workspace:get', [])).state.projects.find(project => project.id === concurrentPid).items.filter(i => !i.archived && i.status === 'pending_verification').length;
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => [...document.querySelectorAll('.navtab')].find(el => el.textContent.startsWith('待验证'))?.textContent.includes(String(expectedPending)));
    checks.liveFlowWhileDraftOpen = { ok: !!document.querySelector('.requirement-dialog') };

    const concurrentInput = document.querySelector('.requirement-dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(concurrentInput, 'Agent 回写后仍可保存新需求');
    concurrentInput.dispatchEvent(new Event('input', { bubbles: true }));
    await click(button('保存需求'));
    await waitFor(() => !document.querySelector('.requirement-dialog'));
    const savedConcurrent = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    const concurrentProject = savedConcurrent.state.projects.find(project => project.id === concurrentPid);
    checks.concurrentNewRequirement = { ok: concurrentProject.items.some(item => item.body === 'Agent 回写后仍可保存新需求') && concurrentProject.items.find(item => item.id === concurrentItem.id).status === 'pending_verification' };
    await click(button('记录新需求'));
    await invokeAction({ op: 'item', project: concurrentPid, title: '草稿关闭并发变化', body: 'fixture' });
    const closeInput = document.querySelector('.requirement-dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(closeInput, '关闭窗口保留草稿');
    closeInput.dispatchEvent(new Event('input', { bubbles: true }));
    await click(document.querySelector('.requirement-dialog [aria-label="关闭"]'));
    await waitFor(() => !document.querySelector('.requirement-dialog'));
    const closedState = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    checks.concurrentDraftClose = { ok: closedState.state.projects.find(project => project.id === concurrentPid).requirementDraft.body === '关闭窗口保留草稿' };
    await click(button('记录新需求'));
    await click(button('展开更多设置 · 图片、标题与验收'));
    const textarea = document.querySelector('.requirement-dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, '长中文说明、附件与高级字段清空检查。'.repeat(35));
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    // REQ-292：放大编辑必须打开明显更高的输入框，且位于需求弹窗之上。
    await waitFor(() => !!document.querySelector('.body-expand-toggle'));
    const smallHeight = textarea.getBoundingClientRect().height;
    await click(document.querySelector('.body-expand-toggle'));
    await waitFor(() => !!document.querySelector('.body-expand-input'));
    const expandInput = document.querySelector('.body-expand-input').getBoundingClientRect();
    const expandTop = document.elementFromPoint(expandInput.left + expandInput.width / 2, expandInput.top + 20);
    checks.bodyExpand = { ok: expandInput.height >= Math.min(380, innerHeight - 240) - 1 && expandInput.height > smallHeight * 2 && !!expandTop?.closest('.body-expand-dialog') && expandInput.bottom <= innerHeight, small: smallHeight, large: expandInput.height };
    await click(document.querySelector('[aria-label="收起放大编辑"]'));
    await waitFor(() => !document.querySelector('.body-expand-input'));
    await click(document.querySelector('[aria-label="需求类型"] button:nth-child(3)'));
    await click(document.querySelector('[aria-label="优先级"] button'));
    await click(button('清空需求'));
    await waitFor(() => !document.querySelector('.requirement-advanced'));
    const reset = () => document.querySelector('.requirement-dialog textarea')?.value === '' && document.querySelector('[aria-label="需求类型"] [aria-pressed="true"]')?.textContent === '新需求' && document.querySelector('[aria-label="优先级"] [aria-pressed="true"]')?.textContent === 'P1 重要';
    checks.clearRequirement = { ok: reset() };
    const after = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    const draft = after.state.projects.find(project => project.name === originalProject).requirementDraft;
    checks.clearDraft = { ok: draft.body === '' && !draft.attachments?.length && draft.title === '' && draft.criteria === '' && draft.executor === 'ai' && draft.aiValidation === false };
    // REQ-181: file completion must escape the scrollable requirement dialog.
    const mentionInput = document.querySelector('.requirement-dialog textarea');
    if (document.querySelector('.guide-settings-summary .linked-dir')) {
      const typeMention = text => {
        mentionInput.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(mentionInput, text);
        mentionInput.setSelectionRange(text.length, text.length);
        mentionInput.dispatchEvent(new Event('input', { bubbles: true }));
      };
      typeMention('@');
      await waitFor(() => !!document.querySelector('.mention-menu'));
      await new Promise(resolve => requestAnimationFrame(resolve));
      const menu = document.querySelector('.mention-menu'), rect = menu.getBoundingClientRect();
      const dialog = document.querySelector('.requirement-dialog');
      const hit = document.elementFromPoint(rect.left + 12, rect.top + 12);
      checks.requirementMentionLayer = { ok: menu.parentElement === document.body && getComputedStyle(menu).position === 'fixed' && menu.contains(hit) && rect.top >= 0 && rect.bottom <= innerHeight && dialog.scrollHeight <= dialog.clientHeight + 1 };
      mentionInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('.mention-menu'));
      checks.requirementMentionEscape = { ok: !!document.querySelector('.requirement-dialog') };
      typeMention('');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    document.querySelector('.requirement-dialog').closest('.overlay').click();
    await waitFor(() => !document.querySelector('.requirement-dialog'));
    await click(document.querySelector('[aria-label="选择记录需求方式"]'));
    await click(button('功能转上下文'));
    const featureInput = document.querySelector('[aria-label="功能转上下文"] input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(featureInput, '需求排期');
    featureInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 60));
    await click(button('生成需求'));
    await waitFor(() => !!document.querySelector('.requirement-dialog'));
    checks.contextRequirement = { ok: document.querySelector('.requirement-dialog textarea').value.includes('context put --project') && document.querySelector('.requirement-dialog textarea').value.includes('需求排期') && document.querySelector('.requirement-dialog textarea').value.includes('联系') && !document.querySelector('.requirement-dialog textarea').value.includes('整理架构') };
    await click(button('清空需求'));
    await waitFor(() => !document.querySelector('.requirement-dialog [aria-label="关闭"]')?.disabled);
    document.querySelector('.requirement-dialog').closest('.overlay').click();
    await waitFor(() => !document.querySelector('.requirement-dialog'));
    await checkAIWorkspace();
    // REQ-151：编辑设置浮层按功能分 tab；REQ-150：引导词输入 @ 补全文件与目录
    const linkedDir = document.querySelector('.guide-settings-summary .linked-dir');
    await click(button('编辑设置'));
    await waitFor(() => !!document.querySelector('.project-guide-dialog'));
    const guideDialog = document.querySelector('.project-guide-dialog');
    const guideTabs = [...guideDialog.querySelectorAll('.settings-tabs button')];
    checks.guideTabs = { ok: guideTabs.map(el => el.textContent).join('|') === '引导词|基线模板|验证与发布|远程同步|版本历史' && guideDialog.querySelectorAll('.guidance-field').length === 2 && !!button('保存设置') && guideDialog.querySelectorAll('.guidance-field-head .btn').length === 2 };
    const guideBody = guideDialog.querySelector('.settings-body');
    checks.guideNoScrollbar = { ok: guideBody.scrollHeight <= guideBody.clientHeight + 1, scrollHeight: guideBody.scrollHeight, clientHeight: guideBody.clientHeight };
    checks.guideExpandedFits = { ok: true };
    const rulesLimitInput = guideDialog.querySelector('input[type="number"]');
    checks.rulesLimitField = { ok: !!rulesLimitInput && rulesLimitInput.value === '500' && rulesLimitInput.min === '50' && rulesLimitInput.max === '5000' };
    // 引导词默认只读文本块，点击进入编辑框；点另一个字段时前一个自动收起
    checks.guideView = { ok: guideDialog.querySelectorAll('.guidance-view').length === 2 && !guideDialog.querySelector('.guidance-input-wrap textarea') };
    checks.guideFullWidth = { ok: true, widths: [] };
    for (const field of guideDialog.querySelectorAll('.guidance-field')) {
      await click(field.querySelector('.guidance-view'));
      await waitFor(() => !!field.querySelector('textarea'));
      const inputWidth = field.querySelector('textarea').getBoundingClientRect().width;
      const available = field.querySelector('.guidance-input-wrap').getBoundingClientRect().width;
      checks.guideFullWidth.widths.push({ inputWidth, available });
      checks.guideFullWidth.ok &&= Math.abs(inputWidth - available) < 1 && inputWidth > 400;
      checks.guideExpandedFits.ok &&= guideBody.scrollHeight <= guideBody.clientHeight + 1;
      await click([...field.querySelectorAll('button')].find(el => el.textContent.trim() === '收起'));
    }
    if (linkedDir) {
      await click(guideDialog.querySelector('.guidance-field .guidance-view'));
      await waitFor(() => !!guideDialog.querySelector('.guidance-field .guidance-input-wrap textarea'));
      const guideInput = guideDialog.querySelector('.guidance-field .guidance-input-wrap textarea');
      const originalGuide = guideInput.value;
      const typeGuide = text => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(guideInput, text);
        guideInput.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const settle = () => new Promise(resolve => setTimeout(resolve, 120));
      typeGuide(originalGuide + ' 遵守@');
      await waitFor(() => {
        const menu = document.querySelector('.mention-menu');
        return !!menu && !menu.textContent.includes('正在读取目录');
      });
      const items = [...document.querySelectorAll('.mention-item')];
      if (items.length === 0) {
        checks.guideMention = { ok: true, note: 'mention list unavailable: ' + (document.querySelector('.mention-menu')?.textContent.trim() || '') };
      } else {
        let keyboardOK = true;
        if (items.length > 1) {
          const firstOn = items[0].classList.contains('on');
          guideInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
          await settle();
          keyboardOK = firstOn && !items[0].classList.contains('on') && items[1].classList.contains('on');
        }
        // 目录在列表前排（选中后追加 / 继续浏览），继续 ↓ 直到选中一个文件再回车插入
        for (let n = 0; n <= items.length && items.some(el => el.classList.contains('on')); n++) {
          const on = items.findIndex(el => el.classList.contains('on'));
          if (on >= 0 && !items[on].title.endsWith('/')) break;
          guideInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
          await settle();
        }
        guideInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await settle();
        const insertOK = /@[^\s]+ $/.test(guideInput.value) && !document.querySelector('.mention-menu');
        typeGuide(originalGuide + ' 遵守@');
        await waitFor(() => !!document.querySelector('.mention-menu'));
        await settle();
        guideInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        const escOK = !document.querySelector('.mention-menu') && !!document.querySelector('.project-guide-dialog');
        checks.guideMention = { ok: keyboardOK && insertOK && escOK, items: items.length, keyboardOK, insertOK, escOK };
      }
      typeGuide(originalGuide);
      // 「收起」回到文本块展示，再点击文本块重新进入编辑
      await click([...guideDialog.querySelectorAll('.guidance-field-actions .btn')].find(el => el.textContent.trim() === '收起'));
      await waitFor(() => guideDialog.querySelectorAll('.guidance-view').length === 2 && !guideDialog.querySelector('.guidance-input-wrap textarea'));
      const collapsed = guideDialog.querySelectorAll('.guidance-view').length === 2 && !guideDialog.querySelector('.guidance-input-wrap textarea');
      await click(guideDialog.querySelector('.guidance-view'));
      await settle();
      checks.guideCollapse = { ok: collapsed && guideDialog.querySelectorAll('.guidance-input-wrap textarea').length === 1 };
    } else checks.guideMention = { ok: true, note: 'project dir not linked' };
    await click(guideTabs.find(el => el.textContent === '版本历史'));
    await click(guideTabs.find(el => el.textContent === '验证与发布'));
    checks.guideRunTab = { ok: guideDialog.querySelectorAll('[aria-label="验证源类型"] button').length === 3 && guideDialog.querySelectorAll('[aria-label="发布设置"] button').length === 3 };
    await click(guideTabs.find(el => el.textContent === '基线模板'));
    checks.guideTemplateTab = { ok: !!guideDialog.querySelector('.settings-body textarea') };
    // REQ-288: exercise a real project write, retaining edits typed during its
    // pending response, and verify no-op saves avoid workspace writes entirely.
    const projectApply = window.reqflow.apply;
    const templateInput = guideDialog.querySelector('.settings-body textarea');
    const originalTemplate = templateInput.value;
    let projectWrites = 0;
    window.reqflow.apply = async action => { projectWrites++; await new Promise(resolve => setTimeout(resolve, 300)); return projectApply(action); };
    await edit(templateInput, originalTemplate + '\n项目异步保存检查');
    const projectSave = guideDialog.querySelector('.settings-footer .primary');
    projectSave.click(); projectSave.click();
    await waitFor(() => projectSave.disabled && projectSave.textContent.includes('保存中'));
    const projectInputsEnabled = !templateInput.disabled;
    await edit(templateInput, originalTemplate + '\n保存期间的新输入');
    await waitFor(() => !projectSave.disabled);
    const firstProjectWrites = projectWrites;
    const retainedNewInput = templateInput.value.endsWith('保存期间的新输入');
    const savedProjectState = await window.mygo.call('ReqFlow.Invoke', 'workspace:get', []);
    const projectID = savedProjectState.state.projects.find(p => p.name === document.querySelector('.main h1').textContent).id;
    const firstPersisted = savedProjectState.state.projects.find(p => p.id === projectID).baselineTemplate.endsWith('项目异步保存检查');
    await click(projectSave); await waitFor(() => !projectSave.disabled);
    const writesBeforeNoop = projectWrites;
    await click(projectSave); await waitFor(() => !projectSave.disabled);
    const noopWrites = projectWrites - writesBeforeNoop;
    window.reqflow.apply = async () => ({ ok: false, code: 'VERSION_CONFLICT', error: '版本冲突，请刷新后重试' });
    await edit(templateInput, originalTemplate + '\n失败后保留的输入');
    await click(projectSave); await waitFor(() => !projectSave.disabled);
    const failureRetained = templateInput.value.endsWith('失败后保留的输入') && guideDialog.textContent.includes('版本冲突');
    window.reqflow.apply = projectApply;
    await edit(templateInput, originalTemplate);
    await click(projectSave); await waitFor(() => !projectSave.disabled);
    checks.projectSettingsAsyncSave = { ok: firstProjectWrites === 1 && projectInputsEnabled && retainedNewInput && firstPersisted && noopWrites === 0 && failureRetained, firstProjectWrites, projectInputsEnabled, retainedNewInput, firstPersisted, noopWrites, failureRetained };
    guideDialog.closest('.overlay').click();
    await waitFor(() => !document.querySelector('.project-guide-dialog'));
    // Use a mock installer to check the update transition without running the installer.
    const updateState = window.reqflow.updateState, installUpdate = window.reqflow.installUpdate;
    window.reqflow.updateState = async () => ({ phase: 'ready', version: __REQFLOW_VERSION__ });
    window.reqflow.installUpdate = async () => ({ phase: 'installing' });
    await waitFor(() => !!button('安装'));
    await click(button('安装'));
    checks.installWithoutTaskCheck = { ok: !!button('启动安装…') && !document.querySelector('.update-confirm-dialog') };
    window.reqflow.updateState = updateState; window.reqflow.installUpdate = installUpdate;
    window.dispatchEvent(new CustomEvent('reqflow-close-request', { detail: { tasks: 3 } }));
    await waitFor(() => !!document.querySelector('.update-confirm-dialog'));
    const confirmation = document.querySelector('.update-confirm-dialog');
    const darkRules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).filter(rule => rule.media?.mediaText.includes('prefers-color-scheme: dark'));
    const mediaBefore = darkRules.map(rule => rule.media.mediaText);
    const luminance = css => {
      const channels = css.match(/[\d.]+/g).slice(0, 3).map(v => Number(v) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const confirmationThemes = {};
    for (const theme of ['light', 'dark']) {
      darkRules.forEach(rule => { rule.media.mediaText = theme === 'dark' ? 'all' : 'not all'; });
      const title = getComputedStyle(confirmation.querySelector('h3'));
      const foreground = luminance(title.color), background = luminance(getComputedStyle(confirmation).backgroundColor);
      const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      confirmationThemes[theme] = { ok: contrast >= 4.5 && parseFloat(title.fontSize) >= 17, contrast, color: title.color, background: getComputedStyle(confirmation).backgroundColor };
    }
    darkRules.forEach((rule, index) => { rule.media.mediaText = mediaBefore[index]; });
    checks.shutdownConfirmationContrast = { ok: Object.values(confirmationThemes).every(value => value.ok), ...confirmationThemes };
    await click([...confirmation.querySelectorAll('button')].find(el => el.textContent === '取消'));
    await click(button('记录新需求'));
    checks.reopenDraft = { ok: reset() && !document.querySelector('.requirement-advanced') };
    const buttons = [...document.querySelectorAll('.editor-footer button')];
    checks.editorLayout = { ok: buttons.map(el => el.textContent).join('|') === '清空需求|保存需求' && Math.abs(buttons[0].getBoundingClientRect().top - buttons[1].getBoundingClientRect().top) < 1 && buttons.every(el => el.getBoundingClientRect().bottom < innerHeight) };
    await click(button('展开更多设置 · 图片、标题与验收'));
    const body = document.querySelector('.requirement-dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(body, '长中文说明与十二张参考图片的布局检查。'.repeat(60));
    body.dispatchEvent(new Event('input', { bubbles: true }));
    const files = new DataTransfer();
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMr8AAAAASUVORK5CYII='), char => char.charCodeAt(0));
    for (let index = 0; index < 12; index++) files.items.add(new File([png], `参考图片${index + 1}.png`, { type: 'image/png' }));
    const upload = document.querySelector('.requirement-dialog input[type="file"]');
    upload.files = files.files;
    upload.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => document.querySelectorAll('.requirement-dialog .attachment-grid figure').length === 12);
    const dialog = document.querySelector('.requirement-dialog');
    checks.advancedLayout = { ok: dialog.scrollHeight <= dialog.clientHeight + 1 && buttons.every(el => el.getBoundingClientRect().bottom < innerHeight), images: 12, scrollHeight: dialog.scrollHeight, clientHeight: dialog.clientHeight };
  }
  return { ok: Object.values(checks).every(check => check.ok) && controls === 3 && dragRegion === 'drag' && controlsDragRegion === 'no-drag', title: document.title, sidebarProjects, controls, dragRegion, controlsDragRegion, checks };
  } catch (error) { throw Error('COMPLETED:' + Object.keys(checks).join(',') + ' :: ' + (error && error.stack || error)); }
})()
