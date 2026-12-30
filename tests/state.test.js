import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, applyEvent, gateReason, currentTask, pendingEntries, workflowHint, summarize, readingLimits, remainingBudget, MCP_PREFIX } from '../state.js';
const task = (overrides = {}) => ({ id: 't', sessionId: 's', topic: 'test', turn: 0, userSeq: -1, retrieval: 'ready', closed: false, planOnly: false, ...overrides });
const record = (type, payload, name = type === 'task' ? 'knowledge_task' : 'knowledge_writeback') => ({ type: 'tool/ptc-dispatch', seq: 1, data: { name, isError: false, meta: { weknoraFlow: { version: 1, type, ...payload } } } });
function ready(overrides) { return applyEvent(initialState({ id: 's' }), record('task', { task: task(overrides) })); }
test('non-lifecycle content cannot manufacture a retrieval receipt', () => {
  const state = initialState({ id: 's' });
  assert.equal(applyEvent(state, record('task', { task: task() }, 'read')), state);
  assert.match(gateReason({ name: 'bash' }, state), /先调用/);
});
test('native results and PTC metadata both replay lifecycle records', () => {
  let state = initialState({ id: 's' });
  state = applyEvent(state, { type: 'tool/call', data: { name: 'knowledge_task', callId: 'c' } });
  state = applyEvent(state, { type: 'tool/result', data: { message: { toolCallId: 'c', isError: false, content: [] }, meta: { weknoraFlow: { version: 1, type: 'task', task: task() } } } });
  assert.equal(currentTask(state).retrieval, 'ready');
});
test('only genuine user messages require task acknowledgement', () => {
  let state = ready();
  state = applyEvent(state, { type: 'user/message', seq: 4, data: { source: { kind: 'weknora-flow' } } });
  assert.equal(gateReason({ name: 'bash' }, state), undefined);
  state = applyEvent(state, { type: 'user/message', seq: 5, data: { source: { kind: 'user' } } });
  assert.match(gateReason({ name: 'bash' }, state), /continue/);
  state = applyEvent(state, { type: 'user/message', seq: 6, data: { role: 'user', content: [] } });
  assert.equal(state.userSeq, 6);
});
test('silent workflow has no work for a greeting or a completed task', () => {
  const empty = initialState({ id: 's' });
  const greeting = applyEvent(empty, { type: 'user/message', seq: 1, data: { content: '你好，你是谁' } });
  assert.equal(workflowHint(greeting), '');
  assert.equal(workflowHint(ready({ closed: true, outcome: 'none' })), '');
  assert.equal(gateReason({ name: 'knowledge_status' }, greeting), undefined);
  assert.match(gateReason({ name: 'write' }, greeting), /先调用/);
});
test('system guidance reflects the gate without including untrusted task data', () => {
  const secret = 'PRIVATE-{{name}}';
  for (const [fields, expected] of [
    [{ retrieval: 'selection_required' }, /选库/],
    [{ retrieval: 'failed' }, /许可/],
    [{ retrieval: 'offline', needsEvidence: true }, /pending/],
    [{ hits: [{ knowledge_id: secret }] }, /knowledge_read/],
    [{}, /finish/],
  ]) {
    const state = ready({ topic: secret, error: secret, ...fields });
    const before = structuredClone(state);
    assert.match(workflowHint(state), expected);
    assert.ok(!workflowHint(state).includes(secret));
    assert.deepEqual(state, before);
  }
});
test('old work stays passive when the next prompt precedes user message admission', () => {
  const nextTurn = applyEvent(ready(), { type: 'turn/start', data: { turn: 1 } });
  for (const state of [nextTurn, ready({ turn: undefined })]) {
    assert.match(workflowHint(state), /未收尾任务 1 项/);
    assert.doesNotMatch(workflowHint(state), /finish/);
  }
  const resumed = applyEvent(nextTurn, record('task', { task: task({ turn: 1 }) }));
  assert.match(workflowHint(resumed), /finish/);
});
test('an interrupted search is not a fresh request to select more bases', () => {
  const failed = ready({ retrieval: 'selection_required', attemptedBases: ['code'] });
  const reason = gateReason({ name: 'bash' }, failed);
  assert.match(reason, /暂停/);
  assert.doesNotMatch(reason, /选库/);
  assert.ok(workflowHint(failed).includes(reason));
  const child = { ...failed, child: true };
  assert.match(workflowHint(child), /主智能体/);
  assert.match(gateReason({ name: 'bash' }, child), /不得自行离线/);
});
test('new user input does not treat interrupted work as a new request', () => {
  const prior = ready({ hits: [{ knowledge_id: 'unfinished' }] });
  const next = applyEvent(prior, { type: 'user/message', seq: 2, data: { content: '谢谢' } });
  assert.match(workflowHint(next), /未收尾任务 1 项/);
  assert.doesNotMatch(workflowHint(next), /knowledge_read|finish/);
  assert.equal(summarize(next).activeTask.unreadHitCount, 1);
  assert.match(gateReason({ name: 'bash' }, next), /continue/);
});
test('recovery counts a deferred task without an entry until its own entry is tracked', () => {
  const deferred = ready({ closed: true, outcome: 'pending' });
  assert.equal(summarize(deferred).unfinishedTasks.length, 1);
  const entry = { id: 'e', taskId: 't', status: 'pending', title: 'secret', body: 'secret' };
  const pending = applyEvent(deferred, record('entry', { entry }));
  assert.equal(summarize(pending).unfinishedTasks.length, 0);
  assert.match(workflowHint(pending), /待写回 1 条/);
  assert.doesNotMatch(workflowHint(pending), /secret|finish/);
  const reconciled = applyEvent(pending, record('entry', { entry: { ...entry, status: 'written' } }));
  assert.equal(workflowHint(reconciled), '');
});
test('failed retrieval blocks substantive tools; ready and explicit offline permit', () => {
  assert.match(gateReason({ name: 'bash' }, ready({ retrieval: 'failed' })), /检索失败/);
  assert.equal(gateReason({ name: 'bash' }, ready({ retrieval: 'offline' })), undefined);
  assert.equal(gateReason({ name: 'write' }, ready()), undefined);
});
test('preparation only allows identity reads, not arbitrary project content', () => {
  const state = initialState({ id: 's' });
  assert.equal(gateReason({ name: 'read', arguments: { file_path: '/project/package.json' } }, state), undefined);
  assert.match(gateReason({ name: 'read', arguments: { file_path: '/project/src/main.js' } }, state), /先调用/);
});
test('raw MCP writes denied unless internal parent is authorized', () => {
  const exec = { name: MCP_PREFIX + 'add_document' };
  assert.match(gateReason(exec, ready()), /prepare|准备/);
  assert.equal(gateReason(exec, ready(), { internalWrite: true }), undefined);
  assert.match(gateReason({ name: MCP_PREFIX + 'future_mutation' }, ready()), /未识别/);
});
test('children may never write, even with internal authorization', () => {
  const state = { ...ready(), child: true };
  assert.match(gateReason({ name: MCP_PREFIX + 'update_document' }, state, { internalWrite: true }), /子智能体/);
  assert.match(gateReason({ name: 'knowledge_writeback' }, state), /主智能体/);
});
test('planning and pending planning deny local mutations and knowledge writes', () => {
  assert.match(gateReason({ name: 'knowledge_writeback' }, ready({ planOnly: true })), /计划/);
  assert.match(gateReason({ name: 'edit' }, ready(), { planActive: true }), /计划/);
  assert.match(gateReason({ name: MCP_PREFIX + 'delete_document' }, ready({ planOnly: true }), { internalWrite: true }), /计划/);
});
test('entry records preserve body and confirmed identity across replay', () => {
  let state = ready({ project: { needsConfirmation: true } });
  const project = { root: '/project', id: 'p', name: 'p', pathSegment: 'p-1234', source: 'user-confirmed', needsConfirmation: false };
  state = applyEvent(state, record('entry', { entry: { id: 'e', taskId: 't', body: 'complete content', status: 'pending', project } }));
  assert.equal(pendingEntries(state)[0].body, 'complete content');
  assert.deepEqual(currentTask(state).project, project);
  assert.deepEqual(state.mappings['/project'], project);
});
test('different-session task receipts cannot be replayed as current task', () => {
  const state = initialState({ id: 'new' });
  assert.equal(applyEvent(state, record('task', { task: task() })), state);
});
test('automatic project detection never persists as manual confirmation', () => {
  const project = { root: '/project', id: 'p', source: 'package.json', needsConfirmation: false };
  const state = applyEvent(ready({ project }), record('entry', { entry: { id: 'e', taskId: 't', project } }));
  assert.deepEqual(state.mappings, {});
});
test('delete matches receipt target, base and document, including legacy default targets', () => {
  let state = ready({ targetId: 'http:first' });
  state = applyEvent(state, record('task', { task: task({ id: 'b', targetId: 'http:second' }) }));
  state = applyEvent(state, record('task', { task: task({ id: 'legacy' }) }));
  state = applyEvent(state, record('task', { task: task({ id: 'default', targetId: 'weknora-zcode' }) }));
  for (const taskId of ['t', 'b', 'legacy']) {
    const entry = { id: taskId, taskId, documentId: 'd', kbId: 'c', status: taskId === 'b' ? 'written' : 'pending' };
    state = applyEvent(state, record('entry', { entry }));
  }
  const remove = taskId => record('delete', { taskId, knowledgeId: 'd', kbId: 'c' });
  state = applyEvent(state, remove('b'));
  assert.equal(state.entries.b.status, 'deleted');
  assert.equal(state.entries.t.status, 'pending');
  assert.equal(state.entries.legacy.status, 'pending');
  state = applyEvent(state, remove('default'));
  assert.equal(state.entries.legacy.status, 'deleted');
  assert.deepEqual(pendingEntries(state).map(entry => entry.id), ['t']);
});
test('Cordis inspection is read-only; computer and plugin operations still require a ready task', () => {
  const pending = ready({ hits: [{ knowledge_id: 'unchecked' }] });
  for (const name of ['cordis_inspect', 'cordis_inspect_list', 'cordis_inspect_query']) {
    for (const state of [initialState(), pending, ready({ planOnly: true })]) {
      assert.equal(gateReason({ name }, state), undefined);
      assert.equal(gateReason({ name }, state, { planActive: true }), undefined);
    }
  }
  for (const name of ['cua', 'cua_run_code', 'plugin_market', 'plugin_manager']) {
    assert.match(gateReason({ name }, initialState()), /先调用/);
    assert.match(gateReason({ name }, pending), /knowledge_read/);
    assert.match(gateReason({ name }, ready({ planOnly: true })), /计划模式/);
    assert.match(gateReason({ name }, ready(), { planActive: true }), /计划模式/);
    assert.equal(gateReason({ name }, ready()), undefined);
  }
});
test('progress queries are read-only; ending a read-only task does not end native planning', () => {
  const open = ready({ planOnly: true, retrieval: 'failed' });
  const closed = ready({ planOnly: true, closed: true });
  for (const name of ['timeline_read', 'timeline_pull', 'team_task_get', 'team_task_list']) {
    assert.equal(gateReason({ name }, open), undefined);
    assert.equal(gateReason({ name }, closed, { planActive: true }), undefined);
  }
  for (const name of ['timeline_tasks', 'team_task_update', 'write']) {
    assert.match(gateReason({ name }, open), /计划模式/);
    assert.match(gateReason({ name }, closed), /begin/);
    assert.match(gateReason({ name }, closed, { planActive: true }), /计划模式/);
  }
});
test('confirmed deletion revokes the read receipt and supersedes a written status', () => {
  const data = { knowledgeId: 'x', kbId: 'c', title: 'sample', reason: 'duplicate', taskId: 't' };
  let state = ready({ readIds: ['x'], readProgress: { x: null }, readBases: { x: 'c' }, hits: [{ knowledge_id: 'x' }], evidenceSeen: true });
  state = applyEvent(state, record('entry', { entry: { id: 'e', taskId: 't', documentId: 'x', kbId: 'c', status: 'written', searchable: true } }));
  state = applyEvent(state, record('delete', data));
  assert.equal(state.entries.e.status, 'deleted');
  assert.equal(state.entries.e.searchable, false);
  assert.deepEqual(currentTask(state).hits, []);
  assert.equal(currentTask(state).evidenceSeen, false);
  assert.match(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'x' } }, state), /knowledge_read/);
});
test('failed lifecycle results cannot authorize execution', () => {
  const state = initialState({ id: 's' }), event = record('task', { task: task() });
  event.data.isError = true;
  assert.equal(applyEvent(state, event), state);
});
test('finished task does not authorize subsequent substantive operations', () => {
  assert.match(gateReason({ name: 'bash' }, ready({ closed: true })), /先调用/);
});
test('batch reads require a live scope but are allowed in plan mode', () => {
  assert.match(gateReason({ name: 'knowledge_read' }, initialState({ id: 's' })), /knowledge_task/);
  assert.equal(gateReason({ name: 'knowledge_read' }, ready({ planOnly: true })), undefined);
  assert.equal(gateReason({ name: 'knowledge_read' }, ready({ planOnly: true }), { planActive: true }), undefined);
  // It is a plugin-local tool, not an upstream MCP name: the MCP-prefixed form stays unrecognized.
  assert.match(gateReason({ name: MCP_PREFIX + 'read_documents' }, ready()), /未识别/);
  // Substantive tools still wait for retrieval before a read tool is used alongside them.
  assert.match(gateReason({ name: 'bash' }, initialState({ id: 's' })), /先调用/);
});
test('retrieval hits require a knowledge_read evidence record before substantive tools and writeback', () => {
  let state = ready({ needsEvidence: true, evidenceSeen: false, bases: [{ id: 'code', name: '代码' }] });
  assert.match(gateReason({ name: 'bash' }, state), /knowledge_read/);
  assert.match(gateReason({ name: 'knowledge_writeback' }, state), /knowledge_read/);
  assert.equal(gateReason({ name: 'knowledge_read' }, state), undefined);
  assert.match(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'd1' } }, state), /knowledge_read/);
  state = applyEvent(state, { type: 'tool/call', seq: 1, data: { name: 'knowledge_read', callId: 'read-1' } });
  state = applyEvent(state, { type: 'tool/result', seq: 2, data: {
    message: { toolCallId: 'read-1', isError: false, content: [] },
    meta: { weknoraFlow: { version: 1, type: 'read', taskId: 't', count: 1, knowledgeIds: ['d1'], pages: [{ knowledge_id: 'd1', knowledge_base_id: 'code', offset: 0, nextOffset: null }] } },
  } });
  assert.equal(currentTask(state).evidenceSeen, true);
  assert.equal(gateReason({ name: 'bash' }, state), undefined);
  assert.equal(gateReason({ name: 'knowledge_writeback' }, state), undefined);
  assert.equal(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'd1' } }, state), undefined);
  assert.match(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'other' } }, state), /knowledge_read/);
});
test('every retrieval hit must be read before substantive tools are admitted', () => {
  let state = ready({ needsEvidence: true, evidenceSeen: false, readIds: [],
    hits: [{ knowledge_id: 'a' }, { knowledge_id: 'b' }] });
  assert.match(gateReason({ name: 'bash' }, state), /knowledge_read/);
  state = applyEvent(state, { type: 'tool/call', seq: 1, data: { name: 'knowledge_read', callId: 'read-1' } });
  state = applyEvent(state, { type: 'tool/result', seq: 2, data: {
    message: { toolCallId: 'read-1', isError: false, content: [] },
    meta: { weknoraFlow: { version: 1, type: 'read', taskId: 't', count: 1, knowledgeIds: ['a'] } },
  } });
  assert.equal(currentTask(state).evidenceSeen, true);
  assert.match(gateReason({ name: 'bash' }, state), /knowledge_read/);
  state = applyEvent(state, { type: 'tool/call', seq: 3, data: { name: 'knowledge_read', callId: 'read-2' } });
  state = applyEvent(state, { type: 'tool/result', seq: 4, data: {
    message: { toolCallId: 'read-2', isError: false, content: [] },
    meta: { weknoraFlow: { version: 1, type: 'read', taskId: 't', count: 1, knowledgeIds: ['b'] } },
  } });
  assert.deepEqual(currentTask(state).readIds.sort(), ['a', 'b']);
  assert.equal(gateReason({ name: 'bash' }, state), undefined);
  assert.equal(gateReason({ name: 'knowledge_writeback' }, state), undefined);
});
test('a selection_required task blocks substantive tools and asks for selectedBaseIds', () => {
  const state = ready({ retrieval: 'selection_required', searchedBases: [], bases: [] });
  assert.match(gateReason({ name: 'bash' }, state), /selectedBaseIds/);
  assert.equal(gateReason({ name: 'knowledge_task' }, state), undefined);
});
test('a hit with next_offset stays unread until a completed page record arrives', () => {
  let state = ready({ hits: [{ knowledge_id: 'a' }], readIds: [], readProgress: {}, needsEvidence: true, evidenceSeen: false });
  const applyRead = (pages, callId) => {
    state = applyEvent(state, { type: 'tool/call', data: { name: 'knowledge_read', callId } });
    state = applyEvent(state, { type: 'tool/result', data: {
      message: { toolCallId: callId, isError: false, content: [] },
      meta: { weknoraFlow: { version: 1, type: 'read', taskId: 't', count: 1, knowledgeIds: ['a'], pages } },
    } });
  };
  applyRead([{ knowledge_id: 'a', nextOffset: 20 }], 'page-1');
  assert.equal(currentTask(state).readProgress.a, 20);
  assert.match(gateReason({ name: 'bash' }, state), /knowledge_read/);
  applyRead([{ knowledge_id: 'a', nextOffset: null }], 'page-2');
  assert.equal(currentTask(state).readProgress.a, null);
  applyRead([{ knowledge_id: 'a', offset: 0, nextOffset: 1 }], 'preview');
  assert.equal(currentTask(state).readProgress.a, null);
  assert.equal(gateReason({ name: 'bash' }, state), undefined);
});
test('only accepted, unfinished pages retain a boundary for the current base', () => {
  const step = (state, base, offset, nextOffset, lastIndex) => applyEvent(state, record('read', {
    taskId: 't', knowledgeIds: ['d'], pages: [{
      knowledge_id: 'd', knowledge_base_id: base, offset, nextOffset,
      ...(lastIndex == null ? {} : { boundary: { lastIndex } }),
    }],
  }, 'knowledge_read'));
  const legacy = step(ready(), 'a', 0, 8);
  const partial = step(legacy, 'a', 8, 9, 10);
  assert.deepEqual(currentTask(partial).readBoundaries.d, { lastIndex: 10 });
  const late = step(partial, 'a', 8, 10, 12);
  assert.deepEqual(currentTask(late).readBoundaries, currentTask(partial).readBoundaries);
  const moved = step(late, 'b', 0, 1, 2);
  assert.deepEqual(currentTask(moved).readBoundaries.d, { lastIndex: 2 });
  const finished = step(moved, 'b', 1, null);
  assert.deepEqual(currentTask(finished).readBoundaries, {});
  assert.deepEqual(currentTask(step(finished, 'b', 0, 1, 2)).readBoundaries, {});
  const deleted = applyEvent(moved, record('delete', { taskId: 't', knowledgeId: 'd', kbId: 'b' }));
  assert.deepEqual(currentTask(deleted).readBoundaries, {});
});
test('a skipped page cannot become a legacy completion on replay', () => {
  const before = ready({ hits: [{ knowledge_id: 'd' }], readIds: [] });
  const after = applyEvent(before, record('read', { taskId: 't', knowledgeIds: ['d'], pages: [{ knowledge_id: 'd', offset: 4, nextOffset: null }] }, 'knowledge_read'));
  assert.deepEqual(currentTask(after).readIds, []);
  assert.match(gateReason({ name: 'bash' }, after), /knowledge_read/);
});
test('private reads require a current task and explicit scope, even for optional wiki arguments', () => {
  const approved = { bases: [{ id: 'p', name: 'private', private: true }], searchedBases: ['p'], readIds: ['x'], readBases: { x: 'p' }, readProgress: { x: null } };
  for (const state of [ready({ ...approved, closed: true }), ready({ ...approved, userSeq: 2 })]) {
    for (const exec of [{ name: 'knowledge_read' }, { name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'x' } }, { name: MCP_PREFIX + 'ask', arguments: { knowledge_base_ids: ['p'] } }]) assert.match(gateReason(exec, state), /knowledge_task/);
  }
  assert.match(gateReason({ name: MCP_PREFIX + 'wiki_read_page', arguments: { slug: 'x' } }, ready(approved)), /knowledge_base_id/);
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_id: 'p' } }, ready(approved)), /knowledge_base_ids/);
  assert.match(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'x' } }, { ...ready(approved), child: true }), /私密/);
});
test('raw WeKnora scoped reads require a task and cannot target an unauthorized private base', () => {
  const bases = [{ id: 'code', name: '代码知识库' }, { id: 'priv', name: '个人健康（私密）' }];
  const state = ready({ bases, searchedBases: ['code'] });
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['priv'] } }, state), /私密/);
  assert.equal(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['code'] } }, state), undefined);
  assert.equal(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['priv'] } }, state, { internalRead: true }), undefined);
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { query: 'unscoped' } }, state), /knowledge_base_ids/);
  assert.equal(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { query: 'internal' } }, state, { internalRead: true }), undefined);
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['priv'] } }, initialState({ id: 's' })), /knowledge_task/);
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['new-base'] } }, state), /当前任务目录/);
  const approved = ready({ bases, searchedBases: ['code', 'priv'] });
  assert.equal(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['priv'] } }, approved), undefined);
  const described = ready({ bases: [{ id: 'hidden', name: '内部资料', description: '仅私密人员可见' }], searchedBases: ['code'] });
  assert.match(gateReason({ name: MCP_PREFIX + 'search_knowledge', arguments: { knowledge_base_ids: ['hidden'] } }, described), /私密/);
});

const hit = { knowledge_id: 'long', knowledge_base_id: 'c' };
const withReview = (state, fields, extra = {}) => applyEvent(state, record('read', {
  taskId: 't', pages: [], knowledgeIds: [], reviews: [{ ...hit, ...fields }], ...extra,
}, 'knowledge_read'));
test('an irrelevant legacy hit at offset 7400 can be dismissed without completing it', () => {
  const state = ready({ hits: [hit], readIds: ['long'], readBases: { long: 'c' }, readProgress: { long: 7400 }, evidenceSeen: true });
  const before = summarize(state).activeTask;
  assert.equal(before.pendingHitCount, 1);
  assert.equal(before.evidenceSeen, false);
  assert.deepEqual(before.readIds, []);
  assert.deepEqual(remainingBudget(before.readUsage, readingLimits(), 'long'), { chunks: 0, ms: 120000 });
  const next = withReview(state, { status: 'skipped', reason: 'unrelated {{secret}}' });
  const current = summarize(next).activeTask;
  assert.equal(current.readProgress.long, 7400);
  assert.equal(current.pendingHitCount, 0);
  assert.equal(current.unreadHitCount, 1);
  assert.equal(current.evidenceSeen, false);
  assert.equal(gateReason({ name: 'edit' }, next), undefined);
  assert.doesNotMatch(workflowHint(next), /secret|long|7400/);
  assert.match(gateReason({ name: MCP_PREFIX + 'read_document', arguments: { knowledge_id: 'long' } }, next), /knowledge_read/);
});
test('only a valid disposition for the current hit can resolve the gate', () => {
  const state = ready({ hits: [hit] });
  for (const bad of [
    { status: 'skipped', reason: ' ' }, { status: 'skipped', reason: 'other', knowledge_base_id: 'other' },
    { status: 'excerpt', query: 'a', count: 0 }, { status: 'excerpt', count: 1 },
    { status: 'excerpt', query: 'a', count: 1, knowledge_id: 'other' },
  ]) assert.match(gateReason({ name: 'bash' }, withReview(state, bad)), /knowledge_read/);
  const excerpt = { status: 'excerpt', query: 'part', count: 1 };
  const partial = withReview(state, excerpt);
  assert.equal(gateReason({ name: 'bash' }, partial), undefined);
  assert.deepEqual(currentTask(partial).readProgress, {});
  assert.deepEqual(currentTask(partial).readIds, []);
  assert.equal(summarize(partial).activeTask.evidenceSeen, false);
  for (const review of [excerpt, { status: 'skipped', reason: 'other' }]) {
    const strict = withReview(ready({ hits: [hit], requireFull: true }), review);
    assert.match(gateReason({ name: 'knowledge_writeback' }, strict), /全文/);
  }
  const removed = applyEvent(partial, record('delete', { taskId: 't', knowledgeId: 'long', kbId: 'c' }));
  assert.deepEqual(currentTask(removed).reviews, {});
});
test('read budgets survive replay and old receipts cannot rewind usage or pause', () => {
  const limits = readingLimits();
  assert.deepEqual(limits, { maxDocumentChunks: 100, maxTaskChunks: 300, maxReadSeconds: 120 });
  const readUsage = { byDocument: { long: 90, other: 205 }, chunks: 295, elapsedMs: 119990 };
  assert.deepEqual(remainingBudget(readUsage, limits, 'long'), { chunks: 5, ms: 10 });
  assert.deepEqual(remainingBudget(readUsage, readingLimits({ maxTaskChunks: 500 }), 'long'), { chunks: 10, ms: 10 });
  assert.deepEqual(remainingBudget(readUsage, readingLimits({ maxReadSeconds: 10 }), '__proto__'), { chunks: 5, ms: 0 });
  const pause = record('read', { taskId: 't', pages: [], readVersion: 1, readUsage, readPaused: true }, 'knowledge_read');
  const paused = applyEvent(ready({ hits: [hit] }), pause);
  assert.match(gateReason({ name: 'edit' }, paused), /暂停/);
  assert.match(workflowHint(paused), /暂停/);
  assert.equal(applyEvent(paused, pause), paused);
  assert.equal(withReview(paused, { status: 'skipped', reason: 'late' }, { readVersion: 1 }), paused);
  assert.equal(summarize(paused).activeTask.readUsage.chunks, 295);
});
