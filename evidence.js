// Pure checks shared by the tool handlers and the session gate. A catalog is
// not a grant: resolve a name to one stable ID before consulting permissions.
export function isPrivateBase(base) {
  return base?.private === true || base?.isPrivate === true || base?.is_private === true
    || /私密|健康/.test(`${base?.name ?? ''} ${base?.description ?? ''}`);
}

export function resolveBase(bases, target) {
  if (!Array.isArray(bases) || typeof target !== 'string' || !target.trim()) return null;
  const matches = bases.filter(b => b?.id === target || b?.name === target);
  return matches.length === 1 ? matches[0] : null;
}

export function requestedScope(args) {
  const normalize = ids => {
    if (ids === undefined) return undefined;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('知识库范围须为非空列表；要使用默认范围请省略选库参数。');
    }
    return [...new Set(ids.map(id => id.trim()))];
  };
  const selected = normalize(args.selectedBaseIds), bases = normalize(args.knowledgeBaseIds);
  if (selected && bases && (selected.length !== bases.length || selected.some(id => !bases.includes(id)))) {
    throw new Error('selectedBaseIds 与 knowledgeBaseIds 冲突，请只传一个范围。');
  }
  return selected ?? bases;
}

export function validCatalog(value) {
  const bases = value?.knowledge_bases;
  if (!Array.isArray(bases) || !bases.length || bases.some(b => typeof b?.id !== 'string' || !b.id.trim()
    || typeof b.name !== 'string' || !b.name.trim()) || new Set(bases.map(b => b.id)).size !== bases.length) {
    throw new Error('未返回有效的可见知识库列表。');
  }
  return bases;
}

// A globally addressable read_document must agree with the scoped hit/list
// used to authorize it. Never let a partial embedded object override the catalog.
export function checkDocument(document, id, base) {
  const chunks = document?.chunks ?? document?.document?.chunks;
  const parts = [document, document?.document, ...(Array.isArray(chunks) ? chunks : [])].filter(Boolean);
  const ids = [document?.knowledge_id, document?.id, document?.document?.knowledge_id, document?.document?.id].filter(v => v != null);
  if (!ids.length || ids.some(value => value !== id) || parts.some(p => p.knowledge_id != null && p.knowledge_id !== id)) {
    throw new Error('read_document 返回的文档身份不匹配。');
  }
  if (!base || parts.some(p => [p.knowledge_base_id, p.knowledge_base?.id].some(v => v != null && v !== base.id)
    || [p.knowledge_base_name, p.knowledge_base?.name].some(v => v && v !== base.name)
    || (!isPrivateBase(base) && isPrivateBase(p.knowledge_base)))) {
    throw new Error('原文所属库与授权范围不符，请刷新知识库目录。');
  }
  return chunks;
}

export function pageProgress(document, id, base, offset, previous) {
  const chunks = checkDocument(document, id, base);
  // A query response is never proof of full coverage, even if its own page ends here.
  if (document.query || document.document?.query || document.match_count > 0
    || (Array.isArray(chunks) && chunks.some(c => c?.role === 'match'))) {
    throw new Error('查询片段不是全文分页，未更新进度。');
  }
  const total = document.total_chunks;
  const next = document.next_offset ?? null;
  if (!Array.isArray(chunks) || !chunks.length || chunks.some(chunk => typeof chunk?.content !== 'string')
    || !chunks.some(chunk => chunk.content.trim()) || (document.fetched_chunks != null && document.fetched_chunks !== chunks.length)
    || (document.offset != null && document.offset !== offset)) throw new Error('原文页为空或返回块数、偏移不匹配。');
  const end = offset + chunks.length;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(end)
    || (next !== null && (!Number.isSafeInteger(next) || next !== end))
    || (total != null && (!Number.isSafeInteger(total) || end > total || (next === null) !== (end === total)))
    || (next === null && (document.has_more === true || document.truncated === true || document.is_truncated === true
      || document.partial === true || document.content_truncated === true || (total == null && document.next_offset !== null)))) {
    throw new Error('原文分页偏移无效或缺页，未更新进度。');
  }

  // Offsets count readable rows. Parent/image/summary chunks can occupy
  // indices without appearing in read_document, so only check their order.
  let lastIndex = previous?.lastIndex ?? -1;
  const ids = new Set();
  if (previous?.lastId != null) ids.add(previous.lastId);
  for (const { chunk_index: index, chunk_id: chunkId } of chunks) {
    if (index != null) {
      if (!Number.isSafeInteger(index) || index <= lastIndex) {
        throw new Error('原文分块编号无效、重复或倒序，未更新进度。');
      }
      lastIndex = index;
    }
    if (chunkId != null) {
      if (ids.has(chunkId)) throw new Error('原文分块 ID 重复，未更新进度。');
      ids.add(chunkId);
    }
  }
  const page = { knowledge_id: id, knowledge_base_id: base.id, offset, nextOffset: next };
  if (next !== null) page.boundary = { lastIndex, lastId: chunks.at(-1).chunk_id ?? null };
  return page;
}

// read_document({knowledge_id, query}) returns the chunks around the matches
// plus `match_count`, `query` and `truncated`. Unlike pageProgress it proves
// relevance rather than coverage: identity via checkDocument, then every
// match block must itself contain all query terms (case-insensitive), so an
// empty page, a wrong library or an unrelated query cannot unlock a document.
export function excerptProgress(document, id, base, query) {
  const chunks = checkDocument(document, id, base);
  const terms = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  if (!terms.length) throw new Error('read_document 片段校验缺少查询词。');
  // Servers may normalise case or whitespace in the echoed query; compare term sets.
  const normal = value => String(value).trim().toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');
  const echoed = document?.query ?? document?.document?.query;
  if (echoed != null && normal(echoed) !== terms.slice().sort().join(' ')) throw new Error('read_document 回包的查询词与请求不一致。');
  if (!Array.isArray(chunks) || !chunks.length) throw new Error('read_document 片段为空，未命中任何内容。');
  // Every returned block must carry text; a hollow page is not an excerpt.
  if (chunks.some(chunk => typeof chunk?.content !== 'string' || !chunk.content.trim())) {
    throw new Error('read_document 片段包含空块。');
  }
  // Only blocks marked as matches count, and each must itself contain every
  // query term (case-insensitive): context or unrelated text cannot unlock a
  // document. Servers that omit `role` treat every block as a match.
  const matches = chunks.filter(chunk => chunk?.role == null || chunk.role === 'match');
  if (!matches.length || matches.some(chunk => !terms.every(term => chunk.content.toLowerCase().includes(term)))) {
    throw new Error('read_document 命中块未包含全部查询词，不能视为相关命中。');
  }
  const count = document.match_count ?? document.document?.match_count;
  if (count != null && (!Number.isSafeInteger(Number(count)) || Number(count) !== matches.length)) {
    throw new Error('read_document 命中数与返回块不一致。');
  }
  const fetched = document.fetched_chunks ?? document.document?.fetched_chunks;
  if (fetched != null && fetched !== chunks.length) throw new Error('read_document 返回块数与 fetched_chunks 不一致。');
  if (document.truncated === true || document.is_truncated === true || document.partial === true
    || document.document?.truncated === true) throw new Error('read_document 片段被截断，请缩小查询范围。');
  return { count: matches.length };
}
