import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { identifyProject, identitySegment, normalizeRemote, safeSegment } from '../project.js';

// Every read is served from memory. These tests never read real project files.
function virtualFiles(entries = {}) {
  const files = new Map(Object.entries(entries));
  const reads = [];
  const readText = async (filename) => {
    assert.ok(path.posix.isAbsolute(filename) || path.win32.isAbsolute(filename), `read must be absolute: ${filename}`);
    reads.push(filename);
    if (!files.has(filename)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    const value = files.get(filename);
    if (value instanceof Error) throw value;
    return value;
  };
  return { readText, reads };
}

function config(remote, name = 'origin') {
  return `[core]\n\trepositoryformatversion = 0\n[remote "${name}"]\n\turl = ${remote}\n`;
}

function assertSafeIdentity(result) {
  assert.equal(result.needsConfirmation, false);
  assert.equal(typeof result.id, 'string');
  assert.equal(typeof result.displayName, 'string');
  assert.ok(result.name);
  assert.equal(safeSegment(result.name), result.name);
  assert.ok(result.pathSegment);
  assert.equal(safeSegment(result.pathSegment), result.pathSegment);
  assert.doesNotMatch(result.pathSegment, /[\\/\x00-\x1f\x7f]/);
  assert.notEqual(result.pathSegment, '.');
  assert.notEqual(result.pathSegment, '..');
  assert.ok(!result.pathSegment.includes('..'));
}

test('normalizeRemote strips HTTPS credentials, query and fragment without returning secrets', () => {
  const normalized = normalizeRemote('https://alice:SUPER_SECRET@GitHub.com:443/owner/repo.git?token=PRIVATE_TOKEN#PRIVATE_FRAGMENT');
  assert.equal(normalized, 'github.com/owner/repo');
  for (const secret of ['alice', 'SUPER_SECRET', 'PRIVATE_TOKEN', 'PRIVATE_FRAGMENT', '@']) assert.ok(!normalized.includes(secret));
  assert.equal(normalizeRemote('https://a%40b:p%3Ass@git.example.com/group/repo.git/'), 'git.example.com/group/repo');
});

test('normalizeRemote unifies scp SSH, ssh URLs and HTTPS including nested owners', () => {
  const expected = 'git.example.com/group/subgroup/repo';
  for (const remote of [
    'git@git.example.com:group/subgroup/repo.git',
    'git.example.com:group/subgroup/repo.git',
    'ssh://git@git.example.com:2222/group/subgroup/repo.git',
    'https://git.example.com/group/subgroup/repo.git',
  ]) assert.equal(normalizeRemote(remote), expected);
  assert.equal(normalizeRemote('git@[2001:db8::1]:owner/repo.git'), '[2001:db8::1]/owner/repo');
});

test('normalizeRemote rejects local paths, traversal, helpers and malformed or credential-like path components', () => {
  for (const remote of [
    '', null, 7, '/local/repo.git', '../repo.git', 'file:///repo/other.git',
    'ext::sh -c something', 'https://host/only-repo', 'https://host/owner/repo%2Fescape.git',
    'git@host:owner/../repo.git', 'https://host/owner/%2e%2e',
    'https://host/owner/../another/repo.git', 'https://host/owner/%2e%2e/another/repo.git',
    'https://host/owner/user%3Asecret.git', 'https://host/owner/user%40secret.git',
    'https://host/owner/repo\nsecret', 'https://host/owner\\repo.git',
    'https://host/owner//repo.git', 'https://host/owner/.git',
  ]) assert.equal(normalizeRemote(remote), null, String(remote));
});

test('safeSegment produces portable labels and refuses traversal and control characters', () => {
  assert.equal(safeSegment('My Project'), 'my-project');
  assert.equal(safeSegment('项目 名称'), '项目-名称');
  assert.equal(safeSegment('a..b'), 'a-b');
  for (const value of [
    null, 1, '', ' ', '.', '..', '../escape', '/absolute', 'one/two', 'one\\two',
    'C:escape', 'control\nname', 'control\u0000name', 'bidi\u202ename', '%2e%2e',
    'con', 'NUL.txt', 'LPT1', '／fullwidth-slash',
  ]) assert.equal(safeSegment(value), null, String(value));
  assert.ok(safeSegment('long'.repeat(100)).length <= 64);
  assert.ok(Buffer.byteLength(safeSegment('𠀀'.repeat(100)), 'utf8') <= 180);
});

test('Git config is discovered upward from the target, not from process.cwd()', async () => {
  const adapter = virtualFiles({ '/repos/project/.git/config': config('https://user:DO_NOT_LEAK@github.com/team/widget.git?token=TOKEN') });
  const result = await identifyProject({ cwd: '/repos/project/src/deep', ...adapter });
  assertSafeIdentity(result);
  assert.equal(result.id, 'github.com/team/widget');
  assert.equal(result.name, 'team-widget');
  assert.equal(result.displayName, 'widget');
  assert.equal(result.root, '/repos/project');
  assert.equal(result.source, 'git');
  assert.match(result.pathSegment, /^team-widget-[a-f\d]{8}$/);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_LEAK|TOKEN|user:|https:/);
  assert.ok(!adapter.reads.includes('/repos/.git/config'));
});

test('Git origin is preferred and unrelated config URLs are ignored', async () => {
  const adapter = virtualFiles({ '/repo/.git/config': [
    '[http]', 'url = https://bad.example/no/repo',
    '[remote "upstream"]', 'url = git@github.com:upstream/widget.git',
    '[remote "origin"]', 'url = "ssh://git@gitlab.com/acme/widget.git" # clone location',
  ].join('\n') });
  const result = await identifyProject({ cwd: '/repo', ...adapter });
  assert.equal(result.id, 'gitlab.com/acme/widget');
});

test('a usable non-origin remote is accepted when origin is a local path', async () => {
  const adapter = virtualFiles({ '/repo/.git/config': config('/local/path') + config('git@github.com:acme/widget.git', 'upstream') });
  assert.equal((await identifyProject({ cwd: '/repo', ...adapter })).id, 'github.com/acme/widget');
});

test('linked worktree follows .git -> gitdir -> commondir/config and shares stable identity', async () => {
  const commonConfig = config('https://github.com/acme/widget.git');
  const adapter = virtualFiles({
    '/repos/main/.git/config': commonConfig,
    '/repos/topic/.git': 'gitdir: ../main/.git/worktrees/topic\n',
    '/repos/main/.git/worktrees/topic/commondir': '../..\n',
  });
  const main = await identifyProject({ cwd: '/repos/main', ...adapter });
  const topic = await identifyProject({ cwd: '/repos/topic/src', ...adapter });
  assertSafeIdentity(topic);
  assert.equal(topic.id, main.id);
  assert.equal(topic.name, main.name);
  assert.equal(topic.pathSegment, main.pathSegment);
  assert.equal(topic.root, '/repos/topic');
  assert.ok(!adapter.reads.includes('/repos/topic/.git/config'));
  assert.ok(adapter.reads.includes('/repos/main/.git/worktrees/topic/commondir'));
});

test('absolute gitdir without commondir supports submodule-style metadata', async () => {
  const adapter = virtualFiles({
    '/project/.git': 'gitdir: /parent/.git/modules/project\n',
    '/parent/.git/modules/project/config': config('git@gitlab.com:org/project.git'),
  });
  const result = await identifyProject({ cwd: '/project', ...adapter });
  assert.equal(result.id, 'gitlab.com/org/project');
  assert.equal(result.root, '/project');
});

test('same-named repos under different owners and hosts do not collide', async () => {
  const adapter = virtualFiles({
    '/a/.git/config': config('git@github.com:first/same.git'),
    '/b/.git/config': config('git@github.com:second/same.git'),
    '/c/.git/config': config('git@gitlab.com:first/same.git'),
  });
  const identities = await Promise.all(['/a', '/b', '/c'].map((cwd) => identifyProject({ cwd, ...adapter })));
  assert.equal(new Set(identities.map(({ id }) => id)).size, 3);
  assert.equal(new Set(identities.map(({ pathSegment }) => pathSegment)).size, 3);
  assert.notEqual(identities[0].name, identities[1].name);
  assert.ok(identities.every(({ displayName }) => displayName === 'same'));
});

test('unsafe or malformed Git pointer metadata fails closed without leaking contents', async () => {
  for (const [pointer, common] of [
    ['not a gitdir SECRET', undefined],
    ['gitdir: /metadata\n', '\n'],
    ['gitdir: /metadata\n', 'bad\u0000SECRET'],
  ]) {
    const adapter = virtualFiles({ '/repo/.git': pointer, ...(common === undefined ? {} : { '/metadata/commondir': common }) });
    const result = await identifyProject({ cwd: '/repo', ...adapter });
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.source, 'unknown');
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  }
});

test('package.json name is used without Git, retaining scoped displayName', async () => {
  const adapter = virtualFiles({ '/projects/widget/package.json': JSON.stringify({ name: '@acme/widget' }) });
  const result = await identifyProject({ cwd: '/projects/widget/src', ...adapter });
  assertSafeIdentity(result);
  assert.equal(result.name, 'acme-widget');
  assert.equal(result.displayName, '@acme/widget');
  assert.equal(result.root, '/projects/widget');
  assert.equal(result.source, 'package.json');
  assert.equal(result.id, 'local:/projects/widget');
});

test('pyproject.toml project.name supports ordinary, literal and dotted declarations', async () => {
  for (const text of [
    '[project]\nname = "thermal-model" # description\n[tool.other]\nname = "not-this"',
    "[project]\nname = 'thermal-model'\n",
    'project.name = "thermal-model"\n',
    '["project"]\n"name" = "thermal-model"\n',
  ]) {
    const adapter = virtualFiles({ '/projects/python/pyproject.toml': text });
    const result = await identifyProject({ cwd: '/projects/python', ...adapter });
    assertSafeIdentity(result);
    assert.equal(result.name, 'thermal-model');
    assert.equal(result.source, 'pyproject.toml');
  }
});

test('Cargo.toml package.name is identified without external TOML dependencies', async () => {
  const adapter = virtualFiles({ '/projects/rust/Cargo.toml': '[workspace]\nmembers = []\n[package]\nname = "turbine-control"\nversion = "0.1.0"' });
  const result = await identifyProject({ cwd: '/projects/rust', ...adapter });
  assertSafeIdentity(result);
  assert.equal(result.name, 'turbine-control');
  assert.equal(result.source, 'Cargo.toml');
});

test('project examples inside TOML multiline strings cannot decide project identity', async () => {
  for (const quotes of ['"""', "'''"]) {
    const text = `example = ${quotes}\n[project]\nname = "decoy"\n${quotes}\n[project]\nname = "real"`;
    const adapter = virtualFiles({ '/example/pyproject.toml': text });
    assert.equal((await identifyProject({ cwd: '/example', ...adapter })).name, 'real');
  }
  assert.equal(normalizeRemote('C:/local/project'), null);
});

test('declaration priority is package.json, pyproject.toml, then Cargo.toml', async () => {
  const adapter = virtualFiles({
    '/project/package.json': '{"name":"node-project"}',
    '/project/pyproject.toml': '[project]\nname="python-project"',
    '/project/Cargo.toml': '[package]\nname="rust-project"',
  });
  assert.equal((await identifyProject({ cwd: '/project', ...adapter })).name, 'node-project');
  assert.ok(!adapter.reads.includes('/project/pyproject.toml'));
});

test('a Git repository without remote stays bounded and can use its manifest', async () => {
  const adapter = virtualFiles({
    '/repos/widget/.git/config': '[core]\nrepositoryformatversion = 0',
    '/repos/widget/package.json': '{"name":"local-widget"}',
    '/repos/package.json': '{"name":"wrong-parent"}',
  });
  const result = await identifyProject({ cwd: '/repos/widget/src', ...adapter });
  assert.equal(result.name, 'local-widget');
  assert.equal(result.root, '/repos/widget');
  assert.ok(!adapter.reads.includes('/repos/package.json'));
});

test('a meaningful target directory is the final fallback and same local names stay distinct', async () => {
  const adapter = virtualFiles();
  const first = await identifyProject({ cwd: '/work/thermal-model', ...adapter });
  const second = await identifyProject({ cwd: '/other/thermal-model', ...adapter });
  assertSafeIdentity(first);
  assert.equal(first.name, 'thermal-model');
  assert.equal(first.displayName, 'thermal-model');
  assert.equal(first.source, 'directory');
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.pathSegment, second.pathSegment);
  assert.match(first.pathSegment, /^thermal-model-[a-f\d]{8}$/);
  const repeated = await identifyProject({ cwd: first.root, ...adapter });
  assert.equal(repeated.pathSegment, first.pathSegment);
  const replay = await identifyProject({ cwd: first.root, ...adapter, mappings: { [first.root]: first } });
  for (const field of ['id', 'name', 'pathSegment', 'displayName']) assert.equal(replay[field], first[field], field);
});

test('same local declaration names under different roots have distinct stable segments and replay unchanged', async () => {
  for (const [filename, declaration] of [
    ['package.json', '{"name":"app"}'],
    ['pyproject.toml', '[project]\nname="app"'],
    ['Cargo.toml', '[package]\nname="app"'],
  ]) {
    const adapter = virtualFiles({ [`/a/app/${filename}`]: declaration, [`/b/app/${filename}`]: declaration });
    const first = await identifyProject({ cwd: '/a/app', ...adapter });
    const second = await identifyProject({ cwd: '/b/app', ...adapter });
    assertSafeIdentity(first);
    assertSafeIdentity(second);
    assert.equal(first.name, 'app');
    assert.equal(second.name, 'app');
    assert.equal(first.displayName, 'app');
    assert.equal(first.source, filename);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.pathSegment, second.pathSegment);
    assert.match(first.pathSegment, /^app-[a-f\d]{8}$/);
    const repeated = await identifyProject({ cwd: first.root, ...adapter });
    assert.equal(repeated.pathSegment, first.pathSegment);
    const replay = await identifyProject({ cwd: first.root, ...virtualFiles(), mappings: { [first.root]: first } });
    for (const field of ['id', 'name', 'pathSegment', 'displayName']) assert.equal(replay[field], first[field], field);
  }
});

test('default workspaces and other generic directories require explicit project confirmation', async () => {
  for (const cwd of ['/work/default-workspace', '/work/workspace', '/tmp', '/work/TMP', '/work/temp', '/work/projects', '/']) {
    const result = await identifyProject({ cwd, ...virtualFiles() });
    assert.deepEqual(result, {
      id: null, name: null, root: cwd, source: 'unknown', needsConfirmation: true,
      reason: 'generic-or-unsafe-directory',
    });
  }
});

test('explicit package name may identify an otherwise generic workspace', async () => {
  const adapter = virtualFiles({ '/work/default-workspace/package.json': '{"name":"approved-project"}' });
  const result = await identifyProject({ cwd: '/work/default-workspace', ...adapter });
  assert.equal(result.needsConfirmation, false);
  assert.equal(result.name, 'approved-project');
});

test('matching mappings take priority, canonicalize target cwd and do not read files', async () => {
  const adapter = virtualFiles({ '/repos/widget/.git/config': new Error('must not be read') });
  const result = await identifyProject({
    cwd: '/repos/widget/src/./', ...adapter,
    mappings: { '/repos/widget/src': { id: 'chosen-project', name: 'Chosen Project', root: '/repos/widget' } },
  });
  assertSafeIdentity(result);
  assert.equal(result.id, 'chosen-project');
  assert.equal(result.name, 'chosen-project');
  assert.equal(result.displayName, 'Chosen Project');
  assert.equal(result.root, '/repos/widget');
  assert.equal(result.source, 'mapping');
  assert.deepEqual(adapter.reads, []);
});

test('replaying a complete Git project mapping preserves identity, displayName and hashed pathSegment', async () => {
  const adapter = virtualFiles({ '/repos/widget/.git/config': config('git@github.com:Team/Widget.git') });
  const first = await identifyProject({ cwd: '/repos/widget', ...adapter });
  const replayAdapter = virtualFiles({ '/repos/widget/.git': new Error('mapping must avoid reads') });
  const replay = await identifyProject({
    cwd: first.root, ...replayAdapter, mappings: { [first.root]: first },
  });
  assertSafeIdentity(replay);
  for (const field of ['id', 'name', 'pathSegment', 'displayName', 'root']) assert.equal(replay[field], first[field], field);
  assert.equal(replay.source, 'mapping');
  assert.deepEqual(replayAdapter.reads, []);
});

test('complete scoped package mappings retain the original displayName', async () => {
  const first = await identifyProject({ cwd: '/project', ...virtualFiles({ '/project/package.json': '{"name":"@Acme/Widget"}' }) });
  const replay = await identifyProject({ cwd: '/project', ...virtualFiles(), mappings: { '/project': first } });
  assertSafeIdentity(replay);
  for (const field of ['id', 'name', 'pathSegment', 'displayName']) assert.equal(replay[field], first[field], field);
  assert.equal(replay.displayName, '@Acme/Widget');
});

test('long Git path segments retain their hash and remain valid on mapping replay', async () => {
  for (const repository of ['widget'.repeat(30), '𠀀'.repeat(100)]) {
    const first = await identifyProject({ cwd: '/project', ...virtualFiles({ '/project/.git/config': config(`https://github.com/acme/${repository}.git`) }) });
    assertSafeIdentity(first);
    assert.match(first.pathSegment, /-[a-f\d]{8}$/);
    const replay = await identifyProject({ cwd: '/project', ...virtualFiles(), mappings: { '/project': first } });
    assertSafeIdentity(replay);
    for (const field of ['id', 'name', 'pathSegment', 'displayName']) assert.equal(replay[field], first[field], field);
  }
});

test('explicit mapping pathSegment must already be safe and is never silently normalized', async () => {
  for (const pathSegment of [
    null, 3, '', '..', '../escape', 'one/two', 'one\\two', 'bad\nname',
    'Uppercase', 'two words', 'a..b', 'a'.repeat(65), '%2e%2e',
  ]) {
    const adapter = virtualFiles();
    const result = await identifyProject({ cwd: '/project', ...adapter, mappings: { '/project': { name: 'safe', pathSegment } } });
    assert.equal(result.needsConfirmation, true, String(pathSegment));
    assert.equal(result.reason, 'invalid-mapping-path-segment');
    assert.deepEqual(adapter.reads, []);
  }
  const valid = await identifyProject({ cwd: '/project', ...virtualFiles(), mappings: {
    '/project': { name: 'safe', pathSegment: 'safe-12345678', displayName: 'Custom Project' },
  } });
  assert.equal(valid.pathSegment, 'safe-12345678');
  assert.equal(valid.displayName, 'Custom Project');
});

test('unsafe or empty stored displayName is rejected rather than discarded', async () => {
  for (const displayName of [null, 3, '', ' ', 'bad\nname', 'bad\u0000name', 'bad\u202ename']) {
    const result = await identifyProject({ cwd: '/project', ...virtualFiles(), mappings: { '/project': { name: 'safe', displayName } } });
    assert.equal(result.needsConfirmation, true, String(displayName));
    assert.equal(result.reason, 'invalid-mapping-display-name');
  }
});

test('name-only, id-only and root-only mapping objects are supported', async () => {
  const variants = [
    [{ name: 'explicit-name' }, 'explicit-name', 'local:/project/src', '/project/src'],
    [{ id: 'chosen.identity' }, 'chosen.identity', 'chosen.identity', '/project/src'],
    [{ root: '/project' }, 'project', 'local:/project', '/project'],
  ];
  for (const [mapping, name, id, root] of variants) {
    const result = await identifyProject({ cwd: '/project/src', ...virtualFiles(), mappings: { '/project/src': mapping } });
    assertSafeIdentity(result);
    assert.equal(result.name, name);
    assert.equal(result.id, id);
    assert.equal(result.root, root);
  }
});

test('Windows mappings keep their exact generated IDs and segments across replay', async () => {
  for (const root of ['C:\\work\\workspace', '\\\\host\\share\\workspace']) {
    const name = 'lab';
    for (const id of [`confirmed:${root}:${name}`, `local:${root}`]) {
      const mapping = { root, id, name, pathSegment: identitySegment(name, id) };
      const adapter = virtualFiles();
      const result = await identifyProject({ cwd: root, mappings: { [root]: mapping }, ...adapter });
      assert.equal(result.id, id);
      assert.equal(result.pathSegment, mapping.pathSegment);
      assert.deepEqual(adapter.reads, []);
    }
    for (const id of [`confirmed:${root}:other`, `local:${root}x`, 'a\\b']) {
      const result = await identifyProject({ cwd: root, mappings: { [root]: { root, id, name } }, ...virtualFiles() });
      assert.equal(result.reason, 'invalid-mapping-id');
    }
    const files = virtualFiles({ [path.win32.join(root, 'package.json')]: JSON.stringify({ name }) });
    const local = await identifyProject({ cwd: path.win32.join(root, 'src'), ...files });
    assert.equal(local.root, root);
    assert.equal((await identifyProject({ cwd: root, mappings: { [root]: local }, ...files })).id, local.id);
  }
});

test('invalid mappings fail closed, including path traversal and roots outside the target', async () => {
  for (const mapping of [
    {}, null, 'string', [], { name: '../escape' }, { name: 'one/two' }, { name: 'one\\two' },
    { name: '..' }, { name: 'bad\nname' }, { name: '%2e%2e' }, { name: 7 },
    { id: '' }, { id: '../escape' }, { id: 'secret\u0000id' }, { id: 'https://user:secret@host/owner/repo' },
    { name: 'safe', root: '/other' }, { name: 'safe', root: '/project/../other' },
    { name: 'safe', root: 'relative' }, { name: 'safe', root: '/project\u0000' },
  ]) {
    const adapter = virtualFiles({ '/project/.git/config': new Error('must not read after invalid mapping') });
    const result = await identifyProject({ cwd: '/project', ...adapter, mappings: { '/project': mapping } });
    assert.equal(result.needsConfirmation, true, JSON.stringify(mapping));
    assert.equal(result.id, null);
    assert.equal(result.root, '/project');
    assert.deepEqual(adapter.reads, []);
    assert.ok(result.reason.startsWith('invalid-mapping'));
    assert.doesNotMatch(JSON.stringify(result), /user:secret/);
  }
});

test('unmatched and inherited mappings do not override target identity', async () => {
  const mappings = Object.create({ '/project': { name: 'inherited' } });
  mappings['/elsewhere'] = { name: 'unrelated' };
  const result = await identifyProject({ cwd: '/project', ...virtualFiles(), mappings });
  assert.equal(result.source, 'directory');
  assert.equal(result.name, 'project');
});

test('unsafe declared names require confirmation rather than becoming filesystem paths', async () => {
  for (const name of ['../escape', '/absolute', 'one/two', 'one\\two', '..', 'bad\nname', '@scope/..', '@../escape']) {
    const adapter = virtualFiles({ '/project/package.json': JSON.stringify({ name }) });
    const result = await identifyProject({ cwd: '/project', ...adapter });
    assert.equal(result.needsConfirmation, true, name);
    assert.equal(result.reason, 'invalid-project-name');
    assert.equal(result.name, null);
  }
});

test('malformed JSON is not executed and unrelated TOML sections are ignored', async () => {
  const adapter = virtualFiles({
    '/project/package.json': '{ malformed JSON',
    '/project/pyproject.toml': '[tool.poetry]\nname="wrong"',
    '/project/Cargo.toml': '[package]\nname="correct"',
  });
  assert.equal((await identifyProject({ cwd: '/project', ...adapter })).name, 'correct');
});

test('only ENOENT is missing; permission and all other adapter failures propagate unchanged', async () => {
  for (const code of ['EACCES', 'EPERM', 'EIO', 'ENOTDIR', 'EISDIR', 'FS_NOT_FOUND']) {
    const failure = Object.assign(new Error('injected read failure'), { code });
    const adapter = virtualFiles({ '/project/.git': failure });
    await assert.rejects(identifyProject({ cwd: '/project', ...adapter }), (error) => error === failure);
    assert.deepEqual(adapter.reads, ['/project/.git']);
  }
});

test('permissions also propagate from remote config, commondir and manifests', async () => {
  const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  for (const files of [
    { '/project/.git/config': failure },
    { '/project/.git': 'gitdir: /metadata\n', '/metadata/commondir': failure },
    { '/project/.git': 'gitdir: /metadata\n', '/metadata/config': failure },
    { '/project/package.json': failure },
    { '/project/pyproject.toml': failure },
    { '/project/Cargo.toml': failure },
  ]) await assert.rejects(identifyProject({ cwd: '/project', ...virtualFiles(files) }), (error) => error === failure);
});

test('invalid adapter return values and invalid options are rejected', async () => {
  await assert.rejects(identifyProject({ cwd: '/project', ...virtualFiles({ '/project/.git': undefined }) }), TypeError);
  for (const cwd of ['', 'relative/path', '/project\n']) {
    await assert.rejects(identifyProject({ cwd, ...virtualFiles() }), TypeError);
  }
  await assert.rejects(identifyProject({ cwd: '/project', readText: null }), TypeError);
  await assert.rejects(identifyProject({ cwd: '/project', ...virtualFiles(), mappings: [] }), TypeError);
});
