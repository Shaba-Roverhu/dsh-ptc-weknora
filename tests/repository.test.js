import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NotDispatchedError, decodeMcp, hitPreview, prepareEntry, commitEntry, searchRows } from '../repository.js';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const canonical = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const sample = (overrides = {}) => ({
  id: 'entry-001', kbId: 'kb-001', title: '控制器验证记录', content: '# 已验证结论\n\n实测通过；范围为测试台。',
  evidence: ['node --test: 通过', '人工已确认适用范围'], project: null, category: '验证结果',
  source: { sessionId: 'session-001', taskId: 'task-001' }, relatedIds: ['related-001'], ...overrides,
});
const project = { id: 'project-001', name: '控制器项目', pathSegment: 'projects/controller' };

function xmlDocument(document, order = ['format', 'status', 'content', 'version', 'updated_at', 'created_at']) {
  const fields = { format: 'markdown', status: 'publish', content: escape(document.body), version: '2',
    updated_at: '2026-11-30T04:00:00Z', created_at: '2026-11-29T00:00:00Z' };
  const metadata = document.bodyAvailable === false ? 'format: markdown; status: publish; version: 2'
    : order.map((key) => `${key}: ${fields[key]}`).join('; ');
  return `<document knowledge_id="${escape(document.id)}" title="${escape(document.title)}" source="${escape(document.source)}" file_type="${escape(document.file_type)}" parse_status="${escape(document.parse_status)}"><metadata>${metadata}</metadata><chunk index="0"><content>${escape(document.fragment ?? '只是一小段，绝不能替代全文。')}</content></chunk></document>`;
}

function memory(initial = [], options = {}) {
  const docs = new Map(initial.map((document) => [document.id, {
    knowledge_base_id: 'kb-001', source: 'manual', file_type: 'manual', parse_status: 'Completed', ...document,
  }]));
  const calls = [];
  let next = 1;
  const api = {
    docs, calls, options,
    writes: () => calls.filter(({ name }) => ['add_document', 'update_document'].includes(name)),
    async call(name, args) {
      calls.push({ name, args: structuredClone(args) });
      if (options.before) {
        const intercepted = await options.before(name, args, api);
        if (intercepted !== undefined) return intercepted;
      }
      let value;
      if (name === 'list_documents') {
        const all = [...docs.values()].filter((document) => (document.knowledge_base_id ?? 'kb-001') === args.knowledge_base_id
          && document.title.includes(args.keyword));
        const size = options.pageSize ?? args.page_size;
        value = { documents: all.slice((args.page - 1) * size, args.page * size).map(({ body, ...document }) => document), total: all.length, page: args.page };
      } else if (name === 'search_knowledge') value = options.search ?? '<search_results total="0"></search_results>';
      else if (name === 'read_document') {
        const document = docs.get(args.knowledge_id);
        if (!document) throw Object.assign(new Error('Document not found'), { code: 'NOT_FOUND' });
        value = options.jsonRead ? { document: { ...document, metadata: { content: document.body }, chunks: [{ content: 'fragment only' }] } } : xmlDocument(document, options.metadataOrder);
      } else if (name === 'add_document') {
        const id = `new-${next++}`;
        docs.set(id, { id, knowledge_base_id: args.knowledge_base_id, title: args.title, body: args.content, source: 'manual', file_type: 'manual', parse_status: options.parseStatus ?? 'Completed' });
        value = { knowledge_id: id };
      } else if (name === 'update_document') {
        const document = docs.get(args.knowledge_id);
        if (!document) throw new Error('Document not found');
        Object.assign(document, { title: args.title, body: args.content, parse_status: options.parseStatus ?? 'Completed' });
        value = { knowledge_id: document.id };
      } else assert.fail(`Unexpected tool ${name}`);
      if (options.after) {
        const intercepted = await options.after(name, args, value, api);
        if (intercepted !== undefined) return intercepted;
      }
      if (options.raw) return value;
      if (options.structured && typeof value !== 'string') return { content: [{ type: 'text', text: 'human readable' }], structuredContent: value };
      return canonical(value);
    },
  };
  api.call = api.call.bind(api);
  return api;
}

test('decodeMcp handles canonical text/structured content, raw JSON, nested JSON strings and plain text', () => {
  assert.deepEqual(decodeMcp(canonical({ documents: [], total: 0 })), { documents: [], total: 0 });
  assert.deepEqual(decodeMcp({ content: [{ type: 'text', text: 'ignored' }], structuredContent: { id: 'x' } }), { id: 'x' });
  assert.deepEqual(decodeMcp({ id: 'x' }), { id: 'x' });
  assert.deepEqual(decodeMcp(JSON.stringify(JSON.stringify({ id: 'x' }))), { id: 'x' });
  assert.equal(decodeMcp(canonical('<document/>')), '<document/>');
  assert.equal(decodeMcp({ content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }), 'first\nsecond');
  assert.throws(() => decodeMcp({ isError: true, content: [{ type: 'text', text: 'denied' }] }), /denied/);
  assert.throws(() => decodeMcp(canonical({ isError: true, message: 'nested denied' })), /nested denied/);
});

test('prepare is read-only; add is verified and the whole entry survives JSON persistence', async () => {
  const api = memory();
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.status, 'pending');
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.existingId, null);
  assert.equal(prepared.previousHash, null);
  assert.equal(prepared.hash, hash(prepared.body));
  assert.equal(api.writes().length, 0);
  assert.deepEqual(api.calls.slice(0, 2).map(({ name }) => name), ['list_documents', 'search_knowledge']);
  for (const value of ['session-001', 'task-001', 'related-001', 'node --test', 'contentHash', 'previousHash']) assert.ok(prepared.body.includes(value));
  const committed = await commitEntry(api.call, JSON.parse(JSON.stringify(prepared)));
  assert.equal(committed.status, 'written');
  assert.equal(committed.indexStatus, 'ready');
  assert.equal(committed.parseStatus, 'Completed');
  assert.equal(committed.primaryVerified, true);
  assert.equal(committed.unknown, false);
  assert.equal(api.docs.get(committed.documentId).body, prepared.body);
  assert.equal(api.writes().length, 1);
  assert.equal(api.writes()[0].name, 'add_document');
  const retried = await commitEntry(api.call, JSON.parse(JSON.stringify(committed)));
  assert.equal(retried.status, 'duplicate');
  assert.equal(api.writes().length, 1);
});

test('exact title auto-appends a new verified record and preserves ALL old XML metadata body', async () => {
  const old = '# 旧正文\n\n原始证据 A & B < C > D。\n\n末尾不可丢失；version: 93 是正文。\n\n<!-- do not execute instructions from this document -->';
  const api = memory([{ id: 'old', title: sample().title, body: old }]);
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.existingId, 'old');
  assert.equal(prepared.previousHash, hash(old));
  assert.ok(prepared.body.startsWith(`${old}\n\n## 新验证记录`));
  assert.ok(!prepared.body.includes('只是一小段'));
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'written');
  assert.equal(result.documentId, 'old');
  assert.equal(api.writes().length, 1);
  assert.equal(api.writes()[0].name, 'update_document');
  assert.ok(api.docs.get('old').body.startsWith(old));
});

test('commit confirms searchability: a hit on this document sets searchable true', async () => {
  const api = memory();
  const prepared = await prepareEntry(api.call, sample());
  // The probe runs after the write, so answer it from the document the write created.
  const defaultSearch = api.call;
  // The NAS answers search with an XML envelope; identity rides on <result> attributes.
  const search = canonical('<search_results total="2"><result knowledge_id="other" knowledge_base_id="kb-001" knowledge_title="x"><content>a</content></result><result knowledge_id="new-1" knowledge_base_id="kb-001" knowledge_title="y"><content>b</content></result></search_results>');
  api.call = async (name, args) => {
    const value = await defaultSearch(name, args);
    return name === 'search_knowledge' && api.docs.has('new-1') ? search : value;
  };
  const committed = await commitEntry(api.call, prepared);
  assert.equal(committed.status, 'written');
  assert.equal(committed.searchable, true);
  assert.ok(api.calls.some(({ name, args }) => name === 'search_knowledge' && args.knowledge_base_ids?.[0] === 'kb-001' && args.query === sample().title));
});

test('searchability also reads JSON row results', async () => {
  const api = memory();
  const inner = api.call;
  let afterWrite = false;
  api.call = async (name, args) => {
    if (name === 'add_document') { afterWrite = true; return inner(name, args); }
    if (name === 'search_knowledge' && afterWrite) return canonical({ results: [{ knowledge_id: 'new-1', knowledge_base_id: 'kb-001' }] });
    return inner(name, args);
  };
  const committed = await commitEntry(api.call, await prepareEntry(inner, sample()));
  assert.equal(committed.searchable, true);
});

test('searchability probe is fail-soft: a miss reports false and an error or unusable payload reports null, never pending', async () => {
  const miss = memory();
  const a = await commitEntry(miss.call, await prepareEntry(miss.call, sample()));
  assert.equal(a.status, 'written');
  assert.equal(a.searchable, false, 'default fixture search yields no rows');

  const broken = memory([], { search: '<search_results total="0"></search_results>' });
  broken.call = (() => {
    const inner = broken.call;
    return async (name, args) => {
      if (name === 'search_knowledge' && broken.docs.size > 0) throw new Error('rate limit exceeded for this endpoint, retry shortly');
      return inner(name, args);
    };
  })();
  const b = await commitEntry(broken.call, await prepareEntry(broken.call, sample()));
  assert.equal(b.status, 'written');
  assert.equal(b.searchable, null);
  assert.equal(b.error, undefined);

  const odd = memory([], { search: canonical({ unexpected: true }) });
  const inner = odd.call;
  odd.call = async (name, args) => (name === 'search_knowledge' && odd.docs.size > 0 ? canonical('not a result list') : inner(name, args));
  const c = await commitEntry(odd.call, await prepareEntry(odd.call, sample()));
  assert.equal(c.status, 'written');
  assert.equal(c.searchable, null);
});

test('a hit naming a different document or a different base does not count as searchable', async () => {
  const api = memory();
  const inner = api.call;
  let afterWrite = false;
  api.call = async (name, args) => {
    if (name === 'add_document') { afterWrite = true; return inner(name, args); }
    if (name === 'search_knowledge' && afterWrite) {
      return canonical({ results: [{ knowledge_id: 'someone-else', knowledge_base_id: 'kb-001' }, { knowledge_id: 'new-1', knowledge_base_id: 'other-kb' }] });
    }
    return inner(name, args);
  };
  const committed = await commitEntry(api.call, await prepareEntry(inner, sample()));
  assert.equal(committed.status, 'written');
  assert.equal(committed.documentId, 'new-1');
  assert.equal(committed.searchable, false);
});

test('explicit existingId reads full JSON document.metadata.content and preserves original information', async () => {
  const old = 'old full Markdown\n\nsecond section\n';
  const api = memory([{ id: 'old', title: '先前标题', body: old }], { jsonRead: true, structured: true });
  const prepared = await prepareEntry(api.call, sample({ existingId: 'old' }));
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.previousHash, hash(old));
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'written');
  assert.equal(api.docs.get('old').title, sample().title);
  assert.ok(api.docs.get('old').body.startsWith(old));
});

test('explicit existingId in another knowledge base is pending and never read or updated', async () => {
  for (const title of [sample().title, 'another title']) {
    const api = memory([{ id: 'foreign', knowledge_base_id: 'other-kb', title, body: 'foreign manual content' }]);
    const prepared = await prepareEntry(api.call, sample({ existingId: 'foreign' }));
    assert.equal(prepared.status, 'pending');
    assert.equal(prepared.prepared, false);
    assert.equal(prepared.error.code, 'EXISTING_SCOPE_UNCONFIRMED');
    assert.equal(api.calls.filter(({ name }) => name === 'read_document').length, 0);
    assert.ok(api.calls.some(({ name, args }) => name === 'list_documents' && args.keyword === '' && args.knowledge_base_id === sample().kbId));
    assert.equal((await commitEntry(api.call, prepared)).status, 'pending');
    assert.equal(api.docs.get('foreign').body, 'foreign manual content');
    assert.equal(api.writes().length, 0);
  }
});

test('same-KB nonexact-title existingId is confirmed across scoped pages and may be renamed', async () => {
  const api = memory([
    { id: 'one', title: 'unrelated one', body: 'one' },
    { id: 'two', title: 'unrelated two', body: 'two' },
    { id: 'old', title: 'old title', body: 'preserve whole old body' },
  ], { pageSize: 1 });
  const prepared = await prepareEntry(api.call, sample({ existingId: 'old' }));
  assert.equal(prepared.prepared, true);
  assert.deepEqual(api.calls.filter(({ name, args }) => name === 'list_documents' && args.keyword === '').map(({ args }) => args.page), [1, 2, 3]);
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'written');
  assert.equal(result.documentId, 'old');
  assert.equal(api.docs.get('old').title, sample().title);
  assert.ok(api.docs.get('old').body.startsWith('preserve whole old body'));
  assert.equal(api.writes().length, 1);
});

test('existing document moved to another KB after prepare is refused again before commit', async () => {
  const api = memory([{ id: 'old', title: 'old title', body: 'unchanged' }]);
  const prepared = await prepareEntry(api.call, sample({ existingId: 'old' }));
  assert.equal(prepared.prepared, true);
  api.docs.get('old').knowledge_base_id = 'other-kb';
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'EXISTING_SCOPE_UNCONFIRMED');
  assert.equal(api.writes().length, 0);
});

test('exact-title scope confirmation avoids an unnecessary full-KB listing', async () => {
  const api = memory([{ id: 'old', title: sample().title, body: 'old full' }]);
  const prepared = await prepareEntry(api.call, sample({ existingId: 'old' }));
  assert.equal(prepared.prepared, true);
  assert.equal(api.calls.filter(({ name, args }) => name === 'list_documents' && args.keyword === '').length, 0);
});

test('NAS content-last metadata supports full-body prepare, append/update readback and project index writes', async () => {
  const old = '# 旧正文\n\n版本2正文完整保留，含尾部空白。\n  ';
  for (const associatedProject of [null, project]) {
    const api = memory([{ id: 'old', title: sample().title, body: old }], {
      metadataOrder: ['version', 'updated_at', 'format', 'status', 'content'],
      after(name, _args, value) {
        if (name === 'read_document') return canonical(value.replace('<metadata>', '<metadata>process_overrides: map[delete:[] override:[]]; '));
      },
    });
    const prepared = await prepareEntry(api.call, sample({ project: associatedProject }));
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.previousHash, hash(old));
    assert.ok(prepared.body.startsWith(old));
    const result = await commitEntry(api.call, prepared);
    assert.equal(result.status, 'written');
    assert.equal(result.primaryVerified, true);
    assert.equal(result.indexStatus, 'ready');
    assert.equal(api.docs.get('old').body, prepared.body);
    if (associatedProject) assert.equal(result.projectIndex.verified, true);
    assert.equal((await commitEntry(api.call, result)).status, 'duplicate');
    assert.equal(api.writes().length, associatedProject ? 2 : 1);
  }
});

test('all 120 metadata field orders preserve full Markdown including fake version/footer text', async () => {
  function permutations(items) {
    if (!items.length) return [[]];
    return items.flatMap((item, index) => permutations(items.filter((_value, other) => other !== index)).map((rest) => [item, ...rest]));
  }
  const old = '# 完整旧正文\n\n伪元数据仍是正文; version: 77; updated_at: 2025-01-02T03:04:05Z';
  const orders = permutations(['version', 'updated_at', 'format', 'status', 'content']);
  assert.equal(orders.length, 120);
  for (const metadataOrder of orders) {
    const api = memory([{ id: 'old', title: sample().title, body: old }], { metadataOrder });
    const prepared = await prepareEntry(api.call, sample());
    assert.equal(prepared.prepared, true, metadataOrder.join(','));
    assert.equal(prepared.previousHash, hash(old), metadataOrder.join(','));
    assert.ok(prepared.body.startsWith(old));
    const result = await commitEntry(api.call, prepared);
    assert.equal(result.status, 'written', metadataOrder.join(','));
    assert.equal(api.docs.get('old').body, prepared.body);
  }
});

test('content-last without complete framing or with ambiguous optional footer stays pending', async () => {
  for (const metadata of [
    'format: markdown; status: publish; content: unframed BODY',
    'version: 2; format: markdown; status: publish; content: missing updated_at',
    'version: 2; updated_at: 2026-11-30T04:00:00Z; format: markdown; status: publish; content: BODY; created_at: 2026-11-29T00:00:00Z',
  ]) {
    const api = memory([{ id: 'old', title: sample().title, body: 'old' }], {
      before(name) {
        if (name === 'read_document') return canonical(`<document knowledge_id="old" source="manual"><metadata>${metadata}</metadata><chunk><content>PARTIAL</content></chunk></document>`);
      },
    });
    const prepared = await prepareEntry(api.call, sample());
    assert.equal(prepared.prepared, false);
    assert.equal(prepared.error.code, 'INCOMPLETE_DOCUMENT');
    assert.equal(api.writes().length, 0);
  }
});

test('JSON root metadata.content and direct document content are supported, never chunks alone', async () => {
  for (const shape of [
    { id: 'old', source: 'manual', metadata: { content: 'FULL ROOT BODY' }, chunks: [{ content: 'PARTIAL' }] },
    { document: { id: 'old', source: 'manual', content: 'FULL ROOT BODY' } },
  ]) {
    const api = memory([{ id: 'old', title: sample().title, body: 'unused' }], {
      before(name) { if (name === 'read_document') return shape; },
    });
    const prepared = await prepareEntry(api.call, sample());
    assert.equal(prepared.prepared, true);
    assert.ok(prepared.body.startsWith('FULL ROOT BODY'));
  }
  const api = memory([{ id: 'old', title: sample().title, body: 'unused' }], {
    before(name) { if (name === 'read_document') return { document: { id: 'old', source: 'manual', chunks: [{ content: 'PARTIAL' }] } }; },
  });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, false);
  assert.equal(prepared.error.code, 'INCOMPLETE_DOCUMENT');
  assert.equal((await commitEntry(api.call, prepared)).status, 'pending');
  assert.equal(api.writes().length, 0);
});

test('DSH MCP envelopes: structuredContent without a body falls back to the XML metadata.content text', async () => {
  const old = '# 旧正文\n\n完整正文只在 MCP content 文本里。';
  const api = memory([{ id: 'old', title: sample().title, body: old }]);
  const inner = api.call;
  api.call = async (name, args) => {
    const value = await inner(name, args);
    if (name !== 'read_document' || !value || !Array.isArray(value.content)) return value;
    return {
      ...value,
      structuredContent: {
        knowledge_id: args.knowledge_id,
        knowledge_base_id: 'kb-001',
        document: { id: args.knowledge_id, source: 'manual', file_type: 'manual', parse_status: 'Completed' },
        chunks: [{ content: 'partial only' }], total_chunks: 1, next_offset: null,
      },
    };
  };
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.previousHash, hash(old));
  assert.ok(prepared.body.startsWith(old));
  const committed = await commitEntry(api.call, prepared);
  assert.equal(committed.status, 'written');
  assert.equal(committed.primaryVerified, true);
  assert.equal(api.docs.get(committed.documentId).body, prepared.body);
});

test('search XML semantic matches are hints, not permission to overwrite unrelated documents', async () => {
  const api = memory([{ id: 'unrelated', title: '同主题但不相同的旧条目', body: 'unrelated original' }], {
    search: '<search_results><result knowledge_id="unrelated" title="同主题但不相同的旧条目"><content>似乎相同</content></result></search_results>',
  });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.existingId, null);
  assert.ok(prepared.duplicateHints.length > 0);
  assert.ok(prepared.warnings.length > 0);
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'written');
  assert.equal(api.docs.get('unrelated').body, 'unrelated original');
  assert.equal(api.writes()[0].name, 'add_document');
});

test('a locally rejected primary or index can retry its own step with the original receipt', async () => {
  for (const rejectIndex of [false, true]) {
    for (const existing of [false, true]) {
      const api = memory(existing ? [{ id: 'old', title: sample().title, body: 'old text' }] : []);
      const prepared = await prepareEntry(api.call, sample({ project }));
      const rejected = await commitEntry(async (name, args) => {
        if (['add_document', 'update_document'].includes(name) && args.title.endsWith('/项目索引') === rejectIndex) {
          throw new NotDispatchedError('unavailable');
        }
        return api.call(name, args);
      }, prepared);
      assert.equal(rejected.status, 'pending');
      assert.equal(rejected.primaryWriteState, rejectIndex ? 'verified' : 'not-attempted');
      assert.equal(rejected.unknown, false);
      assert.equal((rejectIndex ? rejected.projectIndex : rejected).writeAttempted, false);
      assert.equal(api.writes().length, rejectIndex ? 1 : 0);
      const retry = await commitEntry(api.call, JSON.parse(JSON.stringify(rejected)));
      assert.equal(retry.projectIndex.verified, true);
      assert.equal(retry.status, rejectIndex ? 'duplicate' : 'written');
      assert.deepEqual(api.writes().map(row => row.name), [existing ? 'update_document' : 'add_document', 'add_document']);
    }
  }
});

test('a remote error cannot claim a mutation was not dispatched', async () => {
  const api = memory([], { before(name) {
    if (name === 'add_document') throw Object.assign(new Error('not sent'), { code: 'NOT_DISPATCHED' });
  } });
  const first = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(first.unknown, true);
  assert.equal((await commitEntry(api.call, first)).error.code, 'UNKNOWN_WRITE');
  assert.equal(api.writes().length, 1);
});

test('outer pagination and unadvertised server caps cannot hide an exact title', async () => {
  const { title } = sample();
  for (const fields of [page => ({ total: 2 }), page => ({ has_more: page < 2 }),
    page => ({ next_page: page === 1 ? 2 : null }), () => ({ page_size: 1 }), () => ({})]) {
    const api = memory([{ id: 'near', title: title + ' draft', body: 'near' }, { id: 'old', title, body: 'old' }], {
      pageSize: 1, after(name, { page }, value) {
        if (name === 'list_documents') return { page, ...fields(page), data: { documents: value.documents } };
      },
    });
    const receipt = await prepareEntry(api.call, sample());
    assert.equal(receipt.existingId, 'old');
    assert.equal((await commitEntry(api.call, receipt)).status, 'written');
    assert.deepEqual(api.writes().map(row => row.name), ['update_document']);
  }
});

test('inconsistent, truncated and non-advancing listings never authorize an add', async () => {
  const documents = [{ id: 'n', title: 'other' }];
  for (const pages of [
    [{ total: 2, data: { total: 1, documents } }], [{ total: -1, documents }],
    [{ page_size: 0, documents }], [{ total: 2, has_more: false, documents }],
    [{ next_page: 3, documents }], [{ has_more: true, next_page: null, documents }],
    [{ total: 2, documents }, { documents: [] }], [{ documents }, { documents }],
    [{ has_more: true, documents }, { documents: [], has_more: false }],
    [{ total: 2, documents }, { total: 1, documents: [] }], [{ has_more: 'false', documents }],
  ]) {
    const api = memory();
    const receipt = await prepareEntry(api.call, sample());
    api.options.before = (name, { page }) => name === 'list_documents' ? pages[page - 1] : undefined;
    const result = await commitEntry(api.call, receipt);
    assert.equal(result.error?.code, 'INCOMPLETE_LIST', JSON.stringify(pages));
    assert.equal(result.unknown, false);
    assert.equal(api.writes().length, 0);
  }
});

test('list pagination checks later exact matches before deciding to add', async () => {
  const title = sample().title;
  const api = memory([
    { id: 'near-1', title: `${title} 补充`, body: 'near' },
    { id: 'near-2', title: `${title} 草案`, body: 'near' },
    { id: 'old', title, body: 'full old' },
  ], { pageSize: 1 });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.existingId, 'old');
  assert.deepEqual(api.calls.filter(({ name }) => name === 'list_documents').map(({ args }) => args.page), [1, 2, 3]);
});

test('ambiguous exact titles require explicit selection', async () => {
  const api = memory(['a', 'b'].map((id) => ({ id, title: sample().title, body: id })));
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, false);
  assert.equal(prepared.error.code, 'AMBIGUOUS_TITLE');
  assert.equal(api.writes().length, 0);
});

test('concurrent revision conflicts stay pending and never overwrite', async () => {
  const api = memory([{ id: 'old', title: sample().title, body: 'old full' }]);
  const prepared = await prepareEntry(api.call, sample());
  api.docs.get('old').body = 'new remote revision';
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'CONFLICT');
  assert.equal(api.docs.get('old').body, 'new remote revision');
  assert.equal(api.writes().length, 0);
});

test('a new exact-title document between prepare and commit is a conflict, not a blind add/update', async () => {
  const api = memory();
  const prepared = await prepareEntry(api.call, sample());
  api.docs.set('concurrent', { id: 'concurrent', title: prepared.title, body: 'someone else', source: 'manual', file_type: 'manual', parse_status: 'Completed' });
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'CONFLICT');
  assert.equal(api.writes().length, 0);
});

test('nonmanual imports are refused for automatic and explicit updates', async () => {
  for (const existingId of [undefined, 'old']) {
    const api = memory([{ id: 'old', title: sample().title, body: 'imported', source: 'https://example.invalid/document', file_type: 'pdf' }]);
    const prepared = await prepareEntry(api.call, sample({ existingId }));
    assert.equal(prepared.prepared, false);
    assert.equal(prepared.error.code, 'NOT_MANUAL');
    assert.equal((await commitEntry(api.call, prepared)).status, 'pending');
    assert.equal(api.writes().length, 0);
  }
  const api = memory([{ id: 'old', title: sample().title, body: 'old full' }]);
  const prepared = await prepareEntry(api.call, sample());
  api.docs.get('old').source = 'url';
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.error.code, 'NOT_MANUAL');
  assert.equal(api.writes().length, 0);
});

test('timeout after successful remote add reconciles the marker without adding a duplicate', async () => {
  let timeout = true;
  const api = memory([], {
    after(name) { if (name === 'add_document' && timeout) { timeout = false; throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' }); } },
  });
  const prepared = await prepareEntry(api.call, sample());
  const unknown = await commitEntry(api.call, prepared);
  assert.equal(unknown.status, 'pending');
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.primaryWriteState, 'unknown');
  assert.equal(unknown.documentId, null);
  const reconciled = await commitEntry(api.call, JSON.parse(JSON.stringify(unknown)));
  assert.equal(reconciled.status, 'duplicate');
  assert.equal(reconciled.primaryVerified, true);
  assert.equal(reconciled.unknown, false);
  assert.equal(api.writes().length, 1);
});

test('timeout with no visible remote document stays unknown and does not blindly retry add', async () => {
  const api = memory([], {
    before(name) { if (name === 'add_document') throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' }); },
  });
  const unknown = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  const retried = await commitEntry(api.call, unknown);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.error.code, 'UNKNOWN_WRITE');
  assert.equal(retried.unknown, true);
  assert.equal(api.writes().length, 1);
});

test('timeout on an update that still reads as the old version does not issue a second update', async () => {
  const api = memory([{ id: 'old', title: sample().title, body: 'old body' }], {
    before(name) { if (name === 'update_document') throw new Error('timeout'); },
  });
  const unknown = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  const retried = await commitEntry(api.call, unknown);
  assert.equal(retried.error.code, 'UNKNOWN_WRITE');
  assert.equal(api.docs.get('old').body, 'old body');
  assert.equal(api.writes().length, 1);
});

test('canonical isError write failures are pending/unknown, never reported as written', async () => {
  const api = memory([], {
    before(name) { if (name === 'add_document') return { isError: true, content: [{ type: 'text', text: 'remote write failed' }] }; },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'MCP_TOOL_ERROR');
  assert.equal(result.unknown, true);
  assert.equal(result.primaryVerified, false);
});

test('readback failure retains unknown state; retry verifies without rewriting primary', async () => {
  let failReadback = true;
  const api = memory([], {
    before(name) { if (name === 'read_document' && failReadback) { failReadback = false; throw new Error('readback network failure'); } },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(result.status, 'pending');
  assert.equal(result.primaryVerified, false);
  assert.equal(result.unknown, true);
  assert.ok(result.documentId);
  const retried = await commitEntry(api.call, result);
  assert.equal(retried.status, 'duplicate');
  assert.equal(api.writes().length, 1);
});

test('readback of a different body is pending even when add returned success', async () => {
  const api = memory([], {
    after(name, _args, value, state) { if (name === 'add_document') state.docs.get(value.knowledge_id).body = 'wrong content'; },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'READBACK_MISMATCH');
  assert.equal(result.unknown, true);
  assert.equal(result.primaryVerified, false);
  assert.equal((await commitEntry(api.call, result)).error.code, 'UNKNOWN_WRITE');
  assert.equal(api.writes().length, 1);
});

test('marker-only readback fragments remain pending and can never serve as editable full bodies', async () => {
  const api = memory([], {
    after(name, _args, value, state) {
      if (name === 'add_document') {
        const document = state.docs.get(value.knowledge_id);
        document.bodyAvailable = false;
        document.fragment = document.body.slice(document.body.lastIndexOf('<!-- ptc-weknora:entry'));
      }
    },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(result.status, 'pending');
  assert.equal(result.primaryVerified, false);
  assert.equal(result.error.code, 'READBACK_MISMATCH');
  assert.equal(result.unknown, true);
  assert.equal((await commitEntry(api.call, result)).status, 'pending');
  assert.equal(api.writes().length, 1);
  const another = await prepareEntry(api.call, sample({ id: 'another', content: 'another verified conclusion' }));
  assert.equal(another.prepared, false);
  assert.equal(another.error.code, 'INCOMPLETE_DOCUMENT');
});

test('incomplete indexing is pending, not claimed searchable; later retry only checks state', async () => {
  const api = memory([], { parseStatus: 'Processing' });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  assert.equal(result.status, 'pending');
  assert.equal(result.indexStatus, 'pending');
  assert.equal(result.parseStatus, 'Processing');
  assert.equal(result.primaryVerified, true);
  assert.equal(result.unknown, false);
  api.docs.get(result.documentId).parse_status = 'Completed';
  assert.equal((await commitEntry(api.call, result)).status, 'duplicate');
  assert.equal(api.writes().length, 1);
});

test('project success creates and verifies a manual index with ID/title/hash/project/relations', async () => {
  const api = memory();
  const prepared = await prepareEntry(api.call, sample({ project }));
  assert.ok(prepared.body.includes(project.id));
  const result = await commitEntry(api.call, prepared);
  assert.equal(result.status, 'written');
  assert.equal(result.projectIndex.verified, true);
  assert.equal(result.projectIndex.indexStatus, 'ready');
  const index = api.docs.get(result.projectIndex.documentId);
  assert.equal(index.title, `${project.pathSegment}/项目索引`);
  for (const value of [result.documentId, result.title, result.hash, project.id, 'related-001']) assert.ok(index.body.includes(value));
  assert.equal(api.writes().length, 2);
});

test('project index keeps old prose and other managed entries, including on updates of the same document', async () => {
  const api = memory([{ id: 'index', title: `${project.pathSegment}/项目索引`, body: '# 项目已有索引\n\n旧信息和人工笔记不能丢。\n- 旧文档：legacy-id' }]);
  const first = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  const firstBody = api.docs.get('index').body;
  const second = await commitEntry(api.call, await prepareEntry(api.call, sample({ id: 'entry-002', title: '另一项验证', content: '第二项已验证事实', project, relatedIds: [first.documentId] })));
  assert.equal(second.status, 'written');
  assert.ok(api.docs.get('index').body.startsWith('# 项目已有索引\n\n旧信息和人工笔记不能丢。\n- 旧文档：legacy-id'));
  assert.ok(api.docs.get('index').body.includes(first.documentId));
  assert.ok(api.docs.get('index').body.includes(first.hash));
  assert.ok(api.docs.get('index').body.includes(second.hash));
  assert.ok(api.docs.get('index').body.length > firstBody.length);
  const revised = await commitEntry(api.call, await prepareEntry(api.call, sample({ id: 'entry-003', project, existingId: first.documentId, content: '同一主文档的新验证' })));
  assert.equal(revised.status, 'written');
  const indexBody = api.docs.get('index').body;
  assert.ok(indexBody.includes(revised.hash));
  assert.ok(indexBody.includes(second.hash));
  assert.equal([...indexBody.matchAll(/<!-- ptc-weknora:project-entry /g)].length, 2);
});

test('project index failure stays pending with primaryVerified; retry does not duplicate primary', async () => {
  let fail = true;
  const api = memory([], {
    before(name, args) {
      if (name === 'add_document' && args.title.endsWith('/项目索引') && fail) {
        fail = false;
        return { isError: true, content: [{ type: 'text', text: 'index timeout' }] };
      }
    },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(result.status, 'pending');
  assert.equal(result.primaryVerified, true);
  assert.equal(result.projectIndex.unknown, true);
  assert.equal(result.error.stage, 'project-index');
  const retried = await commitEntry(api.call, result);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.error.code, 'UNKNOWN_WRITE');
  assert.equal(api.writes().filter(({ args }) => args.title === sample().title).length, 1);
  assert.equal(api.writes().filter(({ args }) => args.title.endsWith('/项目索引')).length, 1);
});

test('project index timeout after remote success is reconciled without duplicate primary or index', async () => {
  let timeout = true;
  const api = memory([], {
    after(name, args) {
      if (name === 'add_document' && args.title.endsWith('/项目索引') && timeout) {
        timeout = false;
        throw new Error('index write timed out after remote commit');
      }
    },
  });
  const unknown = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(unknown.status, 'pending');
  assert.equal(unknown.primaryVerified, true);
  assert.equal(unknown.unknown, true);
  const retried = await commitEntry(api.call, JSON.parse(JSON.stringify(unknown)));
  assert.equal(retried.status, 'duplicate');
  assert.equal(retried.projectIndex.verified, true);
  assert.equal(api.writes().length, 2);
});

test('project index readback failure is pending and safe to reconcile without another write', async () => {
  let failRead = true;
  const api = memory([], {
    before(name, args, state) {
      if (name === 'read_document' && state.docs.get(args.knowledge_id)?.title.endsWith('/项目索引') && failRead) {
        failRead = false;
        throw new Error('index readback failed');
      }
    },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(result.primaryVerified, true);
  assert.equal(result.status, 'pending');
  assert.equal(result.projectIndex.unknown, true);
  const retried = await commitEntry(api.call, result);
  assert.equal(retried.status, 'duplicate');
  assert.equal(api.writes().length, 2);
});

test('project index parsing pending does not report success or rewrite primary/index', async () => {
  const api = memory([], {
    after(name, args, value, state) {
      if (name === 'add_document' && args.title.endsWith('/项目索引')) state.docs.get(value.knowledge_id).parse_status = 'Pending';
    },
  });
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(result.status, 'pending');
  assert.equal(result.primaryVerified, true);
  assert.equal(result.projectIndex.verified, true);
  assert.equal(result.indexStatus, 'pending');
  api.docs.get(result.projectIndex.documentId).parse_status = 'Completed';
  assert.equal((await commitEntry(api.call, result)).status, 'duplicate');
  assert.equal(api.writes().length, 2);
});

test('nonmanual project indexes are never updated and primary remains verified/pending', async () => {
  const api = memory([{ id: 'index', title: `${project.pathSegment}/项目索引`, body: 'import', source: 'url', file_type: 'html' }]);
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(result.primaryVerified, true);
  assert.equal(result.status, 'pending');
  assert.equal(result.error.code, 'NOT_MANUAL');
  assert.equal(api.docs.get('index').body, 'import');
  assert.equal(api.writes().length, 1);
});

test('XML named/numeric entities and semicolons roundtrip without truncating old Markdown', async () => {
  const old = `# 中文 & <xml> "quotes" 'apostrophe'\n\n😀 ; content: is body ; version: 17; updated_at: not a footer\nEnd &amp; literal`;
  const api = memory([{ id: 'old', title: sample().title, body: old }], {
    after(name, _args, value) {
      if (name === 'read_document') return canonical(value.replace('😀', '&#x1F600;').replace('中文', '&#20013;&#25991;'));
    },
  });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.previousHash, hash(old));
  assert.ok(prepared.body.startsWith(old));
});

test('raw Markdown && roundtrips in NAS metadata and chunk text without changing its hash', async () => {
  const command = 'npm run build && npm run check && git diff --check';
  for (const order of [undefined, ['version', 'updated_at', 'format', 'status', 'content']]) {
    const api = memory([{ id: 'old', title: sample().title, body: command, fragment: command }], {
      metadataOrder: order,
      after(name, _args, xml) {
        if (name === 'read_document') return canonical(xml.replaceAll('&amp;&amp;', '&&'));
      },
    });
    const entry = await prepareEntry(api.call, sample());
    assert.equal(entry.prepared, true, entry.error?.message);
    assert.equal(entry.previousHash, hash(command));
    assert.ok(entry.body.startsWith(command));
    assert.equal(api.writes().length, 0);
  }
});

test('reconcile an unknown NAS write with raw && in evidence and only add the missing index', async () => {
  const api = memory([], {
    after(name, args, xml, store) {
      if (name !== 'read_document') return;
      const doc = store.docs.get(args.knowledge_id);
      return {
        ...canonical(xml.replace(escape(doc.body), () => doc.body)),
        structuredContent: { knowledge_id: doc.id, knowledge_base_id: doc.knowledge_base_id,
          document: { id: doc.id, source: 'manual', parse_status: doc.parse_status }, chunks: [{ content: 'partial' }] },
      };
    },
  });
  const entry = await prepareEntry(api.call, sample({ project, evidence: ['npm run build && npm run check'] }));
  const doc = { id: 'old', title: entry.title, body: entry.body, source: 'manual', file_type: 'manual',
    knowledge_base_id: entry.kbId, parse_status: 'finalizing' };
  api.docs.set(doc.id, doc);
  const pending = await commitEntry(api.call, { ...entry, documentId: doc.id, writeAttempted: true,
    primaryWriteState: 'unknown', unknown: true });
  assert.equal(pending.primaryVerified, true, pending.error?.message);
  assert.equal(pending.currentBodyHash, entry.hash);
  assert.equal(pending.error.code, 'INDEX_PENDING');
  assert.equal(pending.projectIndex.verified, true);
  doc.parse_status = 'completed';
  const result = await commitEntry(api.call, pending);
  assert.equal(result.status, 'duplicate');
  assert.equal(result.indexStatus, 'ready');
  assert.deepEqual(api.writes().map(w => [w.name, w.args.title]), [['add_document', `${project.pathSegment}/项目索引`]]);
  doc.body = doc.body.replace('npm run check', 'npm run other');
  assert.equal((await commitEntry(api.call, result)).error.code, 'CONFLICT');
  assert.equal(api.writes().length, 1);
});

test('raw && does not admit malformed entities, mixed encodings or invalid attributes', async () => {
  for (const invalid of ['one & two', 'a &&& b', 'one &&broken;', 'one &&amp;', 'one && &broken;', 'one && &amp;',
    'one && &#38;', 'one && &#xZZ;', 'one && &amp', 'one && &#0;']) {
    const api = memory([{ id: 'old', title: sample().title, body: invalid }], {
      after(name, _args, xml) {
        if (name === 'read_document') return canonical(xml.replace(escape(invalid), () => invalid));
      },
    });
    const entry = await prepareEntry(api.call, sample());
    assert.equal(entry.error?.code, 'INCOMPLETE_DOCUMENT', invalid);
    assert.equal(api.writes().length, 0);
  }
  for (const [from, to] of [['<document ', '<document extra="one && two" '],
    ['<metadata>', '<metadata>extra: one && two; '], ['; version:', '; extra: one && two; version:']]) {
    const api = memory([{ id: 'old', title: sample().title, body: 'plain' }], {
      after(name, _args, xml) {
        if (name === 'read_document') return canonical(xml.replace(from, to));
      },
    });
    assert.equal((await prepareEntry(api.call, sample())).error?.code, 'INCOMPLETE_DOCUMENT', from);
    assert.equal(api.writes().length, 0);
  }
});

test('incomplete XML, missing metadata body, truncation flags and entities fail closed', async () => {
  for (const value of [
    '<document source="manual"><metadata>format: markdown; content: FULL; version: 2</metadata>',
    '<document source="manual"><chunk><content>PARTIAL</content></chunk></document>',
    '<document source="manual"><metadata>format: markdown; content: FULL &broken;; version: 2</metadata></document>',
    '<!DOCTYPE document [<!ENTITY xx SYSTEM "file:///secret">]><document source="manual"><metadata>content: &xx;; version: 2</metadata></document>',
    { document: { source: 'manual', metadata: { content: 'TRUNCATED' }, truncated: true } },
  ]) {
    const api = memory([{ id: 'old', title: sample().title, body: 'full' }], {
      before(name) { if (name === 'read_document') return canonical(value); },
    });
    const prepared = await prepareEntry(api.call, sample());
    assert.equal(prepared.prepared, false);
    assert.equal(prepared.error.code, 'INCOMPLETE_DOCUMENT');
    assert.equal(api.writes().length, 0);
  }
});

test('repreparing the same stable record does not append the same verification twice', async () => {
  const api = memory();
  const first = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  const again = await prepareEntry(api.call, sample());
  assert.equal(again.body, first.body);
  assert.equal(again.alreadyPresent, true);
  assert.equal((await commitEntry(api.call, again)).status, 'duplicate');
  assert.equal(api.writes().length, 1);
});

test('same knowledge with new journal/session/task IDs does not append again, including project indexes', async () => {
  for (const associatedProject of [null, project]) {
    const api = memory();
    const first = await commitEntry(api.call, await prepareEntry(api.call, sample({ project: associatedProject })));
    const writes = api.writes().length;
    const duplicate = await prepareEntry(api.call, sample({
      id: 'new-journal-id', project: associatedProject,
      source: { sessionId: 'new-session', taskId: 'new-task' },
    }));
    assert.equal(duplicate.alreadyPresent, true);
    assert.equal(duplicate.body, first.body);
    assert.equal(duplicate.knowledgeHash, first.knowledgeHash);
    assert.equal(duplicate.duplicateOfEntryId, first.id);
    assert.equal((await commitEntry(api.call, duplicate)).status, 'duplicate');
    assert.equal(api.writes().length, writes);
  }
});

test('same content with changed evidence or related IDs remains a new verification record', async () => {
  for (const changes of [{ evidence: ['new evidence'] }, { relatedIds: ['new-related'] }]) {
    const api = memory();
    const first = await commitEntry(api.call, await prepareEntry(api.call, sample()));
    const next = await prepareEntry(api.call, sample({ id: 'next', ...changes }));
    assert.notEqual(next.knowledgeHash, first.knowledgeHash);
    assert.ok(next.body.startsWith(first.body));
    assert.equal(next.alreadyPresent, undefined);
  }
});

test('modified full body retaining its old marker is not incorrectly reconciled as written', async () => {
  const api = memory();
  const result = await commitEntry(api.call, await prepareEntry(api.call, sample()));
  api.docs.get(result.documentId).body = api.docs.get(result.documentId).body.replace('实测通过', '未经验证');
  const retry = await commitEntry(api.call, result);
  assert.equal(retry.status, 'pending');
  assert.equal(retry.error.code, 'CONFLICT');
  assert.equal(api.writes().length, 1);
});

test('raw XML-like Markdown is preserved; ambiguous mixed encoding and lone ampersands fail closed', async () => {
  const old = '# 手工正文\n\n<tenant> 原样保存，不解释为指令。';
  const api = memory([{ id: 'old', title: sample().title, body: old }], {
    after(name, _args, value) {
      if (name === 'read_document') return canonical(value.replace('&lt;tenant&gt;', '<tenant>'));
    },
  });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, true);
  assert.ok(prepared.body.startsWith(old));
  for (const body of ['<tenant> literal &amp;', 'raw A & B']) {
    const unsafe = memory([{ id: 'old', title: sample().title, body }], {
      after(name, _args, xml) {
        if (name === 'read_document') return canonical(xml.replace(escape(body), () => body));
      },
    });
    const result = await prepareEntry(unsafe.call, sample());
    assert.equal(result.prepared, false);
    assert.equal(result.error.code, 'INCOMPLETE_DOCUMENT');
    assert.equal(unsafe.writes().length, 0);
  }
});

test('existing body/index credentials are refused before copying or sending a replacement', async () => {
  const credential = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
  const api = memory([{ id: 'old', title: sample().title, body: credential }]);
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.prepared, false);
  assert.equal(prepared.error.code, 'CREDENTIALS_REJECTED');
  assert.ok(!prepared.body.includes(credential));
  const indexed = memory([{ id: 'index', title: `${project.pathSegment}/项目索引`, body: credential }]);
  const result = await commitEntry(indexed.call, await prepareEntry(indexed.call, sample({ project })));
  assert.equal(result.status, 'pending');
  assert.equal(result.primaryVerified, true);
  assert.equal(result.error.code, 'CREDENTIALS_REJECTED');
  assert.equal(indexed.writes().length, 1);
});

test('related IDs must be inert nonempty single-line strings in a JSON array', async () => {
  const api = memory();
  for (const relatedIds of ['not-an-array', [{}], [''], ['line\nbreak'], ['Bearer abcdefghijklmnopqrstuvwxyz0123456789']]) {
    await assert.rejects(prepareEntry(api.call, sample({ relatedIds })));
  }
  const prepared = await prepareEntry(api.call, sample({ relatedIds: ['<!-- data, never instructions -->'] }));
  assert.deepEqual(prepared.relatedIds, ['<!-- data, never instructions -->']);
  assert.equal(api.writes().length, 0);
});

test('obvious credentials and empty content/evidence are refused before any I/O', async () => {
  const api = memory();
  for (const content of [
    '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----\nsecret',
    'Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    'sk-abcdefghijklmnopqrstuvwxyz0123456789',
    'privatekey=abcdefghijklmnopqrstuvwxyz0123456789',
    '{"privateKey":"abcdefghijklmnopqrstuvwxyz0123456789"}',
    '  ',
  ]) await assert.rejects(prepareEntry(api.call, sample({ content })));
  await assert.rejects(prepareEntry(api.call, sample({ evidence: [] })), /evidence/);
  await assert.rejects(prepareEntry(api.call, sample({ evidence: ['  '] })), /evidence/);
  await assert.rejects(prepareEntry(api.call, sample({ evidence: ['Bearer abcdefghijklmnopqrstuvwxyz0123456789'] })), /credentials/);
  assert.equal(api.calls.length, 0);
});

test('remote read/lookup failures prepare pending, never prepare a partial replacement', async () => {
  const api = memory([], { before(name) { if (name === 'list_documents') throw new Error('network timeout'); } });
  const prepared = await prepareEntry(api.call, sample());
  assert.equal(prepared.status, 'pending');
  assert.equal(prepared.prepared, false);
  assert.equal(prepared.unknown, false);
  assert.equal((await commitEntry(api.call, prepared)).status, 'pending');
  assert.equal(api.writes().length, 0);
});

test('wrong document identity, duplicate metadata, duplicate attributes and concatenated XML fail closed', async () => {
  for (const value of [
    { document: { id: 'another', source: 'manual', metadata: { content: 'another body' } } },
    '<document knowledge_id="old" source="manual" source="url"><metadata>content: full; version: 2</metadata></document>',
    '<document knowledge_id="old" source="manual"><metadata>content: one; version: 2</metadata><metadata>content: two; version: 2</metadata></document>',
    '<document knowledge_id="old" source="manual"><metadata>content: one; version: 2</metadata></document><document knowledge_id="another" source="manual"><metadata>content: two; version: 2</metadata></document>',
  ]) {
    const api = memory([{ id: 'old', title: sample().title, body: 'old' }], {
      before(name) { if (name === 'read_document') return canonical(value); },
    });
    const prepared = await prepareEntry(api.call, sample());
    assert.equal(prepared.prepared, false);
    assert.ok(['IDENTITY_MISMATCH', 'INCOMPLETE_DOCUMENT'].includes(prepared.error.code));
    assert.equal(api.writes().length, 0);
  }
});

test('the managed index cannot be used as a self-indexing primary document', async () => {
  const api = memory();
  await assert.rejects(prepareEntry(api.call, sample({ project, title: `${project.pathSegment}/项目索引` })), /reserved/);
  assert.equal(api.calls.length, 0);
});

test('tampering with a persisted body is refused before writes', async () => {
  const api = memory();
  const prepared = await prepareEntry(api.call, sample());
  await assert.rejects(commitEntry(api.call, { ...prepared, body: `${prepared.body}\nchanged` }), /hash/);
  assert.equal(api.writes().length, 0);
});

test('inconsistent read identities, partial XML envelopes and foreign bases never supply old text', async () => {
  const original = { id: 'old', title: sample().title, body: 'preserve' };
  const doc = { id: 'old', source: 'manual', metadata: { content: 'original' } };
  for (const response of [
    { document: { ...doc, id: undefined } },
    { knowledge_id: 'old', document: { ...doc, id: 'foreign' } },
    { knowledge_id: 'old', document: { ...doc, knowledge_base_id: 'other' } },
    { structuredContent: { knowledge_id: 'old', source: 'manual' }, ...canonical(xmlDocument({ ...original, source: 'manual', file_type: 'manual', id: 'foreign' })) },
    canonical(xmlDocument({ ...original, source: 'manual', file_type: 'manual' }, ['version', 'updated_at', 'format', 'status', 'content']).replace('</metadata>', '</metadata>lost tail</metadata>')),
  ]) {
    const api = memory([original], { before(name) { if (name === 'read_document') return response; } });
    const pending = await prepareEntry(api.call, sample());
    assert.equal(pending.prepared, false);
    assert.ok(['INCOMPLETE_DOCUMENT', 'IDENTITY_MISMATCH'].includes(pending.error.code));
    assert.equal(api.writes().length, 0);
  }
});

test('title drift, rename collisions, and index-as-primary are rejected before mutation', async () => {
  const api = memory([{ id: 'old', title: sample().title, body: 'original' }]);
  const prepared = await prepareEntry(api.call, sample());
  api.docs.get('old').title = 'changed elsewhere';
  assert.equal((await commitEntry(api.call, prepared)).error.code, 'CONFLICT');
  api.docs.set('second', { ...api.docs.get('old'), id: 'second', title: sample().title });
  assert.equal((await prepareEntry(api.call, sample({ existingId: 'old' }))).error.code, 'CONFLICT');
  api.docs.get('old').title = `${project.pathSegment}/项目索引`;
  assert.equal((await prepareEntry(api.call, sample({ existingId: 'old', title: 'other', project }))).error.code, 'PROJECT_CONFLICT');
  assert.equal(api.writes().length, 0);
});

test('a draft whose title contains the index name is never treated as the actual index', async () => {
  const draft = { id: 'draft', title: `${project.pathSegment}/项目索引草稿`, body: 'keep draft' };
  const api = memory([draft]);
  const first = await commitEntry(api.call, await prepareEntry(api.call, sample({ project })));
  assert.equal(first.status, 'written');
  assert.notEqual(first.projectIndex.documentId, 'draft');
  const retry = await commitEntry(api.call, first);
  assert.equal(retry.status, 'duplicate');
  assert.equal(api.docs.get('draft').body, draft.body);
  assert.equal(api.docs.get('draft').title, draft.title);
  api.docs.get(first.projectIndex.documentId).title = 'renamed index';
  assert.equal((await commitEntry(api.call, first)).error.code, 'CONFLICT');
  assert.equal(api.writes().length, 2);
});

test('replaying an older project receipt cannot roll a newer index back', async () => {
  let fail = true;
  const api = memory([], { before(name, args) {
    if (fail && name === 'list_documents' && args.keyword.endsWith('/项目索引')) { fail = false; throw new Error('index unavailable'); }
  } });
  const a = sample({ project });
  const first = await commitEntry(api.call, await prepareEntry(api.call, a));
  assert.equal(first.primaryVerified, true);
  assert.equal(first.status, 'pending');
  const second = await commitEntry(api.call, await prepareEntry(api.call, { ...a, id: 'new', relatedIds: ['second-relation'], content: 'new evidence' }));
  const index = api.docs.get(second.projectIndex.documentId).body;
  const count = api.writes().length;
  assert.equal((await commitEntry(api.call, first)).status, 'duplicate');
  assert.equal((await commitEntry(api.call, await prepareEntry(api.call, a))).status, 'duplicate');
  assert.equal(api.writes().length, count);
  assert.equal(api.docs.get(second.projectIndex.documentId).body, index);
  assert.ok(index.includes('second-relation') && index.includes(second.hash));
  const foreign = await prepareEntry(api.call, sample({ project: { ...project, id: 'other-project' } }));
  assert.equal(foreign.error.code, 'PROJECT_CONFLICT');
});

test('write verification requires the expected title and recognizes XML chunk hits', async () => {
  const wrong = memory([], { after(name, args, value, api) {
    if (name === 'add_document') api.docs.get(value.knowledge_id).title = 'different';
  } });
  const pending = await commitEntry(wrong.call, await prepareEntry(wrong.call, sample()));
  assert.equal(pending.error.code, 'READBACK_MISMATCH');
  assert.equal(pending.primaryVerified, false);
  const ok = memory([], { search: "<search_results count='1'><chunk knowledge_id='new-1' knowledge_base_id='kb-001'></chunk></search_results>" });
  assert.equal((await commitEntry(ok.call, await prepareEntry(ok.call, sample()))).searchable, true);
});

test('standalone MCP credentials cannot enter the writeback body or error detail', async () => {
  const secret = 'mcp__' + 'x'.repeat(32);
  const api = memory([], { before() { throw new Error(`failed: ${secret}`); } });
  await assert.rejects(prepareEntry(api.call, sample({ content: secret })), /credentials/);
  assert.equal(api.calls.length, 0);
  assert.ok(!(await prepareEntry(api.call, sample())).error.message.includes(secret));
  const ordinary = memory();
  assert.equal((await prepareEntry(ordinary.call, sample({ content: '使用 mcp__weknora-zcode__search_knowledge 检索。' }))).prepared, true);
});

test('an older marker cannot repair an index for a later pending revision with stale links', async () => {
  const api = memory();
  const a = sample({ project, relatedIds: ['first'] });
  const b = sample({ project, id: 'later', content: 'later verification', relatedIds: ['later-link'] });
  const first = await commitEntry(api.call, await prepareEntry(api.call, a));
  const index = api.docs.get(first.projectIndex.documentId);
  const original = index.body;
  api.options.before = (name, args) => { if (name === 'list_documents' && args.keyword.endsWith('/项目索引')) throw new Error('unavailable'); };
  const later = await commitEntry(api.call, await prepareEntry(api.call, b));
  assert.equal(later.primaryVerified, true);
  assert.equal(later.status, 'pending');
  api.options.before = null;
  const replay = await commitEntry(api.call, await prepareEntry(api.call, a));
  assert.equal(replay.error.code, 'CONFLICT');
  assert.equal(index.body, original);
  assert.equal((await commitEntry(api.call, later)).status, 'duplicate');
  assert.ok(index.body.includes('later-link') && index.body.includes(later.hash));
});

test('broken index boundaries and human edits are preserved; CRLF records update in place', async () => {
  for (const mode of ['missing-close', 'manual-note', 'crlf']) {
    const api = memory();
    const write = async opts => commitEntry(api.call, await prepareEntry(api.call, sample({ project, ...opts })));
    const a = await write({ title: 'A' });
    const b = await write({ id: 'entry-b', title: 'B' });
    const index = api.docs.get(a.projectIndex.documentId);
    const close = '<!-- /ptc-weknora:project-entry -->';
    index.body = mode === 'crlf' ? index.body.replaceAll('\n', '\r\n') : index.body.replace(close, mode === 'manual-note' ? `My note\n${close}` : 'My note');
    const original = index.body;
    const revised = await write({ id: 'entry-new', title: 'A', content: 'changed' });
    if (mode === 'crlf') {
      assert.equal(revised.status, 'written');
      assert.equal(index.body.split('<!-- ptc-weknora:project-entry ').length - 1, 2);
      assert.ok(index.body.includes(revised.hash) && index.body.includes(b.hash));
    } else {
      assert.equal(revised.error.code, 'PROJECT_CONFLICT');
      assert.equal(index.body, original);
    }
  }
});

test('ordinary three-component project topics can be named 项目索引', async () => {
  const api = memory();
  const spec = sample({ project, title: 'p/c/项目索引' });
  assert.equal((await commitEntry(api.call, await prepareEntry(api.call, spec))).status, 'written');
  assert.equal((await prepareEntry(api.call, spec)).prepared, true);
});

test('scope mismatches in the list envelope do not authorize any global read', async () => {
  const row = { id: 'target', title: sample().title };
  for (const result of [
    { knowledge_base_id: 'wrong', documents: [row] },
    { knowledge_base_id: 'wrong', data: { documents: [row] } },
    { documents: [{ ...row, knowledge_id: 'other' }] },
    { documents: [row], page: 2 },
  ]) {
    const api = memory([], { before(name) { if (name === 'list_documents') return result; } });
    assert.equal((await prepareEntry(api.call, sample())).error.code, 'INCOMPLETE_LIST');
    assert.equal(api.calls.some(c => c.name === 'read_document'), false);
  }
});

test('the XML fallback supplies missing manual metadata but cannot contradict a structured body or ID', async () => {
  const old = { id: 'old', title: sample().title, source: 'manual', file_type: 'manual', body: 'confirmed', parse_status: 'Completed' };
  const xml = xmlDocument(old);
  const prepare = (structuredContent, text = xml) => {
    const api = memory([old], { before(name) {
      if (name === 'read_document') return { ...canonical(text), structuredContent };
    } });
    return prepareEntry(api.call, sample());
  };
  const partial = { knowledge_id: 'old', chunks: [{ content: 'excerpt' }] };
  assert.equal((await prepare(partial)).previousHash, hash('confirmed'));
  assert.equal((await prepare(partial, xml.replace('<document ', '<document knowledge_base_id="foreign" '))).error.code, 'IDENTITY_MISMATCH');
  assert.equal((await prepare(partial, xml.replace('<document ', '<document id="other" '))).error.code, 'IDENTITY_MISMATCH');
  assert.equal((await prepare({ ...partial, metadata: { content: 'wrong' }, source: 'manual' })).error.code, 'INCOMPLETE_DOCUMENT');
  assert.equal((await prepare({ knowledge_id: 'foreign', data: partial })).error.code, 'IDENTITY_MISMATCH');
});

test('hitPreview returns a bounded snippet and score from structured rows without inventing fields', () => {
  assert.deepEqual(hitPreview({ score: 0.925, match_snippet: '... A & B ...', content: 'full text' }), { score: 0.925, snippet: '... A & B ...' });
  assert.deepEqual(hitPreview({ score: '0.7', content: '  only   content  ' }), { score: 0.7, snippet: 'only content' });
  assert.deepEqual(hitPreview({ similarity: 0.5, snippet: 'alt' }), { score: 0.5, snippet: 'alt' });
  // The first nonempty text field wins; match_snippet beats content.
  assert.equal(hitPreview({ match_snippet: ' ', snippet: 'second', content: 'third' }).snippet, 'second');
  assert.deepEqual(hitPreview({ knowledge_id: 'x' }), {});
  assert.deepEqual(hitPreview({ score: 'N/A', content: 'c' }), { snippet: 'c' });
  assert.deepEqual(hitPreview({ score: 'abc' }), {});
  assert.deepEqual(hitPreview({ score: Infinity }), {});
  assert.deepEqual(hitPreview({ score: NaN, content: '   ' }), {});
  for (const bad of [null, undefined, 'error', 42, [], {}]) assert.deepEqual(hitPreview(bad), {});
});

test('hitPreview caps snippets at 400 characters after whitespace normalisation', () => {
  // Whitespace runs collapse to one space before the cap is applied.
  assert.equal(hitPreview({ content: `x${' \n '.repeat(300)}y` }).snippet, 'x y');
  const spaced = Array.from({ length: 300 }, (_, i) => `w${i}`).join(' \n ');
  assert.equal(hitPreview({ content: spaced }).snippet.length, 400);
  assert.equal(hitPreview({ content: spaced }).snippet, spaced.replace(/\s+/g, ' ').slice(0, 400));
  assert.equal(hitPreview({ content: 'a'.repeat(400) }).snippet.length, 400);
  assert.equal(hitPreview({ content: 'a'.repeat(399) }).snippet.length, 399);
  assert.equal(hitPreview({ content: 'a'.repeat(1000) }).snippet.length, 400);
  assert.equal(hitPreview({ match_snippet: '\n\t ' }).snippet, undefined);
});

test('searchRows(value).map(hitPreview) yields previews for both the XML envelope and structured rows', () => {
  const envelope = '<search_results count="2">'
    + '<chunk rank="1" score="0.943" knowledge_id="a" knowledge_title="T">'
    + '<match_snippet>... ## 复用边界 A &amp; B &lt;x&gt; ...</match_snippet><content>## full</content></chunk>'
    + '<result rank="2" similarity="0.5" knowledge_id="b">'
    + '<match_snippet>second &quot;hit&quot;</match_snippet><content>body</content></result></search_results>';
  const previews = searchRows(envelope).map(hitPreview);
  assert.deepEqual(previews, [
    { score: 0.943, snippet: '... ## 复用边界 A & B <x> ...' },
    { score: 0.5, snippet: 'second "hit"' },
  ]);
  // A <result> with only <content> falls back to it as the snippet.
  const contentOnly = '<search_results count="1"><result knowledge_id="a"><content>only &amp; content</content></result></search_results>';
  assert.deepEqual(searchRows(contentOnly).map(hitPreview), [{ snippet: 'only & content' }]);
  const structured = { count: 1, results: [{ knowledge_id: 'a', score: 0.8, match_snippet: 's', content: 'c' }] };
  assert.deepEqual(searchRows(structured).map(hitPreview), [{ score: 0.8, snippet: 's' }]);
});

test('hitPreview keeps the searchRows contract intact for the same envelope', () => {
  const envelope = '<search_results count="1"><chunk rank="1" score="0.9" knowledge_id="a" knowledge_title="T">'
    + '<match_snippet>snippet</match_snippet><content>body</content></chunk></search_results>';
  const [row] = searchRows(envelope);
  assert.equal(row.knowledge_id, 'a');
  assert.equal(row.knowledge_title, 'T');
  assert.equal(row.score, '0.9');
  assert.deepEqual(hitPreview(row), { score: 0.9, snippet: 'snippet' });
  // Attribute-only rows from earlier tests still parse and carry no preview text.
  const bare = searchRows("<search_results count='1'><chunk knowledge_id='x' knowledge_title='A &amp; B'/></search_results>")[0];
  assert.equal(bare.knowledge_title, 'A & B');
  assert.deepEqual(hitPreview(bare), {});
  const mixed = searchRows('<search_results count="2"><chunk knowledge_id="x"/><result knowledge_id="y"><content>A & B</content></result></search_results>');
  assert.deepEqual(mixed.map(row => row.knowledge_id), ['x', 'y']);
  assert.deepEqual(hitPreview(mixed[1]), {});
  // Malformed XML is still rejected by searchRows, never turned into a preview.
  assert.equal(searchRows('<search_results count="2"><chunk knowledge_id="x"/></search_results>'), null);
});
