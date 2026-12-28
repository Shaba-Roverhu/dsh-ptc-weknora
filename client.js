// DSH resolves both root and nested PTC calls through the same wire-name slots.
(function () {
  'use strict';
  const MODULE_ID = '@shabahu/dsh-ptc-weknora';
  const NS = 'ptcWeKnora';
  const DEFAULT_SERVERS = ['weknora-zcode', 'ptc-weknora'];
  // Mirrors the volatile limits in settings.js.
  const BUDGETS = {
    maxDocumentChunks: { default: 100, min: 1, max: 100000 },
    maxTaskChunks: { default: 300, min: 1, max: 1000000 },
    maxReadSeconds: { default: 120, min: 1, max: 3600 },
  };
  const MCP = {
    list_knowledge_bases: ['查询知识库列表', 'list knowledge bases'],
    search_knowledge: ['检索知识', 'search knowledge'],
    grep_chunks: ['精确查找片段', 'grep chunks'],
    read_document: ['读取知识文档', 'read document'],
    list_documents: ['列出知识库文档', 'list documents'],
    ask: ['向知识库提问', 'ask'],
    add_document: ['新增知识文档', 'add document'],
    update_document: ['更新知识文档', 'update document'],
    delete_document: ['删除知识文档', 'delete document'],
    wiki_index: ['浏览 Wiki 目录', 'wiki index'],
    wiki_search: ['搜索 Wiki 页面', 'search wiki'],
    wiki_read_page: ['读取 Wiki 页面', 'read wiki page'],
  };
  const OWN = {
    knowledge_task: ['知识任务', 'Knowledge task'],
    knowledge_status: ['查询知识状态', 'Knowledge status'],
    knowledge_read: ['核验知识原文', 'Verify knowledge sources'],
    knowledge_writeback: ['知识库写回', 'Knowledge writeback'],
  };
  const ACTIONS = {
    knowledge_task: { begin: '开始', continue: '继续', supplement: '补充检索', finish: '结束' },
    knowledge_writeback: { prepare: '准备', commit: '提交', delete: '删除' },
  };
  function dictionary(i) {
    const labels = {
      call: ['工具调用', 'Tool call ·'][i], args: ['参数', 'Arguments'][i], output: ['输出', 'Output'][i],
      inspect: ['查看调用详情', 'Inspect'][i], error: ['失败', 'Failed'][i], stopped: ['已停止', 'Stopped'][i],
      preparing: ['准备调用', 'Preparing'][i], running: ['执行中', 'Running'][i],
    };
    for (const [name, pair] of Object.entries({ ...OWN, ...MCP })) labels[name] = pair[i];
    for (const actions of Object.values(ACTIONS)) {
      for (const [key, value] of Object.entries(actions)) labels[key] = i === 0 ? value : key;
    }
    return labels;
  }

  function rowTitle(name, block, t) {
    const mcp = name.startsWith('mcp__');
    const key = mcp ? name.slice(name.lastIndexOf('__') + 2) : name;
    const title = t('call') + (mcp ? ' weknora ' : ' ') + t(key);
    if (!Object.hasOwn(ACTIONS, key)) return title;
    const action = block.args?.text('action');
    return Object.hasOwn(ACTIONS[key], action) ? title + ' · ' + t(action) : title;
  }

  function createView(React) {
    const h = React.createElement;
    const hint = 'var(--dsw-alias-label-tertiary)';
    const button = { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', textAlign: 'left',
      font: 'inherit', fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '24px',
      padding: 0, border: 'none', background: 'none', color: hint };
    const pre = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 360, overflow: 'auto',
      padding: '10px 12px', margin: '4px 0 8px', fontSize: 12, borderRadius: 8,
      background: 'var(--dsw-alias-markdown-code-block)', color: 'var(--dsw-alias-label-secondary)' };
    return function ToolRow({ toolName, phase, block, inspect, useDisclosure, t }) {
      const { expanded, toggle } = useDisclosure();
      const done = phase === 'result';
      const state = !done ? (phase === 'preparing' ? 'preparing' : 'running')
        : block.error?.code === 'interrupted' ? 'stopped' : block.isError ? 'error' : '';
      const canOpen = phase !== 'preparing';
      const open = canOpen && expanded;
      const title = rowTitle(toolName, block, t);
      const color = state === 'error' ? 'var(--dsw-alias-state-error-primary)' : hint;
      // Expanded records keep their exact input and output. Never stringify a
      // full knowledge document while merely rendering a collapsed row.
      const args = open && (done ? block.call?.argsRaw : block.argsRaw);
      const output = open && done && block.content.map(item => item.type === 'text' ? item.text : JSON.stringify(item)).join('\n');
      return h('div', { style: { minWidth: 0, width: '100%' } },
        h(canOpen ? 'button' : 'div', {
          ...(canOpen ? { type: 'button', 'aria-expanded': open, onClick: toggle } : {}),
          style: { ...button, cursor: canOpen ? 'pointer' : 'default', color } },
          h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
            h('path', { d: open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 })),
          title, state && h('small', { role: 'status' }, t(state))),
        open && h('div', { style: { margin: '4px 0 6px 22px', color: hint, fontSize: 12 } },
          args && args !== '{}' && h('section', { 'aria-label': t('args') }, t('args'), h('pre', { style: pre }, args)),
          output && h('section', { 'aria-label': t('output') }, t('output'), h('pre', { style: pre }, output)),
          inspect && h('button', { type: 'button', style: button, onClick: inspect }, t('inspect'))));
    };
  }

  function registerRows(ctx, View) {
    const form = ctx.configForms.get('ptc-weknora-settings');
    ctx.slots.inject('tool.call.toolview', () => {
      const register = key => ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS }, View);
      const mcp = server => Object.keys(MCP).map(raw => register(`mcp__${server}__${raw}`));
      const fixed = [...Object.keys(OWN).map(register), ...DEFAULT_SERVERS.flatMap(mcp)];
      let custom, dynamic = [];
      const sync = () => {
        const state = form.getSnapshot();
        const server = state.status === 'ready' ? state.value.serverName : undefined;
        if (custom === server) return;
        dynamic.forEach(dispose => dispose());
        custom = server;
        dynamic = server && !DEFAULT_SERVERS.includes(server) ? mcp(server) : [];
      };
      sync();
      const unsubscribe = form.subscribe(sync);
      return () => { unsubscribe(); [...fixed, ...dynamic].forEach(dispose => dispose()); };
    });
  }

  // Credential RPCs resolve to RemoteResult even on a transport failure.
  async function unsetCredential(credentials, ref) {
    try { return (await credentials.unset(ref)).ok === true; }
    catch { return false; }
  }

  // Host-owned settings form: only explicit saves persist edits.
  // Stage a new key under a fresh reference. A failed edit cannot rotate the
  // credential of a running connection or send the new key to its old URL.
  async function saveConnection(form, credentials, base, draft) {
    if (!base.writable || base.revision !== form.getSnapshot().revision) return 'conflict';
    const prior = base.value;
    const usingHTTP = draft.mode === 'direct';
    const serverName = usingHTTP ? prior.serverName : draft.serverName.trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(serverName)) return 'invalidServer';
    const url = usingHTTP ? draft.url.trim() : '';
    if (usingHTTP && (!/^https?:\/\/[^\s@?#$\\]+$/i.test(url) || !URL.canParse(url))) return 'invalidUrl';
    const timeoutMs = usingHTTP ? Number(draft.seconds) * 1000 : prior.timeoutMs;
    if (!Number.isInteger(timeoutMs / 1000) || timeoutMs < 1000 || timeoutMs > 600000) return 'invalidTimeout';
    const auth = usingHTTP ? draft.auth : 'bearer';
    const needsKey = usingHTTP && auth !== 'none';
    const token = needsKey ? draft.token.trim() : '';
    if (token && !/^[!-~]+$/.test(token)) return 'badToken';
    let credentialRef = needsKey && prior.url === url && prior.auth === auth ? prior.credentialRef : '';
    if (token) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      credentialRef = 'PTC_WEKNORA_' + Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      try { if (!(await credentials.set(credentialRef, token)).ok) return 'secretFailed'; }
      catch { return 'secretFailed'; }
    } else if (needsKey && !credentialRef) return 'needToken';
    const values = { serverName, url, auth, credentialRef, timeoutMs };
    const ops = Object.entries(values).map(([key, value]) => ({ op: 'set', path: [key], value }));
    const ok = await form.mutate(ops, base.revision);
    if (!ok) {
      // A lost response and failed recovery can leave the old snapshot in place.
      // Only retire a staged key if a newer revision proves it is not in use.
      if (token) {
        const live = form.getSnapshot();
        if (live.status !== 'ready' || !(live.revision > base.revision) ||
            !live.value || live.value.credentialRef === credentialRef) return 'saveFailed';
        if (!await unsetCredential(credentials, credentialRef)) return 'rollbackFailed';
      }
      return 'conflict';
    }
    if (prior.credentialRef && prior.credentialRef !== credentialRef) {
      if (!await unsetCredential(credentials, prior.credentialRef)) return 'cleanupFailed';
    }
    return 'saved';
  }

  // Budget edits touch only the three reading limits. They never involve the
  // endpoint, a credential or the revision-guarded connection save, and the
  // settings service ignores them for connection subscribers.
  async function saveBudget(form, base, draft) {
    if (!base.writable || base.revision !== form.getSnapshot().revision) return 'conflict';
    const values = {};
    for (const [key, { min, max }] of Object.entries(BUDGETS)) {
      const value = Number(draft[key]);
      if (!Number.isInteger(value) || value < min || value > max) return 'invalidBudget';
      values[key] = value;
    }
    const ops = Object.entries(values).map(([key, value]) => ({ op: 'set', path: [key], value }));
    return await form.mutate(ops, base.revision) ? 'budgetSaved' : 'conflict';
  }

  function installSettings(ctx, React, packageName) {
    const locale = 'ptcWeKnora.settings';
    const copy = {
      title: ["WeKnora 连接","WeKnora connection"],
      mode: ["连接方式","Connection"],
      reuse: ["复用已有 MCP 服务","Use an existing MCP server"],
      direct: ["直接连接 WeKnora","Connect directly to WeKnora"],
      server: ["MCP 服务名","MCP server name"],
      reuseHelp: ["填写 DSH 中已连接的服务名，默认无需更改。","Use the name of a connected server in DSH."],
      endpoint: ["MCP 地址","MCP endpoint"],
      endpointHelp: ["从 WeKnora 复制完整的 Streamable HTTP 地址，不要填网页首页或附加令牌。","Copy the complete Streamable HTTP endpoint from WeKnora, not the web home page. Do not include credentials."],
      httpWarning: ["HTTP 不加密，请仅在可信网络中使用。","HTTP is unencrypted. Use only on trusted networks."],
      auth: ["认证方式","Authentication"],
      none: ["无需认证","No authentication"],
      token: ["访问令牌","Access token"],
      tokenHelp: ["凭据单独保存在 DSH 中。只填令牌，不含 Bearer 前缀。","Stored separately in DSH. Paste the token without the Bearer prefix."],
      keep: ["留空保留已保存的凭据","Leave blank to keep the saved credential"],
      timeout: ["调用超时（秒）","Call timeout (seconds)"],
      save: ["保存配置","Save"],
      cancel: ["放弃更改","Discard"],
      saving: ["正在保存…","Saving…"],
      saved: ["配置已保存，尚未验证连接。建议在新的“PTC 知识增强”会话中做一次只读查询。","Settings saved. Verify the connection with a read-only query in a new PTC 知识增强 session."],
      invalidServer: ["服务名限 1–32 位英文字母、数字、下划线或短横线。","Use 1–32 letters, digits, underscores or hyphens."],
      invalidUrl: ["请填写有效的 HTTP(S) 地址，不含账号、密码、参数或片段。","Enter an HTTP(S) URL without credentials, query or fragment."],
      invalidTimeout: ["超时需为 1–600 秒的整数。","Enter a whole number from 1 to 600 seconds."],
      budgetTitle: ["阅读预算","Reading budgets"],
      budgetHelp: ["超限后停止自动阅读。可跳过无关项、查看片段、继续全文或暂停。修改预算不会重连。","When a limit is reached, skip unrelated results, read excerpts, continue the full text, or pause. Changing limits does not reconnect."],
      maxDocumentChunks: ["单篇文档上限（块）","Chunks per document"],
      maxTaskChunks: ["单个任务总上限（块）","Total chunks per task"],
      maxReadSeconds: ["单个任务累计阅读时限（秒）","Total read time per task (seconds)"],
      invalidBudget: ["预算需为允许范围内的正整数。","Enter a whole number within the allowed range."],
      budgetSaved: ["阅读预算已保存，下次读取生效。","Reading budgets saved. They apply from the next read."],
      needToken: ["请填写凭据。更换地址或认证方式后需重新输入。","Enter the credential again after changing the endpoint or authentication."],
      badToken: ["请只填写令牌，不含空格或 Bearer 前缀。","Enter the token without spaces or a Bearer prefix."],
      secretFailed: ["无法保存凭据，请检查 DSH 凭据服务。","Could not store the credential. Check DSH credentials."],
      conflict: ["未保存。配置已变化或被拒绝，请放弃更改后重新编辑。","Save refused or settings changed. Discard edits and try again."],
      saveFailed: ["未能确认保存结果，请重新打开插件详情核对。","Could not confirm the save. Reopen the plugin page to check."],
      rollbackFailed: ["配置未保存，暂存的令牌未能清除，请检查 DSH 凭据。","Save refused. Could not remove the staged token. Check DSH credentials."],
      cleanupFailed: ["配置已保存，但未能清除旧凭据，请检查 DSH 凭据。","Saved, but the previous credential could not be removed. Check DSH credentials."],
      readOnly: ["当前配置只读。","These settings are read-only."],
      loading: ["正在读取配置…","Loading settings…"],
      unavailable: ["配置不可用，请确认已启用插件并按提示重启 DSH。","Settings unavailable. Check that the plugin is enabled and restart DSH if prompted."],
    };
    const dictionary = i => Object.fromEntries(Object.entries(copy).map(([key, pair]) => [key, pair[i]]));
    ctx.effect(() => ctx.locale.register(locale, { zh: dictionary(0), en: dictionary(1) }));
    const form = ctx.configForms.get('ptc-weknora-settings');
    const save = (base, draft) => saveConnection(form, ctx.remote.credentials, base, draft);
    ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
      name: 'plugins.bundle.config', key: packageName, locale, inject: () => ({ save, saveBudget: (base, draft) => saveBudget(form, base, draft) }),
    }, Settings));

    const h = React.createElement;
    const control = { boxSizing: 'border-box', width: '100%', minWidth: 0, height: 34, padding: '0 10px',
      font: 'inherit', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-3)',
      border: '1px solid var(--dsw-alias-border-l4)', borderRadius: 8 };
    const button = { ...control, width: 'auto', cursor: 'pointer', padding: '0 14px' };
    const hint = { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' };
    const listen = listener => form.subscribe(listener);
    const snapshot = () => form.getSnapshot();
    function Settings({ t, save, saveBudget }) {
      const live = React.useSyncExternalStore(listen, snapshot);
      const [editing, setEditing] = React.useState(null);
      const [budget, setBudget] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      if (live.status !== 'ready') return h('div', { role: 'status' }, t(live.status));
      const base = editing?.base ?? live;
      const draft = editing?.draft ?? { ...base.value, mode: base.value.url ? 'direct' : 'reuse',
        seconds: String(base.value.timeoutMs / 1000), token: '' };
      const direct = draft.mode === 'direct';
      const disabled = busy || !live.writable;
      const keep = base.value.credentialRef && base.value.url === draft.url.trim() && base.value.auth === draft.auth;
      const props = key => ({ value: draft[key], disabled, style: control, onChange(event) {
        const next = { ...draft, [key]: event.target.value };
        if (['mode', 'url', 'auth'].includes(key)) next.token = '';
        setEditing({ base, draft: next }); setNote('');
      } });
      const select = (key, options) => h('select', props(key), ...options.map(([value, label]) => h('option', { key: value, value }, label)));
      const field = (label, input, help) => h('label', { style: { display: 'grid', gap: 5, gridTemplateColumns: 'minmax(0, 1fr)' } },
        t(label), input, help && h('span', { style: hint }, t(help)));
      async function submit(event) {
        event.preventDefault(); if (disabled || !editing) return;
        setBusy(true);
        try {
          const result = await save(base, draft);
          if (result === 'saved' || result === 'cleanupFailed') setEditing(null);
          setNote(result);
        } catch { setNote('saveFailed'); }
        finally { setBusy(false); }
      }
      // Budget edits are independent of connection edits and never stage a token.
      const budgetBase = budget?.base ?? live;
      // The budget panel always reflects the live configuration, not a stale connection draft.
      const budgetDraft = budget?.draft ?? Object.fromEntries(Object.keys(BUDGETS).map(key => [key, String(live.value[key] ?? BUDGETS[key].default)]));
      async function submitBudget(event) {
        event.preventDefault(); if (disabled || !budget) return;
        setBusy(true);
        try {
          const result = await saveBudget(budgetBase, budgetDraft);
          if (result === 'budgetSaved') setBudget(null);
          setNote(result);
        } catch { setNote('saveFailed'); }
        finally { setBusy(false); }
      }
      const message = busy ? 'saving' : !live.writable ? 'readOnly' : note;
      const error = message && !['saving', 'saved', 'budgetSaved', 'readOnly'].includes(message);
      const formStyle = { display: 'grid', gap: 12, fontSize: 13, gridTemplateColumns: 'minmax(0, 1fr)' };
      const connectionForm = h('form', { onSubmit: submit, style: formStyle },
        h('h4', { style: { margin: 0, fontSize: 14, fontWeight: 500 } }, t('title')),
        field('mode', select('mode', [['reuse', t('reuse')], ['direct', t('direct')]])),
        !direct && field('server', h('input', { ...props('serverName'), required: true, maxLength: 32, spellCheck: false }), 'reuseHelp'),
        direct && field('endpoint', h('input', { ...props('url'), type: 'url', required: true, spellCheck: false,
          placeholder: 'https://example.org/mcp/…' }), 'endpointHelp'),
        direct && /^http:/i.test(draft.url) && h('span', { style: hint }, t('httpWarning')),
        direct && field('auth', select('auth', [['bearer', 'Bearer'], ['api-key', 'X-API-Key'], ['none', t('none')]])),
        direct && draft.auth !== 'none' && field('token', h('input', { ...props('token'), type: 'password', autoComplete: 'new-password',
          placeholder: keep ? t('keep') : '', required: !keep }), 'tokenHelp'),
        direct && field('timeout', h('input', { ...props('seconds'), type: 'number', required: true, min: 1, max: 600, step: 1 })),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' } },
          editing && h('button', { type: 'button', style: button, disabled: busy, onClick() { setEditing(null); setNote(''); } }, t('cancel')),
          h('button', { type: 'submit', disabled: disabled || !editing, style: { ...button, opacity: disabled || !editing ? 0.5 : 1,
            color: 'var(--dsw-alias-link)' } }, t('save'))));
      // Separate forms keep native validation and Enter scoped to the active editor.
      const budgetForm = h('form', { onSubmit: submitBudget, 'aria-label': t('budgetTitle'),
        style: { ...formStyle, marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l4)' } },
        h('h4', { style: { margin: 0, fontSize: 14, fontWeight: 500 } }, t('budgetTitle')),
        h('span', { style: hint }, t('budgetHelp')),
        ...Object.entries(BUDGETS).map(([key, { min, max }]) => field(key, h('input', { value: budgetDraft[key], disabled, style: control, type: 'number',
          min, max, required: true, step: 1, onChange(event) { setBudget({ base: budgetBase, draft: { ...budgetDraft, [key]: event.target.value } }); setNote(''); } }))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' } },
          budget && h('button', { type: 'button', style: button, disabled: busy, onClick() { setBudget(null); setNote(''); } }, t('cancel')),
          h('button', { type: 'submit', disabled: disabled || !budget, style: { ...button, opacity: disabled || !budget ? 0.5 : 1,
            color: 'var(--dsw-alias-link)' } }, t('save'))));
      return h('div', null, connectionForm, budgetForm,
        message && h('div', { role: error ? 'alert' : 'status', style: error ? { ...hint, color: 'var(--dsw-alias-state-error-primary)' } : hint }, t(message)));
    }
  }

  function factory(require) {
    const React = require('react');
    return {
      // Cordis 4.3 normalizes this to remote:credentials; 4.2 needs the dot.
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.credentials'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: dictionary(0), en: dictionary(1) }));
        registerRows(ctx, createView(React));
        installSettings(ctx, React, MODULE_ID);
      },
    };
  }

  if (typeof window !== 'undefined') window.__ModuleLoader__.load({ id: MODULE_ID, factory });
  else if (typeof module !== 'undefined') module.exports = { saveConnection, saveBudget, BUDGETS, registerRows, rowTitle, dictionary };
})();
