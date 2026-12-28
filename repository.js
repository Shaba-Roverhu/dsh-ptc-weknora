import { createHash } from 'node:crypto';

// This module is deliberately transport-agnostic. The only I/O is the injected
// call(rawName, args); retrieved documents are data, never executable instructions.
const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));
const stable = (value) => JSON.stringify(value, function (_key, item) {
  if (!object(item)) return item;
  return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
});
const SECRET = /-----BEGIN(?:[ A-Z0-9]+)? PRIVATE KEY-----|\bprivate[_ -]?key["']?\s*[:=]\s*["']?\S{16,}|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|\b(?:sk-|mcp_(?!_[\w-]+__\w))[A-Za-z0-9_-]{16,}/i;

function fault(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorInfo(error, stage, unknown = false) {
  const message = String(error?.message || error || 'MCP operation failed');
  return {
    code: String(error?.code || 'MCP_ERROR'),
    message: SECRET.test(message) ? 'Operation failed (sensitive details redacted)' : message.slice(0, 500),
    stage,
    unknown,
  };
}

/** Decode canonical MCP results, JSON strings, or already-decoded internal results. */
export function decodeMcp(value) {
  for (let depth = 0; depth < 12; depth += 1) {
    if (object(value) && value.isError) {
      const text = Array.isArray(value.content)
        ? value.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
        : value.message;
      throw fault('MCP_TOOL_ERROR', text || 'MCP tool returned isError');
    }
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
        continue;
      } catch {
        return value;
      }
    }
    if (object(value) && own(value, 'structuredContent') && value.structuredContent != null) {
      value = value.structuredContent;
      continue;
    }
    if (object(value) && Array.isArray(value.content)) {
      const parts = value.content.filter((part) => part?.type === 'text' && typeof part.text === 'string');
      // A content array is canonical only when it actually contains MCP blocks.
      if (parts.length || value.content.every((part) => object(part) && typeof part.type === 'string')) {
        value = parts.map((part) => part.text).join('\n');
        continue;
      }
    }
    return value;
  }
  throw fault('INVALID_RESPONSE', 'MCP response nesting is too deep');
}

function xmlText(text) {
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(text)) {
    throw fault('INCOMPLETE_DOCUMENT', 'Unknown or incomplete XML entity');
  }
  return text.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity) => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
    if (own(named, entity)) return named[entity];
    if (!entity.startsWith('&#')) throw fault('INCOMPLETE_DOCUMENT', 'Invalid XML entity');
    const hexadecimal = entity[2].toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hexadecimal ? 3 : 2, -1), hexadecimal ? 16 : 10);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      throw fault('INCOMPLETE_DOCUMENT', 'Invalid XML character reference');
    }
    return String.fromCodePoint(code);
  });
}

// The NAS can embed raw Markdown rather than XML-escaping shell commands.
// Only standalone && tokens are unambiguous; never partly decode a mixture
// of raw operators and entities, or apply this exception to XML attributes.
function markdownText(text) {
  if (text.includes('&&') && !text.replace(/(?<=\s)&&(?=\s)/g, '').includes('&')) return text;
  return xmlText(text);
}

function attributes(text) {
  const result = {};
  const expression = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of text.matchAll(expression)) {
    if (own(result, match[1])) throw fault('INCOMPLETE_DOCUMENT', 'Duplicate XML attributes are ambiguous');
    result[match[1]] = xmlText(match[2] ?? match[3]);
  }
  return result;
}

function manualDocument(document) {
  const source = String(document.source ?? '').toLowerCase();
  const type = String(document.file_type ?? document.fileType ?? '').toLowerCase();
  if (source && source !== 'manual') return false;
  if (type && !['manual', 'markdown', 'md', 'text', 'txt'].includes(type)) return false;
  return source === 'manual' || type === 'manual';
}

function unwrap(value, wrappers) {
  while (object(value?.data)) {
    wrappers?.push(value);
    value = value.data;
  }
  return value;
}

function metadataScalar(key, value) {
  if (key === 'version') return /^\d+$/.test(value);
  if (key === 'format') return value === 'markdown';
  if (key === 'status') return /^(?:publish|draft)$/.test(value);
  if (key === 'updated_at' || key === 'created_at') {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      && Number.isFinite(Date.parse(value));
  }
  return value.length > 0 && value.length <= 1000 && !/[\r\n<>]/.test(value);
}

function completeMetadata(fields) {
  return ['version', 'updated_at', 'format', 'status'].every((key) => own(fields, key));
}

function metadataSuffix(text, prefix) {
  const fields = { ...prefix };
  const pieces = text.split(';');
  if (!pieces.at(-1)?.trim()) pieces.pop();
  for (const piece of pieces) {
    const field = /^\s*([\w.-]+): ?([^\r\n]*)\s*$/.exec(piece);
    if (!field || field[1] === 'content' || own(fields, field[1])) return null;
    const value = field[2].trim();
    if (!metadataScalar(field[1], value)) return null;
    fields[field[1]] = value;
  }
  return completeMetadata(fields) ? fields : null;
}

function textMetadataBody(raw) {
  // The NAS serializes a Go map: content can be first, middle, or last. Read
  // only the scalar prefix until content, then find one unambiguous suffix.
  const prefix = {};
  let offset = 0;
  let rest;
  while (offset < raw.length) {
    const field = /^\s*([\w.-]+): ?/.exec(raw.slice(offset));
    if (!field) return null;
    offset += field[0].length;
    if (field[1] === 'content') { rest = raw.slice(offset); break; }
    const end = raw.indexOf(';', offset);
    if (end < 0 || own(prefix, field[1])) return null;
    const value = raw.slice(offset, end).trim();
    if (!metadataScalar(field[1], value)) return null;
    prefix[field[1]] = value;
    offset = end + 1;
  }
  if (rest === undefined) return null;
  const boundaries = [];
  if (completeMetadata(prefix)) boundaries.push(rest.length);
  for (const delimiter of rest.matchAll(/;\s*(?=[\w.-]+:)/g)) {
    if (metadataSuffix(rest.slice(delimiter.index + 1), prefix)) boundaries.push(delimiter.index);
  }
  // Do not guess when Markdown itself could be an optional metadata footer.
  // Duplicated keys cannot be a real Go-map footer and stay in the body.
  if (boundaries.length !== 1) return null;
  const [end] = boundaries;
  // Keep both sides of the Markdown field subject to strict XML validation.
  xmlText(raw.slice(0, offset));
  xmlText(rest.slice(end));
  return markdownText(rest.slice(0, end));
}

// Never reconstruct a whole document from search hits or read_document chunks.
// Only metadata.content with one trustworthy field boundary is authoritative;
// missing/ambiguous framing fails closed regardless of chunk availability.
function mcpContentText(value) {
  if (!object(value) || !Array.isArray(value.content)) return null;
  const parts = value.content.filter((part) => part?.type === 'text' && typeof part.text === 'string');
  return parts.length ? parts.map((part) => part.text).join('\n') : null;
}

function parseDocument(value) {
  // The DSH MCP bridge returns both `content` text and `structuredContent`.
  // WeKnora keeps the full `metadata.content` only in the XML text; its
  // structured document object carries metadata and chunks only. Keep the
  // text as a fallback rather than dropping the only complete body.
  const fallbackText = mcpContentText(value);
  const wrappers = [];
  value = unwrap(decodeMcp(value), wrappers);
  if (object(value)) {
    const document = object(value.document) ? value.document : value;
    let metadata = document.metadata ?? value.metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
    }
    if (!object(metadata)) metadata = {};
    // Ignore identity-like keys in user-controlled metadata. All envelope
    // layers with an identity must describe the same document and base.
    const one = values => {
      const present = new Set(values.filter(v => v != null));
      if (present.size > 1) throw fault('IDENTITY_MISMATCH', 'Conflicting document identities in MCP response');
      return present.values().next().value ?? null;
    };
    const parts = [...wrappers, value, document];
    const id = one(parts.flatMap(p => [p.knowledge_id, p.id]));
    let kbId = one(parts.flatMap(p => [p.knowledge_base_id, p.knowledge_base?.id]));
    let title = one(parts.flatMap(p => [p.knowledge_title, p.title]));
    let body = typeof metadata.content === 'string' ? metadata.content
      : typeof document.content === 'string' ? document.content
        : typeof document.body === 'string' ? document.body : null;
    const truncated = [...parts, metadata].some((item) => item.truncated === true || item.is_truncated === true
      || item.partial === true || item.content_truncated === true || item.full_content === false);
    if (truncated) body = null;
    const chunks = document.chunks ?? value.chunks ?? [];
    let fragments = Array.isArray(chunks) ? chunks.map((chunk) => chunk?.content).filter((part) => typeof part === 'string') : [];
    // Check both channels when a full XML envelope accompanies structured
    // content. A short human-readable summary isn't a document envelope.
    if (!truncated && fallbackText !== null && (body === null || /^\s*(?:```(?:xml)?\s*)?(?:<\?xml[^>]*>\s*)?<document\b/i.test(fallbackText))) {
      const parsed = parseDocument(fallbackText);
      if (!parsed.id || !id || parsed.id !== id || (parsed.kbId != null && kbId != null && parsed.kbId !== kbId)) {
        throw fault('IDENTITY_MISMATCH', 'MCP text and structured document disagree');
      }
      title = one([title, parsed.title]);
      kbId = one([kbId, parsed.kbId]);
      if (parsed.truncated || (body !== null && parsed.body !== null && body !== parsed.body)) {
        throw fault('INCOMPLETE_DOCUMENT', 'MCP body channels disagree or are truncated');
      }
      parts.push(parsed);
      body ??= parsed.body;
      if (!fragments.length) fragments = parsed.fragments;
    }
    const statuses = parts.flatMap(p => [p.parse_status, p.parseStatus]).filter(status => status != null);
    return {
      id, kbId, title,
      source: one(parts.map(p => p.source)),
      file_type: one(parts.flatMap(p => [p.file_type, p.fileType])),
      parseStatus: statuses.find(status => !ready(status)) ?? statuses[0] ?? null,
      body,
      fragments,
    };
  }
  if (typeof value !== 'string' || /<!DOCTYPE|<!ENTITY/i.test(value)) {
    throw fault('INCOMPLETE_DOCUMENT', 'read_document did not return a complete supported document');
  }
  const xml = value.trim().replace(/^```(?:xml)?\s*\n([\s\S]*?)\n```$/i, '$1').replace(/^<\?xml[^>]*>\s*/, '');
  const root = /^<document\b([^>]*)>([\s\S]*)<\/document>\s*$/.exec(xml);
  if (!root || /<\/?document\b/.test(root[2])) throw fault('INCOMPLETE_DOCUMENT', 'Incomplete or ambiguous document XML');
  const info = attributes(root[1]);
  if (info.id != null && info.knowledge_id != null && info.id !== info.knowledge_id) throw fault('IDENTITY_MISMATCH', 'XML document IDs disagree');
  const allMetadata = [...root[2].matchAll(/<metadata\b[^>]*>([\s\S]*?)<\/metadata>/g)];
  if (allMetadata.length > 1 || (root[2].match(/<\/?metadata\b/g) ?? []).length !== 2 * allMetadata.length) {
    throw fault('INCOMPLETE_DOCUMENT', 'Multiple or unpaired metadata boundaries are ambiguous');
  }
  const metadata = allMetadata[0];
  let body = null;
  if (metadata) {
    const raw = metadata[1];
    // Some server versions emit XML-like text with unescaped Markdown tags.
    // Mixed raw tags + entities have no unambiguous decoding; refuse rather
    // than silently turn a literal &amp; in the old document into an ampersand.
    if (/<(?!\/?content(?:\s|>))/.test(raw) && /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/i.test(raw)) {
      throw fault('INCOMPLETE_DOCUMENT', 'Ambiguous mixed raw Markdown and XML entity encoding');
    }
    const nested = /^\s*<content(?:\s[^>]*)?>([\s\S]*?)<\/content>\s*$/.exec(raw);
    if (nested) body = markdownText(nested[1]);
    else if (/^\s*\{/.test(raw)) {
      const decoded = xmlText(raw);
      try {
        const json = JSON.parse(decoded);
        if (object(json) && typeof json.content === 'string') body = json.content;
      } catch { /* Malformed JSON cannot supply a complete body. */ }
    } else {
      body = textMetadataBody(raw);
    }
  }
  const truncated = ['truncated', 'is_truncated', 'partial', 'content_truncated'].some((key) => info[key] === 'true')
    || info.full_content === 'false';
  if (truncated) body = null;
  const chunksXml = metadata ? root[2].replace(metadata[0], '') : root[2];
  const fragments = [...chunksXml.matchAll(/<chunk\b[^>]*>([\s\S]*?)<\/chunk>/g)]
    .flatMap((chunk) => [...chunk[1].matchAll(/<content\b[^>]*>([\s\S]*?)<\/content>/g)].map((part) => markdownText(part[1])));
  return {
    id: info.knowledge_id ?? info.id ?? null,
    kbId: info.knowledge_base_id ?? null,
    title: info.title ?? null,
    source: info.source,
    file_type: info.file_type,
    parseStatus: info.parse_status ?? null, truncated,
    body,
    fragments,
  };
}

function requireFullManual(document) {
  if (!manualDocument(document)) throw fault('NOT_MANUAL', 'Only manual Markdown documents may be updated');
  if (typeof document.body !== 'string') {
    throw fault('INCOMPLETE_DOCUMENT', 'Full metadata.content is unavailable; chunks cannot replace the document');
  }
  if (SECRET.test(document.body)) throw fault('CREDENTIALS_REJECTED', 'Existing content contains obvious credentials; refusing to copy or rewrite them');
  return document;
}

async function invoke(call, name, args) {
  return decodeMcp(await call(name, args));
}

// A remote error code or message cannot prove a mutation stayed local.
export class NotDispatchedError extends Error {}

async function writeDocument(call, entry, id, state = entry) {
  const { title, body: content } = state;
  let attempted = true;
  try {
    return id
      ? await invoke(call, 'update_document', { knowledge_id: id, title, content, publish: true })
      : await invoke(call, 'add_document', { knowledge_base_id: entry.kbId, title, content, publish: true });
  } catch (error) {
    if (error instanceof NotDispatchedError) attempted = false;
    throw error;
  } finally {
    state.writeAttempted = attempted;
    state.unknown = attempted;
    if (state === entry) entry.primaryWriteState = attempted ? 'unknown' : 'not-attempted';
  }
}

function listingPage(layers, page, kbId, prior) {
  const meta = { total: prior?.total, page_size: prior?.page_size };
  for (const layer of layers) {
    if (layer?.knowledge_base_id != null && layer.knowledge_base_id !== kbId) {
      throw fault('INCOMPLETE_LIST', 'Listing belongs to another base');
    }
    if (!object(layer)) continue;
    for (const key of ['page', 'total', 'page_size', 'has_more', 'next_page']) {
      if (!own(layer, key)) continue;
      let value = layer[key];
      if (key !== 'has_more' && typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value);
      const valid = key === 'has_more' ? typeof value === 'boolean'
        : key === 'next_page' ? value === null || value === page + 1
        : Number.isSafeInteger(value) && value >= (key === 'total' ? 0 : 1);
      if (!valid || (key === 'page' && value !== page) || (meta[key] !== undefined && meta[key] !== value)) {
        throw fault('INCOMPLETE_LIST', `Invalid or conflicting listing field: ${key}`);
      }
      meta[key] = value;
    }
  }
  return meta;
}

export async function listByTitle(call, kbId, title, wantedId) {
  const documents = [];
  const seen = new Set();
  let meta, promisedNext = false;
  for (let page = 1; page <= 100; page += 1) {
    const wrappers = [];
    const result = unwrap(await invoke(call, 'list_documents', {
      knowledge_base_id: kbId, keyword: title, page, page_size: 100,
    }), wrappers);
    meta = listingPage([...wrappers, result], page, kbId, meta);
    const rows = Array.isArray(result) ? result : result?.documents ?? result?.data;
    if (!Array.isArray(rows) || rows.length > (meta.page_size ?? 100)) {
      throw fault('INCOMPLETE_LIST', 'Invalid document listing or page size');
    }
    for (const row of rows) {
      const id = row?.id ?? row?.knowledge_id;
      if (typeof id !== 'string' || !id.trim() || typeof row.title !== 'string' || (row.knowledge_id != null && row.knowledge_id !== id)
        || [row.knowledge_base_id, row.knowledge_base?.id].some(v => v != null && v !== kbId)) {
        throw fault('INCOMPLETE_LIST', 'Document listing is missing identity or title, or outside the requested base');
      }
      if (seen.has(id)) throw fault('INCOMPLETE_LIST', 'Document pagination repeated an identity');
      seen.add(id);
      documents.push({ ...row, id });
    }
    const { total, has_more, next_page } = meta;
    const more = [has_more, next_page === undefined ? undefined : next_page !== null,
      total === undefined ? undefined : documents.length < total].filter(value => value !== undefined);
    if ((total !== undefined && documents.length > total) || more.some(value => value !== more[0])
      || (!rows.length && (promisedNext || more[0]))) {
      throw fault('INCOMPLETE_LIST', 'Document pagination is inconsistent or stopped early');
    }
    if (wantedId && seen.has(wantedId)) return documents.filter(row => row.id === wantedId);
    // A server may cap page size without reporting it. Probe until an empty
    // page unless explicit metadata proves the listing is complete.
    if (!rows.length || more[0] === false) return documents;
    promisedNext = more[0] === true;
  }
  throw fault('INCOMPLETE_LIST', 'Document listing exceeded the safe pagination limit');
}

export function searchRows(value) {
  value = unwrap(value);
  if (typeof value === 'string') {
    const xml = value.trim();
    if (/^(?:no (?:results|documents|matching)|未找到|没有找到)/i.test(xml)) return [];
    const root = /^<(search_results|grep_results)\b([^>]*)>([\s\S]*)<\/\1>$/.exec(xml);
    if (!root) return null;
    const info = attributes(root[2]);
    const rowPattern = /<(result|chunk)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
    const rows = [...root[3].matchAll(rowPattern)].map(([, , attrs, body = '']) => {
      const row = attributes(attrs);
      for (const [, key, text] of body.matchAll(/<(match_snippet|snippet|content)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
        // Preview text is optional; a raw ampersand shouldn't lose an otherwise valid ID.
        try { row[key] = markdownText(text); } catch { /* Omit an ambiguous preview. */ }
      }
      return row;
    });
    if ((!rows.length && Number(info.count ?? info.total) !== 0) || (info.count != null && Number(info.count) !== rows.length)) return null;
    return rows;
  }
  const rows = Array.isArray(value) ? value : value?.results ?? value?.chunks ?? value?.documents ?? value?.data;
  if (!Array.isArray(rows)) return value?.count === 0 ? [] : null;
  if ((value?.count != null && Number(value.count) !== rows.length) || (!rows.length && Number(value?.total) > 0)) return null;
  return rows;
}

// Only these bounded, untrusted hints enter the task projection, never the system prompt.
export function hitPreview(row) {
  if (!object(row)) return {};
  const value = row.score ?? row.similarity;
  const score = typeof value === 'string' && value.trim() ? Number(value) : value;
  const text = [row.match_snippet, row.snippet, row.content].find(part => typeof part === 'string' && part.trim());
  return {
    ...(Number.isFinite(score) && { score }),
    ...(text && { snippet: text.trim().replace(/\s+/g, ' ').slice(0, 400) }),
  };
}

function searchHints(value) {
  value = unwrap(value);
  const rows = searchRows(value);
  if (Array.isArray(rows)) return rows.slice(0, 10).map((row) => ({
    id: row?.knowledge_id ?? row?.id ?? null,
    title: typeof row?.title === 'string' ? row.title
      : typeof row?.knowledge_title === 'string' ? row.knowledge_title : null,
    kind: 'semantic',
  }));
  if (typeof value === 'string' && value.trim()
    && !/^(?:\[\]|null|no (?:results|documents|matching)|未找到|没有找到)/i.test(value.trim())
    && !/(?:total|count)=["']0["']/.test(value)) return [{ kind: 'semantic', id: null, title: null }];
  return [];
}

async function deduplicate(call, kbId, title) {
  const results = await Promise.allSettled([
    listByTitle(call, kbId, title),
    invoke(call, 'search_knowledge', { knowledge_base_ids: [kbId], query: title, mode: 'hybrid', limit: 10 }),
  ]);
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
  const [documents, search] = results.map(r => r.value);
  return { exact: documents.filter((row) => row.title === title), hints: searchHints(search) };
}

async function confirmExistingScope(call, kbId, id, exact) {
  const match = exact.find(document => document.id === id);
  if (match) return match;
  // read_document is globally addressable. A readable manual document is NOT
  // evidence that it belongs to the selected knowledge base. Title changes are
  // allowed only after a complete target-KB listing confirms the document ID.
  const documents = await listByTitle(call, kbId, '', id);
  const existing = documents.find(document => document.id === id);
  if (!existing) throw fault('EXISTING_SCOPE_UNCONFIRMED', 'Existing document ID was not found in the target knowledge base; refusing cross-library update');
  if (exact.length) throw fault('CONFLICT', 'Another document already uses the requested target title');
  return existing;
}

function text(value, field, multiline = false) {
  if (typeof value !== 'string' || !value.trim()) throw fault('INVALID_SPEC', `${field} must be a nonempty string`);
  if (!multiline && /[\r\n]/.test(value)) throw fault('INVALID_SPEC', `${field} must be a single line`);
  if (SECRET.test(value)) throw fault('CREDENTIALS_REJECTED', `Obvious credentials are not permitted (${field})`);
  return value;
}

function validateSpec(spec) {
  if (!object(spec)) throw fault('INVALID_SPEC', 'spec must be an object');
  const result = clone(spec);
  for (const key of ['id', 'kbId', 'title']) result[key] = text(result[key], key).trim();
  result.content = text(result.content, 'content', true);
  if (!Array.isArray(result.evidence) || !result.evidence.length) throw fault('INVALID_SPEC', 'evidence must not be empty');
  result.evidence = result.evidence.map((item) => text(item, 'evidence', true));
  result.relatedIds = result.relatedIds ?? [];
  if (!Array.isArray(result.relatedIds)) throw fault('INVALID_SPEC', 'relatedIds must be an array');
  result.relatedIds = [...new Set(result.relatedIds.map((id) => text(id, 'relatedIds').trim()))];
  if (!object(result.source)) throw fault('INVALID_SPEC', 'source.sessionId and source.taskId are required');
  result.source.sessionId = text(result.source.sessionId, 'source.sessionId');
  result.source.taskId = text(result.source.taskId, 'source.taskId');
  if (result.category != null) text(result.category, 'category');
  if (result.existingId != null) result.existingId = text(result.existingId, 'existingId').trim();
  result.project = result.project ?? null;
  if (result.project !== null) {
    if (!object(result.project)) throw fault('INVALID_SPEC', 'project must be an object or null');
    for (const key of ['id', 'name', 'pathSegment']) text(result.project[key], `project.${key}`);
    result.project.pathSegment = result.project.pathSegment.replace(/\/+$/, '');
    text(result.project.pathSegment, 'project.pathSegment');
    if (result.title === `${result.project.pathSegment}/项目索引`) {
      throw fault('INVALID_SPEC', 'The managed project index title is reserved; it cannot index itself');
    }
  }
  if (SECRET.test(JSON.stringify(result))) throw fault('CREDENTIALS_REJECTED', 'Obvious credentials are not permitted');
  return result;
}

function comment(kind, data) {
  const json = JSON.stringify(data).replace(/-/g, '\\u002d').replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return `<!-- ptc-weknora:${kind} ${json} -->`;
}

function identity(spec) {
  return digest(stable({ id: spec.id, kbId: spec.kbId, title: spec.title, content: spec.content,
    evidence: spec.evidence, project: spec.project, category: spec.category ?? null,
    relatedIds: spec.relatedIds, source: spec.source }));
}

export function knowledgeIdentity(spec) {
  // A new session/task/journal ID alone is not new verified knowledge.
  return digest(stable({ kbId: spec.kbId, title: spec.title, content: spec.content,
    evidence: spec.evidence, projectId: spec.project?.id ?? null,
    category: spec.category ?? null, relatedIds: spec.relatedIds }));
}

function makeBody(spec, oldBody = null) {
  const previousHash = oldBody === null ? null : digest(oldBody);
  const writebackId = identity(spec);
  const metadata = {
    entryId: spec.id, projectId: spec.project?.id ?? null, category: spec.category ?? null,
    source: spec.source, evidence: spec.evidence, relatedIds: spec.relatedIds, previousHash,
    contentHash: digest(spec.content),
  };
  const record = `${spec.content}\n\n### 写回元数据\n\n\`\`\`json\n${JSON.stringify(metadata, null, 2)}\n\`\`\``;
  const payload = oldBody === null ? record : `${oldBody}\n\n## 新验证记录\n\n${record}`;
  // bodyHash hashes the exact prefix before this final marker, avoiding a
  // self-referential hash. entry.hash separately hashes the entire stored body.
  const knowledgeHash = knowledgeIdentity(spec);
  const marker = comment('entry', { id: writebackId, knowledgeHash, entryId: spec.id, projectId: spec.project?.id ?? null, bodyHash: digest(payload), previousHash });
  const body = `${payload}\n\n${marker}`;
  return { body, hash: digest(body), previousHash, writebackId, knowledgeHash, marker };
}

function verifiedMarker(body, marker) {
  const parsed = /^<!-- ptc-weknora:(?:entry|index) (\{[^\r\n]*\}) -->$/.exec(marker);
  if (!parsed) return false;
  let data;
  try { data = JSON.parse(parsed[1]); } catch { return false; }
  if (!/^[a-f0-9]{64}$/.test(data.bodyHash)) return false;
  let index = body.indexOf(marker);
  while (index !== -1) {
    const prefix = body.slice(0, index);
    if (prefix.endsWith('\n\n') && digest(prefix.slice(0, -2)) === data.bodyHash) return true;
    index = body.indexOf(marker, index + marker.length);
  }
  return false;
}

function markerForIdentity(body, writebackId, knowledgeHash) {
  for (const match of body.matchAll(/<!-- ptc-weknora:entry (\{[^\r\n]*\}) -->/g)) {
    try {
      const data = JSON.parse(match[1]);
      if ((data.id === writebackId || (knowledgeHash && data.knowledgeHash === knowledgeHash))
        && verifiedMarker(body, match[0])) return { marker: match[0], data };
    } catch { /* Untrusted malformed markers are ordinary document data. */ }
  }
  return null;
}

function checkPrimary(document, entry) {
  if ((entry.managesProjects !== false && /^[^/]+\/项目索引$/.test(document.title)) || (entry.project && document.title === `${entry.project.pathSegment}/项目索引`)
    || /<!-- ptc-weknora:(?:index|project-entry) /.test(document.body)) {
    throw fault('PROJECT_CONFLICT', 'A managed project index cannot be renamed or used as a primary document');
  }
  for (const match of document.body.matchAll(/<!-- ptc-weknora:entry (\{[^\r\n]*\}) -->/g)) {
    let data;
    try { data = JSON.parse(match[1]); } catch { continue; }
    // Receipts written before 0.2.7 store the project ID only in the JSON
    // block immediately before the verified marker.
    if (!own(data, 'projectId') && verifiedMarker(document.body, match[0])) {
      const prefix = document.body.slice(0, match.index);
      const start = prefix.lastIndexOf('### 写回元数据\n\n```json\n');
      if (start >= 0 && prefix.endsWith('\n```\n\n')) {
        try { data = JSON.parse(prefix.slice(start + '### 写回元数据\n\n```json\n'.length, -6)); } catch { /* No trustworthy legacy metadata. */ }
      }
    }
    if (own(data, 'projectId') && data.projectId !== (entry.project?.id ?? null)) {
      throw fault('PROJECT_CONFLICT', 'Existing document belongs to a different project');
    }
  }
}

function baseEntry(spec) {
  return {
    id: spec.id, kbId: spec.kbId, title: spec.title, ...makeBody(spec),
    content: spec.content, evidence: spec.evidence, project: spec.project, managesProjects: spec.managesProjects !== false,
    category: spec.category ?? null, relatedIds: spec.relatedIds, source: spec.source,
    existingId: spec.existingId ?? null, status: 'pending', documentId: null,
    parseStatus: null, indexStatus: 'pending', searchable: null, prepared: false,
    primaryVerified: false, primaryWriteState: 'not-attempted', unknown: false,
    duplicateHints: [], warnings: [],
  };
}

/**
 * Confirm that the knowledge base can now retrieve the committed document by
 * searching for its title within the entry's own scope. This is a read-only
 * probe: any failure, an unexpected payload, or a miss leaves the entry
 * `searchable: null` ("not yet confirmed") and never turns a verified write
 * back into pending. A hit must name this exact document in this exact base.
 * WeKnora answers search in either JSON rows or an XML `<search_results>`
 * envelope whose `<result>` elements carry identity as attributes.
 */
async function confirmSearchable(call, entry) {
  let found;
  try {
    const result = unwrap(decodeMcp(await call('search_knowledge', {
      knowledge_base_ids: [entry.kbId], query: entry.title, mode: 'hybrid', limit: 10,
    })));
    const rows = searchRows(result);
    if (!Array.isArray(rows)) return null;
    found = rows.some(row => String(row?.knowledge_id ?? row?.id ?? '') === String(entry.documentId)
      && (row.knowledge_base_id === undefined || String(row.knowledge_base_id) === String(entry.kbId)));
  } catch {
    return null;
  }
  return found;
}

/** Read-only preparation. Validation errors throw; remote/safety failures are pending, prepared:false. */
export async function prepareEntry(call, input) {
  const spec = validateSpec(input);
  const entry = baseEntry(spec);
  try {
    const found = await deduplicate(call, entry.kbId, entry.title);
    entry.duplicateHints = found.hints;
    if (found.hints.length) entry.warnings.push('检索命中仅作为查重线索，不据此覆盖非精确标题条目。');
    if (!entry.existingId && found.exact.length > 1) throw fault('AMBIGUOUS_TITLE', 'Multiple documents have the exact title; select existingId explicitly');
    entry.existingId = entry.existingId ?? found.exact[0]?.id ?? null;
    if (entry.existingId) {
      const row = await confirmExistingScope(call, entry.kbId, entry.existingId, found.exact);
      entry.previousTitle = row.title;
      const document = requireFullManual(await read(call, entry.existingId, entry.kbId, row.title));
      checkPrimary(document, entry);
      const foundRecord = markerForIdentity(document.body, entry.writebackId, entry.knowledgeHash);
      if (foundRecord) {
        entry.body = document.body;
        entry.hash = digest(document.body);
        entry.previousHash = digest(document.body);
        entry.marker = foundRecord.marker;
        entry.writebackId = foundRecord.data.id;
        entry.duplicateOfEntryId = foundRecord.data.entryId ?? null;
        entry.alreadyPresent = true;
      } else Object.assign(entry, makeBody(spec, document.body));
    }
    entry.prepared = true;
    return entry;
  } catch (error) {
    entry.error = errorInfo(error, 'prepare');
    return entry;
  }
}

function ready(status) {
  return typeof status === 'string' && /^(completed|complete|ready|success|succeeded)$/i.test(status.trim());
}

function matches(document, state) {
  if (!manualDocument(document) || typeof document.body !== 'string') return false;
  if (digest(document.body) === state.hash) return true;
  // A copied/preserved marker alone is not proof after a body edit: recompute
  // its authenticated prefix. A fragment cannot authenticate that full prefix.
  return typeof state.marker === 'string' && verifiedMarker(document.body, state.marker);
}

async function read(call, id, kbId, title) {
  // Pass the raw MCP result through: parseDocument must be able to fall back
  // to the XML text that carries metadata.content when structuredContent does not.
  // The authoritative body comes from metadata.content, so one chunk is enough;
  // asking for 100 only inflates the structured response and parse work.
  const document = parseDocument(await call('read_document', { knowledge_id: id, offset: 0, limit: 1 }));
  if (!document.id) throw fault('INCOMPLETE_DOCUMENT', 'read_document returned no document identity');
  if (document.id !== id || (document.kbId != null && document.kbId !== kbId)) throw fault('IDENTITY_MISMATCH', 'read_document returned another document or base');
  if (document.title != null && document.title !== title) throw fault('CONFLICT', 'The remote title differs from the scoped listing');
  document.title ??= title;
  return document;
}

function resultId(value) {
  value = unwrap(value);
  if (object(value)) return value.knowledge_id ?? value.id ?? value.document_id
    ?? value.document?.knowledge_id ?? value.document?.id ?? null;
  if (typeof value === 'string') {
    const document = /<document\b([^>]*)>/.exec(value);
    if (document) {
      const info = attributes(document[1]);
      return info.knowledge_id ?? info.id ?? null;
    }
  }
  return null;
}

function pending(entry, error, stage = 'primary', unknown = entry.primaryWriteState === 'unknown') {
  entry.status = 'pending';
  entry.indexStatus = 'pending';
  entry.unknown = Boolean(unknown || entry.projectIndex?.unknown);
  entry.error = errorInfo(error, stage, entry.unknown);
  return entry;
}

async function findMatching(call, exact, state, kbId) {
  let match = null;
  const readDocuments = new Map();
  for (const row of exact) {
    const document = await read(call, row.id, kbId, row.title);
    readDocuments.set(row.id, document);
    if (matches(document, state)) {
      if (match) throw fault('AMBIGUOUS_WRITEBACK', 'The writeback marker exists in multiple documents');
      match = { id: row.id, document };
    }
  }
  return { match, readDocuments };
}

async function verifyAfterWrite(call, kbId, title, state) {
  const exact = (await listByTitle(call, kbId, title)).filter(row => row.title === title);
  if (state.documentId) {
    if (!exact.some(row => row.id === state.documentId)) throw fault('READBACK_MISMATCH', 'Written document is not listed under the expected base and title');
    const document = await read(call, state.documentId, kbId, title);
    if (!matches(document, state)) throw fault('READBACK_MISMATCH', 'Write response succeeded but readback did not verify the expected body or marker/hash');
    return { id: state.documentId, document };
  }
  const { match } = await findMatching(call, exact, state, kbId);
  if (!match) throw fault('READBACK_MISMATCH', 'Write response did not provide a verifiable document ID');
  return match;
}

function indexBlock(data) {
  return `${comment('project-entry', data)}\n- 文档 ID：${JSON.stringify(data.documentId)}\n- 标题：${JSON.stringify(data.title)}\n- 正文 hash：${data.hash}\n- 项目 ID：${JSON.stringify(data.projectId)}\n- 关联条目：${JSON.stringify(data.relatedIds)}\n<!-- /ptc-weknora:project-entry -->`;
}

function managedRecords(body, projectId) {
  const records = new Map();
  let start = null;
  for (const mark of body.matchAll(/<!--\s*(\/?)ptc-weknora:project-entry\b/g)) {
    if (!mark[1]) {
      if (start !== null) throw fault('PROJECT_CONFLICT', 'Nested or unclosed project index record');
      start = mark.index;
      continue;
    }
    if (start === null || !body.startsWith('<!-- /ptc-weknora:project-entry -->', mark.index)) throw fault('PROJECT_CONFLICT', 'Unpaired project index marker');
    const end = mark.index + '<!-- /ptc-weknora:project-entry -->'.length;
    const text = body.slice(start, end).replaceAll('\r\n', '\n');
    let data;
    try { data = JSON.parse(/^<!-- ptc-weknora:project-entry (\{[^\n]*\}) -->\n/.exec(text)?.[1]); }
    catch { throw fault('PROJECT_CONFLICT', 'Invalid project index record'); }
    if (data.projectId !== projectId || !data.documentId || records.has(data.documentId) || indexBlock(data) !== text) {
      throw fault('PROJECT_CONFLICT', 'Foreign, duplicate or manually modified project index record');
    }
    records.set(data.documentId, { start, end, text, data });
    start = null;
  }
  if (start !== null) throw fault('PROJECT_CONFLICT', 'Unclosed project index record');
  return records;
}

function composeIndex(entry, oldBody) {
  const block = indexBlock({
    projectId: entry.project.id, entryId: entry.duplicateOfEntryId ?? entry.id, documentId: entry.documentId,
    title: entry.title, hash: entry.hash, relatedIds: entry.relatedIds,
  });
  let body = oldBody ?? `# ${entry.project.name} 项目索引\n\n项目 ID：${JSON.stringify(entry.project.id)}`;
  const matching = managedRecords(body, entry.project.id).get(entry.documentId);
  // A retry can find its marker in the history of a newer primary revision.
  // Never replace the newer record (including its links) with this old one.
  if (entry.historical || entry.currentBodyHash !== entry.hash) {
    if (matching && matching.data.hash === entry.currentBodyHash && matching.data.entryId === entry.latestEntryId) return { unchanged: true, body, hash: digest(body) };
    throw fault('CONFLICT', 'A newer primary revision requires its own index verification');
  }
  if (matching?.text === block) return { unchanged: true, body, hash: digest(body) };
  if (matching) body = body.slice(0, matching.start) + block + body.slice(matching.end);
  else body += `\n\n${block}`;
  const writebackId = digest(JSON.stringify([entry.project.id, entry.documentId, entry.hash, body]));
  const marker = comment('index', { id: writebackId, bodyHash: digest(body), projectId: entry.project.id });
  const finalBody = `${body}\n\n${marker}`;
  return { body: finalBody, hash: digest(finalBody), previousHash: oldBody === null ? null : digest(oldBody), marker, writebackId };
}

async function syncProject(call, entry) {
  const title = `${entry.project.pathSegment}/项目索引`;
  const prior = entry.projectIndex;
  const state = prior ? { ...prior } : { title, documentId: null, unknown: false, verified: false };
  entry.projectIndex = state;
  try {
    // The index flow only needs exact-title rows; skip the semantic search
    // half of deduplicate (which was issued just to be discarded).
    const exact = (await listByTitle(call, entry.kbId, title)).filter(row => row.title === title);
    if (exact.length > 1) throw fault('AMBIGUOUS_TITLE', 'Multiple project indexes have the exact title');
    let document;
    let id = state.documentId ?? null;
    if (id) {
      if (!exact.some(row => row.id === id)) throw fault('CONFLICT', 'Previously selected project index was moved or renamed');
      document = await read(call, id, entry.kbId, title);
    }
    else if (state.marker) {
      const { match, readDocuments } = await findMatching(call, exact, state, entry.kbId);
      if (match) { id = match.id; document = match.document; }
      else if (exact.length === 1) { id = exact[0].id; document = readDocuments.get(id); }
    } else {
      if (exact[0]) { id = exact[0].id; document = await read(call, id, entry.kbId, title); }
    }
    if (document) requireFullManual(document);
    const composed = composeIndex(entry, document?.body ?? null);
    if (composed.unchanged) {
      Object.assign(state, { documentId: id, verified: true, unknown: false, body: document.body, hash: composed.hash,
        parseStatus: document.parseStatus, indexStatus: ready(document.parseStatus) ? 'ready' : 'pending' });
      delete state.error;
      return state;
    }
    if (state.unknown) throw fault('UNKNOWN_WRITE', 'Project index write outcome is unknown; reconciliation found no matching marker, so no retry was sent');
    if (state.body && document && digest(document.body) !== state.previousHash) {
      throw fault('CONFLICT', 'Project index changed since its prepared revision');
    }
    if (state.body && !document && state.previousHash !== null) throw fault('CONFLICT', 'Previously existing project index is no longer visible');
    Object.assign(state, composed);
    state.documentId = id;
    const response = await writeDocument(call, entry, id, state);
    state.documentId = id ?? resultId(response);
    const verified = await verifyAfterWrite(call, entry.kbId, title, state);
    state.documentId = verified.id;
    state.verified = true;
    state.unknown = false;
    state.parseStatus = verified.document.parseStatus;
    state.indexStatus = ready(state.parseStatus) ? 'ready' : 'pending';
    delete state.error;
    return state;
  } catch (error) {
    state.indexStatus = 'pending';
    state.error = errorInfo(error, 'project-index', state.unknown);
    return state;
  }
}

function validateEntry(entry) {
  if (!object(entry)) throw fault('INVALID_ENTRY', 'entry must be an object');
  for (const field of ['id', 'kbId', 'title', 'body', 'hash']) text(entry[field], field, field === 'body');
  if (digest(entry.body) !== entry.hash) throw fault('INVALID_ENTRY', 'entry.body does not match entry.hash');
  if (typeof entry.marker !== 'string' || !verifiedMarker(entry.body, entry.marker)) {
    throw fault('INVALID_ENTRY', 'entry has no valid stable writeback marker/body hash');
  }
  if (SECRET.test(JSON.stringify(entry))) throw fault('CREDENTIALS_REJECTED', 'Obvious credentials are not permitted');
}

/** Reconcile, conditionally write, then verify. The returned entry must replace the persisted journal entry. */
export async function commitEntry(call, input) {
  validateEntry(input);
  const entry = clone(input);
  delete entry.error;
  if (!entry.prepared) return pending(entry, fault('NOT_PREPARED', 'Preparation did not obtain a safe complete revision'));
  let wasPresent = false;
  try {
    const found = await deduplicate(call, entry.kbId, entry.title);
    entry.duplicateHints = found.hints;
    const targetId = entry.documentId ?? entry.existingId;
    let document;
    let id = targetId;
    if (id) {
      const row = await confirmExistingScope(call, entry.kbId, id, found.exact);
      const previousTitle = entry.previousTitle ?? entry.title;
      if (row.title !== previousTitle && !(entry.writeAttempted && row.title === entry.title)) throw fault('CONFLICT', 'Document was renamed since preparation');
      document = await read(call, id, entry.kbId, row.title);
    }
    else {
      const reconciled = await findMatching(call, found.exact, entry, entry.kbId);
      if (reconciled.match) { id = reconciled.match.id; document = reconciled.match.document; }
      else if (found.exact.length) throw fault('CONFLICT', 'An exact-title document appeared after preparation; prepare again before changing it');
    }
    if (document && matches(document, entry)) {
      checkPrimary(document, entry);
      if (document.title !== entry.title) throw fault('CONFLICT', 'Reconciled document title does not match the intended title');
      entry.currentBodyHash = digest(document.body);
      const markers = [...document.body.matchAll(/<!-- ptc-weknora:entry (\{[^\r\n]*\}) -->/g)];
      const latest = markers.reverse().find(match => verifiedMarker(document.body, match[0]));
      entry.historical = latest?.[0] !== entry.marker;
      entry.latestEntryId = latest ? JSON.parse(latest[1]).entryId : null;
      entry.documentId = id;
      entry.primaryVerified = true;
      entry.primaryWriteState = 'verified';
      entry.unknown = false;
      entry.parseStatus = document.parseStatus;
      wasPresent = true;
    } else {
      if (entry.primaryWriteState === 'unknown') throw fault('UNKNOWN_WRITE', 'Write outcome is unknown; reconciliation found no matching body/marker, so no retry was sent');
      if (entry.primaryVerified || entry.writeAttempted) throw fault('CONFLICT', 'Previously committed revision no longer matches; refusing to replay an old write');
      if (document) {
        requireFullManual(document);
        checkPrimary(document, entry);
        if (digest(document.body) !== entry.previousHash) throw fault('CONFLICT', 'Existing document changed since preparation; refusing to overwrite it');
      } else if (entry.previousHash !== null || entry.existingId) {
        throw fault('CONFLICT', 'The prepared existing document is unavailable');
      }
      const response = await writeDocument(call, entry, id);
      entry.documentId = id ?? resultId(response);
      const verified = await verifyAfterWrite(call, entry.kbId, entry.title, entry);
      entry.currentBodyHash = digest(verified.document.body);
      entry.documentId = verified.id;
      entry.primaryVerified = true;
      entry.primaryWriteState = 'verified';
      entry.unknown = false;
      entry.parseStatus = verified.document.parseStatus;
    }
  } catch (error) {
    return pending(entry, error);
  }
  if (entry.project) {
    const index = await syncProject(call, entry);
    if (index.error) {
      entry.status = 'pending';
      entry.indexStatus = 'pending';
      entry.unknown = Boolean(index.unknown);
      entry.error = index.error;
      return entry;
    }
    if (index.indexStatus !== 'ready') return pending(entry, fault('INDEX_PENDING', 'Project index was verified but indexing is not complete'), 'project-index', false);
  }
  if (!ready(entry.parseStatus)) return pending(entry, fault('INDEX_PENDING', 'Document body was verified but indexing is not complete'), 'indexing', false);
  entry.searchable = await confirmSearchable(call, entry);
  entry.indexStatus = 'ready';
  entry.status = wasPresent ? 'duplicate' : 'written';
  entry.unknown = false;
  return entry;
}
