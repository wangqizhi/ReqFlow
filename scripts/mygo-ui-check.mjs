// Exercise the actual portable binary with a consistent, isolated data copy.
import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, copyFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const chatOnly = process.env.REQFLOW_UI_CHAT_ONLY === '1';
const aiOnly = chatOnly || process.env.REQFLOW_UI_AI_ONLY === '1';
const portable = path.join(root, 'release/win-unpacked');
const installed = process.argv[2] || 'E:\\Program Files\\reqflow-data\\AppData\\Roaming\\ReqFlow';
const temporary = await mkdtemp(path.join(tmpdir(), 'reqflow-mygo-ui-'));
const data = path.join(temporary, 'data');
let child;
try {
  await mkdir(data);
  const cli = args => {
    const r = spawnSync(path.join(portable, 'ReqFlow.exe'), ['--cli', ...args, '--data-dir', data], { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout.slice(0, 500));
    return JSON.parse(r.stdout);
  };
  if (chatOnly) {
    cli(['project', 'create', '--name', '聊天测试']);
  } else {
    for (const name of ['workspace.json', 'ai-settings.json', 'local-agents.json']) {
      await copyFile(path.join(installed, name), path.join(data, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    const original = new DatabaseSync(path.join(installed, 'requirements.sqlite'), { readOnly: true });
    try { await backup(original, path.join(data, 'requirements.sqlite')); }
    finally { original.close(); }
  }
  const workspace = cli(['workspace', 'get']).state;
  // The isolated copy has no remote credentials; detach its copied associations
  // before fixture mutations so tests never contact or modify a real server.
  for (const project of workspace.projects.filter(p => p.serverAgent)) {
    const detached = spawnSync(path.join(portable, 'ReqFlow.exe'), ['--test-invoke'], {
      windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, REQFLOW_DATA_DIR: data },
      input: JSON.stringify({ channel: 'workspace:apply', args: [{ op: 'projectSync', project: project.id, server: null }] }) + '\n',
    });
    assert.equal(detached.status, 0, detached.error?.message || detached.stderr);
    assert.equal(JSON.parse(detached.stdout).ok, true, detached.stdout);
  }
  // Existing runs belong to the copied data, not to the four execution fixtures below.
  // Release them only in this script's isolated copy so UI checks stay deterministic.
  for (const project of workspace.projects) for (const item of project.items) {
    if (item.aiExecution?.runId && !item.aiExecution.endedAt) cli(['execution', 'release', '--project', project.id, '--id', item.id, '--run', item.aiExecution.runId]);
  }
  const project = workspace.projects[0].id;
  cli(['item', 'add', '--project', project, '--title', '新建需求 Token UI 检查', '--usage',
    JSON.stringify([{ model: 'reqflow-creation-ui', inputTokens: 173, outputTokens: 29 }])]);
  // Cover every text region, including the criteria and failure notes omitted
  // from the original long-title/body regression fixtures.
  const longBody = Array.from({ length: 30 }, (_, n) => `第 ${n + 1} 行：长正文滚动检查，超过卡片高度后应出现内部滚动条。`).join('\n');
  const shortCriteria = ['同步入口可触发并显示同步结果（成功/失败条目数）', '同步过程中不泄露明文密码到日志', '同步失败时保留原始数据并支持重试'];
  const longCriteria = [...shortCriteria, '长中文验收条件，换行后也不能隐藏。'.repeat(45), 'UnbrokenCriteriaText'.repeat(80), '第六项应完整显示', '第七项应完整显示', '验收条件末尾可见'];
  const longFailure = Array.from({ length: 20 }, (_, n) => `第 ${n + 1} 行：退回的问题必须完整显示，允许换行和滚动，不允许两行截断。`).join('\n') + '\n未通过说明末尾可见';
  const addFailure = id => {
    cli(['generate', '--project', project, '--items', id]);
    cli(['complete', '--project', project, '--id', id, '--summary', '隔离测试，生成验证退回说明']);
    cli(['verify', '--project', project, '--id', id, '--pass', 'false', '--note', longFailure]);
  };
  cli(['item', 'add', '--project', project, '--title', '三条验收条件UI检查', '--body', '复现截图中的三条验收条件，第三条必须完整显示。', '--criteria', shortCriteria.join(';')]);
  const poolLong = cli(['item', 'add', '--project', project, '--title', '长正文滚动UI检查', '--body', longBody, '--criteria', longCriteria.join(';')]).item.id;
  addFailure(poolLong);
  const longTitle = '长标题滚动UI检查' + '这是一段直接记录在标题中的长需求，必须能够滚动查看完整内容。'.repeat(80);
  cli(['item', 'add', '--project', project, '--title', longTitle]);
  const scheduledLong = cli(['item', 'add', '--project', project, '--title', '排期' + longTitle, '--body', longBody, '--criteria', longCriteria.join(';')]).item.id;
  addFailure(scheduledLong);
  cli(['generate', '--project', project, '--items', scheduledLong]);
  const item = cli(['item', 'add', '--project', project, '--title', '完成说明UI检查', '--body', '仅存在于隔离副本']).item.id;
  cli(['generate', '--project', project, '--items', item]);
  // REQ-293：完成说明不再截断为 50 字，长说明在卡片内滚动。
  const longSummary = '已补齐完成说明，CLI检查通过' + Array.from({ length: 20 }, (_, n) => `
第${n + 1}行：完整说明不截断`).join('');
  cli(['complete', '--project', project, '--id', item, '--summary', longSummary]);
  if (aiOnly) {
    for (const n of [1, 2, 3]) {
      const review = cli(['item', 'add', '--project', project, '--title', '连续审阅UI检查' + n, '--body', '隔离审阅测试']).item.id;
      cli(['generate', '--project', project, '--items', review]);
      cli(['complete', '--project', project, '--id', review, '--summary', '审阅说明' + n]);
    }
  }
  const componentFixture = spawnSync(path.join(portable, 'ReqFlow.exe'), ['--test-invoke'], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000, env: { ...process.env, REQFLOW_DATA_DIR: data },
    input: JSON.stringify({ channel: 'workspace:apply', args: [{ op: 'verificationVersion', project, id: item, version: 1,
      value: '3.0.0', components: { frontend: '1.2.3', backend: { version: '2.3.4', file: 'backend/package.json' }, invalid: 42 } }] }) + '\n',
  });
  assert.equal(componentFixture.status, 0, componentFixture.error?.message || componentFixture.stderr);
  assert.equal(JSON.parse(componentFixture.stdout).ok, true, componentFixture.stdout);
  const executionItems = ['codex', 'zcode', 'pi', 'claude-code', 'opencode'].map(client => ({ client,
    id: cli(['item', 'add', '--project', project, '--title', '领取状态UI检查 ' + client, '--criteria', longCriteria.join(';')]).item.id }));
  const executionBatch = cli(['generate', '--project', project, '--items', executionItems.map(i => i.id).join(',')]).batch;
  for (const entry of executionItems) cli(['execution', 'claim', '--project', project, '--run', randomUUID(), '--client', entry.client,
    '--claims', JSON.stringify([{ id: entry.id, version: 1, batchId: executionBatch.id, hash: executionBatch.hash }])]);
  const publishFixture = path.join(temporary, 'publish-fixture');
  await mkdir(publishFixture);
  await writeFile(path.join(publishFixture, 'publish.ps1'), "Write-Output 'stream-first'; Start-Sleep -Milliseconds 4000; [Console]::Error.WriteLine('stream-stderr'); Write-Output 'stream-last'", 'utf8');
  const fixture = spawnSync(path.join(portable, 'ReqFlow.exe'), ['--test-invoke'], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, REQFLOW_DATA_DIR: data },
    input: JSON.stringify({ channel: 'workspace:apply', args: [{ op: 'project', name: '发布终端UI检查', dir: publishFixture }] }) + '\n',
  });
  assert.equal(fixture.status, 0, fixture.error?.message || fixture.stderr);
  assert.equal(JSON.parse(fixture.stdout).ok, true, fixture.stdout);
  const publishProject = cli(['workspace', 'get']).state.projects.find(p => p.name === '发布终端UI检查');
  const crossItem = cli(['item', 'add', '--project', publishProject.id, '--title', '跨项目执行UI检查']).item.id;
  const crossBatch = cli(['generate', '--project', publishProject.id, '--items', crossItem]).batch;
  cli(['execution', 'claim', '--project', publishProject.id, '--run', randomUUID(), '--client', 'codex', '--claims', JSON.stringify([{ id: crossItem, version: 1, batchId: crossBatch.id, hash: crossBatch.hash }])]);
  const reportPath = path.join(temporary, 'report.json');
  const env = { ...process.env, REQFLOW_DATA_DIR: data, REQFLOW_WEBVIEW_DIR: path.join(temporary, 'webview'), REQFLOW_UI_INTERACTIONS: '1', REQFLOW_UI_NOTIFICATION: process.env.REQFLOW_UI_NOTIFICATION || '1' };
  let stderr = '';
  child = spawn(path.join(portable, 'ReqFlow.exe'), ['--smoke-ui', reportPath], {
    cwd: portable, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', value => { stderr += value; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(Error('MyGO UI check timed out')); }, 240_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(Error(`MyGO exited ${code}: ${stderr}`)); });
  });
  child = undefined;
  assert.ok((await stat(path.join(temporary, 'webview', 'ReqFlow', 'WebView2'))).isDirectory(), 'Native WebView2 must use the isolated test profile');
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  await mkdir(path.join(root, 'tmp'), { recursive: true });
  await writeFile(path.join(root, chatOnly ? 'tmp/mygo-chat-report.json' : aiOnly ? 'tmp/mygo-ai-workspace-report.json' : 'tmp/mygo-ui-report.json'), JSON.stringify(report, null, 2));
  if (!aiOnly) {
    await copyFile(reportPath + '.png', path.join(root, 'tmp/mygo-ui-check.png'));
    await copyFile(reportPath + '.compact.png', path.join(root, 'tmp/mygo-ui-compact.png'));
    const compact = JSON.parse(await readFile(reportPath + '.compact.json', 'utf8'));
    assert.equal(compact.ok, true, JSON.stringify(compact));
    const schedule = JSON.parse(await readFile(reportPath + '.schedule.json', 'utf8'));
    assert.equal(schedule.ok, true, JSON.stringify(schedule));
    await copyFile(reportPath + '.schedule.png', path.join(root, 'tmp/mygo-schedule-compact.png'));
    for (const height of [900, 720]) for (const phase of ['pool', 'schedule']) {
      const suffix = `.card-${phase}-${height}`;
      const layout = JSON.parse(await readFile(reportPath + suffix + '.json', 'utf8'));
      await writeFile(path.join(root, `tmp/mygo${suffix}.json`), JSON.stringify(layout, null, 2));
      await copyFile(reportPath + suffix + '.png', path.join(root, `tmp/mygo${suffix}.png`));
      assert.equal(layout.ok, true, JSON.stringify(layout));
    }
    for (const height of [900, 720]) for (const surface of ['terminal', 'sidebar', 'stats', 'milestones', 'directory', 'content', 'projects', 'guide', 'ssh', 'project-import', 'settings-api', 'settings-cli', 'settings-data', 'settings-memory', 'mods-protocol', 'mods-agents', 'mods-lab']) {
      const suffix = `.${surface}-${height}`;
      const layout = JSON.parse(await readFile(reportPath + suffix + '.json', 'utf8'));
      assert.equal(layout.ok, true, JSON.stringify(layout));
      await copyFile(reportPath + suffix + '.png', path.join(root, `tmp/mygo-${surface}-${height}.png`));
    }
    for (const height of [900, 720]) {
      const detached = JSON.parse(await readFile(`${reportPath}.detached-${height}.json`, 'utf8'));
      assert.equal(detached.ok, true, JSON.stringify(detached));
      // Native maximize must keep the terminal veil covered and reveal content only after the final paint.
      assert.equal(detached.maximize?.ok, true, JSON.stringify(detached.maximize));
      await writeFile(path.join(root, `tmp/mygo-terminal-detached-${height}.json`), JSON.stringify(detached, null, 2));
      await copyFile(`${reportPath}.detached-${height}.png`, path.join(root, `tmp/mygo-terminal-detached-${height}.png`));
    }
    if (env.REQFLOW_UI_NOTIFICATION === '1') assert.equal(report.notification?.ok, true, JSON.stringify(report.notification));
  }
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.match(report.title, /ReqFlow/);
  assert.equal(report.checks['app:info'].backend, 'go');
  assert.equal(report.checks['app:info'].version, pkg.version);
  assert.ok(report.checks['workspace:get'].count > 0);
  console.log(JSON.stringify(report));
  console.log('MyGO portable UI passed with an isolated copy of installed data.');
} finally {
  child?.kill();
  // Only remove the verified temporary directory created by this script.
  const relative = path.relative(path.resolve(tmpdir()), path.resolve(temporary));
  if (!relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(temporary).startsWith('reqflow-mygo-ui-')) {
    await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}
