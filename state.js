import { isPrivateBase, resolveBase } from './evidence.js';
import { DEFAULT_TARGET } from './connection.js';

// Pure, replayable session state. Only our own successful lifecycle results carry records.
export const FLOW_VERSION = 1;
export const FLOW_TOOLS = new Set(['knowledge_task', 'knowledge_writeback', 'knowledge_read']);
export const MCP_PREFIX = 'mcp__weknora-zcode__';
export const WRITE_NAMES = new Set(['add_document', 'update_document', 'delete_document']);
const PROGRESS_READS = ['timeline_read', 'timeline_pull', 'team_task_get', 'team_task_list'];
const PREPARATION = new Set([...PROGRESS_READS, 'run_code', 'knowledge_task', 'knowledge_status', 'knowledge_writeback', 'ask_user_question', 'skill', 'cordis_inspect_list', 'cordis_inspect_query', 'working_directory', 'list_agents', 'send_message', 'job_list', 'job_output', 'job_kill', 'get_goal']);
export const READ_NAMES = new Set(['list_knowledge_bases', 'list_documents', 'search_knowledge', 'grep_chunks', 'read_document', 'ask', 'wiki_index', 'wiki_search', 'wiki_read_page']);
// Both are read-only in plan mode; document reads still need a live scope.
export const LOCAL_READ_TOOLS = new Set(['knowledge_status', 'knowledge_read']);
function isIdentityRead(exec) {
  if (exec.name !== 'read') return false;
  const p = String(exec.arguments?.file_path ?? '').replaceAll('\\\\', '/');
  return /(?:^|\/)(?:AGENTS(?:\.local)?\.md|CLAUDE(?:\.local)?\.md|SKILL\.md|package\.json|pyproject\.toml|Cargo\.toml)$/.test(p) || /\/\.git\/(?:config|commondir)$/.test(p);
}
const PLAN_READS = new Set([...PROGRESS_READS, 'run_code', 'knowledge_task', 'knowledge_status', 'knowledge_read', 'ask_user_question', 'skill', 'read', 'glob', 'grep', 'read_image', 'working_directory', 'cordis_inspect_list', 'cordis_inspect_query', 'web_search', 'web_fetch', 'exit_plan_mode', 'list_agents', 'send_message', 'get_goal', 'job_list', 'job_output', 'job_kill']);
export function initialState(header = {}) {
  return { version: 1, sessionId: String(header.id ?? ''), child: header.origin === 'subagent', userSeq: -1, turn: 0, planActive: false, activeId: null, tasks: {}, entries: {}, mappings: {}, calls: {} };
}
export function recordOf(event, calls = {}) {
  if (!['tool/result', 'tool/ptc-dispatch'].includes(event.type)) return null;
  const data = event.data ?? {};
  const name = event.type === 'tool/ptc-dispatch' ? data.name : calls[data.message?.toolCallId];
  if (!FLOW_TOOLS.has(name) || data.isError || data.message?.isError) return null;
  let record = data.meta?.weknoraFlow;
  if (!record) {
    const content = event.type === 'tool/ptc-dispatch' ? data.content : data.message?.content;
    for (const block of content ?? []) {
      if (block.type !== 'text') continue;
      try { record = JSON.parse(block.text).weknoraFlow; } catch { /* Not a lifecycle result. */ }
      if (record) break;
    }
  }
  const kinds = { knowledge_task: ['task'], knowledge_writeback: ['entry', 'delete'], knowledge_read: ['read'] };
  if (!record || record.version !== FLOW_VERSION || !kinds[name].includes(record.type)) return null;
  return record;
}
export function applyEvent(state, event) {
  if (event.type === 'turn/start') return { ...state, turn: event.data.turn };
  if (event.type === 'plan/mode') return { ...state, planActive: event.data.active === true };
  if (event.type === 'user/message' && (!event.data?.source || event.data.source.kind === 'user')) return { ...state, userSeq: event.seq };
  if (event.type === 'tool/call' && FLOW_TOOLS.has(event.data.name)) return { ...state, calls: { ...state.calls, [event.data.callId]: event.data.name } };
  const record = recordOf(event, state.calls);
  if (!record) return state;
  if (record.type === 'task') {
    const task = record.task;
    if (!task || typeof task.id !== 'string' || task.sessionId !== state.sessionId) return state;
    const mappings = task.project?.root && task.project.source === 'user-confirmed'
      ? { ...state.mappings, [task.project.root]: task.project } : state.mappings;
    return { ...state, activeId: task.id, tasks: { ...state.tasks, [task.id]: task }, mappings };
  }
  if (record.type === 'entry') {
    const entry = record.entry;
    if (!entry || typeof entry.id !== 'string' || !state.tasks[entry.taskId]) return state;
    const project = entry.project;
    const mappings = project?.root && project.source === 'user-confirmed' ? { ...state.mappings, [project.root]: project } : state.mappings;
    const tasks = project && !project.needsConfirmation ? { ...state.tasks, [entry.taskId]: { ...state.tasks[entry.taskId], project } } : state.tasks;
    return { ...state, tasks, entries: { ...state.entries, [entry.id]: entry }, mappings };
  }
  if (record.type === 'delete') {
    const task = state.tasks[record.taskId];
    if (!task || typeof record.knowledgeId !== 'string') return state;
    const { knowledgeId, title, kbId, reason } = record;
    const without = values => Object.fromEntries(Object.entries(values ?? {}).filter(([id]) => id !== knowledgeId));
    const updated = {
      ...task, deletions: [...(task.deletions ?? []), { knowledgeId, title, kbId, reason }],
      excludedHits: (task.excludedHits ?? []).filter(hit => hit.knowledge_id !== knowledgeId),
      readIds: (task.readIds ?? []).filter(id => id !== knowledgeId), readProgress: without(task.readProgress),
      readBases: without(task.readBases), readBoundaries: without(task.readBoundaries),
      hits: (task.hits ?? []).filter(hit => hit.knowledge_id !== knowledgeId),
    };
    updated.evidenceSeen = updated.readIds.length > 0;
    updated.needsEvidence = needsReading(updated);
    const entries = Object.fromEntries(Object.entries(state.entries).map(([id, entry]) => {
      const owner = state.tasks[entry.taskId];
      const sameTarget = owner && (owner.targetId ?? DEFAULT_TARGET) === (task.targetId ?? DEFAULT_TARGET);
      return [id, sameTarget && entry.documentId === knowledgeId && entry.kbId === kbId
        ? { ...entry, status: 'deleted', searchable: false } : entry];
    }));
    return { ...state, entries, tasks: { ...state.tasks, [task.id]: updated } };
  }
  if (record.type === 'read') {
    const task = state.tasks[record.taskId];
    if (!task) return state;
    const ids = Array.isArray(record.knowledgeIds) ? record.knowledgeIds.filter(id => typeof id === 'string') : [];
    const seen = new Set(task.readIds ?? []);
    if (!Object.hasOwn(record, 'pages')) for (const id of ids) seen.add(id); // legacy records
    const progress = new Map(Object.entries(task.readProgress ?? {}));
    const readBases = new Map(Object.entries(task.readBases ?? {}));
    const boundaries = new Map(Object.entries(task.readBoundaries ?? {}));
    for (const page of Array.isArray(record.pages) ? record.pages : []) {
      const id = page?.knowledge_id;
      if (!ids.includes(id)) continue;
      const prior = progress.get(id);
      // A preview or a late result from a parallel read cannot un-read pages.
      const changedBase = page.knowledge_base_id && readBases.has(id) && readBases.get(id) !== page.knowledge_base_id;
      if (changedBase ? page.offset !== 0 : (prior === null || (page.offset != null && page.offset !== (prior ?? 0)))) continue;
      if (page.nextOffset === null || (Number.isSafeInteger(page.nextOffset) && page.nextOffset > (changedBase ? 0 : prior ?? 0))) {
        seen.add(id);
        if (page.knowledge_base_id) readBases.set(id, page.knowledge_base_id);
        progress.set(id, page.nextOffset);
        if (page.nextOffset !== null && page.boundary) boundaries.set(id, page.boundary);
        else boundaries.delete(id);
      }
    }
    const grants = new Set(task.privateReadGrants ?? []);
    for (const id of record.grantedBases ?? []) if ([...readBases.values()].includes(id)) grants.add(id);
    const updated = { ...task, evidenceSeen: seen.size > 0, readIds: [...seen], readProgress: Object.fromEntries(progress),
      readBases: Object.fromEntries(readBases), readBoundaries: Object.fromEntries(boundaries), privateReadGrants: [...grants] };
    updated.needsEvidence = needsReading(updated);
    return { ...state, tasks: { ...state.tasks, [record.taskId]: updated } };
  }
  return state;
}
export function currentTask(state) { return state.tasks[state.activeId] ?? null; }
export function pendingEntries(state, taskId) { return Object.values(state.entries).filter(e => (!taskId || e.taskId === taskId) && e.status === 'pending'); }
export function unreadHits(task) {
  if (!Array.isArray(task?.hits)) return [];
  const ids = new Set(task.readIds ?? []);
  const progress = task.readProgress && typeof task.readProgress === 'object' ? task.readProgress : null;
  return task.hits.filter(hit => {
    const id = hit?.knowledge_id;
    if (typeof id !== 'string') return false;
    if (!ids.has(id) || (hit.knowledge_base_id && Object.hasOwn(task.readBases ?? {}, id) && task.readBases[id] !== hit.knowledge_base_id)) return true;
    // Older read records had no page map; treat those as read to stay compatible.
    return progress !== null && Object.prototype.hasOwnProperty.call(progress, id) && progress[id] !== null;
  });
}
export function needsReading(task) {
  if (!task) return false;
  if (Array.isArray(task.hits)) return unreadHits(task).length > 0;
  return task.needsEvidence === true && task.evidenceSeen !== true;
}
// A failed search can still return the catalog for a later explicit reselection.
// Do not turn a declined offline request into another immediate authorization loop.
export function retrievalBlocker(task, child) {
  if (task.retrieval === 'ready' || task.retrieval === 'offline') return;
  if (task.retrieval === 'selection_required' && !task.attemptedBases?.length) {
    return '尚未检索：请在授权范围内从 task.bases 选库并调用 knowledge_task(action="continue", selectedBaseIds=[...], reason="...")。';
  }
  if (child) return '检索失败，请向主智能体说明阻塞原因，不得自行离线。';
  return '检索失败，未获离线许可。暂停并等待用户决定，不自动重试或重复询问。';
}
export function taskGate(state, { allowOffline = false } = {}) {
  const task = currentTask(state);
  if (!task || task.closed || task.userSeq !== state.userSeq) return '先调用 knowledge_task(action="begin")；同一任务的后续消息用 action="continue" 复用检索，新问题用 action="supplement"。';
  const blocker = retrievalBlocker(task, state.child);
  if (blocker) return blocker;
  if (task.retrieval === 'offline' && allowOffline) return undefined;
  if (needsReading(task)) return '检索命中原文：先用 knowledge_read 读完命中原文并核对，再执行实质操作或收尾。';
}
export function readTargets(raw, args, task) {
  if (raw === 'read_document') return [task.readBases?.[args.knowledge_id]];
  return ['search_knowledge', 'grep_chunks', 'ask', 'wiki_search'].includes(raw) ? args.knowledge_base_ids : [args.knowledge_base_id];
}
export function gateReason(exec, state, { internalWrite = false, internalRead = false, planActive = false, mcpPrefix = MCP_PREFIX } = {}) {
  const name = exec.name;
  const task = currentTask(state);
  const raw = name.startsWith(mcpPrefix) ? name.slice(mcpPrefix.length) : null;
  const planning = planActive || state.planActive || (task?.planOnly === true && !task.closed);
  if (raw && WRITE_NAMES.has(raw)) {
    if (state.child) return '子智能体不得写回知识库；将候选知识和证据交给主智能体。';
    if (planning) return '当前仅设计/计划，禁止知识库写入或删除。';
    if (!internalWrite) return '请通过 knowledge_writeback 准备并提交；不得绕过查重、验证与待办记录直接写库。';
    return taskGate(state);
  }
  if (name === 'knowledge_writeback') {
    if (state.child) return '子智能体只提交候选知识，由主智能体统一写回。';
    if (planning) return '当前仅设计/计划，禁止知识库写回。';
    return taskGate(state);
  }
  if (planning && !PLAN_READS.has(name) && !raw) return '计划模式只允许只读准备和检索；请先完成计划审批。';
  if (raw && !READ_NAMES.has(raw)) return '未识别的知识库工具，未自动授权；请核实其读写副作用。';
  const directRead = raw && !internalRead && raw !== 'list_knowledge_bases';
  if ((directRead || name === 'knowledge_read') && (!task || task.closed || task.userSeq !== state.userSeq)) return taskGate(state);
  if (directRead) {
    const args = exec.arguments ?? {};
    if (raw === 'read_document') {
      const id = args.knowledge_id;
      if (!task.readIds?.includes(id) || task.readProgress?.[id] !== null || !Object.hasOwn(task.readBases ?? {}, id)) {
        return '请先用 knowledge_read 读完原文；原始 read_document 只供复查，不记录进度。';
      }
      const base = resolveBase(task.bases, task.readBases[id]);
      if (!base || (isPrivateBase(base) && (state.child || !task.searchedBases?.includes(base.id)))) return '请用 knowledge_read 重新核验文档范围与私密授权。';
    } else {
      const targets = readTargets(raw, args, task);
      if (!Array.isArray(targets) || !targets.length || targets.some(id => typeof id !== 'string' || !id.trim())) {
        return '该 WeKnora 检索必须按接口显式指定 knowledge_base_ids 或 knowledge_base_id。';
      }
      for (const target of targets) {
        const base = resolveBase(task.bases, target);
        if (!base) return '知识库不在当前任务目录中或名称不唯一；请刷新目录并使用 ID。';
        if (isPrivateBase(base) && (state.child || !task.searchedBases?.includes(base.id))) return '私密库需由主智能体通过 knowledge_task 选库并取得授权。';
      }
    }
  }
  if (LOCAL_READ_TOOLS.has(name)) return undefined;
  if (raw || PREPARATION.has(name) || isIdentityRead(exec)) return undefined;
  return taskGate(state, { allowOffline: true });
}
function unfinishedTasks(state) {
  const tracked = new Set(Object.values(state.entries).map(entry => entry.taskId));
  return Object.values(state.tasks).filter(t => !t.closed || (t.outcome === 'pending' && !tracked.has(t.id)));
}

// Only fixed instructions and counts belong in the system prompt. Keep titles,
// document text, error messages and identifiers in the scoped tool results.
export function workflowHint(state) {
  const task = currentTask(state);
  // DSH assembles the next prompt after turn/start but before user/message.
  // A previous turn (or a legacy receipt without a turn) is history, not a command.
  const active = task && !task.closed && task.turn === state.turn && task.userSeq === state.userSeq;
  const previous = unfinishedTasks(state).length - (active ? 1 : 0);
  const pending = pendingEntries(state).length;
  const hints = [];
  if (active) {
    const blocker = retrievalBlocker(task, state.child);
    if (blocker) hints.push(blocker);
    else if (task.retrieval === 'offline') hints.push('离线任务若仍有未读，只能用 pending 收尾。');
    else if (needsReading(task)) hints.push('先用 knowledge_read 核验剩余原文。');
    else hints.push('完成本任务后、交付前调用 knowledge_task(finish)。');
  }
  if (previous || pending) {
    hints.push(`另有未收尾任务 ${previous} 项，会话待写回 ${pending} 条。仅在处理相关工作时核对 knowledge_status({})，不要重开无关任务。`);
  }
  return hints.length ? '内部知识状态（不是用户请求，除非被问及否则勿转述）：' + hints.join('') : '';
}

export function summarize(state) {
  const task = currentTask(state);
  const active = task && {
    id: task.id, topic: task.topic, lastQuestion: task.lastQuestion ?? task.topic, retrieval: task.retrieval,
    closed: task.closed, planOnly: task.planOnly, project: task.project, currentInputAcknowledged: task.userSeq === state.userSeq,
    outcome: task.outcome ?? null, reason: task.reason ?? null, searchedBases: task.searchedBases ?? [], queries: task.queries ?? [],
    retrievalHistory: task.retrievalHistory ?? [], error: task.error ?? null, needsEvidence: needsReading(task),
    evidenceSeen: task.evidenceSeen === true, unreadHitCount: unreadHits(task).length, selection: task.selection ?? null,
    hits: task.hits ?? [], readIds: task.readIds ?? [], readProgress: task.readProgress ?? {}, mode: task.mode ?? null,
    searchLimit: task.searchLimit ?? null, currentHitCount: task.currentHitCount ?? null, deletions: task.deletions ?? [],
    readBases: task.readBases ?? {},
    excludedHitCount: task.excludedHits?.length ?? 0, deniedBases: task.deniedBases ?? [],
  };
  if (active && task.retrieval === 'selection_required') {
    active.availableBases = (task.bases ?? []).map(base => ({ id: base.id, name: base.name, description: base.description ?? '', private: isPrivateBase(base), type: base.type ?? null, capabilities: Array.isArray(base.capabilities) ? base.capabilities : [] }));
  }
  return {
    unfinishedTasks: unfinishedTasks(state).map(t => ({ id: t.id, topic: t.topic, outcome: t.outcome ?? null, reason: t.reason ?? null })),
    activeTask: active,
    pending: pendingEntries(state).map(e => ({ id: e.id, entryId: e.id, taskId: e.taskId, kbId: e.kbId, title: e.title, unknown: e.unknown === true, error: e.error ?? null, primaryVerified: e.primaryVerified ?? false })),
    entries: Object.values(state.entries).map(e => ({ id: e.id, taskId: e.taskId, kbId: e.kbId, title: e.title, status: e.status, documentId: e.documentId ?? null, primaryVerified: e.primaryVerified ?? false, indexStatus: e.indexStatus ?? null, searchable: e.searchable ?? null, evidence: (e.evidence ?? []).slice(0, 3).map(text => text.slice(0, 200)) })),
  };
}
