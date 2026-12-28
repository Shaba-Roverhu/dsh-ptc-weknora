import test from 'node:test';
import assert from 'node:assert/strict';
import { excerptProgress, pageProgress, requestedScope, resolveBase, validCatalog } from '../evidence.js';
import { decodeMcp, searchRows } from '../repository.js';

const base = { id: 'c', name: '代码' };
const page = { knowledge_id: 'x', knowledge_base_id: 'c', chunks: [{ content: 'one' }], total_chunks: 2, next_offset: 1 };

test('only an omitted scope can trigger discovery; ambiguous names never authorize multiple bases', () => {
  assert.equal(requestedScope({}), undefined);
  assert.deepEqual(requestedScope({ selectedBaseIds: ['c', 'c'], knowledgeBaseIds: ['c'] }), ['c']);
  assert.throws(() => requestedScope({ selectedBaseIds: [] }));
  assert.throws(() => requestedScope({ selectedBaseIds: ['c'], knowledgeBaseIds: ['d'] }));
  assert.throws(() => validCatalog({ knowledge_bases: [base, base] }));
  assert.equal(resolveBase([base, { id: 'd', name: '代码' }], '代码'), null);
});

test('truncated pages, missing text, invalid counters and inconsistent identities never count as evidence', () => {
  const verify = fields => pageProgress({ ...page, ...fields }, 'x', base, 0);
  for (const bad of [
    { chunks: [] }, { chunks: [{ content: ' ' }] }, { fetched_chunks: 2 }, { next_offset: 0 }, { next_offset: 2 },
    { next_offset: null }, { next_offset: undefined }, { offset: 1 }, { total_chunks: 0 },
    { document: { id: 'other' } }, { knowledge_base: { id: 'd' } }, { knowledge_base: { name: '代码', is_private: true } },
    { chunks: [{ content: 'x', knowledge_id: 'y' }] }, { chunks: [{ content: 'x', knowledge_base_id: 'd' }] },
    { chunks: [{ content: 'x', chunk_index: -1 }] },
    { total_chunks: undefined, next_offset: undefined }, { total_chunks: 1, next_offset: null, partial: true },
  ]) assert.throws(() => verify(bad), undefined, JSON.stringify(bad));
  assert.equal(verify({}).nextOffset, 1);
  assert.equal(pageProgress({ ...page, next_offset: undefined }, 'x', base, 1).nextOffset, null);
});

test('reading offsets count visible chunks, not the sparse chunk_index sequence', () => {
  const chunks = Array.from({ length: 17 }, (_, i) => ({ content: 'x', chunk_index: i < 8 ? i : i + 1 }));
  const doc = { knowledge_id: 'x', total_chunks: 17, chunks };
  assert.equal(pageProgress(doc, 'x', base, 0).nextOffset, null);
  const first = pageProgress({ ...doc, chunks: chunks.slice(0, 9), next_offset: 9 }, 'x', base, 0);
  assert.equal(first.nextOffset, 9);
  assert.equal(pageProgress({ ...doc, chunks: chunks.slice(9) }, 'x', base, 9, first.boundary).nextOffset, null);
  // Old session checkpoints have only the reading offset, without a block boundary.
  assert.equal(pageProgress({ ...doc, offset: 8, chunks: chunks.slice(8) }, 'x', base, 8).nextOffset, null);
  assert.throws(() => pageProgress({ ...doc, chunks: chunks.slice(0, 9), next_offset: 10 }, 'x', base, 0), /分页/);
});

test('sparse indices must still be valid and advance without repeating a chunk', () => {
  const chunk = (chunk_index, chunk_id) => ({ content: 'x', chunk_index, chunk_id });
  const verify = chunks => pageProgress({ ...page, chunks, next_offset: null }, 'x', base, 0);
  assert.equal(verify([chunk(7), chunk(13)]).nextOffset, null);
  for (const index of [7, 6, 8.5, '9', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => verify([chunk(7), chunk(index)]));
  }
  assert.throws(() => verify([chunk(7, 'same'), chunk(9, 'same')]));
  const first = pageProgress({ ...page, chunks: [chunk(7, 'a')] }, 'x', base, 0);
  const resume = c => pageProgress({ ...page, chunks: [c], next_offset: null }, 'x', base, 1, first.boundary);
  assert.throws(() => resume(chunk(7, 'b')));
  assert.throws(() => resume(chunk(8, 'a')));
  assert.equal(resume(chunk(10, 'b')).nextOffset, null);
  const unindexed = pageProgress({ ...page, total_chunks: 3, next_offset: 2 }, 'x', base, 1, first.boundary);
  assert.throws(() => pageProgress({ ...page, chunks: [chunk(6)], total_chunks: 3, next_offset: null },
    'x', base, 2, unindexed.boundary), /倒序/);
});

test('search decodes real XML, no-match text and structured envelopes without treating errors as empty', () => {
  assert.equal(searchRows('error'), null);
  assert.equal(searchRows({ count: 1, results: [] }), null);
  assert.equal(searchRows('<search_results count="2"><chunk knowledge_id="x"/></search_results>'), null);
  assert.deepEqual(searchRows('No matching chunks for sample'), []);
  assert.deepEqual(searchRows({ data: { results: [page] } }), [page]);
  assert.equal(searchRows("<search_results count='1'><chunk knowledge_id='x' knowledge_title='A &amp; B'/></search_results>")[0].knowledge_title, 'A & B');
});

// Mirrors the real read_document({knowledge_id, query}) page: match blocks plus
// context_before/context_after, with match_count/query/fetched_chunks/truncated.
const kb = { id: 'c', name: '代码' };
const block = (role, content, index) => ({ chunk_index: index, role, content, knowledge_id: 'x', knowledge_base: { id: 'c', name: '代码' } });
const excerpt = { knowledge_id: 'x', knowledge_base_id: 'c', knowledge_base: { id: 'c', name: '代码' }, document: { id: 'x', title: 't' },
  query: 'foo bar', match_count: 2, fetched_chunks: 4, truncated: false, chunks: [
    block('context_before', 'some context', 3), block('match', 'FOO and bar here', 4), block('match', 'a Bar, a foo', 5), block('context_after', 'tail', 6)] };

test('excerptProgress accepts a real query-mode page by base object and counts only match blocks', () => {
  assert.deepEqual(excerptProgress(excerpt, 'x', kb, 'foo bar'), { count: 2 });
  // Case and surrounding whitespace of the query are irrelevant to relevance.
  assert.deepEqual(excerptProgress(excerpt, 'x', kb, '  FOO   bar  '), { count: 2 });
  // Only one real match is still a positive count.
  const single = { ...excerpt, match_count: 1, fetched_chunks: 3, chunks: [block('context_before', 'ctx', 3), block('match', 'foo and bar', 4), block('context_after', 'tail', 5)] };
  assert.deepEqual(excerptProgress(single, 'x', kb, 'foo bar'), { count: 1 });
  // Older servers omit role; every block then counts and must contain the terms.
  assert.deepEqual(excerptProgress({ knowledge_id: 'x', knowledge_base_id: 'c', chunks: [{ content: 'foo bar' }, { content: 'bar, foo' }] }, 'x', kb, 'foo bar'), { count: 2 });
  // Context blocks are optional entirely.
  assert.deepEqual(excerptProgress({ ...excerpt, match_count: 1, fetched_chunks: 1, chunks: [block('match', 'foo bar', 4)] }, 'x', kb, 'foo bar'), { count: 1 });
});

test('excerptProgress works on a decodeMcp result so the caller may decode first', () => {
  const envelope = { content: [{ type: 'text', text: '<document knowledge_id="x"/>' }], structuredContent: excerpt };
  assert.deepEqual(excerptProgress(decodeMcp(envelope), 'x', kb, 'foo bar'), { count: 2 });
  assert.deepEqual(excerptProgress(decodeMcp(JSON.stringify(excerpt)), 'x', kb, 'foo bar'), { count: 2 });
});

test('excerptProgress rejects context-only, partial-term and unrelated matches', () => {
  const verify = (doc, query = 'foo bar') => excerptProgress(doc, 'x', kb, query);
  for (const [label, doc] of [
    ['context only', { ...excerpt, chunks: [block('context_before', 'foo bar', 3)], match_count: 0 }],
    ['no match role', { ...excerpt, chunks: [block('context_after', 'foo bar', 5)], match_count: 1 }],
    ['missing one term', { ...excerpt, chunks: [block('match', 'foo only', 4)], match_count: 1 }],
    ['other term missing', { ...excerpt, chunks: [block('match', 'bar only', 4)], match_count: 1 }],
    ['terms split across matches', { ...excerpt, match_count: 2, chunks: [block('match', 'foo', 4), block('match', 'bar', 5)] }],
    ['hollow match', { ...excerpt, chunks: [block('match', ' ', 4)], match_count: 1 }],
    ['non-text match', { ...excerpt, chunks: [{ role: 'match', chunk_index: 4 }], match_count: 1 }],
    ['hollow context', { ...excerpt, chunks: [block('match', 'foo bar', 4), block('context_after', '', 5)], match_count: 1 }],
    ['legacy row lacks term', { knowledge_id: 'x', knowledge_base_id: 'c', chunks: [{ content: 'foo' }] }],
  ]) assert.throws(() => verify(doc), /命中块|空块/, label);
});

test('excerptProgress rejects empty results, wrong identities, wrong bases and unrelated or truncated queries', () => {
  const verify = (doc, id = 'x', base = kb, query = 'foo bar') => excerptProgress(doc, id, base, query);
  for (const [label, doc] of [
    ['empty', { ...excerpt, chunks: [], match_count: 0, fetched_chunks: 0 }],
    ['no chunks key', { ...excerpt, chunks: undefined }],
    ['query echo', { ...excerpt, query: 'other words' }],
    ['truncated', { ...excerpt, truncated: true }],
    ['partial', { ...excerpt, partial: true }],
    ['fetched mismatch', { ...excerpt, fetched_chunks: 3 }],
    ['match_count below matches', { ...excerpt, match_count: 1, fetched_chunks: 3, chunks: [block('match', 'foo bar', 4), block('match', 'foo bar', 5), block('context_after', 'tail', 6)] }],
    ['match_count invalid', { ...excerpt, match_count: 'many' }],
    ['wrong doc id', { ...excerpt, knowledge_id: 'y' }],
    ['conflicting embedded id', { ...excerpt, document: { id: 'y' } }],
    ['wrong base id', { ...excerpt, knowledge_base_id: 'd' }],
    ['wrong chunk base', { ...excerpt, chunks: excerpt.chunks.map((c, i) => i === 1 ? { ...c, knowledge_base: { id: 'd', name: '别的' } } : c) }],
    ['base object mismatch', { ...excerpt, knowledge_base: { id: 'd', name: '代码' } }],
    ['null', null], ['string', 'no matching chunks'],
  ]) assert.throws(() => verify(doc), undefined, label);
  assert.throws(() => verify(excerpt, 'y'), /身份/);
  assert.throws(() => verify(excerpt, 'x', { id: 'd', name: '代码' }), /授权范围/);
  assert.throws(() => verify(excerpt, 'x', { id: 'c', name: '别的库' }), /授权范围/);
  assert.throws(() => verify(excerpt, 'x', null), /身份|授权/);
  assert.throws(() => verify(excerpt, 'x', kb, ''), /查询词/);
  assert.throws(() => verify(excerpt, 'x', kb, '   '), /查询词/);
  assert.throws(() => excerptProgress(excerpt, 'x', kb, undefined), /查询词/);
});

test('query excerpts never count as a full page, even with an apparent end cursor', () => {
  const frozen = structuredClone(excerpt);
  excerptProgress(excerpt, 'x', kb, 'foo bar');
  assert.deepEqual(excerpt, frozen);
  assert.throws(() => pageProgress({ ...excerpt, next_offset: null, total_chunks: 4 }, 'x', kb, 0), /查询片段/);
});
