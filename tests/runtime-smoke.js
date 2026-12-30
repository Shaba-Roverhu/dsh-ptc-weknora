// Run with the installed Electron-as-Node runtime; no profile, real network or KB writes.
// Exercise the plugin's actual PTC root, step-pinned SDK and nested policy pipeline.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import * as flow from '../index.js';
import * as settings from '../settings.js';
import manifest from '../package.json' with { type: 'json' };
const require = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
const load = name => import(pathToFileURL(require.resolve(name)).href);

// Check admission and the actual YAML before mounting the PTC fixture. Importing
// flow directly would miss both engine refusals and missing preset dependencies.
const { evaluatePluginCompatibility, getDshRuntimeVersion, loadOverlayPatches } = await load('@deepseek-ai/dsh-app-boot');
const { interpolate } = await load('@deepseek-ai/cordis-plugin-loader');
const dsh = getDshRuntimeVersion();
assert.equal(evaluatePluginCompatibility(manifest), undefined);
const local = loadOverlayPatches('smoke', path.resolve(import.meta.dirname, '..', manifest.dsh.bundle.patch));
const { plugins } = local[0].insert.find(row => row.id === 'preset-ptc-weknora').config;
const web = path.dirname(require.resolve('@deepseek-ai/dsh-web-app/package.json'));
const official = loadOverlayPatches('smoke', path.join(web, 'presets/ptc.patch.yml'))[0].insert[0].config.plugins;
const progress = plugins.find(row => row.id === 'progress-updates');
const baseUrl = pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
const useProgress = !interpolate({ baseUrl }, progress.disabled);
assert.equal(useProgress, official.some(row => row.name === progress.name));
// Compare effective rows, not just the presence of a package on disk. Older
// hosts ship both Cordis and market modules without enabling them in PTC.
function enabled(rows, id, hasProfile = true) {
  const matches = rows.filter(row => row.id === id);
  assert.ok(matches.length <= 1, `duplicate preset entry: ${id}`);
  const ctx = { get: key => key === 'profileContext' && hasProfile ? {} : undefined };
  const row = matches[0];
  if (row && !interpolate({ baseUrl, ctx }, row.disabled)) return row;
}
for (const id of ['tool-cua', 'tool-cordis', 'tool-plugin-market', 'tool-plugin-manager']) {
  for (const profile of [false, true]) {
    const row = enabled(plugins, id, profile);
    const expected = enabled(official, id, profile);
    assert.equal(row?.name, expected?.name, `${dsh} ${id} profile=${profile}`);
    assert.deepEqual(row?.config, expected?.config);
    if (row) require.resolve(row.name);
  }
}
const cua = enabled(plugins, 'tool-cua');
const cordis = enabled(plugins, 'tool-cordis');
const market = enabled(plugins, 'tool-plugin-market');
assert.equal(plugins.filter(row => row.name === manifest.name + '/flow').length, 1);
assert.ok(!plugins.some(row => row.name === '@deepseek-ai/dsh-tool-registry-ptc'));
for (const id of ['tool-subagent-control', 'tool-subagent', 'tool-subagent-fork']) {
  const row = plugins.find(item => item.id === id);
  require.resolve(row.name);
}
const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const [{ Context, Service }, { default: Tools }, { default: Sessions }, { buildSessionHeader }, { SessionProjectionRegistry }, { default: PersistedSessionDataService }, { ToolStep }, { createUserMessage }, { initialState, applyEvent }] = await Promise.all([
  load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-session-store'), load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-session-data-persisted'), load('@deepseek-ai/dsh-tools/pipeline'), load('@deepseek-ai/dsh-llm'), import('../state.js'),
]);
const ctx = new Context();
let offline = false, nativePlan = false, flushCount = 0, effectiveCwd = '/project';
const answers = [], questions = [], docs = new Map();
const calls = [];
let intercept;
let remoteWrites = 0;
const metadata = new Map([['/project/package.json', '{"name":"smoke-project"}']]);
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
class Stubs extends Service {
  constructor(owner) {
    super(owner, 'fixture');
    // A fixture program is one JSON-encoded SDK invocation, never evaluated as code.
    class Runtime extends Service {
      constructor(c) { super(c, 'ptcRuntime'); }
      language = 'typescript';
      programFormat = 'function-body';
      retainsState = false;
      resolve(request) { return { ...request, timeoutMs: null }; }
      async release() {}
      async run({ program, bindings }) {
        const { name, args } = JSON.parse(program);
        try {
          await bindings[0].functions[name](args);
          return { output: [] };
        } catch (error) {
          return { output: [], error: { kind: 'exception', message: error.message } };
        }
      }
    }
    class Files extends Service { constructor(c) { super(c, 'fs'); } async resolve(p) { return { targetKey: p, displayPath: p }; } async stat(t) { return metadata.has(t.displayPath) ? { type: 'file', size: metadata.get(t.displayPath).length } : undefined; } async readText(t) { return metadata.get(t.displayPath); } }
    class Cwd extends Service { constructor(c) { super(c, 'workingDirectory'); } get(_session) { return effectiveCwd; } async ensure() { return effectiveCwd; } }
    class Questions extends Service { constructor(c) { super(c, 'userQuestions'); } async ask(request) { questions.push(request); return answers.shift() ?? { answers: request.questions.map(q => ({ id: q.id, selected: [] })) }; } }
    class Presets extends Service { constructor(c) { super(c, 'agentPresets'); } serviceFor() { return { get: () => ({ active: nativePlan }) }; } }
    this.ready = Promise.all([owner.plugin(Runtime), owner.plugin(Files), owner.plugin(Cwd), owner.plugin(Questions), owner.plugin(Presets)]);
  }
}
await ctx.plugin(Stubs);
await ctx.fixture.ready;
// 0.2.3-alpha.3/4: sessions are built from Session data; the projection
// registry injects the sessionData service, so mount its provider first.
await ctx.plugin(PersistedSessionDataService);
await ctx.plugin(Sessions);
await ctx.plugin(SessionProjectionRegistry);
await ctx.plugin(SystemPrompt);
if (useProgress) await ctx.plugin(await load(progress.name));
await ctx.plugin(Tools);
// Mount real host adapters against memory-only providers. Never control the
// desktop or query a live market in this fixture.
const mounted = [];
if (cua) {
  ctx.provide('cuaTools', { mount(_scope, name) { mounted.push(name); } });
  await ctx.plugin(await load(cua.name), cua.config).await();
}
assert.deepEqual(mounted, cua ? ['cua'] : []);
if (cordis) {
  ctx.provide('cordisInspect', { list: () => [] });
  await ctx.plugin(await load(cordis.name)).await();
}
if (market) {
  ctx.provide('pluginMarket', { listIndexes: () => [] });
  await ctx.plugin(await load(market.name)).await();
}
ctx.on('session/flush', () => { flushCount++; });
const genericOutput = { schema: {}, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
function register(name, execute) { return ctx.tools.register({ name, description: name, parameters: { type: 'object', additionalProperties: true }, output: genericOutput, execute }); }
const bases = [{ id: 'code', name: '代码知识库' }, { id: 'infra', name: '个人基础设施维护' }, { id: 'private', name: '个人健康（私密）' }];
// Search answers in the NAS's XML envelope so the searchability probe and the
// batch read run against the real wire shape, not only JSON rows.
const searchXml = rows => `<search_results total="${rows.length}">${rows.map(d => `<result knowledge_id="${d.id}" knowledge_base_id="${d.kbId}" knowledge_title="${xml(d.title)}"><content>fragment</content></result>`).join('')}</search_results>`;
async function remote(raw, args) {
  calls.push({ raw, args });
  if (offline) throw new Error('fixture network unavailable');
  const intercepted = intercept?.(raw, args);
  if (intercepted !== undefined) return intercepted;
  if (raw === 'list_knowledge_bases') return { knowledge_bases: bases };
  if (raw === 'grep_chunks') return searchXml([...docs.values()].filter(d => args.knowledge_base_ids.includes(d.kbId) && new RegExp(args.query, 'i').test(d.content)).slice(0, args.limit));
  if (raw === 'search_knowledge') {
    // Semantic search: everything committed to the searched bases is retrievable.
    const ids = args.knowledge_base_ids ?? [];
    const rows = [...docs.values()].filter(d => ids.includes(d.kbId));
    return rows.length ? searchXml(rows.slice(0, args.limit)) : '<search_results total="0"></search_results>';
  }
  if (raw === 'list_documents') { const rows = [...docs.values()].filter(d => d.kbId === args.knowledge_base_id && d.title.includes(args.keyword ?? '')); return { documents: rows.map(d => ({ id: d.id, title: d.title, source: 'manual', parse_status: 'Completed' })), total: rows.length }; }
  if (raw === 'read_document') {
    const d = docs.get(args.knowledge_id); if (!d) throw new Error('not found');
    const base = bases.find(b => b.id === d.kbId);
    const offset = args.offset ?? 0;
    const parts = d.parts ?? [d.content];
    const chunks = parts.slice(offset, offset + args.limit).map((content, i) => ({ chunk_index: d.indices?.[offset + i] ?? offset + i, chunk_type: 'text', content, knowledge_id: d.id, knowledge_base_id: d.kbId }));
    const end = offset + chunks.length;
    return {
      content: [{ type: 'text', text: `<document knowledge_id="${d.id}" title="${xml(d.title)}" source="manual" file_type="manual" parse_status="Completed"><metadata>version: 1; updated_at: 2026-11-30T05:00:00Z; format: markdown; status: publish; content: ${xml(d.content)}</metadata></document>` }],
      // Mirror the real DSH MCP bridge: structuredContent has metadata/chunks
      // but no full body; only the text channel carries metadata.content.
      structuredContent: {
        knowledge_id: d.id, knowledge_base_id: d.kbId, knowledge_title: d.title,
        knowledge_base: { id: d.kbId, name: base?.name ?? '' },
        document: { id: d.id, title: d.title, source: 'manual', file_type: 'manual', parse_status: 'Completed' },
        chunks, total_chunks: parts.length, fetched_chunks: chunks.length, count: chunks.length,
        ...(end < parts.length ? { next_offset: end } : {}),
      },
    };
  }
  if (raw === 'add_document') { const id = `doc-${docs.size + 1}`; remoteWrites++; docs.set(id, { id, kbId: args.knowledge_base_id, title: args.title, content: args.content }); return { document: { id } }; }
  if (raw === 'update_document') { const d = docs.get(args.knowledge_id); remoteWrites++; d.content = args.content; d.title = args.title ?? d.title; return { document: { id: d.id } }; }
  if (raw === 'delete_document') { docs.delete(args.knowledge_id); remoteWrites++; return { deleted: true }; }
  throw new Error(raw);
}
const catalogName = 'mcp__weknora-zcode__list_knowledge_bases';
let catalogCalls = 0;
const registerCatalog = () => register(catalogName, async args => { catalogCalls++; return remote('list_knowledge_bases', args); });
let removeCatalog = registerCatalog();
const registerAdd = () => register('mcp__weknora-zcode__add_document', async args => remote('add_document', args));
const removeAdd = registerAdd();
for (const raw of ['search_knowledge', 'grep_chunks', 'list_documents', 'read_document', 'update_document', 'delete_document']) register('mcp__weknora-zcode__' + raw, async args => remote(raw, args));
register('bash', async () => 'fixture command only');
const settingsFiber = ctx.plugin(settings);
await settingsFiber.await();
await ctx.plugin(flow);
const session = (await (async () => {
  // Build data, then the Session, then publish: prepare → enter → announce.
  const data = await ctx.sessionData.create(buildSessionHeader('fixture-session', { cwd: '/project' }));
  const prepared = ctx.sessions.prepare(data, { mode: 'create' });
  ctx.sessions.enter(prepared);
  ctx.sessions.announce(prepared);
  return prepared;
})());
// Session.append takes [type, data, surfaceIntent] tuples (one array per event).
const appendUser = (target, message) => target.append([['user/message', message, { surfaceOp: 'append' }]]);
let injections = 0, steering = 0;
const agent = { id: session.id, session, ctx, inject: message => { injections++; appendUser(session, message); }, steer: message => { steering++; appendUser(session, message); } };
async function capture(caller) {
  const toolStep = ToolStep.capture(ctx.tools, caller);
  const prompt = await ctx.systemPrompt.assemble({ session: caller.session, toolStep });
  assert.match(prompt.sections.find(s => s.name === 'tools:sdk').text, /\bknowledge_task\b/);
  return { toolStep, prompt };
}
async function hint(caller = agent) {
  const { prompt } = await capture(caller);
  for (const { message, intent } of prompt.systemUpdates(false)) {
    assert.equal(message.role, 'system');
    caller.session.append([['system/message', { turn, step: number, message }, intent]]);
  }
  assert.deepEqual(prompt.systemUpdates(false), [], 'unchanged hints must not be appended twice');
  return prompt.sections.find(s => s.name === 'local:weknora-state').text;
}
let number = 0, turn = 1;
async function run(name, args, caller = agent, step) {
  const { toolStep } = step ?? await capture(caller);
  const id = `call-${++number}`;
  const program = { code: JSON.stringify({ name, args }), description: `Fixture SDK call: ${name}` };
  // The program returns logs, and presentation can redact fields. Observe the
  // canonical binding result, but wait for run_code to drain its dispatch log.
  let result;
  const stop = ctx.on('tools/result', (exec, outcome) => {
    if (exec.rootCallId === id && exec.name === name) result = outcome;
  });
  try {
    const out = await ctx.tools.execute({
      agent: caller, toolStep, signal: new AbortController().signal, log: { turn, step: number },
      calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify(program) }],
    });
    const root = out.results[0].result;
    if (name === 'knowledge_task' && args.action === 'finish') assert.ok(!out.concluded, 'leave the user-facing answer to the model');
    assert.ok(result, root.error?.message ?? `Missing SDK outcome for ${name}`);
    assert.equal(root.isError, result.isError, root.error?.message);
    return result;
  } finally { stop(); }
}
function success(result) { assert.equal(result.isError, false, result.error?.message); return result.value; }
let checks = 0;
const stopTurn = () => ctx.serial('agent/turn-stopping', { agent, turn, signal: new AbortController().signal });
try {
  session.append([['turn/start', { turn }]]);
  appendUser(session, createUserMessage({ content: '你好，你是谁' }));
  const { prompt } = await capture(agent);
  assert.equal(prompt.sections.some(s => s.name === 'behavior:progress-updates'), useProgress); checks++;
  const policy = prompt.sections.find(s => s.name === 'local:weknora-policy').text;
  assert.match(policy, /默认静默/);
  assert.match(policy, /纯问候.*不启动知识任务/);
  assert.doesNotMatch(policy, /收尾简要报告|知识流程收尾检查/); checks++;
  assert.equal(await hint(), '');
  const greetingEvents = session.snapshotEvents().length;
  await stopTurn();
  assert.equal(session.snapshotEvents().length, greetingEvents);
  assert.equal(steering, 0);
  assert.equal(calls.length, 0);
  assert.equal(questions.length, 0); checks++;
  assert.equal(success(await run('knowledge_status', {})).activeTask, null);
  appendUser(session, createUserMessage({ content: 'Verify the new mode' }));
  assert.deepEqual(ctx.tools.getAll(agent).map(t => t.name), ['run_code']);
  assert.equal(ctx.tools.get(catalogName, agent), undefined); checks++;
  const sdk = prompt.sections.find(s => s.name === 'tools:sdk').text;
  assert.equal(/\bcordis_inspect\b/.test(sdk), !!cordis); checks++;
  assert.equal(/\bplugin_market\b/.test(sdk), !!market); checks++;
  if (cordis) {
    assert.deepEqual(success(await run('cordis_inspect', {})), { providers: [] }); checks++;
  }
  if (market) {
    assert.match((await run('plugin_market', { action: 'list_indexes' })).error.message, /先调用/); checks++;
  }
  assert.match((await run('bash', {})).error.message, /先调用/); checks++;
  assert.equal((await run('knowledge_task', { action: 'typo', topic: 'bad' })).isError, true); checks++;
  const discovered = success(await run('knowledge_task', { action: 'begin', topic: 'verify new mode' }));
  assert.equal(discovered.weknoraFlow.task.retrieval, 'selection_required');
  assert.match(await hint(), /选库/);
  await stopTurn();
  assert.equal(steering, 0); checks++;
  assert.deepEqual(discovered.weknoraFlow.task.bases.map(b => b.name), bases.map(b => b.name));
  assert.equal(success(await run('knowledge_status', {})).activeTask.availableBases.length, bases.length); checks++;
  assert.equal(catalogCalls, 1);
  assert.equal(questions.length, 0);
  assert.equal(discovered.weknoraFlow.task.project.needsConfirmation, false);
  const tryFinish = () => run('knowledge_task', { action: 'finish', outcome: 'complete' });
  const tryDelete = () => run('knowledge_writeback', { action: 'delete', knowledgeId: 'doc-1', reason: 'fixture only', knowledgeBaseId: 'code' });
  const beforeSelection = calls.length;
  assert.match((await tryFinish()).error.message, /选/);
  assert.match((await tryDelete()).error.message, /选/);
  assert.equal(calls.length, beforeSelection);
  assert.equal(questions.length, 0); checks++;
  const start = success(await run('knowledge_task', { action: 'continue', selectedBaseIds: ['code', 'infra'], reason: 'fixture task is about code and ordinary infra' }));
  assert.equal(start.weknoraFlow.task.retrieval, 'ready');
  assert.match(await hint(), /finish/);
  await stopTurn();
  assert.equal(success(await run('knowledge_status', {})).activeTask.closed, false);
  assert.equal(steering, 0); checks++;
  assert.equal(start.weknoraFlow.task.selection.source, 'agent');
  assert.deepEqual(start.weknoraFlow.task.searchedBases, ['code', 'infra']);
  assert.equal(catalogCalls, 2);
  assert.equal(questions.length, 0);
  assert.ok(start.weknoraFlow.task.queries.length === 2); checks++;
  success(await run('bash', {})); checks++;
  assert.match((await run('mcp__weknora-zcode__add_document', { content: 'bypass' })).error.message, /绕过/); checks++;
  const before = remoteWrites;
  assert.equal((await run('knowledge_writeback', { action: 'typo', entryId: 'e' })).isError, true);
  assert.equal(remoteWrites, before); checks++;
  const prepared = success(await run('knowledge_writeback', { action: 'prepare', kind: 'project', title: '流程验收', category: '测试', content: 'Fixture verified knowledge.', evidence: ['fixture assertions passed'] }));
  const entryId = prepared.weknoraFlow.entry.id;
  assert.equal(remoteWrites, 0);
  assert.match((await tryFinish()).error.message, /pending/);
  assert.match(await hint(), /待写回 1 条/); checks++;
  const repeatedPrepare = success(await run('knowledge_writeback', { action: 'prepare', kind: 'project', title: '流程验收', category: '测试', content: 'Fixture verified knowledge.', evidence: ['fixture assertions passed'] }));
  assert.equal(repeatedPrepare.weknoraFlow.entry.id, entryId);
  assert.equal(success(await run('knowledge_status', {})).pending.length, 1); checks++;
  const committed = success(await run('knowledge_writeback', { action: 'commit', entryId }));
  assert.match(committed.weknoraFlow.entry.status, /written|duplicate/);
  assert.equal(committed.weknoraFlow.entry.searchable, true, 'the post-write search probe must find the new document');
  assert.equal(remoteWrites, 2); // primary + project index
  assert.doesNotMatch(await hint(), /待写回/);
  assert.equal(success(await tryFinish()).status.activeTask.outcome, 'complete');
  assert.equal(await hint(), '');
  await stopTurn();
  assert.equal(steering, 0);
  success(await run('knowledge_task', { action: 'continue' })); checks++;
  assert.ok(flushCount > 0); checks++;
  const replayed = session.snapshotEvents().reduce(applyEvent, initialState(session.header));
  assert.equal(replayed.entries[entryId].status, committed.weknoraFlow.entry.status);
  assert.ok(replayed.entries[entryId].body.includes('Fixture verified knowledge.')); checks++;
  // Batch read: both committed documents (primary + project index) in one call.
  const batch = success(await run('knowledge_read', { knowledge_ids: [committed.weknoraFlow.entry.documentId, 'doc-2'] }));
  assert.equal(batch.documents.length, 2);
  assert.equal(batch.failed, undefined); checks++;
  assert.equal((await run('knowledge_read', { knowledge_ids: ['doc-1', 'doc-1'] })).isError, true); checks++;
  assert.equal((await run('knowledge_read', { knowledge_ids: ['a', 'b', 'c', 'd', 'e', 'f'] })).isError, true); checks++;
  const batchPartial = success(await run('knowledge_read', { knowledge_ids: ['doc-1', 'missing-doc'] }));
  assert.equal(batchPartial.documents.length, 1);
  assert.equal(batchPartial.failed.knowledge_id, 'missing-doc'); checks++;
  success(await run('knowledge_task', { action: 'supplement', topic: 'additional question' }));
  const projected = session.snapshotEvents().reduce(applyEvent, initialState(session.header));
  assert.equal(projected.tasks[projected.activeId].topic, 'verify new mode');
  assert.equal(projected.tasks[projected.activeId].retrievalHistory.length, 1); checks++;
  // exact supplement routes through grep_chunks (keyword) and skips the semantic project query.
  const exact = success(await run('knowledge_task', { action: 'supplement', topic: 'ERR-4100', exact: true }));
  assert.equal(exact.weknoraFlow.task.mode, 'keyword');
  assert.equal(exact.weknoraFlow.task.queries.length, 1);
  assert.ok(session.snapshotEvents().some(e => e.type === 'tool/ptc-dispatch' && e.data.name === 'mcp__weknora-zcode__grep_chunks')); checks++;
  assert.equal((await run('knowledge_task', { action: 'begin', topic: 'x', exact: true })).isError, true); checks++;
  effectiveCwd = '/different-project';
  assert.match((await run('bash', {})).error.message, /工作目录/);
  assert.equal((await run('knowledge_task', { action: 'supplement', topic: 'wrong project' })).isError, true); checks++;
  effectiveCwd = '/project';
  nativePlan = true;
  assert.match((await run('knowledge_writeback', { action: 'commit', entryId })).error.message, /计划/); checks++;
  nativePlan = false;
  const designDiscovered = success(await run('knowledge_task', { action: 'begin', topic: 'design only', planOnly: true }));
  assert.equal(designDiscovered.weknoraFlow.task.retrieval, 'selection_required');
  assert.match((await run('knowledge_writeback', { action: 'prepare', kind: 'general', knowledgeBaseId: 'infra', title: 'x', content: 'x', evidence: ['confirmed'] })).error.message, /计划/);
  const design = success(await run('knowledge_task', { action: 'continue', planOnly: false }));
  assert.equal(design.weknoraFlow.task.retrieval, 'ready');
  assert.equal(design.weknoraFlow.task.selection.source, 'default-all');
  assert.deepEqual(design.weknoraFlow.task.searchedBases, ['code', 'infra']);
  assert.equal(success(await run('knowledge_status', {})).activeTask.planOnly, false); checks++;
  assert.match((await run('bash', {})).error.message, /knowledge_read/); checks++;
  assert.match((await tryFinish()).error.message, /knowledge_read/);
  assert.match(await hint(), /knowledge_read/);
  assert.match((await tryDelete()).error.message, /knowledge_read/); checks++;
  const designHits = design.weknoraFlow.task.hits.map(hit => hit.knowledge_id);
  assert.ok(designHits.length > 0);
  for (let i = 0; i < designHits.length; i += 5) success(await run('knowledge_read', { knowledge_ids: designHits.slice(i, i + 5) }));
  success(await run('bash', {})); checks++;
  appendUser(session, createUserMessage({ content: 'A follow-up in the same task.' }));
  assert.match((await run('bash', {})).error.message, /continue/);
  const reused = success(await run('knowledge_task', { action: 'continue' }));
  assert.equal(reused.reusedRetrieval, true);
  success(await run('bash', {})); checks++;
  const childData = await ctx.sessionData.create(buildSessionHeader('fixture-child', { cwd: '/project', origin: 'subagent', parentSession: session.id }));
  const childSession = ctx.sessions.prepare(childData, { mode: 'create' });
  ctx.sessions.enter(childSession);
  ctx.sessions.announce(childSession);
  const child = { ...agent, id: childSession.id, session: childSession };
  assert.match((await run('knowledge_writeback', { action: 'delete', knowledgeId: 'doc-1', reason: 'test' }, child)).error.message, /子智能体/); checks++;
  answers.push({ answers: [{ id: 'weknora-private-read', selected: [] }] });
  const partial = success(await run('knowledge_task', { action: 'begin', topic: 'ordinary scope only', knowledgeBaseIds: ['infra', 'private'] }));
  assert.equal(partial.weknoraFlow.task.retrieval, 'ready');
  assert.deepEqual(partial.weknoraFlow.task.searchedBases, ['infra']); checks++;
  offline = true;
  answers.push({ answers: [{ id: 'weknora-offline', selected: [] }] });
  const skipped = success(await run('knowledge_task', { action: 'begin', topic: 'outage' }));
  assert.equal(skipped.weknoraFlow.task.retrieval, 'failed');
  assert.match(skipped.note, /暂停/);
  const countAfterSkip = questions.length;
  assert.ok((await hint()).includes(skipped.note));
  await stopTurn();
  assert.equal(questions.length, countAfterSkip);
  assert.equal(steering, 0); checks++;
  const afterFailure = calls.length;
  assert.match((await tryFinish()).error.message, /检索失败/);
  assert.match((await tryDelete()).error.message, /检索失败/);
  assert.equal(calls.length, afterFailure); checks++;
  assert.equal((await run('bash', {})).isError, true); checks++;
  answers.push({ answers: [{ id: 'weknora-offline', selected: ['允许本任务离线继续'] }] });
  const allowed = success(await run('knowledge_task', { action: 'begin', topic: 'offline authorized' }));
  assert.equal(allowed.weknoraFlow.task.retrieval, 'offline');
  const offlineEntry = success(await run('knowledge_writeback', { action: 'prepare', kind: 'general', knowledgeBaseId: '个人基础设施维护', title: '离线候选', content: 'Validated offline result.', evidence: ['human confirmation'] }));
  assert.equal(offlineEntry.weknoraFlow.entry.status, 'pending');
  assert.equal(offlineEntry.weknoraFlow.entry.targetUnverified, true);
  assert.equal(success(await run('knowledge_status', {})).pending.length, 1); checks++;
  const acknowledged = session.snapshotEvents().reduce(applyEvent, initialState(session.header)).userSeq;
  const resumeEvents = session.snapshotEvents().length;
  await ctx.serial('agent/created', { agent, source: 'resume' });
  assert.equal(injections, 0);
  assert.equal(session.snapshotEvents().length, resumeEvents);
  session.append([['turn/start', { turn: ++turn }]]);
  const recovered = await hint();
  assert.match(recovered, /待写回 1 条/);
  assert.doesNotMatch(recovered, /离线任务|knowledge_read|finish/);
  assert.doesNotMatch(recovered, /离线候选|Validated offline result|offline authorized/);
  assert.equal(session.snapshotEvents().reduce(applyEvent, initialState(session.header)).userSeq, acknowledged); checks++;
  appendUser(session, createUserMessage({ content: '还有哪些待同步条目？' }));
  const beforeStatus = calls.length;
  assert.equal(success(await run('knowledge_status', {})).pending[0].entryId, offlineEntry.weknoraFlow.entry.id);
  await stopTurn();
  assert.equal(steering, 0);
  assert.equal(calls.length, beforeStatus, 'a status query does not start retrieval');
  assert.equal(await hint(child), ''); checks++;
  const childTask = args => run('knowledge_task', args, child);
  const pendingReport = { action: 'finish', outcome: 'pending', reason: 'search failed; reported to parent' };
  const childBegin = { action: 'begin', topic: 'delegated lookup', planOnly: true };
  const beforeChild = questions.length;
  assert.equal(success(await childTask(childBegin)).weknoraFlow.task.retrieval, 'failed');
  for (const outcome of ['none', 'complete']) assert.equal((await childTask({ ...pendingReport, outcome })).isError, true);
  assert.equal((await childTask({ ...pendingReport, reason: ' ' })).isError, true);
  assert.equal(success(await childTask(pendingReport)).weknoraFlow.task.closed, true);
  assert.equal((await run('bash', {}, child)).isError, true);
  assert.equal((await childTask(pendingReport)).isError, true);
  offline = false;
  assert.equal(success(await childTask(childBegin)).weknoraFlow.task.retrieval, 'selection_required');
  assert.equal((await childTask(pendingReport)).isError, true, 'catalog alone is not a failed lookup');
  intercept = raw => { if (raw === 'search_knowledge') throw new Error('fixture search unavailable'); };
  const failure = success(await childTask({ action: 'continue', selectedBaseIds: ['infra'], reason: 'scoped' }));
  intercept = undefined;
  assert.deepEqual(failure.weknoraFlow.task.attemptedBases, ['infra']);
  assert.equal(success(await childTask(pendingReport)).weknoraFlow.task.outcome, 'pending');
  assert.equal(questions.length, beforeChild); checks++;
  appendUser(session, createUserMessage({ content: '继续原任务' }));
  const resumed = success(await run('knowledge_task', { action: 'continue' }));
  assert.equal(resumed.weknoraFlow.task.id, allowed.weknoraFlow.task.id);
  assert.equal(resumed.weknoraFlow.task.turn, turn); checks++;
  const retryId = offlineEntry.weknoraFlow.entry.id;
  const reprepare = success(await run('knowledge_writeback', { action: 'commit', entryId: retryId }));
  assert.equal(reprepare.weknoraFlow.entry.prepared, true);
  success(await run('knowledge_writeback', { action: 'commit', entryId: retryId })); checks++;
  const beforeDelete = remoteWrites;
  assert.doesNotMatch(await hint(), /待写回 1 条/);
  answers.push({ answers: [{ id: 'weknora-delete', selected: [] }] });
  assert.equal(success(await tryDelete()).deleted, false);
  assert.ok(questions.at(-1).questions[0].question.includes(docs.get('doc-1').title));
  assert.equal(remoteWrites, beforeDelete); checks++;
  answers.push({ answers: [{ id: 'weknora-private-write', selected: [] }] });
  assert.equal((await run('knowledge_writeback', { action: 'prepare', kind: 'general', knowledgeBaseId: 'private', title: 'private', content: 'safe', evidence: ['confirmed'] })).isError, true);
  assert.equal(remoteWrites, beforeDelete); checks++;
  const finished = success(await tryFinish());
  assert.equal(finished.status.activeTask.closed, true);
  assert.equal(finished.status.activeTask.outcome, 'complete'); checks++;
  appendUser(session, createUserMessage({ content: 'A fresh task without lifecycle acknowledgement.' }));
  for (let i = 0; i < 3; i++) await stopTurn();
  assert.equal(steering, 0);
  assert.ok(!session.snapshotEvents().some(e => e.type === 'user/message' && e.data.source?.kind === 'weknora-flow')); checks++;

  const scoped = success(await run('knowledge_task', { action: 'begin', topic: 'scoped retrieval', knowledgeBaseIds: ['code'] }));
  assert.deepEqual(scoped.weknoraFlow.task.searchedBases, ['code']);
  const scopedHits = scoped.weknoraFlow.task.hits.map(hit => hit.knowledge_id);
  for (let i = 0; i < scopedHits.length; i += 5) success(await run('knowledge_read', { knowledge_ids: scopedHits.slice(i, i + 5) }));
  const scopedFollowup = success(await run('knowledge_task', { action: 'supplement', topic: 'scoped follow-up' }));
  assert.deepEqual(scopedFollowup.weknoraFlow.task.searchedBases, ['code']);
  assert.equal(scopedFollowup.weknoraFlow.task.needsEvidence, false);
  const scopedExplicit = success(await run('knowledge_task', { action: 'supplement', topic: 'explicit other scope', knowledgeBaseIds: ['infra'] }));
  assert.deepEqual(scopedExplicit.weknoraFlow.task.searchedBases, ['infra']);
  const scopedAfter = success(await run('knowledge_task', { action: 'supplement', topic: 'after explicit scope' }));
  assert.deepEqual(scopedAfter.weknoraFlow.task.searchedBases, ['infra']); checks++;

  const probe = { action: 'begin', topic: 'probe catalog dispatch' };
  let parent, childCall;
  const unguard = ctx.tools.guard(exec => {
    if (exec.name === 'knowledge_task') parent = exec;
    if (exec.name === catalogName) { childCall = exec; return 'fixture catalog denial'; }
  });
  const beforeGuard = catalogCalls;
  const denied = success(await run('knowledge_task', probe)).weknoraFlow.task;
  unguard();
  assert.equal(denied.retrieval, 'failed');
  assert.match(denied.error, /fixture catalog denial/);
  assert.equal(catalogCalls, beforeGuard);
  assert.equal(childCall.parent.token, parent.token);
  assert.equal(childCall.toolStep, parent.toolStep);
  const logged = session.snapshotEvents().find(e => e.type === 'tool/ptc-dispatch' && e.data.subCallId === childCall.callId);
  assert.equal(logged.data.parentCallId, parent.callId);
  assert.equal(logged.data.rootCallId, parent.rootCallId);
  assert.equal(logged.data.isError, true); checks++;

  async function staleStep(step) {
    const before = catalogCalls;
    const task = success(await run('knowledge_task', probe, agent, step)).weknoraFlow.task;
    assert.equal(task.retrieval, 'failed');
    assert.match(task.error, /list_knowledge_bases/);
    assert.equal(catalogCalls, before); checks++;
  }
  const beforeRemoval = await capture(agent);
  removeCatalog();
  await staleStep(beforeRemoval);
  const beforeAddition = await capture(agent);
  removeCatalog = registerCatalog();
  await staleStep(beforeAddition);
  assert.equal(success(await run('knowledge_task', probe)).weknoraFlow.task.retrieval, 'selection_required'); checks++;
  const beforeReplacement = await capture(agent);
  removeCatalog();
  registerCatalog();
  await staleStep(beforeReplacement);
  assert.equal(success(await run('knowledge_task', probe)).weknoraFlow.task.retrieval, 'selection_required'); checks++;
  assert.match((await run('mcp__weknora-zcode__search_knowledge', { query: 'x', knowledge_base_ids: ['private'] })).error.message, /私密/); checks++;
  docs.set('private-doc', { id: 'private-doc', kbId: 'private', title: '私密体检记录', content: 'private body' });
  const privateRead = { knowledge_ids: ['private-doc'], knowledgeBaseId: 'private' };
  const beforePrivate = calls.length;
  answers.push({ answers: [{ id: 'weknora-private-read', selected: [] }] });
  assert.equal((await run('knowledge_read', privateRead)).isError, true);
  assert.equal(calls.slice(beforePrivate).some(c => c.raw === 'read_document' || c.raw === 'list_documents'), false);
  assert.equal((await run('knowledge_read', privateRead, child)).isError, true); checks++;
  answers.push({ answers: [{ id: 'weknora-private-read', selected: ['允许本任务检索私密库'] }] });
  assert.equal(success(await run('knowledge_read', privateRead)).documents.length, 1); checks++;
  const qBefore = questions.length;
  const invalidSelection = await run('knowledge_task', { action: 'continue', selectedBaseIds: ['no-such-base'], reason: 'bad selection' });
  assert.equal(invalidSelection.isError, true);
  assert.match(invalidSelection.error.message, /不存在或不可见/);
  assert.equal(questions.length, qBefore); checks++;
  const aliased = success(await run('knowledge_task', { action: 'continue', knowledgeBaseIds: ['code'], reason: 'alias selection' }));
  assert.deepEqual(aliased.weknoraFlow.task.searchedBases, ['code']);
  offline = true;
  answers.push({ answers: [{ id: 'weknora-offline', selected: ['允许本任务离线继续'] }] });
  const offlineCandidate = success(await run('knowledge_task', { action: 'begin', topic: 'offline without candidates' }));
  assert.equal(offlineCandidate.weknoraFlow.task.retrieval, 'offline');
  offline = false;
  const reselect = success(await run('knowledge_task', { action: 'supplement', topic: 'retry after outage' }));
  assert.equal(reselect.weknoraFlow.task.retrieval, 'selection_required');
  assert.ok(reselect.weknoraFlow.task.bases.some(base => base.name.includes('私密')));
  const recoveredAfterOutage = success(await run('knowledge_task', { action: 'continue', selectedBaseIds: ['code'], reason: 'recover with code' }));
  assert.equal(recoveredAfterOutage.weknoraFlow.task.retrieval, 'ready'); checks++;

  const status = async () => success(await run('knowledge_status', {})).activeTask;
  const lifecycle = async args => success(await run('knowledge_task', args)).weknoraFlow.task;
  const read = async (ids, extra = {}) => success(await run('knowledge_read', { knowledge_ids: ids, ...extra }));
  const begin = { action: 'begin', selectedBaseIds: ['code'], topic: 'alias with scope', projectPath: '/project/src' };
  const firstCall = calls.length;
  const direct = await lifecycle(begin);
  assert.deepEqual(direct.searchedBases, ['code']);
  assert.equal(calls.slice(firstCall).some(c => c.raw === 'read_document'), false, 'index is a hit, no prefetch');
  assert.ok(calls.slice(firstCall).filter(c => c.raw === 'search_knowledge').every(c => c.args.limit === 4));
  assert.equal((await run('knowledge_task', { action: 'continue', projectPath: '/other' })).isError, true);
  assert.equal((await run('knowledge_task', { ...begin, knowledgeBaseIds: ['infra'] })).isError, true);
  assert.equal((await run('knowledge_task', { ...begin, selectedBaseIds: [] })).isError, true);
  assert.equal((await run('knowledge_task', { ...begin, searchLimit: 31 })).isError, true); checks++;

  const refused = await lifecycle({ ...begin, selectedBaseIds: ['private'] });
  assert.equal(refused.retrieval, 'selection_required');
  assert.equal((await run('knowledge_task', { action: 'continue' })).isError, true, 'must not broaden after refusal');
  const reselected = await lifecycle({ action: 'continue', selectedBaseIds: ['code'], reason: 'public only' });
  assert.equal(reselected.id, refused.id);
  assert.equal(reselected.error, null);
  assert.deepEqual(reselected.searchedBases, ['code']); checks++;

  docs.get('doc-1').parts = ['a', 'b', 'c'];
  docs.get('doc-1').indices = [3, 5, 6];
  docs.get('doc-2').parts = ['d', 'e', 'f'];
  await read(['doc-1'], { limit: 1 });
  await read(['doc-2'], { limit: 2 });
  assert.equal((await status()).unreadHitCount, 2);
  const beforeSkip = calls.length;
  assert.match((await run('knowledge_read', { knowledge_ids: ['doc-1'], offset: 2 })).error.message, /应为 1/);
  assert.equal(calls.length, beforeSkip);
  const exactNoHits = await lifecycle({ action: 'supplement', projectPath: '/project/src', topic: 'ERR[3].+', exact: true });
  assert.equal(exactNoHits.currentHitCount, 0);
  assert.equal(calls.at(-1).args.query, 'ERR\\[3\\]\\.\\+');
  assert.equal(exactNoHits.needsEvidence, true);
  assert.equal((await status()).unreadHitCount, 2);
  assert.match((await tryFinish()).error.message, /knowledge_read/); checks++;
  // Supplement must preserve the previous page boundary, not just its offset.
  docs.get('doc-1').indices[1] = 3;
  assert.match((await read(['doc-1'])).failed.message, /分块/);
  assert.equal((await status()).readProgress['doc-1'], 1);
  docs.get('doc-1').indices[1] = 5; checks++;
  const beforeResume = calls.length;
  await read(['doc-1', 'doc-2']);
  assert.deepEqual(calls.slice(beforeResume).filter(c => c.raw === 'read_document').map(c => c.args.offset), [1, 2]);
  assert.equal((await status()).unreadHitCount, 0);
  await read(['doc-1'], { limit: 1 });
  assert.equal((await status()).readProgress['doc-1'], null);
  success(await run('bash', {})); checks++;
  const rawReview = () => run('mcp__weknora-zcode__read_document', { knowledge_id: 'doc-1', limit: 1 });
  success(await rawReview());
  const beforeDrift = calls.length;
  const oldCode = bases[0];
  bases[0] = { ...oldCode, private: true };
  assert.equal((await rawReview()).isError, true);
  assert.equal((await run('mcp__weknora-zcode__search_knowledge', { knowledge_base_ids: ['code'], query: 'review' })).isError, true);
  assert.ok(calls.slice(beforeDrift).every(c => c.raw === 'list_knowledge_bases'));
  bases[0] = oldCode; checks++;

  const select = await lifecycle({ action: 'begin', topic: 'no inherited scope' });
  const rediscover = await lifecycle({ action: 'supplement', topic: 'ERR-4100', exact: true, searchLimit: 2 });
  assert.equal(rediscover.retrieval, 'selection_required');
  assert.equal(rediscover.id, select.id);
  const exactRetry = await lifecycle({ action: 'continue', selectedBaseIds: ['code'], reason: 'target' });
  assert.equal(exactRetry.mode, 'keyword');
  assert.equal(calls.at(-1).raw, 'grep_chunks');
  assert.equal(calls.at(-1).args.limit, 2); checks++;
  intercept = raw => raw === 'search_knowledge' ? { unexpected: true } : undefined;
  const malformed = await lifecycle(begin);
  assert.equal(malformed.retrieval, 'selection_required');
  assert.match(malformed.error, /识别检索/);
  assert.equal((await run('bash', {})).isError, true);
  intercept = undefined;
  await lifecycle({ action: 'continue', knowledgeBaseIds: ['code'], reason: 'retry' }); checks++;
  intercept = raw => raw === 'read_document' ? { knowledge_id: 'doc-1', chunks: [{ content: 'first' }], total_chunks: 2 } : undefined;
  assert.match((await read(['doc-1'])).failed.message, /分页/);
  assert.equal((await status()).readIds.length, 0);
  intercept = undefined;
  await read(['doc-1', 'doc-2']); checks++;

  const general = { action: 'prepare', kind: 'general', title: 'retry', category: 'test', knowledgeBaseId: 'infra', content: 'verified content', evidence: ['fixture'] };
  const write = async args => success(await run('knowledge_writeback', args)).weknoraFlow.entry;
  const unknown = await write(general);
  const attempt = { action: 'commit', entryId: unknown.id };
  intercept = raw => { if (raw === 'add_document') throw new Error('fixture lost response'); };
  const beforeUnknown = calls.length;
  assert.equal((await write(attempt)).unknown, true);
  assert.equal((await write(general)).primaryWriteState, 'unknown');
  assert.equal((await write(attempt)).error.code, 'UNKNOWN_WRITE');
  assert.equal(calls.slice(beforeUnknown).filter(c => c.raw === 'add_document').length, 1);
  intercept = undefined; checks++;
  await lifecycle(begin);
  await read(['doc-1', 'doc-2']);
  assert.match((await run('knowledge_writeback', general)).error.message, new RegExp(unknown.id));
  const rename = await write({ ...general, title: 'renamed', existingId: 'doc-3' });
  const same = await write({ ...general, title: 'renamed' });
  assert.equal(same.id, rename.id);
  assert.equal(same.existingId, 'doc-3'); checks++;

  const race = await write({ ...general, title: 'race' });
  const commitRace = () => run('knowledge_writeback', { action: 'commit', entryId: race.id });
  const priorRace = remoteWrites;
  const results = await Promise.all([commitRace(), commitRace()]);
  assert.equal(results.filter(r => !r.isError).length, 1);
  assert.equal(remoteWrites, priorRace + 1); checks++;

  const changedScope = await write({ ...general, title: 'changed' });
  const priorChange = remoteWrites;
  bases[1].is_private = true;
  const blockedWrite = await write({ action: 'commit', entryId: changedScope.id });
  assert.equal(blockedWrite.status, 'pending');
  assert.match(blockedWrite.error.message, /私密/);
  delete bases[1].is_private;
  const oldInfra = bases[1];
  bases[1] = { ...oldInfra, id: 'new-infra' };
  assert.equal((await write({ action: 'commit', entryId: changedScope.id })).status, 'pending');
  assert.equal(remoteWrites, priorChange);
  bases[1] = oldInfra; checks++;
  const remove = () => run('knowledge_writeback', { action: 'delete', knowledgeId: 'private-doc', knowledgeBaseId: 'private', reason: 'fixture duplicate' });
  const grantRead = { answers: [{ id: 'weknora-private-read', selected: ['允许本任务检索私密库'] }] };
  answers.push(grantRead, { answers: [{ id: 'weknora-private-write', selected: [] }] });
  assert.equal(success(await remove()).deleted, false);
  assert.equal(remoteWrites, priorChange);
  answers.push(grantRead, { answers: [{ id: 'weknora-private-write', selected: ['允许本条写入私密库'] }] }, { answers: [{ id: 'weknora-delete', selected: ['确认删除这篇文档'] }] });
  assert.equal(success(await remove()).result.deleted, true);
  assert.equal(remoteWrites, priorChange + 1);
  assert.equal(docs.has('private-doc'), false);
  assert.equal((await status()).deletions.at(-1).knowledgeId, 'private-doc'); checks++;

  offline = true;
  const failedStart = await lifecycle(begin);
  assert.equal(failedStart.retrieval, 'failed');
  offline = false;
  const scopedRetry = await lifecycle({ action: 'continue' });
  assert.deepEqual(scopedRetry.searchedBases, ['code']);
  await read(['doc-1'], { limit: 1 });
  offline = true;
  answers.push({ answers: [{ id: 'weknora-offline', selected: ['允许本任务离线继续'] }] });
  assert.equal((await lifecycle({ action: 'supplement', topic: 'no network' })).retrieval, 'offline');
  success(await run('bash', {}));
  assert.equal((await tryFinish()).isError, true);
  assert.equal((await tryDelete()).isError, true);
  const incomplete = await lifecycle({ action: 'finish', outcome: 'pending', reason: 'unread, offline' });
  assert.equal(incomplete.readProgress['doc-1'], 1);
  offline = false; checks++;

  docs.set('private-long', { id: 'private-long', kbId: 'private', content: 'p', parts: ['one', 'two', 'three'], title: 'fixture' });
  await lifecycle({ ...begin, selectedBaseIds: ['infra'] });
  const beforeLong = questions.length;
  answers.push(grantRead);
  for (let i = 0; i < 3; i++) assert.equal((await read(['private-long'], { knowledgeBaseId: 'private', limit: 1 })).documents.length, 1);
  assert.equal(questions.length - beforeLong, 1);
  answers.push(grantRead);
  await lifecycle({ ...begin, selectedBaseIds: ['private'] });
  await read(['private-long'], { limit: 1 });
  const revoked = await lifecycle({ action: 'supplement', topic: 'private excluded' });
  assert.equal(revoked.retrieval, 'selection_required');
  assert.ok(!revoked.excludedHits.some(hit => hit.snippet), 'denied private previews are not returned');
  await lifecycle({ action: 'continue', selectedBaseIds: ['code'], reason: 'ordinary' });
  await read(['doc-1', 'doc-2']);
  assert.equal((await status()).excludedHitCount, 1);
  assert.equal((await status()).readProgress['private-long'], 1);
  success(await run('bash', {})); checks++;

  docs.get('doc-1').kbId = 'infra';
  const migrated = await lifecycle({ action: 'supplement', topic: 'migrated', knowledgeBaseIds: ['infra'] });
  assert.ok(migrated.hits.some(h => h.knowledge_id === 'doc-1'));
  assert.equal(migrated.readIds.includes('doc-1'), false);
  assert.equal(Object.hasOwn(migrated.readProgress, 'doc-1'), false);
  await read(migrated.hits.map(h => h.knowledge_id));
  assert.equal((await status()).unreadHitCount, 0);
  const finalProjection = session.snapshotEvents().reduce(applyEvent, initialState(session.header));
  assert.equal(finalProjection.tasks[migrated.id].readBases['doc-1'], 'infra');
  assert.deepEqual(finalProjection.tasks[migrated.id].readProgress, (await status()).readProgress); checks++;

  // Only the search is down. The original public subset must survive a retry
  // with or without an offline waiver, even if private access was declined.
  for (const allow of [true, false]) {
    await lifecycle(begin);
    intercept = raw => { if (raw === 'search_knowledge') throw new Error('search down'); };
    answers.push({ answers: [{ id: 'weknora-private-read', selected: [] }] },
      { answers: [{ id: 'weknora-offline', selected: allow ? ['允许本任务离线继续'] : [] }] });
    const failure = await lifecycle({ action: 'supplement', topic: 'unavailable', selectedBaseIds: ['code', 'private'] });
    assert.equal(failure.retrieval, allow ? 'offline' : 'selection_required');
    if (!allow) {
      assert.match(await hint(), /暂停/);
      assert.match((await run('bash', {})).error.message, /暂停/); checks++;
    }
    intercept = undefined;
    const prior = questions.length;
    const retry = await lifecycle({ action: 'supplement', topic: 'back online' });
    assert.deepEqual(retry.searchedBases, ['code']);
    assert.deepEqual((await lifecycle({ action: 'continue' })).searchedBases, ['code']);
    assert.equal(questions.length, prior); checks++;
  }
  await read(['doc-2']);
  const ordinary = { ...general, title: '项目索引' };
  for (const [content, expected] of [['one', 'written'], ['one', 'duplicate'], ['two', 'written']]) {
    const entry = await write({ ...ordinary, content });
    assert.equal(entry.title, 'test/项目索引');
    assert.equal((await write({ action: 'commit', entryId: entry.id })).status, expected);
  }
  assert.equal([...docs.values()].filter(d => d.title === 'test/项目索引').length, 1); checks++;

  const local = await write({ ...general, title: 'local rejection' });
  const retryLocal = { action: 'commit', entryId: local.id };
  const priorLocal = remoteWrites;
  removeAdd();
  const unsent = await write(retryLocal);
  assert.equal(unsent.primaryWriteState, 'not-attempted');
  assert.equal(unsent.unknown, false);
  assert.match(unsent.error.message, /工具不可用/);
  registerAdd();
  const denyAdd = ctx.tools.guard(exec => exec.name === 'mcp__weknora-zcode__add_document' ? 'fixture denied before dispatch' : undefined);
  assert.equal((await write(retryLocal)).writeAttempted, false);
  denyAdd();
  assert.equal(remoteWrites, priorLocal);
  assert.equal((await write(retryLocal)).status, 'written');
  assert.equal(remoteWrites, priorLocal + 1); checks++;

  // Drive the installed settings service with an in-memory profile entry. The
  // provider operates on a fresh fixture and never reads or writes a real profile.
  const { SettingsForms } = await load('@deepseek-ai/dsh-settings');
  const { updateVolatile } = await load('@deepseek-ai/cosmokit');
  const entry = { id: 'fixture:ptc-weknora-settings', options: { id: settings.name, config: {} }, fiber: settingsFiber };
  ctx.provide('loader', { await: async () => {} });
  ctx.provide('profileContext', { home: import.meta.filename });
  ctx.provide('configEditor', {
    entries: () => [entry],
    configuration: () => [{ entry, inherited: {}, override: entry.options.config }],
    async edit(target, change) {
      assert.equal(target, entry);
      const next = change(entry.options.config, {});
      const candidate = settings.Config(next);
      entry.options.config = next;
      for (const [key, ref] of Object.entries(candidate)) updateVolatile(settingsFiber.effectiveConfig[key], ref);
      await settingsFiber.ctx.parallel('loader/volatile-update', Object.keys(candidate).map(key => [key]));
    },
  });
  await ctx.plugin(SettingsForms);
  const describe = () => ctx.settings.describe({ redactSecrets: true })[0];
  const initial = describe();
  assert.equal(initial.ns, 'ptc-weknora-settings');
  assert.equal(initial.autoGenerate, false);
  assert.deepEqual(initial.value, { serverName: 'weknora-zcode', url: '', auth: 'bearer', credentialRef: '', timeoutMs: 60000,
    maxDocumentChunks: 100, maxTaskChunks: 300, maxReadSeconds: 120 }); checks++;
  async function configure(values) {
    const ops = Object.entries({ ...initial.value, ...values }).map(([key, value]) => ({ op: 'set', path: [key], value }));
    await ctx.settings.mutate(settings.name, ops, describe().revision);
    assert.deepEqual(describe().value, { ...initial.value, ...values });
  }
  assert.throws(() => settings.Config({ serverName: 'bad name' }));
  assert.throws(() => settings.Config({ credentialRef: 'SECRET_KEY' }));
  assert.throws(() => settings.Config({ url: 'https://example.org/mcp?key=unsafe' }));
  assert.throws(() => settings.Config({ timeoutMs: 0 })); checks++;
  for (const [key, max] of Object.entries({ maxDocumentChunks: 100000, maxTaskChunks: 1000000, maxReadSeconds: 3600 })) {
    for (const value of [0, 1.5, max + 1]) assert.throws(() => settings.Config({ [key]: value }));
    for (const value of [1, max]) assert.doesNotThrow(() => settings.Config({ [key]: value }));
  }
  checks++;

  async function checkReadingControls() {
    // A separate, synthetic library: no live KB, no real long document.
    bases.push({ id: 'sample', name: 'Reading fixture' });
    const sample = { ...begin, selectedBaseIds: ['sample'] };
    const choose = label => answers.push({ answers: [{ id: 'weknora-read-budget', selected: [label] }] });
    const short = { id: 'short', title: 'Reference', kbId: 'sample', content: 'one' };
    const long = { id: 'long', title: 'Export.json', kbId: 'sample', content: 'needle', parts: ['one', 'two', 'needle', 'end'] };
    docs.set(long.id, long); docs.set(short.id, short);
    const skip = { mode: 'skip', reason: 'Unrelated data export' };
    const excerpt = { mode: 'excerpt', query: 'needle' };
    const found = await lifecycle(sample);
    assert.equal(found.hits[0].snippet, 'fragment');
    assert.doesNotMatch(await hint(), /fragment|Export/);
    const atSkip = calls.length;
    for (const args of [{ mode: 'skip', reason: ' ' }, { mode: 'skip', reason: 'other', offset: 1 }, { mode: 'excerpt' }]) {
      assert.equal((await run('knowledge_read', { knowledge_ids: ['long'], ...args })).isError, true);
    }
    assert.equal((await run('knowledge_read', { knowledge_ids: ['absent'], ...skip })).isError, true);
    assert.equal((await read(['long'], skip)).documents.length, 0);
    assert.equal(calls.length, atSkip);
    assert.equal((await status()).pendingHitCount, 1);
    assert.equal((await status()).unreadHitCount, 2);
    assert.equal((await status()).reviews.long.reason, skip.reason);
    assert.equal((await run('bash', {})).isError, true);
    await read(['short']);
    assert.deepEqual((await status()).readIds, ['short']);
    success(await run('bash', {}));
    assert.equal((await run('knowledge_writeback', { ...general, relatedIds: ['long'] })).isError, true);
    assert.equal((await run('knowledge_writeback', { ...general, evidence: ['ID: long'] })).isError, true);
    await lifecycle({ action: 'finish', outcome: 'none', reason: 'No new findings' }); checks++;

    await lifecycle(sample);
    const bulkStart = calls.length;
    choose('仅读取相关片段');
    assert.equal((await read(['long'])).needsQuery.knowledge_id, 'long');
    assert.equal(calls.length, bulkStart);
    assert.deepEqual(questions.at(-1).questions[0].options.map(x => x.label),
      ['跳过无关文档，继续任务（推荐）', '仅读取相关片段', '继续阅读全文', '暂停任务']);
    assert.equal((await status()).pendingHitCount, 2);
    const queryReply = (raw, args) => raw === 'read_document' && args.query ? {
      knowledge_id: args.knowledge_id, knowledge_base_id: 'sample', query: args.query, match_count: 1,
      chunks: [{ role: 'context', content: 'two' }, { role: 'match', content: 'needle' }],
    } : undefined;
    intercept = queryReply;
    const fragment = await read(['long'], excerpt);
    assert.equal(fragment.documents.length, 1, JSON.stringify(fragment.failed));
    assert.deepEqual(calls.at(-1).args, { knowledge_id: 'long', query: 'needle' });
    const partial = await status();
    assert.deepEqual(partial.readProgress, {});
    assert.deepEqual(partial.readIds, []);
    assert.equal(partial.evidenceSeen, false);
    assert.equal(partial.readUsage.chunks, 2);
    assert.equal(partial.reviews.long.status, 'excerpt');
    assert.equal((await run('mcp__weknora-zcode__read_document', { knowledge_id: 'long' })).isError, true);
    await read(['short']);
    success(await run('bash', {}));
    await lifecycle({ action: 'supplement', topic: 'new question' });
    assert.equal((await status()).pendingHitCount, 1);
    assert.equal((await status()).readUsage.chunks, 3);
    assert.ok((await read(['long'], { ...excerpt, query: 'missing' })).failed);
    assert.equal((await status()).pendingHitCount, 1);
    intercept = undefined; checks++;

    // Clamp limits between pages, including the last available chunk of a batch.
    long.title = 'Long reference';
    let connectionChanges = 0;
    const stopTracking = ctx.ptcWeKnoraSettings.subscribe(() => { connectionChanges++; });
    await configure({ maxDocumentChunks: 2, maxTaskChunks: 3 });
    stopTracking();
    assert.equal(connectionChanges, 0); checks++;
    await lifecycle(sample);
    assert.deepEqual((await read(['long', 'short'], { limit: 100 })).preferExcerpt, ['long']);
    assert.equal((await status()).readProgress.long, 2);
    assert.equal((await status()).readUsage.chunks, 3);
    assert.equal((await status()).readLimits.maxDocumentChunks, 2);
    assert.deepEqual(calls.filter(c => c.raw === 'read_document').slice(-2).map(c => c.args.limit), [2, 1]);
    const atCap = calls.length;
    choose('跳过无关文档，继续任务（推荐）');
    await read(['long']);
    assert.equal(calls.length, atCap);
    assert.equal((await status()).pendingHitCount, 0);
    assert.equal((await status()).readProgress.long, 2);
    assert.deepEqual((await status()).readIds, ['short']);
    success(await run('bash', {})); checks++;

    await configure({ maxDocumentChunks: 1 });
    await lifecycle(sample);
    await read(['long']);
    const atPause = calls.length;
    assert.equal((await read(['long'])).readPaused, true); // dismissed question
    const beforeRetry = questions.length;
    assert.match(await hint(), /暂停/);
    assert.equal((await run('knowledge_task', { action: 'continue' })).isError, true);
    assert.equal((await run('knowledge_read', { knowledge_ids: ['long'], ...skip })).isError, true);
    assert.equal(calls.length, atPause);
    assert.equal(questions.length, beforeRetry);
    appendUser(session, createUserMessage({ content: 'Continue with this document only' }));
    await lifecycle({ action: 'continue' });
    choose('继续阅读全文');
    await read(['long'], { limit: 1 });
    assert.deepEqual((await status()).readPermits.long, { mode: 'full', knowledge_base_id: 'sample' });
    await read(['long'], { limit: 2 });
    assert.equal(questions.length, beforeRetry + 1);
    assert.deepEqual((await status()).readPermits, {});
    assert.equal((await status()).readProgress.long, null);
    assert.equal((await status()).pendingHitCount, 1); checks++;

    await configure({ maxTaskChunks: 1 });
    await lifecycle({ ...sample, requireFull: true });
    await read(['short']);
    for (const args of [skip, excerpt]) assert.match((await run('knowledge_read', { knowledge_ids: ['long'], ...args })).error.message, /全文/);
    choose('继续阅读全文');
    await read(['long']);
    assert.deepEqual(questions.at(-1).questions[0].options.map(x => x.label), ['继续阅读全文', '暂停任务']);
    assert.equal((await status()).pendingHitCount, 0);
    assert.equal((await status()).unreadHitCount, 0);
    assert.equal((await lifecycle({ action: 'supplement', topic: 'strict' })).requireFull, true); checks++;

    const childAtLimit = questions.length;
    success(await run('knowledge_task', sample, child));
    const childRead = async () => success(await run('knowledge_read', { knowledge_ids: ['long'] }, child));
    assert.equal((await childRead()).documents[0].next_offset, 1);
    assert.match((await childRead()).failed.message, /子智能体/);
    assert.equal(questions.length, childAtLimit); checks++;

    await configure({ maxReadSeconds: 1 });
    await lifecycle(sample);
    intercept = raw => raw === 'read_document' ? new Promise(resolve => setTimeout(() => resolve({}), 1050)) : undefined;
    assert.match((await read(['long'])).failed.message, /时间上限/);
    intercept = undefined;
    const timed = await status();
    assert.ok(timed.readUsage.elapsedMs >= 1000);
    assert.deepEqual(timed.readIds, []);
    const beforeTimeout = calls.length;
    choose('暂停任务');
    assert.equal((await read(['long'])).readPaused, true);
    assert.equal(calls.length, beforeTimeout); checks++;
    appendUser(session, createUserMessage({ content: 'Continue ordinary fixture' }));
    docs.delete('short'); docs.delete('long'); bases.pop();
    await configure({});
    await lifecycle(begin);
    await read(['doc-2']);
  }
  await checkReadingControls();

  const pending = await write({ ...general, title: 'connection-specific' });
  for (const raw of ['list_knowledge_bases', 'list_documents', 'search_knowledge', 'add_document']) {
    register('mcp__team__' + raw, async args => raw === 'search_knowledge' ? searchXml([]) : raw === 'list_documents' ? { documents: [] } : remote(raw, args));
  }
  await configure({ serverName: 'team' });
  assert.match((await run('knowledge_task', { action: 'continue' })).error.message, /连接已更改/);
  assert.equal((await lifecycle(begin)).targetId, 'team');
  assert.match((await run('knowledge_writeback', { action: 'commit', entryId: pending.id })).error.message, /连接已更改/);
  assert.match((await run('mcp__team__add_document', {})).error.message, /绕过/);
  assert.match((await run(catalogName, {})).error.message, /当前选择/);
  assert.ok(session.snapshotEvents().some(e => e.type === 'tool/ptc-dispatch' && e.data.name === 'mcp__team__list_knowledge_bases')); checks++;

  // Use the installed MCP transport, intercepting every request inside this process.
  const fetch = globalThis.fetch;
  const credentialRef = 'PTC_WEKNORA_' + 'a'.repeat(32);
  const url = 'https://example.invalid/mcp/fixture';
  const requests = [];
  let removeCredentials;
  const provideCredentials = () => ctx.provide('credentials', { resolve: async key => key === credentialRef ? { value: 'fixture-value' } : undefined });
  const watcher = [...ctx.registry.values()].find(runtime => runtime.name === 'weknoraCredentials');
  async function settleCredentials() {
    // Let Cordis deliver the service change before awaiting its activation.
    await new Promise(resolve => setImmediate(resolve));
    const [fiber] = watcher.fibers;
    await fiber.await();
  }
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = await req.json();
    requests.push({ url: req.url, auth: req.headers.get('Authorization'), apiKey: req.headers.get('X-API-Key'), method });
    if (id == null) return new Response(null, { status: 202 });
    let result;
    if (method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    else if (method === 'tools/list') result = { tools: ['list_knowledge_bases', 'search_knowledge'].map(name => ({ name, inputSchema: { type: 'object' } })) };
    else if (method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify(params.name === 'list_knowledge_bases' ? { knowledge_bases: bases } : { results: [] }) }] };
    else return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method' } });
    return Response.json({ jsonrpc: '2.0', id, result });
  };
  try {
    await configure({ url, credentialRef, timeoutMs: 2000 });
    const waiting = await lifecycle({ action: 'begin', topic: 'credentials not yet installed' });
    assert.match(waiting.error, /等待 DSH 凭据服务/);
    assert.equal(requests.length, 0);
    removeCredentials = provideCredentials();
    await settleCredentials();
    const direct = await lifecycle({ action: 'begin', topic: 'direct fixture' });
    assert.equal(direct.retrieval, 'selection_required', JSON.stringify([direct.error, requests]));
    assert.ok(requests.some(r => r.method === 'tools/call'));
    assert.ok(requests.every(r => r.url === url && r.auth === 'Bearer fixture-value'));
    assert.doesNotMatch(JSON.stringify(session.snapshotEvents()), /fixture-value|example\.invalid/); checks++;
    await configure({ url: url + '/v2', auth: 'api-key', credentialRef });
    const count = requests.length;
    assert.equal((await lifecycle({ action: 'begin', topic: 'another endpoint' })).retrieval, 'selection_required');
    assert.ok(requests.slice(count).some(r => r.method === 'tools/call' && r.url === url + '/v2' && r.apiKey === 'fixture-value' && !r.auth)); checks++;
    await removeCredentials();
    removeCredentials = undefined;
    await settleCredentials();
    assert.match((await lifecycle({ action: 'begin', topic: 'provider removed' })).error, /等待 DSH 凭据服务/);
    await configure({ url, auth: 'none' });
    assert.equal((await lifecycle({ action: 'begin', topic: 'anonymous fixture' })).retrieval, 'selection_required');
    assert.ok(!requests.at(-1).auth && !requests.at(-1).apiKey); checks++;
    await configure({ url, credentialRef: '' });
    assert.doesNotMatch((await capture(agent)).prompt.sections.find(s => s.name === 'tools:sdk').text, /mcp__ptc-weknora__/); checks++;
    await configure({});
    assert.equal((await lifecycle(begin)).targetId, 'weknora-zcode');
    assert.match((await run('mcp__team__add_document', {})).error.message, /当前选择/);
    assert.doesNotMatch((await capture(agent)).prompt.sections.find(s => s.name === 'tools:sdk').text, /mcp__ptc-weknora__/); checks++;
  } finally { globalThis.fetch = fetch; await removeCredentials?.(); }

  let steered = false;
  intercept = raw => {
    if (raw === 'search_knowledge' && !steered) {
      steered = true;
      appendUser(session, createUserMessage({ content: 'Change direction while search runs' }));
    }
  };
  assert.match((await run('knowledge_task', begin)).error.message, /检索期间/);
  intercept = undefined;
  assert.equal((await status()).currentInputAcknowledged, false);
  assert.equal((await run('bash', {})).isError, true); checks++;
  console.log(JSON.stringify({ dsh, useProgress, cua: mounted, cordis: !!cordis, market: !!market, runtime: process.versions.electron, checks, remoteWrites, documentCount: docs.size, fixtureOnly: true, realNetworkCalls: 0 }));
} finally { await ctx.fiber.dispose(); }
