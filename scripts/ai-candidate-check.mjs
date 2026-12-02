import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  stdin: { contents: `export * from './src/core/ai-candidate-review'; export * from './src/core/ai-candidate-similarity';`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { editCandidate, mergeCandidateReply, resolveCandidateReview, indexProjectRequirements, similarProjectRequirements } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const item = { id: 'local', title: '草稿', body: '发送时的正文', type: 'feature', priority: 'P1', criteria: ['第一条'] };
const sent = { item, selected: true };
const untouched = { item: { ...item, id: 'other' }, selected: false };
const local = editCandidate(sent, { body: '用户在回复前编辑了正文' });
const proposal = { ...item, body: 'AI 的正文', title: 'AI 的标题', type: 'bug', priority: 'P0', criteria: ['替换第一条'] };
const result = mergeCandidateReply([sent, untouched], [local, untouched], [untouched.item, proposal], '2026-12-01T00:00:00Z');
assert.equal(result.drafts[1], untouched);
const [recovered] = JSON.parse(JSON.stringify(result.drafts));
const { revisionId } = result.changes[0];
assert.equal(result.changes[0].candidateId, item.id);
assert.equal(recovered.item.body, local.item.body);
assert.equal(recovered.item.title, proposal.title);
assert.equal(recovered.reviews[0].fields.find(change => change.field === 'body').state, 'conflict');
assert.equal(recovered.reviews[0].fields.length, 5);
assert.equal(resolveCandidateReview(recovered, revisionId, 'keep'), recovered);
const choseAI = resolveCandidateReview(recovered, revisionId, 'ai', 'body');
assert.equal(choseAI.item.body, proposal.body);
const manuallyEdited = editCandidate(choseAI, { priority: 'P2' });
const reverted = resolveCandidateReview(manuallyEdited, revisionId, 'revert');
assert.deepEqual(reverted.item, { ...item, priority: 'P2', body: local.item.body });
assert.deepEqual(reverted.reviews, []);
const choseLocal = resolveCandidateReview(recovered, revisionId, 'local', 'body');
assert.equal(resolveCandidateReview(choseLocal, revisionId, 'keep').item.body, local.item.body);

const later = { ...proposal, title: '下一轮标题', body: local.item.body };
const second = mergeCandidateReply([recovered], [recovered], [later], '2026-12-01T00:01:00Z').drafts[0];
assert.equal(resolveCandidateReview(second, revisionId, 'revert').item.title, later.title);

const base = { ...item, title: '候选提交时预览目标项目', body: '候选提交前展示目标项目和所选条目，检查正文和验收条件。' };
const originals = [
  { ...base, id: 'one', number: 'REQ-001', status: 'ready', title: base.title, body: '草稿历史清理' },
  { ...base, id: 'two', number: 'REQ-002', status: 'in_progress', title: '', body: base.body + '保留未提交的候选。' },
  { ...base, id: 'three', number: 'REQ-003', status: 'pending_verification', title: '', body: '候选提交前展示目标项目和所选条目，校对正文和验收条件。' },
  { ...base, id: 'four', number: 'REQ-004', status: 'archived', archived: true, title: '', body: base.body },
  { ...base, id: 'unrelated', number: 'REQ-005', status: 'ready', title: '键盘连接', body: '蓝牙键盘重复断连时自动恢复配对。' },
];
const matches = similarProjectRequirements(base, indexProjectRequirements(originals));
assert.equal(matches.length, 3);
assert.ok(matches.some(match => match.item.id === 'one' && match.evidence.includes('标题相同')));
assert.ok(matches.some(match => match.item.archived && match.evidence.includes('正文相同')));
assert.equal(similarProjectRequirements({ ...base, title: '' }, indexProjectRequirements(originals)).length, 3);
for (const original of originals.slice(0, 4)) {
  const [match] = similarProjectRequirements(base, indexProjectRequirements([original]));
  assert.equal(match.item.status, original.status);
  assert.ok(match.evidence.some(point => point.startsWith('「')));
}
assert.deepEqual(similarProjectRequirements(base, indexProjectRequirements([originals.at(-1)])), []);
console.log('PASS: Chinese similarity, field conflicts, serialized reviews, and isolated round reverts.');
