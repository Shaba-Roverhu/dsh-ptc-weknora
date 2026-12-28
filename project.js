import { posix, win32 } from 'node:path';
import { createHash } from 'node:crypto';

// No filesystem access belongs here: the caller supplies the only read capability.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}]/u;
const GENERIC_DIRECTORIES = new Set([
  'default-workspace', 'default_workspace', 'defaultworkspace', 'workspace',
  'workspaces', 'tmp', 'temp', 'temporary', 'default', 'untitled', 'home',
  'desktop', 'documents', 'downloads', 'projects', 'repos', 'repositories',
]);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const shortHash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 8);

/** Return a portable single path component, or null for unsafe/path-like input. */
export function safeSegment(value) {
  if (typeof value !== 'string' || UNSAFE_TEXT.test(value)) return null;
  const text = value.normalize('NFKC').trim();
  if (!text || /[\\/<>:"|?*%]/u.test(text) || text === '.' || text === '..') return null;
  const segment = text.toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!segment) return null;
  // Leave room for a hash suffix, including for four-byte Unicode letters.
  let shortened = '';
  let points = 0;
  for (const character of segment) {
    if (points >= 64 || Buffer.byteLength(shortened + character, 'utf8') > 180) break;
    shortened += character;
    points += 1;
  }
  shortened = shortened.replace(/[._-]+$/g, '');
  // Avoid Windows reserved device names as well, even when running on POSIX.
  if (!shortened || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(shortened)) return null;
  return shortened;
}

export function identitySegment(name, id) {
  // Reserve room for an identity hash inside safeSegment's limits, so generated
  // segments remain valid on mapping replay even with long Unicode labels.
  const prefix = Array.from(name).slice(0, 55);
  while (Buffer.byteLength(prefix.join(''), 'utf8') > 171) prefix.pop();
  return `${prefix.join('').replace(/[._-]+$/g, '')}-${shortHash(id)}`;
}

function remotePath(value) {
  const clean = value.split(/[?#]/u, 1)[0].replace(/^\/+|\/+$/g, '');
  const encoded = clean.split('/');
  if (encoded.length < 2) return null;
  const parts = [];
  for (const part of encoded) {
    let decoded;
    try { decoded = decodeURIComponent(part).normalize('NFC'); } catch { return null; }
    // Deliberately exclude @, :, percent escapes, separators and control characters.
    if (!decoded || !/^[\p{L}\p{N}._+~-]+$/u.test(decoded) || decoded === '.' || decoded === '..') return null;
    parts.push(decoded);
  }
  parts[parts.length - 1] = parts.at(-1).replace(/\.git$/i, '');
  if (!parts.at(-1) || parts.at(-1) === '.' || parts.at(-1) === '..') return null;
  return parts.join('/');
}

/**
 * Normalize HTTPS/SSH/Git or scp-style remotes to credential-free host/owner/repo.
 * Local paths, remote helpers, malformed URLs and unsafe namespaces return null.
 * Ports and transport are intentionally excluded from repository identity.
 */
export function normalizeRemote(remote) {
  if (typeof remote !== 'string' || UNSAFE_TEXT.test(remote)) return null;
  const text = remote.trim();
  if (!text || text.includes('\\')) return null;
  let hostname;
  let pathname;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
    hostname = url.hostname;
    // URL.pathname normalizes dot segments. Inspect the original path instead
    // so percent-encoded or literal traversal cannot silently change identity.
    pathname = text.match(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*([^?#]*)/i)?.[1] ?? '';
  } else {
    const match = text.match(/^(?:[^/@:\s]+@)?(\[[\da-f:]+\]|[a-z\d.-]+):(.+)$/i);
    if (!match || /^[a-z]:\//i.test(text)) return null;
    hostname = match[1];
    pathname = match[2];
  }
  hostname = hostname.toLowerCase().replace(/\.$/u, '');
  const validHost = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?)(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i.test(hostname)
    || /^\[[\da-f:]+\]$/i.test(hostname);
  const repository = remotePath(pathname);
  return validHost && repository ? `${hostname}/${repository}` : null;
}

function unknown(cwd, reason) {
  return { id: null, name: null, root: cwd, source: 'unknown', needsConfirmation: true, reason };
}

// The filesystem adapter may serve POSIX paths on a Windows host (and vice versa).
function pathFor(value) {
  return posix.isAbsolute(value) ? posix : win32;
}

export function resolveProjectPath(cwd, input) {
  return pathFor(cwd).resolve(cwd, input);
}

function absolutePath(value, { canonicalOnly = false } = {}) {
  if (typeof value !== 'string' || !value || UNSAFE_TEXT.test(value)) return null;
  const path = pathFor(value);
  if (!path.isAbsolute(value)) return null;
  if (canonicalOnly && value.split(path === win32 ? /[\\/]/ : '/').includes('..')) return null;
  return path.resolve(value);
}

function isAncestor(root, cwd) {
  const path = pathFor(cwd);
  if (path !== pathFor(root)) return false;
  const relative = path.relative(root, cwd);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function mappedIdentity(cwd, mapping) {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || !['name', 'id', 'root'].some((key) => own(mapping, key))) return unknown(cwd, 'invalid-mapping');
  const root = own(mapping, 'root') ? absolutePath(mapping.root, { canonicalOnly: true }) : cwd;
  if (!root || !isAncestor(root, cwd)) return unknown(cwd, 'invalid-mapping-root');
  if (own(mapping, 'id')) {
    // Keep existing local IDs (and their hashed segments) byte-for-byte. Only
    // accept path separators in generated IDs bound to this validated root.
    const segment = safeSegment(mapping.name);
    const generated = mapping.id === `local:${root}` || (segment && mapping.id === `confirmed:${root}:${segment}`);
    if (typeof mapping.id !== 'string' || !mapping.id.trim() || mapping.id.length > 1024
      || UNSAFE_TEXT.test(mapping.id) || (!generated && /[\\?#]/u.test(mapping.id))
      || mapping.id.split('/').some((part) => part === '.' || part === '..')
      || /:\/\/[^/]*@/u.test(mapping.id)) return unknown(cwd, 'invalid-mapping-id');
  }
  const label = own(mapping, 'name') ? mapping.name
    : own(mapping, 'id') ? mapping.id.replace(/[/:]+/g, '-') : pathFor(root).basename(root);
  const name = safeSegment(label);
  if (!name) return unknown(cwd, 'invalid-mapping-name');
  const pathSegment = own(mapping, 'pathSegment') ? mapping.pathSegment : name;
  // A stored segment is an identity, not a label to silently normalize again.
  if (typeof pathSegment !== 'string' || safeSegment(pathSegment) !== pathSegment) {
    return unknown(cwd, 'invalid-mapping-path-segment');
  }
  const displayName = own(mapping, 'displayName') ? mapping.displayName : label.trim();
  if (typeof displayName !== 'string' || !displayName.trim() || UNSAFE_TEXT.test(displayName)) {
    return unknown(cwd, 'invalid-mapping-display-name');
  }
  return {
    id: own(mapping, 'id') ? mapping.id.trim() : `local:${root}`,
    name, displayName, root, source: 'mapping',
    pathSegment, needsConfirmation: false,
  };
}

function parseGitValue(value) {
  let result = '';
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\') {
      const next = value[++index];
      const escape = { n: '\n', t: '\t', b: '\b', '\\': '\\', '"': '"' };
      if (!own(escape, next)) return null;
      result += escape[next];
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && (character === '#' || character === ';')) {
      break;
    } else {
      result += character;
    }
  }
  return quoted ? null : result.trim();
}

function gitRemote(config) {
  const remotes = [];
  let remoteName = null;
  for (const line of config.replace(/\\\r?\n/g, '').split(/\r?\n/u)) {
    if (/^\s*\[/u.test(line)) {
      const section = line.match(/^\s*\[\s*remote\s+"((?:\\.|[^"\\])*)"\s*\]\s*(?:[#;].*)?$/i);
      remoteName = section ? section[1] : null;
      continue;
    }
    if (remoteName === null) continue;
    const variable = line.match(/^\s*url\s*=\s*(.*?)\s*$/i);
    if (!variable) continue;
    const id = normalizeRemote(parseGitValue(variable[1]));
    if (id) remotes.push({ id, origin: remoteName.toLowerCase() === 'origin' });
  }
  return (remotes.find((remote) => remote.origin) || remotes[0])?.id ?? null;
}

function gitIdentity(root, id) {
  const parts = id.split('/');
  const displayName = parts.at(-1);
  const name = safeSegment(parts.slice(1).join('-'));
  if (!name) return null;
  return {
    id, name, displayName, root, source: 'git',
    // Include the full canonical identity in the hash, separating hosts and
    // otherwise ambiguous namespace/repository hyphen combinations.
    pathSegment: identitySegment(name, id), needsConfirmation: false,
  };
}

function parseTomlName(text, table) {
  let section = '';
  let multiline = null;
  for (const line of text.split(/\r?\n/u)) {
    // A README/example may itself contain [project] and name=... lines.
    // Ignore triple-quoted values rather than treating their prose as TOML.
    if (multiline) {
      if (line.includes(multiline)) multiline = null;
      continue;
    }
    const opening = /^\s*[^#=]+?=\s*("""|''')/.exec(line);
    if (opening) {
      if (!line.slice(opening[0].length).includes(opening[1])) multiline = opening[1];
      continue;
    }
    const header = line.match(/^\s*\[\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*\]\s*(?:#.*)?$/u);
    if (header) { section = header[1] ?? header[2] ?? header[3]; continue; }
    if (/^\s*\[/u.test(line)) { section = ''; continue; }
    const pattern = section === table ? /^\s*(?:name|"name"|'name')\s*=\s*(.+)$/u
      : section === '' ? new RegExp(`^\\s*${table}\\.name\\s*=\\s*(.+)$`, 'u') : null;
    const match = pattern && line.match(pattern);
    if (!match) continue;
    const literal = match[1].match(/^("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/u)?.[1];
    if (!literal) return null;
    if (literal.startsWith("'")) return literal.slice(1, -1);
    try { return JSON.parse(literal); } catch { return null; }
  }
  return null;
}

function declarationIdentity(root, displayName, source) {
  if (typeof displayName !== 'string') return null;
  let label = displayName;
  if (source === 'package.json' && /^@[^/\\]+\/[^/\\]+$/u.test(label)) {
    const [scope, packageName] = label.slice(1).split('/');
    if (scope === '.' || scope === '..' || packageName === '.' || packageName === '..') return null;
    label = `${scope}-${packageName}`;
  }
  const name = safeSegment(label);
  const id = `local:${root}`;
  return name ? {
    id, name, displayName: displayName.trim(), root, source,
    pathSegment: identitySegment(name, id), needsConfirmation: false,
  } : null;
}

/**
 * Identify a project using only an injected asynchronous readText(absolutePath).
 * Only ENOENT is considered absent. Every other read error is rethrown unchanged.
 * cwd is an absolute, lexically normalized target path (not process.cwd()).
 * Mapping roots must be absolute ancestors of cwd; unsafe mappings fail closed.
 */
export async function identifyProject({ cwd, readText, mappings = {} }) {
  const target = absolutePath(cwd);
  if (!target) throw new TypeError('cwd must be an absolute path without control characters');
  const path = pathFor(target);
  if (typeof readText !== 'function') throw new TypeError('readText must be a function');
  if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw new TypeError('mappings must be an object');
  if (own(mappings, target)) return mappedIdentity(target, mappings[target]);

  const readOptional = async (filename) => {
    try {
      const text = await readText(filename);
      if (typeof text !== 'string') throw new TypeError('readText must return UTF-8 text');
      return text;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  };

  const ancestors = [];
  let gitRoot = null;
  let gitConfig = null;
  for (let directory = target; ; directory = path.dirname(directory)) {
    ancestors.push(directory);
    // Read the possible pointer first, so worktree .git files never cause an
    // ENOTDIR read of .git/config. Directory-only adapters report it as absent.
    const pointer = await readOptional(path.join(directory, '.git'));
    if (pointer !== null) {
      const match = pointer.match(/^\s*gitdir:\s*([^\r\n]+)\s*$/i);
      if (!match || UNSAFE_TEXT.test(match[1])) return unknown(target, 'invalid-git-pointer');
      const gitDirectory = path.resolve(directory, match[1].trim());
      const common = await readOptional(path.join(gitDirectory, 'commondir'));
      if (common !== null && (!common.trim() || UNSAFE_TEXT.test(common.trim()))) return unknown(target, 'invalid-git-commondir');
      const configDirectory = common === null ? gitDirectory : path.resolve(gitDirectory, common.trim());
      gitConfig = await readOptional(path.join(configDirectory, 'config'));
      gitRoot = directory;
      break;
    }
    const config = await readOptional(path.join(directory, '.git', 'config'));
    if (config !== null) { gitRoot = directory; gitConfig = config; break; }
    if (path.dirname(directory) === directory) break;
  }

  if (gitConfig !== null) {
    const id = gitRemote(gitConfig);
    if (id) {
      const identity = gitIdentity(gitRoot, id);
      if (identity) return identity;
      return unknown(target, 'invalid-git-project-name');
    }
  }

  // A detected repository remains the boundary even when it has no usable remote.
  const declarationRoots = gitRoot ? [gitRoot] : ancestors;
  for (const directory of declarationRoots) {
    const packageText = await readOptional(path.join(directory, 'package.json'));
    if (packageText !== null) {
      let manifest;
      try { manifest = JSON.parse(packageText); } catch { /* Not a usable declaration. */ }
      if (manifest && own(manifest, 'name')) {
        return declarationIdentity(directory, manifest.name, 'package.json') || unknown(target, 'invalid-project-name');
      }
    }
    for (const [filename, table] of [['pyproject.toml', 'project'], ['Cargo.toml', 'package']]) {
      const text = await readOptional(path.join(directory, filename));
      if (text === null) continue;
      const displayName = parseTomlName(text, table);
      if (displayName !== null) return declarationIdentity(directory, displayName, filename) || unknown(target, 'invalid-project-name');
    }
  }

  const root = gitRoot || target;
  const basename = path.basename(root);
  const name = safeSegment(basename);
  if (!name || GENERIC_DIRECTORIES.has(name)) return unknown(target, 'generic-or-unsafe-directory');
  const id = `local:${root}`;
  return {
    id, name, displayName: basename, root, source: 'directory',
    pathSegment: identitySegment(name, id), needsConfirmation: false,
  };
}
