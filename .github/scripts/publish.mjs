#!/usr/bin/env node
// Public release helper exported to <repo>/.github/scripts/publish.mjs.
// Node >= 22, ESM, built-in modules only. No private code, tokens or internal hosts.
//
// Commands (run from the repository root):
//   verify   validate manifest + ref, pack with "npm pack --ignore-scripts", print JSON
//   publish  OIDC publish; idempotent for an identical existing version; never rolls back latest
//   check    wait for npm metadata, cold-download the tarball and compare bytes/SHA-512
//   release  create the GitHub Release (gh CLI) and attach the same tarball
//   notes    print the release body only
//
// The SLUG and PACKAGE constants below are replaced when the template is installed.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'Shaba-Roverhu/dsh-ptc-weknora';
const PACKAGE = '@shabahu/dsh-ptc-weknora';
const REGISTRY = 'https://registry.npmjs.org/';
const NOTES_FILE = '.github/RELEASE_NOTES.md';
const TOKEN_VARS = ['NODE_AUTH_TOKEN', 'NPM_TOKEN', 'NPM_CONFIG__AUTH', 'NPM_CONFIG__AUTH_TOKEN'];

export { SLUG, PACKAGE, REGISTRY, NOTES_FILE, TOKEN_VARS };

export function fail(message) {
  throw new Error(message);
}

export function stableVersion(tag) {
  const m = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag ?? '');
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function parseVersion(version) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version ?? '');
  if (!m) fail(`not a stable release version: ${version}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function assertRegistry(manifest) {
  // publishConfig.registry is optional: access-only manifests default to the official registry.
  const url = manifest.publishConfig?.registry;
  if (url !== undefined && url !== REGISTRY && url !== REGISTRY.slice(0, -1)) {
    fail(`publishConfig.registry must be ${REGISTRY}`);
  }
}

// Local archive name produced by npm pack: @scope/pkg -> scope-pkg-1.2.3.tgz.
export function tarballName(name, version) {
  return `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
}

export function scopedRegistryPath(name) {
  // npm keeps the scope and encodes the slash: @scope/pkg -> @scope%2fpkg
  return name.replace('/', '%2f');
}

// Registry archive name omits the scope: @scope/pkg -> pkg-1.2.3.tgz.
export function remoteTarballName(name, version) {
  return `${name.split('/').pop()}-${version}.tgz`;
}

export function registryUrls(packageName = PACKAGE) {
  // npm keeps the scope in the directory, encoded: https://registry.npmjs.org/@scope%2fpkg
  const directory = `${REGISTRY}${packageName.replace('/', '%2f')}`;
  return {
    packument: directory,
    version: (version) => `${directory}/${version}`,
    tarball: (version) => `${REGISTRY}${packageName}/-/${remoteTarballName(packageName, version)}`,
  };
}

export function sha512(path) {
  return 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64');
}

export function assertNoTokens(env = process.env) {
  for (const key of TOKEN_VARS) {
    if (env[key]) fail(`refusing to run with a long-lived npm token in ${key}`);
  }
}

// npm >= 11.6 is required for trusted publishing (OIDC) without a token.
export function assertNpmVersion(version) {
  const [major, minor] = String(version).split('.').map(Number);
  if (!(major > 11 || (major === 11 && minor >= 6))) fail(`npm ${version} is too old for OIDC trusted publishing; need >= 11.6`);
  return true;
}

// The released commit must be exactly origin/main: a tag on a historical or stray ref is refused.
export function assertTagOnMain(cwd, env, { ref = 'HEAD', main = 'origin/main' } = {}) {
  const git = (args) => run('git', args, { cwd, env }).trim();
  const head = git(['rev-parse', `${ref}^{commit}`]);
  const tip = git(['rev-parse', `${main}^{commit}`]);
  if (head !== tip) fail(`tag commit ${head} is not ${main} (${tip}); refusing to release`);
  return { head, main: tip };
}

export function npmVersion(env) {
  return npm(env, ['--version']).trim();
}

// Shared gate: repository, package name, privacy, registry and stable tag.
export function assertContext(env, manifest, { requireTag = true } = {}) {
  if (env.GITHUB_REPOSITORY !== SLUG) fail(`GITHUB_REPOSITORY must be ${SLUG}, got ${env.GITHUB_REPOSITORY}`);
  if (manifest.name !== PACKAGE) fail(`package.json name must be ${PACKAGE}, got ${manifest.name}`);
  // The workflow carries the same package name; a mismatch means a partial template render.
  if (env.PACKAGE_NAME !== undefined && env.PACKAGE_NAME !== PACKAGE) fail(`PACKAGE_NAME ${env.PACKAGE_NAME} differs from ${PACKAGE}`);
  if (manifest.private === true) fail('package.json must not be private');
  parseVersion(manifest.version);
  assertRegistry(manifest);
  const ref = env.GITHUB_REF ?? '';
  const isTag = ref.startsWith('refs/tags/');
  const tag = isTag ? ref.slice('refs/tags/'.length) : null;
  if (isTag) {
    const version = stableVersion(tag);
    if (!version) fail(`tag must be a stable vX.Y.Z tag, got ${tag}`);
    if (version !== manifest.version) fail(`tag ${tag} does not match package.json version ${manifest.version}`);
  } else if (requireTag) {
    fail(`this command requires a stable tag ref, got ${ref || '(none)'}`);
  }
  return { isTag, tag, version: manifest.version };
}

export function run(bin, args, { cwd, env, input, allowFailure = false, stdio = ['pipe', 'pipe', 'pipe'], encoding = 'utf8' } = {}) {
  try {
    return execFileSync(bin, args, { cwd, env, input, stdio, encoding, maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (allowFailure) {
      return { ok: false, status: error.status ?? null, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
    const detail = String(error.stderr ?? error.stdout ?? '').trim();
    fail(`${bin} ${args.join(' ')} failed (${error.status ?? 'signal'}): ${detail.slice(0, 2000)}`);
  }
}

export function npm(env, args, options = {}) {
  const clean = { ...env };
  for (const key of TOKEN_VARS) delete clean[key];
  const argv = clean.npm_execpath ? [clean.npm_execpath, ...args] : args;
  return run(clean.npm_execpath ? process.execPath : 'npm', argv, { ...options, env: clean });
}

export function readManifest(cwd) {
  return JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
}

// Same archive as "npm pack --ignore-scripts" in the maintenance source.
// npm pack is deterministic for a given tree, but publish/check must compare the very archive
// that was built once in this job; reuse it instead of rebuilding on every command.
export function pack(cwd, env, dest, { rebuild = false } = {}) {
  mkdirSync(dest, { recursive: true });
  if (!lstatSync(dest).isDirectory() || resolve(dest) !== join(resolve(cwd),'dist')) fail('Unsafe dist directory');
  const version = readManifest(cwd).version; parseVersion(version);
  const filename = tarballName(PACKAGE,version), existing = join(dest,filename);
  const prior = lstatSync(existing, {throwIfNoEntry:false});
  if (prior && (!prior.isFile() || prior.nlink !== 1)) fail('Unsafe existing archive');
  if (prior && !rebuild) return {filename,file:existing,integrity:sha512(existing),entryCount:null,size:prior.size,version};
  // Never publish a stale or pre-seeded archive, or delete an unrelated file.
  if (prior) rmSync(existing);
  const out = npm(env, ['pack', '--ignore-scripts', '--json', '--pack-destination', dest], { cwd });
  const [packed] = JSON.parse(out);
  if (!packed) fail('npm pack returned no artifact');
  const file = join(dest, packed.filename);
  if (!existsSync(file)) fail(`npm pack did not produce ${packed.filename}`);
  const integrity = sha512(file);
  if (integrity !== packed.integrity) fail('packed integrity differs from the archive SHA-512');
  if (packed.name !== PACKAGE) fail(`packed name ${packed.name} is not ${PACKAGE}`);
  return { filename: packed.filename, file, integrity, entryCount: packed.entryCount, size: packed.size, version: packed.version };
}

export async function fetchJson(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { accept: 'application/json' } });
  if (!res.ok) return { status: res.status, data: null };
  return { status: res.status, data: await res.json() };
}

export async function fetchBytes(url, { timeoutMs = 60000 } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!res.ok) return { status: res.status, bytes: null };
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
}

// Registry decision for the version being released.
// remote is null when the registry answered 404 (new package or new version).
// Pure decision: never throws, never performs I/O. The caller turns action 'error' into a failure.
// published is the registry version document (or its dist.integrity); null/undefined means 404.
export function decidePublish({ local, published }) {
  const remoteIntegrity = typeof published === 'string' ? published : published?.dist?.integrity;
  if (remoteIntegrity === local.integrity) return { action: 'skip', reason: 'version already published with the same SHA-512' };
  if (published === null || published === undefined) return { action: 'publish', reason: 'version not on npm yet (404)' };
  return { action: 'error', reason: `version ${local.version} already exists on npm with a different archive; refusing to overwrite` };
}

// A stable tag must not move the latest dist-tag backwards.
export function assertLatestNotRolledBack(distTags, version) {
  const latest = distTags?.latest;
  if (!latest) return;
  const a = parseVersion(version), b = parseVersion(latest);
  for (let i = 0; i < 3; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] < b[i]) fail(`refusing to move latest backwards from ${latest} to ${version}`);
    return;
  }
}

export function releaseNotes(cwd) {
  const file = join(cwd, NOTES_FILE);
  if (!existsSync(file)) return '';
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
  return text ? `\n${text}\n` : '';
}

// Release body: npm install command, public source and the archive SHA-512.
export function releaseBody({ slug = SLUG, packageName = PACKAGE, version, tag, integrity, notes = '' }) {
  if (!tag) fail('release body needs the tag');
  const lines = [
    `已核验 [npm 包](https://www.npmjs.com/package/${packageName}/v/${version})。安装：\`npm install ${packageName}@${version}\`。`,
    '',
    `[公开源码](https://github.com/${slug}/tree/${tag})`,
    '',
    'SHA-512：',
    '',
    '```',
    integrity,
    '```',
  ];
  if (notes) lines.push('', notes.trim());
  return lines.join('\n') + '\n';
}

export const VERIFY_TIMEOUT_MS = 15 * 60_000;
export const VERIFY_POLL_MS = 30_000;

// Wait until npm serves the version metadata and the exact archive bytes.
export async function verifyOnline({ version, integrity, tarball, packageName = PACKAGE, waitMs = VERIFY_TIMEOUT_MS, pollMs = VERIFY_POLL_MS, log = () => {} }) {
  const urls = registryUrls(packageName);
  const local = readFileSync(tarball);
  const deadline = Date.now() + waitMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    const meta = await fetchJson(urls.version(version)).catch(() => ({ status: 0, data: null }));
    if (meta.status === 200 && meta.data) {
      const data = meta.data;
      if (data.name !== packageName || data.version !== version) fail('registry version document does not match');
      if (data.dist?.integrity !== integrity) fail(`registry integrity ${data.dist?.integrity} differs from the built archive`);
      if (![urls.tarball(version),urls.tarball(version).replace(packageName, scopedRegistryPath(packageName))].includes(data.dist?.tarball)) fail('Unexpected registry archive URL');
      const res = await fetchBytes(urls.tarball(version)).catch(() => ({ status: 0, bytes: null }));
      if (res.status === 200 && res.bytes) {
        if (!res.bytes.equals(local)) fail('downloaded archive differs from the built tarball');
        const pack = await fetchJson(urls.packument).catch(() => ({ status: 0, data: null }));
        if (pack.status !== 200 || !pack.data?.['dist-tags']?.latest) fail('Unable to verify the latest npm version');
        assertLatestNotRolledBack(pack.data['dist-tags'], version);
        if (pack.data['dist-tags'].latest !== version) fail('latest still points to another version; retry after propagation');
        log(`verified ${packageName}@${version}: metadata, cold download and SHA-512 match`);
        return true;
      }
      last = `archive HTTP ${res.status}`;
    } else {
      last = `metadata HTTP ${meta.status}`;
    }
    log(`waiting for npm (${last})`);
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  fail(`npm did not serve ${packageName}@${version} within ${waitMs / 60_000} minutes (${last}); rerun this tag job, do not republish`);
}

// gh exits 1 for any HTTP error; the status is in the stdout JSON or the stderr text.
export function httpStatus(result) {
  const fromBody = result.stdout.match(/"status":"(\d{3})"/);
  if (fromBody) return Number(fromBody[1]);
  const fromErr = result.stderr.match(/\((?:HTTP )?(\d{3})\)/);
  return fromErr ? Number(fromErr[1]) : null;
}

export function requireGhToken(env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) fail('GH_TOKEN or GITHUB_TOKEN is required for the release command');
  return token;
}

export function gh(env, args, options) {
  return run('gh', args, { ...options, env: { ...env, GH_TOKEN: requireGhToken(env), GH_PROMPT_DISABLED: '1' } });
}

// gh api with the HTTP status recovered from a failed call.
export function ghApi(env, path, options = {}) {
  const result = gh(env, ['api', path], { ...options, allowFailure: true });
  if (typeof result === 'string') return { ok: true, status: 200, data: JSON.parse(result) };
  return { ok: false, status: httpStatus(result), stderr: result.stderr, stdout: result.stdout };
}

// A release asset is the same archive only when its bytes hash to the same SHA-512.
export async function assertSameAsset(env, repository, asset, tarball) {
  if (asset.state && asset.state !== 'uploaded') fail(`release asset ${asset.name} is ${asset.state}; refusing to replace it`);
  if (asset.size !== readFileSync(tarball).length) fail(`release asset ${asset.name} (${asset.size} bytes) differs from ${tarball}; refusing to replace it`);
  // Binary asset download: keep bytes intact (no text encoding).
  const bytes = gh(env, ['api', `repos/${repository}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'], { allowFailure: true, encoding: 'buffer' });
  if (!Buffer.isBuffer(bytes)) fail(`release asset ${asset.name} could not be downloaded (HTTP ${httpStatus(bytes)})`);
  const digest = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  if (digest !== sha512(tarball)) fail(`release asset ${asset.name} content differs from ${tarball}; refusing to replace it`);
}

export function logLine(message) {
  console.log(message);
}

export function distTarball(cwd, version) {
  return join(cwd, 'dist', tarballName(PACKAGE, version));
}

export function assertPublishedRelease(record, tag) {
  if (record.tag_name !== tag) fail(`release record is for ${record.tag_name}, expected ${tag}`);
  if (record.draft) fail(`release ${tag} is a draft; refusing to use it`);
  if (record.prerelease) fail(`release ${tag} is a prerelease; refusing to use it`);
}

// Create the GitHub Release for the tag and attach the same tarball. An existing
// release is kept verbatim: only its flags and the asset digest are verified.
export async function createRelease({ env, cwd, tag, version, integrity, tarball, dryRun = false }) {
  const repository = env.GITHUB_REPOSITORY;
  const assetName = tarball.split('/').pop();
  const body = releaseBody({ version, tag, integrity, notes: releaseNotes(cwd) });
  const lookup = () => ghApi(env, `repos/${repository}/releases/tags/${tag}`);
  let existing = lookup();
  if (!existing.ok && existing.status === 404) {
    // 404 also covers a wrong or inaccessible repository: confirm the repository itself is readable.
    const repo = ghApi(env, `repos/${repository}`);
    if (!repo.ok) fail(`repository ${repository} is not accessible (HTTP ${repo.status})`);
  } else if (!existing.ok) {
    fail(`release lookup failed (HTTP ${existing.status ?? 'unknown'}): ${String(existing.stderr).slice(0, 500)}`);
  }
  const record = existing.ok ? existing.data : null;
  if (record) assertPublishedRelease(record, tag);
  if (dryRun) return { created: !record, releaseId: record?.id ?? null, releaseUrl: record?.html_url ?? null, body, asset: tarball };
  if (!record) {
    const bodyFile = join(tmpdir(), `release-body-${repository.replace('/', '-')}-${tag}.md`);
    writeFileSync(bodyFile, body);
    gh(env, ['release', 'create', tag, tarball, '--repo', repository, '--title', tag, '--verify-tag', '--notes-file', bodyFile, '--latest'], { cwd });
  } else {
    const asset = (record.assets ?? []).find(a => a.name === assetName);
    if (asset) await assertSameAsset(env, repository, asset, tarball);
    else gh(env, ['release', 'upload', tag, tarball, '--repo', repository], { cwd });
  }
  const final = lookup();
  if (!final.ok) fail(`release ${tag} lookup failed after write (HTTP ${final.status})`);
  assertPublishedRelease(final.data, tag);
  const asset = (final.data.assets ?? []).find(a => a.name === assetName);
  if (!asset) fail(`release ${tag} has no asset ${assetName}`);
  await assertSameAsset(env, repository, asset, tarball);
  logLine(`release ${tag}: ${final.data.html_url}`);
  return { created: !record, releaseId: final.data.id, releaseUrl: final.data.html_url, body, asset: tarball };
}

export const commands = {
  // Build-time verification only; never publishes.
  async verify(env, cwd) {
    const manifest = readManifest(cwd);
    const { tag, version } = assertContext(env, manifest, { requireTag: false });
    assertNoTokens(env);
    assertNpmVersion(npmVersion(env));
    if (tag) assertTagOnMain(cwd, env);
    // verify is the build check: always rebuild from the current tree.
    const artifact = pack(cwd, env, join(cwd, 'dist'), { rebuild: true });
    if (artifact.version !== version) fail('packed version differs from package.json');
    console.log(JSON.stringify({ command: 'verify', repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF, tag, version, filename: artifact.filename, integrity: artifact.integrity, entryCount: artifact.entryCount, size: artifact.size }));
    return artifact;
  },

  // OIDC publish. Skips the upload when the same version already has the same SHA-512.
  async publish(env, cwd) {
    const manifest = readManifest(cwd);
    const { version } = assertContext(env, manifest);
    assertNoTokens(env);
    assertNpmVersion(npmVersion(env));
    assertTagOnMain(cwd, env);
    const artifact = pack(cwd, env, join(cwd, 'dist'), {rebuild:true});
    const urls = registryUrls();
    const remote = await fetchJson(urls.version(version)).catch(() => ({ status: 0, data: null }));
    if (![200, 404].includes(remote.status)) fail(`registry lookup failed (HTTP ${remote.status}); not publishing`);
    const packument = await fetchJson(urls.packument).catch(() => ({ status: 0, data: null }));
    // The packument is authoritative for latest and for versions whose metadata is still propagating.
    if (![200,404].includes(packument.status)) fail('Cannot verify latest; registry lookup failed');
    if (packument.status === 200) {
      if (!packument.data?.['dist-tags']?.latest || !packument.data.versions) fail('Incomplete npm metadata; refusing to publish');
      assertLatestNotRolledBack(packument.data['dist-tags'], version);
    }
    const listed = packument.status === 200 ? packument.data.versions?.[version] : undefined;
    const published = remote.status === 200 ? remote.data : (listed ?? null);
    const decision = decidePublish({ local: artifact, published });
    if (decision.action === 'error') fail(decision.reason);
    if (decision.action === 'publish') {
      npm(env, ['publish', artifact.file, '--access', 'public', '--ignore-scripts', '--provenance', `--registry=${REGISTRY}`], { cwd, stdio: 'inherit' });
    } else {
      logLine(`skip publish: ${decision.reason}`);
    }
    return artifact;
  },

  // Online verification: metadata, cold download, byte equality and latest.
  async check(env, cwd) {
    const manifest = readManifest(cwd);
    const { version } = assertContext(env, manifest);
    const artifact = pack(cwd, env, join(cwd, 'dist'));
    await verifyOnline({ version, integrity: artifact.integrity, tarball: artifact.file, log: logLine });
    return artifact;
  },

  // GitHub Release in its own job with the verified tarball attached.
  async release(env, cwd) {
    const manifest = readManifest(cwd);
    const { tag, version } = assertContext(env, manifest);
    const file = distTarball(cwd, version);
    if (!existsSync(file)) fail(`missing verified tarball ${file}; run publish and check first`);
    return createRelease({ env, cwd, tag, version, integrity: sha512(file), tarball: file });
  },

  notes(env, cwd) {
    const manifest = readManifest(cwd);
    const { tag, version } = assertContext(env, manifest);
    const file = distTarball(cwd, version);
    if (!existsSync(file)) fail(`missing verified tarball ${file}; run publish and check first`);
    process.stdout.write(releaseBody({ version, tag, integrity: sha512(file), notes: releaseNotes(cwd) }));
  },
}

export async function main(argv = process.argv.slice(2), env = process.env, cwd = process.cwd()) {
  const [command] = argv;
  if (!command || !Object.hasOwn(commands, command)) {
    fail(`usage: node .github/scripts/publish.mjs <${Object.keys(commands).join('|')}>`);
  }
  return commands[command](env, cwd);
}

export function isMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const self = fileURLToPath(moduleUrl);
  const same = (a, b) => a === b || realpathSync(a) === realpathSync(b);
  try { return same(resolve(argv1), self); } catch { return false; }
}

if (isMain()) {
  main().catch(error => {
    console.error(`publish: ${error.message}`);
    process.exitCode = 1;
  });
}
