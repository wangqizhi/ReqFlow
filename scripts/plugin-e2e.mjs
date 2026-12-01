// Actual Go CLI; isolated legacy JSON fixture verifies existing Agent contracts.
import { build } from 'esbuild';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readRun, completeRun, callCli, matchProject } from '../plugins/reqflow-agent/scripts/reqflow.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'reqflow-plugin-'));
try {
  const app = path.join(temp, 'app'), data = path.join(temp, 'data');
  const root = path.join(temp, '中文 项目'), child = path.join(root, 'src');
  const sibling = path.join(temp, '中文 项目-other');
  await Promise.all([fs.mkdir(app), fs.mkdir(data), fs.mkdir(child, { recursive: true }), fs.mkdir(sibling)]);
  const domainFile = path.join(temp, 'domain.mjs');
  await build({ entryPoints: ['src/core/domain.ts'], outfile: domainFile, bundle: true,
    platform: 'node', format: 'esm', logLevel: 'silent' });
  const { makeProject, apply } = await import(pathToFileURL(domainFile).href);
  const p = makeProject('同名项目'), other = makeProject('同名项目');
  p.dir = root; other.dir = sibling;
  const state = { projects: [p, other] };
  for (const title of ['需要完成', '保持执行中', '未提交'])
    await apply(state, { op: 'item', project: p.id, title, body: '完整正文超过预览也要可读', criteria: '满足验收' });
  const [first, second, ready] = p.items;
  await apply(state, { op: 'generate', project: p.id, ids: [first.id, second.id] });
  await apply(state, { op: 'submit', project: p.id, batch: p.batches[0].id });
  const config = { executable: path.resolve('release/win-unpacked/ReqFlow.exe'), args: [], dataDir: data };
  const store = path.join(data, 'workspace.json');
  let version = 1;
  const save = async () => fs.writeFile(store, JSON.stringify({ id: 'local_electron', version: version++, data: state }));
  await save();
  assert.equal((await matchProject(state.projects, child)).project.id, p.id);
  assert.equal((await matchProject(state.projects, sibling)).project.id, other.id);
  await assert.rejects(matchProject([p, { ...other, dir: root }], root), /多个/);
  await assert.rejects(matchProject([p], sibling), /没有匹配/);
  const nested = { ...other, dir: child };
  assert.equal((await matchProject([p, nested], child)).project.id, nested.id);
  const run = await readRun(config, child, path.join(temp, 'runs'));
  assert.equal(run.requirements.length, 2);
  assert.ok(!run.requirements.some(i => i.id === ready.id));
  assert.equal(run.requirements[0].requirement.body, first.body);
  const report = { items: [{ id: first.id, summary: '已实现', validation: '测试通过', usage: [{ model: 'fixture-model', reasoningEffort: 'high', inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, source: 'provider-report' }] }] };
  await assert.rejects(completeRun(run.runFile, { items: [{ ...report.items[0], id: ready.id }] }, child), /未领取/);
  await assert.rejects(completeRun(run.runFile, report, root), /目录/);
  const result = await completeRun(run.runFile, report, child);
  assert.equal(result.ok, true);
  const after = await callCli(config, ['workspace', 'get']);
  assert.equal(after.state.projects[0].items[0].status, 'pending_verification');
  assert.equal(after.state.projects[0].items[0].history[0].usage[0].totalTokens, 120);
  assert.equal(after.state.projects[0].items[0].history[0].usage[0].model, 'fixture-model');
  assert.equal(after.state.projects[0].items[1].status, 'in_progress');
  assert.equal(after.state.projects[0].items[2].status, 'ready');
  assert.equal((await completeRun(run.runFile, report, child)).outcomes[0].status, 'already_completed');

  // Re-submitting the same version changes the selected batch; old run must not complete it.
  await save();
  const oldRun = await readRun(config, root, path.join(temp, 'runs'));
  await apply(state, { op: 'generate', project: p.id, ids: [first.id] });
  await apply(state, { op: 'submit', project: p.id, batch: p.batches[0].id });
  await save();
  assert.equal((await completeRun(oldRun.runFile, report, root)).ok, false);
  await apply(state, { op: 'revert', project: p.id, id: first.id });
  await apply(state, { op: 'item', project: p.id, id: first.id, body: '新版本' });
  await save();
  assert.equal((await completeRun(oldRun.runFile, report, root)).ok, false);
  await apply(state, { op: 'guidance', project: p.id, text: '新引导词' });
  await save();
  const stale = await readRun(config, root, path.join(temp, 'runs'));
  assert.equal(stale.requirements.length, 0);
  assert.equal(stale.runFile, null);
  assert.ok(!stale.requirements.some(i => i.id === second.id));
  // Draft schedules are executable without submit; executor selection is respected.
  for (const executor of ['ai', 'human', 'plugin:other', 'agent:other']) {
    await apply(state, { op: 'item', project: p.id, title: executor, executor });
  }
  const assigned = p.items.slice(-4);
  await apply(state, { op: 'generate', project: p.id, ids: assigned.map(i => i.id) });
  await save();
  const scheduled = await readRun(config, root, path.join(temp, 'runs'));
  assert.equal(scheduled.requirements.length, 1);
  assert.equal(scheduled.requirements[0].id, assigned[0].id);
  assert.equal(scheduled.requirements[0].requirement.executor, 'ai');
  assert.equal(scheduled.requirements[0].requirement.status, 'ready');
  for (const item of assigned.slice(1)) assert.ok(scheduled.skipped.some(entry => entry.id === item.id), `missing excluded executor ${item.executor}`);
  const scheduledReport = { items: [{ id: assigned[0].id, summary: '已完成AI排期任务', validation: '测试通过' }] };
  assert.equal((await completeRun(scheduled.runFile, scheduledReport, root)).ok, true);
  const scheduledAfter = await callCli(config, ['workspace', 'get']);
  assert.equal(scheduledAfter.state.projects[0].items.find(i => i.id === assigned[0].id).status, 'pending_verification');
  for (const item of assigned.slice(1)) assert.equal(scheduledAfter.state.projects[0].items.find(i => i.id === item.id).status, 'ready');
  assert.equal((await callCli(config, ['item', 'list', '--project', p.id, '--executor', 'human'])).items.length, 1);
  // Editing the executor invalidates the schedule; an old snapshot cannot be used.
  Object.assign(p, scheduledAfter.state.projects[0]);
  await apply(state, { op: 'item', project: p.id, id: assigned[1].id, executor: 'ai' });
  await save();
  assert.equal((await readRun(config, root, path.join(temp, 'runs'))).requirements.length, 0);
  await assert.rejects(apply(state, { op: 'complete', project: p.id, id: assigned[1].id, batch: p.batches[0].id, version: assigned[1].version }), /已变化/);
  await assert.rejects(apply(state, { op: 'item', project: p.id, executor: 'invalid' }), /执行方式/);
  const payloadFile = path.join(temp, '新建需求.json');
  const body = '--正文\n带分号;和路径 C:\\测试\\项目';
  await fs.writeFile(payloadFile, JSON.stringify({ body, criteria: ['包含;分号'], type: 'improvement', priority: 'P2' }));
  const bridgeOptions = ['--exe', config.executable, '--data-dir', data, '--config', path.join(temp, 'unused-config.json')];
  const created = [];
  for (const host of ['reqflow-agent', 'reqflow-agent-antigravity', 'reqflow-agent-claude', 'reqflow-agent-dsh', 'reqflow-agent-pi', 'reqflow-agent-zcode']) {
    const { main } = await import(`../plugins/${host}/scripts/reqflow.mjs`);
    const result = await main(['create', '--cwd', child, '--file', payloadFile, ...bridgeOptions]);
    assert.equal(result.ok, true, host);
    assert.equal(result.project.id, p.id);
    assert.equal(result.item.status, 'ready');
    assert.deepEqual(result.item.criteria, ['包含;分号']);
    assert.equal(result.item.priority, 'P2');
    created.push(result.item.id);
  }
  const { main: create } = await import('../plugins/reqflow-agent/scripts/reqflow.mjs');
  const unmatched = await create(['create', '--cwd', temp, '--body', '未匹配目录', ...bridgeOptions]);
  assert.equal(unmatched.selectionRequired, true);
  assert.equal(unmatched.projects.length, 2);
  const otherResult = await create(['create', '--cwd', child, '--project', other.id, '--body', '--标题样式', ...bridgeOptions]);
  assert.equal(otherResult.project.id, other.id);
  assert.equal(otherResult.item.bodyPreview, '--标题样式');
  const mcp = spawnSync(process.execPath, [path.resolve('plugins/reqflow-agent-antigravity/scripts/mcp-server.mjs')], {
    env: { ...process.env, REQFLOW_EXE: config.executable, REQFLOW_DATA_DIR: data, REQFLOW_PLUGIN_CONFIG: path.join(temp, 'unused-config.json') },
    input: [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'reqflow_create', arguments: { cwd: child, body, type: 'improvement' } } },
    ].map(value => JSON.stringify(value) + '\n').join(''),
    encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  assert.equal(mcp.status, 0, mcp.error?.message || mcp.stderr);
  const [discovery, call] = mcp.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(discovery.result.tools.some(tool => tool.name === 'reqflow_create'));
  assert.equal(call.result.isError, false);
  const receipt = JSON.parse(call.result.content[0].text);
  assert.equal(receipt.usageReceipt, receipt.item.id);
  created.push(receipt.item.id);
  const final = (await callCli(config, ['workspace', 'get'])).state;
  assert.equal(final.projects[0].batches.length, p.batches.length);
  assert.deepEqual(final.projects[0].items.slice(-7).map(item => item.id), created);
  assert.ok(final.projects[0].items.slice(-7).every(item => item.body === body && !item.aiExecution));
  assert.equal(final.projects[1].items.length, 1);
  console.log('PASS: six plugin bridge entry points, Antigravity MCP, stable project selection, UTF-8 and ready status.');
  console.log('PASS: 实际 Go CLI 领取/部分完成/幂等重试；目录边界、重复绑定、最新批次、版本与引导词冲突。');
} finally {
  // This is an absolute path allocated by mkdtemp under the intended OS temp directory.
  assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(temp, { recursive: true, force: true });
}
