import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const source = read('client.js');
const box = { module: {}, URL, crypto: webcrypto };
vm.runInNewContext(source, box);
const { saveConnection, saveBudget, BUDGETS, rowTitle, dictionary, registerRows } = box.module.exports;

test('the browser factory is registered for this package, with no relative dependencies', () => {
  const loads = [];
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => loads.push(entry) } } });
  assert.equal(loads.length, 1);
  assert.equal(loads[0].id, JSON.parse(read('package.json')).name);
  assert.equal(typeof loads[0].factory, 'function');
  assert.deepEqual([...source.matchAll(/require\('([^']+)'\)/g)].map(m => m[1]), ['react']);
});

test('Chinese labels omit IDs, arguments, and incomplete or unknown actions', () => {
  const zh = dictionary(0);
  const title = (name, action) => rowTitle(name, { args: { text: key => key === 'action' ? action : 'private content' } }, key => zh[key]);
  assert.equal(title('mcp__weknora-zcode__list_knowledge_bases'), '工具调用 weknora 查询知识库列表');
  assert.equal(title('mcp__ptc-weknora__list_knowledge_bases'), '工具调用 weknora 查询知识库列表');
  assert.equal(title('mcp__a__b__ask'), '工具调用 weknora 向知识库提问');
  assert.equal(title('knowledge_writeback', 'commit'), '工具调用 知识库写回 · 提交');
  assert.equal(rowTitle('knowledge_writeback', { args: { text: () => 'commit' } }, key => dictionary(1)[key]),
    'Tool call · Knowledge writeback · commit');
  assert.equal(title('knowledge_writeback', 'prepare'), '工具调用 知识库写回 · 准备');
  assert.equal(title('knowledge_writeback', 'delete'), '工具调用 知识库写回 · 删除');
  assert.equal(title('knowledge_status'), '工具调用 查询知识状态');
  assert.equal(title('knowledge_read'), '工具调用 核验知识原文');
  for (const action of ['beg', 'unknown', '__proto__', undefined]) assert.equal(title('knowledge_task', action), '工具调用 知识任务');
  for (const [action, text] of Object.entries({ begin: '开始', continue: '继续', supplement: '补充检索', finish: '结束' })) {
    assert.equal(title('knowledge_task', action), '工具调用 知识任务 · ' + text);
  }
});

test('keyed views follow custom server changes, without overriding other servers or leaking subscriptions', () => {
  const rows = new Set(), listeners = new Set();
  let state = { status: 'loading' }, shutdown;
  const form = { getSnapshot: () => state, subscribe(f) { listeners.add(f); return () => listeners.delete(f); } };
  registerRows({ configForms: { get(id) { assert.equal(id, 'ptc-weknora-settings'); return form; } }, slots: {
    inject(name, setup) { assert.equal(name, 'tool.call.toolview'); shutdown = setup(); },
    register({ key }) { assert.ok(!rows.has(key)); rows.add(key); return () => rows.delete(key); },
  } });
  assert.equal(rows.size, 4 + 12 * 2);
  const update = serverName => {
    state = { status: 'ready', value: { serverName } };
    for (const f of listeners) f();
  };
  update('team'); update('team');
  assert.equal(rows.size, 40);
  assert.ok(rows.has('mcp__team__read_document'));
  assert.ok(!rows.has('bash') && !rows.has('mcp__other__ask'));
  for (const key of rows) {
    const title = rowTitle(key, {}, k => dictionary(0)[k]);
    assert.doesNotMatch(title, /undefined|mcp__|knowledge_|\{\}/);
  }
  update('weknora-zcode');
  assert.equal(rows.size, 28); assert.ok(!rows.has('mcp__team__read_document'));
  shutdown(); assert.equal(rows.size, 0); assert.equal(listeners.size, 0);
});

const endpoint = 'https://kb.example.org/mcp/fixture';
const ref = 'PTC_WEKNORA_' + 'a'.repeat(32);
const base = { revision: 3, writable: true, value: { serverName: 'weknora-zcode', url: endpoint, credentialRef: ref, auth: 'bearer', timeoutMs: 60000 } };
const draft = { ...base.value, mode: 'direct', token: '', seconds: '80' };
function services(accepted = true) {
  const calls = [], secrets = new Map([[ref, true]]);
  let snapshot = base;
  const form = { getSnapshot: () => snapshot, async mutate(ops, revision) {
    assert.equal(revision, base.revision);
    calls.push(Object.fromEntries(ops.map(op => [op.path[0], op.value])));
    if (!accepted) snapshot = { ...base, status: 'ready', revision: base.revision + 1 };
    return accepted;
  } };
  const credentials = {
    async set(id, value) { secrets.set(id, value); return { ok: true }; },
    async unset(id) { secrets.delete(id); return { ok: true }; },
  };
  return { calls, secrets, credentials, form, save: (changes, initial = base) => saveConnection(form, credentials, initial, { ...draft, ...changes }) };
}

test('a failed credential RPC cannot replace a working key or report a successful save', async () => {
  const { credentials, save, calls, secrets } = services();
  credentials.set = async () => ({ ok: false, error: { code: 'unavailable' } });
  assert.equal(await save({ token: 'new-value' }), 'secretFailed');
  assert.equal(calls.length, 0);
  assert.deepEqual([...secrets.keys()], [ref]);
});

test('credential cleanup errors distinguish an accepted save from a rejected one', async () => {
  for (const accepted of [true, false]) {
    const { credentials, save, secrets } = services(accepted);
    credentials.unset = async () => ({ ok: false });
    assert.equal(await save({ token: 'new-value' }), accepted ? 'cleanupFailed' : 'rollbackFailed');
    assert.equal(secrets.size, 2);
  }
});

test('an unconfirmed settings response never discards a potentially active credential', async () => {
  for (const refreshed of [true, false]) {
    const { form, save, secrets } = services();
    form.mutate = async ops => {
      const value = Object.fromEntries(ops.map(op => [op.path[0], op.value]));
      form.getSnapshot = () => ({ status: 'ready', ...base, ...(refreshed ? { revision: base.revision + 1, value } : {}) });
      return false;
    };
    assert.equal(await save({ token: 'new-value' }), 'saveFailed');
    assert.equal(secrets.size, 2);
  }
});

test('changing only a timeout keeps the credential; replacing a token never sends it to settings', async () => {
  const { save, calls, secrets } = services();
  assert.equal(await save({}), 'saved');
  assert.deepEqual(calls[0], { ...base.value, timeoutMs: 80000 });
  assert.equal(await save({ token: 'new-value' }), 'saved');
  assert.match(calls[1].credentialRef, /^PTC_WEKNORA_[0-9a-f]{32}$/);
  assert.equal(secrets.get(calls[1].credentialRef), 'new-value');
  assert.doesNotMatch(JSON.stringify(calls), /new-value/);
  assert.equal(secrets.has(ref), false);
});

test('never reuse a credential across endpoints, or persist rejected or stale edits', async () => {
  const { save, calls, secrets } = services(false);
  assert.equal(await save({ url: endpoint + '/other' }), 'needToken');
  assert.equal(await save({ auth: 'api-key' }), 'needToken');
  assert.equal(await save({ url: endpoint + '?token=unsafe' }), 'invalidUrl');
  assert.equal(await save({ seconds: '0' }), 'invalidTimeout');
  assert.equal(await save({ mode: 'reuse', serverName: 'a b' }), 'invalidServer');
  assert.equal(await save({ token: 'Bearer fixture' }), 'badToken');
  assert.equal(await save({}, { ...base, revision: 1 }), 'conflict');
  assert.equal(calls.length, 0);
  assert.equal(await save({ token: 'new-value' }), 'conflict');
  assert.deepEqual([...secrets.keys()], [ref]);
});

test('switching to a configured server clears the direct URL and retires only the plugin credential', async () => {
  const { save, calls, secrets } = services();
  assert.equal(await save({ mode: 'reuse', serverName: 'team' }), 'saved');
  assert.equal(calls[0].serverName, 'team'); assert.equal(calls[0].url, '');
  assert.equal(calls[0].credentialRef, ''); assert.equal(secrets.size, 0);
});

// Reading budgets: three volatile positive integers, independent of the connection.
const budgetBase = { revision: 7, writable: true, value: { ...base.value, maxDocumentChunks: 100, maxTaskChunks: 300, maxReadSeconds: 120 } };
const budgetDraft = { maxDocumentChunks: '100', maxTaskChunks: '300', maxReadSeconds: '120' };
function budgetServices(accepted = true) {
  const calls = [];
  let snapshot = budgetBase;
  const form = { getSnapshot: () => snapshot, async mutate(ops, revision) {
    assert.equal(revision, budgetBase.revision);
    calls.push(Object.fromEntries(ops.map(op => [op.path[0], op.value])));
    if (!accepted) snapshot = { ...budgetBase, revision: budgetBase.revision + 1 };
    return accepted;
  } };
  return { calls, form, save: (changes, initial = budgetBase) => saveBudget(form, initial, { ...budgetDraft, ...changes }) };
}

test('the client exposes the documented reading limits', () => {
  // Normalize the vm-realm object before comparing prototypes.
  assert.deepEqual(JSON.parse(JSON.stringify(BUDGETS)), {
    maxDocumentChunks: { default: 100, min: 1, max: 100000 },
    maxTaskChunks: { default: 300, min: 1, max: 1000000 },
    maxReadSeconds: { default: 120, min: 1, max: 3600 },
  });
});

test('a budget save writes only the three limits and never touches credentials or the endpoint', async () => {
  const { save, calls } = budgetServices();
  assert.equal(await save({ maxDocumentChunks: '250', maxReadSeconds: '90' }), 'budgetSaved');
  assert.deepEqual(calls, [{ maxDocumentChunks: 250, maxTaskChunks: 300, maxReadSeconds: 90 }]);
  assert.doesNotMatch(JSON.stringify(calls), /credentialRef|url|serverName|auth|timeoutMs|PTC_WEKNORA/);
});

test('budget values must be integers within range, rejecting zero, floats, text and overflow', async () => {
  const { save, calls } = budgetServices();
  for (const bad of ['0', '-1', '1.5', 'abc', '', '100001']) assert.equal(await save({ maxDocumentChunks: bad }), 'invalidBudget');
  assert.equal(await save({ maxTaskChunks: '1000001' }), 'invalidBudget');
  assert.equal(await save({ maxTaskChunks: '1000000' }), 'budgetSaved');
  assert.equal(await save({ maxReadSeconds: '3601' }), 'invalidBudget');
  assert.equal(await save({ maxReadSeconds: '3600' }), 'budgetSaved');
  assert.equal(calls.length, 2);
});

test('a budget save is refused on a stale revision or a read-only form, and reports a rejected write', async () => {
  const { save, calls } = budgetServices(false);
  assert.equal(await save({}), 'conflict');
  assert.equal(await save({}, { ...budgetBase, revision: 1 }), 'conflict');
  assert.equal(await save({}, { ...budgetBase, writable: false }), 'conflict');
  assert.equal(calls.length, 1);
});
