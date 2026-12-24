import test from 'node:test';
import assert from 'node:assert/strict';
import { pageProgress, requestedScope, resolveBase, validCatalog } from '../evidence.js';
import { searchRows } from '../repository.js';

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
