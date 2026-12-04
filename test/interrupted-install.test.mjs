// Built-artifact coverage for interruptions at a file effect, through Prepare and Apply. The packed consumer test
// proves the public behaviour separately, using the installed package and a crash triggered by a recipe step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, listManagedSelections, prepare, prepareManagedRemoval } from '../dist/core/engine-api.js';
import { readReceipt as storedRecord, recordOf, receiptText } from './fixtures/ownership-receipt.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'aih-interrupted-'));
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
before(() => { const home = join(scratch, 'home'); mkdirSync(home); process.env.HOME = home; process.env.USERPROFILE = home; });
after(() => { for (const [key, value] of Object.entries(previous)) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
} rmSync(scratch, { recursive: true, force: true }); });

const sha256 = value => createHash('sha256').update(value).digest('hex');
/** A receipt's member key for a file: Windows paths are case-insensitive, so Core keys them in lower case there. */
const keyOf = path => process.platform === 'win32' ? path.toLowerCase() : path;
const FILES = { 'SKILL.md': 'Take notes.\n', LICENSE: 'MIT\n', 'reference.md': 'Reference.\n' };
const literal = value => ({ literal: value });
const file = (id, name, requires, checks, root) => ({ id, purpose: `Write ${name}`, kind: 'file.write', scope: root === 'project' ? 'project' : 'user',
  target: { root, segments: [literal('notes'), literal(name)] }, content: literal(FILES[name]), requires, checks });
/**
 * A described selection of three files under `root` (`project`, or the user-scope Core content root `userState`);
 * `fail` makes the check after LICENSE fail, so Apply stops before reference.md.
 */
const policy = (fail, root = 'project') => ({ schema: 'urn:aihq:core:execution-policy:1.4.0', mode: 'vibe', selections: [{ id: 'notes', managementId: 'notes-managed',
  scope: root === 'project' ? 'project' : 'user', configuration: {}, requires: [], recipe: { inline: { schema: 'urn:aihq:core:recipe:1.0.0', id: 'notes', description: 'Notes',
    inputs: {}, materials: [], targets: [root === 'project' ? 'project' : 'user'], prerequisites: [], operations: [file('skill', 'SKILL.md', [], [], root),
      file('licence', 'LICENSE', ['skill'], ['gate'], root), file('reference', 'reference.md', ['licence'], [], root)],
    checks: [{ id: 'gate', purpose: 'Gate', kind: 'process.exit', executable: { name: process.execPath }, args: [literal('-e'), literal(`process.exit(${fail ? 5 : 0})`)],
      cwd: { root: 'project', segments: [] }, env: {}, acceptedExitCodes: [0], timeoutMs: 20000, maxOutputBytes: 1024 }] } },
  item: { framework: 'f', itemId: 'notes', contentSha256: sha256('c'), behaviourSha256: sha256('b') }, tool: 'claude', name: 'Notes', kind: 'skill',
  origins: [{ reasonIncluded: 'chosen' }] }] });
const approve = review => ({ approved: true, origin: 'automation', reviewDigest: review.reviewDigest });
async function install(project, fail = false, root = 'project') {
  const prepared = await prepare({ useCase: 'policy', policy: policy(fail, root), target: { project } }, { logging: 'off' });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
  return { prepared, result: await apply(prepared.prepared, approve(prepared.review), { logging: 'off' }) };
}
const state = () => join(process.env.HOME, '.aih', 'core');
const receiptPath = project => join(state(), 'ownership', `${sha256(project)}.json`);
const readReceipt = project => storedRecord(receiptPath(project));
const row = async (project, scope = 'project') => (await listManagedSelections({ target: { project }, scope, format: 'urn:aihq:core:managed-inventory-result:1.1.0' }))
  .selections.find(entry => entry.managementId === 'notes-managed');
const identity = path => { const stats = lstatSync(path, { bigint: true }); return `${stats.dev}:${stats.ino}`; };
/** Plant what a crash right after reference.md's commit leaves: its write-ahead entry naming the published file. */
function plant(receiptFile, owner, fileIdentity, stage) {
  const receipt = recordOf(readFileSync(receiptFile, 'utf8'));
  const id = Object.keys(receipt.items)[0];
  assert.equal(receipt.items[id].installState, 'interrupted');
  assert.equal(receipt.items[id].pending, undefined, 'a completed effect leaves no pending member');
  receipt.items[id].pending = [{ key: 'notes/reference.md', descriptor: owner.descriptor, owner, identity: fileIdentity, ...(stage ? { stage } : {}) }];
  writeFileSync(receiptFile, receiptText(receipt));
  return id;
}
const project = name => { const path = join(scratch, name); mkdirSync(path); return realpathSync.native(path); };

test('a crash between a file effect and its custody is settled from the target: written members count, anything else does not', async () => {
  // The custody reference.md would publish, taken from a completed install of the same selection elsewhere.
  const reference = project('reference');
  assert.equal((await install(reference)).result.completion, 'complete');
  const owner = readReceipt(reference).members['notes/reference.md'];
  assert.ok(owner?.claims?.length);

  // `written`: the effect published the file; `absent`: it never did; `different`: the person's bytes are there;
  // `copied`: the file was absent when first read and the person later wrote the same bytes, which never counts.
  for (const [name, bytes, written] of [['written', FILES['reference.md'], true], ['absent', null, false], ['different', 'Mine.\n', false],
    ['copied', FILES['reference.md'], false]]) {
    const target = project(name);
    const { result } = await install(target, true);
    assert.equal(result.completion, 'incomplete');
    const path = join(target, 'notes', 'reference.md');
    if (name === 'written') writeFileSync(path, bytes);
    const id = plant(receiptPath(target), owner, name === 'written' ? identity(path) : '1:1');
    if (name === 'copied') assert.deepEqual((await row(target)).members.map(member => basename(member.path)), ['LICENSE', 'SKILL.md']);
    if (bytes !== null && name !== 'written') writeFileSync(path, bytes);

    const listed = await row(target);
    assert.equal(listed.installState, 'interrupted');
    assert.deepEqual(listed.members.map(member => basename(member.path)),
      written ? ['LICENSE', 'SKILL.md', 'reference.md'] : ['LICENSE', 'SKILL.md'], name);
    assert.ok(listed.members.every(member => member.fileState === 'matches'));

    const finish = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target } }, { logging: 'off' });
    const effect = finish.review.operations.find(operation => operation.id === 'notes/reference').effects;
    assert.equal(effect, written ? 'already-satisfied' : bytes === null ? 'create-file' : name === 'copied' ? 'already-satisfied' : 'conflict', name);
    if (name === 'different') {
      assert.equal(finish.status, 'partial');
      assert.equal(readFileSync(path, 'utf8'), 'Mine.\n');
      continue;
    }
    const finished = await apply(finish.prepared, approve(finish.review), { logging: 'off' });
    assert.equal(finished.completion, 'complete', JSON.stringify(finished.diagnostics));
    const done = readReceipt(target);
    // The person's copy stays theirs: matching unowned bytes are never adopted without a reviewed adoption.
    assert.deepEqual(Object.keys(done.members).sort(), (name === 'copied' ? ['notes/LICENSE', 'notes/SKILL.md'] : ['notes/LICENSE', 'notes/SKILL.md', 'notes/reference.md']).map(keyOf).sort());
    assert.equal(done.items[id].installState, undefined);
    assert.equal(done.items[id].pending, undefined);
    assert.equal((await row(target)).installState, 'complete');
  }
});

test('a crash between publishing a new file and removing its staged name is finished by the next Prepare or removal, and only then', async () => {
  const reference = project('staged-reference');
  assert.equal((await install(reference)).result.completion, 'complete');
  const owner = readReceipt(reference).members[keyOf('notes/reference.md')];
  const staged = '.aih-owned-file.4242.00000000-0000-4000-8000-000000000000.tmp';
  // A new file is published by linking its staged file to the final name, then removing the staged name. `finish` and
  // `remove` stop between the two. `foreign`: the second name is not one Core makes. `unrecorded`: the receipt holds no
  // pending write of that file. `third`: the file has one more name besides. Each keeps the refusal and every name.
  for (const name of ['finish', 'remove', 'recorded-directory', 'foreign', 'unrecorded', 'third']) {
    const target = project(`staged-${name}`);
    assert.equal((await install(target, true)).result.completion, 'incomplete');
    const path = join(target, 'notes', 'reference.md');
    writeFileSync(path, FILES['reference.md'], { mode: 0o600 });
    const directory = name === 'recorded-directory' ? '.aih-owned-stage.4242.00000000-0000-4000-8000-000000000000' : '';
    if (directory) mkdirSync(join(target, 'notes', directory));
    const second = join(target, 'notes', directory, name === 'foreign' ? 'reference-copy.md' : staged);
    linkSync(path, second);
    if (name === 'third') linkSync(path, join(target, 'notes', 'reference-copy.md'));
    const published = identity(path);
    plant(receiptPath(target), owner, name === 'unrecorded' ? '1:1' : published,
      directory ? { name: directory, identity: identity(dirname(second)), file: staged } : undefined);
    const names = () => lstatSync(path, { bigint: true }).nlink;
    if (name === 'foreign' || name === 'unrecorded' || name === 'third') {
      const refused = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target } }, { logging: 'off' });
      assert.deepEqual([refused.status, refused.diagnostics.map(item => item.reason)], ['invalid', ['unsafe-path']], name);
      assert.deepEqual([existsSync(second), names()], [true, name === 'third' ? 3n : 2n], name);
      continue;
    }
    if (name === 'remove') {
      const removal = await prepareManagedRemoval({ target: { project: target }, managementId: 'notes-managed', scope: 'project', mode: 'vibe' }, { logging: 'off' });
      assert.equal(removal.preparation.status, 'ready', JSON.stringify(removal.preparation.diagnostics));
      assert.deepEqual([existsSync(second), names(), identity(path)], [false, 1n, published]);
      assert.equal((await apply(removal.preparation.prepared, approve(removal.preparation.review), { logging: 'off' })).completion, 'complete');
      assert.equal(await row(target), undefined);
      for (const file of Object.keys(FILES)) assert.equal(existsSync(join(target, 'notes', file)), false, file);
      continue;
    }
    const finish = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target } }, { logging: 'off' });
    assert.equal(finish.status, 'ready', JSON.stringify(finish.diagnostics));
    assert.deepEqual([existsSync(second), names(), identity(path)], [false, 1n, published]);
    if (directory) assert.equal(existsSync(dirname(second)), false);
    assert.equal(finish.review.operations.find(operation => operation.id === 'notes/reference').effects, 'already-satisfied');
    assert.equal((await apply(finish.prepared, approve(finish.review), { logging: 'off' })).completion, 'complete');
    assert.ok(readReceipt(target).members[keyOf('notes/reference.md')]);
    assert.equal((await row(target)).installState, 'complete');
  }
});

function interruptWrite(target, phase, staging = '', document = policy(false)) {
  const member = join(target, 'notes', 'SKILL.md');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/staged-install-host.mjs', import.meta.url)), member, phase,
    JSON.stringify({ useCase: 'policy', policy: document, target: { project: target } }), staging],
  { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.ifError(child.error);
  assert.ok(child.signal === 'SIGKILL' || process.platform === 'win32' && child.status !== 0, child.stderr);
  assert.ok(child.stdout, child.stderr);
  const stopped = JSON.parse(child.stdout);
  assert.equal(stopped.phase, phase);
  return stopped.path;
}

for (const phase of ['before-publication', 'after-publication']) test(`an interrupted file write ${phase} leaves no staged copy after a reviewed finish`, async () => {
  const target = project(`interrupted-${phase}`);
  const folder = join(target, 'notes');
  const member = join(folder, 'SKILL.md');
  const userFile = '.aih-owned-file.4242.00000000-0000-4000-8000-000000000000.tmp';
  mkdirSync(folder);
  writeFileSync(join(folder, userFile), FILES['SKILL.md']);
  const stage = interruptWrite(target, phase);
  const published = phase === 'after-publication';
  assert.equal(existsSync(member), published);
  assert.equal(readFileSync(stage, 'utf8'), FILES['SKILL.md']);
  if (!published) assert.deepEqual((await row(target)).members, []);
  const publishedIdentity = published ? identity(member) : null;

  const { prepared, result } = await install(target);
  assert.equal(prepared.review.operations.find(operation => operation.id === 'notes/skill').effects, published ? 'already-satisfied' : 'create-file');
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.deepEqual(readdirSync(folder).sort(), [...Object.keys(FILES), userFile].sort());
  assert.equal(readFileSync(join(folder, userFile), 'utf8'), FILES['SKILL.md']);
  assert.equal(readFileSync(member, 'utf8'), FILES['SKILL.md']);
  if (published) assert.equal(identity(member), publishedIdentity);
});

async function holdStagedFile(path) {
  const { windowsPowerShell } = await import('../dist/core/internal/system-root.js');
  const child = spawn(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference='Stop'
    $file=[System.IO.File]::Open($env:AIHQ_TEST_STAGE,'Open','Read','ReadWrite')
    try {
      [Console]::Out.WriteLine('holding'); [Console]::Out.Flush()
      [Console]::In.ReadLineAsync().Wait(30000) | Out-Null
    } finally { $file.Dispose() }
  `], { env: { ...process.env, AIHQ_TEST_STAGE: path }, windowsHide: true });
  const exited = once(child, 'exit');
  try {
    const opened = await Promise.race([
      once(child.stdout, 'data').then(([data]) => data.toString().trim()),
      exited.then(([status]) => { throw new Error(`The file holder exited before opening the stage (${status})`); }),
    ]);
    assert.equal(opened, 'holding');
  } catch (error) { child.kill(); await exited.catch(() => {}); throw error; }
  return async () => { child.stdin.end('\n'); assert.deepEqual(await exited, [0, null]); };
}

test('Prepare retries a brief sharing failure while releasing an interrupted stage', async () => {
  const target = project('briefly-busy-stage');
  const stage = interruptWrite(target, 'before-publication');
  const unlink = fs.unlinkSync;
  let attempts = 0;
  fs.unlinkSync = path => {
    if (path === stage && ++attempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    const { prepared, result } = await install(target);
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
    assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
    assert.equal(attempts, 2);
    assert.deepEqual(readdirSync(dirname(stage)).sort(), Object.keys(FILES).sort());
  } finally { fs.unlinkSync = unlink; syncBuiltinESMExports(); }
});

for (const action of ['Prepare', 'Apply']) test(`${action} keeps the receipt when a Windows reader still holds the staged file`, { skip: process.platform !== 'win32' }, async () => {
  const target = project(`busy-stage-${action.toLowerCase()}`);
  const stage = interruptWrite(target, 'before-publication');
  const originalReceipt = readFileSync(receiptPath(target));
  const request = { useCase: 'policy', policy: policy(false), target: { project: target } };
  let ready;
  if (action === 'Apply') {
    // Prepare may read during a live writer. The next Apply takes over only after that writer leaves.
    const lock = join(state(), `lock-${sha256(target)}`);
    const holder = join(lock, 'holder.json');
    writeFileSync(holder, JSON.stringify({ pid: process.pid, host: hostname() }));
    ready = await prepare(request, { logging: 'off' });
    assert.equal(ready.status, 'ready', JSON.stringify(ready.diagnostics));
    rmSync(holder);
    rmdirSync(lock);
  }
  const release = await holdStagedFile(stage);
  try {
    if (ready) {
      const refused = await apply(ready.prepared, approve(ready.review), { logging: 'off' });
      assert.equal(refused.completion, 'rejected', JSON.stringify(refused.diagnostics));
      assert.equal(refused.diagnostics[0]?.reason, 'staging-cleanup-pending');
    } else {
      const blocked = await prepare(request, { logging: 'off' });
      assert.equal(blocked.status, 'blocked', JSON.stringify(blocked.diagnostics));
      assert.equal(blocked.prepared, undefined);
      assert.equal(blocked.diagnostics[0]?.reason, 'staging-cleanup-pending');
    }
    assert.deepEqual(readFileSync(receiptPath(target)), originalReceipt);
    assert.equal(readFileSync(stage, 'utf8'), FILES['SKILL.md']);
    assert.equal(existsSync(join(dirname(stage), 'SKILL.md')), false);
  } finally { await release(); }
  const { result } = await install(target);
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.deepEqual(readdirSync(dirname(stage)).sort(), Object.keys(FILES).sort());
});

test('when delete-on-close staging is unavailable, a stop before the identity was recorded leaves an empty placeholder', async () => {
  const target = project('before-file-identity');
  const stage = interruptWrite(target, 'before-file-identity', 'fallback');
  const placeholder = identity(stage);
  assert.equal(readFileSync(stage, 'utf8'), '');
  assert.deepEqual((await row(target)).members, []);
  const { prepared, result } = await install(target);
  assert.equal(prepared.review.operations.find(operation => operation.id === 'notes/skill').effects, 'create-file');
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.equal(readFileSync(join(target, 'notes', 'SKILL.md'), 'utf8'), FILES['SKILL.md']);
  assert.equal(readFileSync(stage, 'utf8'), '');
  assert.equal(identity(stage), placeholder);
});

test('a reviewed finish preserves an unknown empty file at the exact reserved staging path', async () => {
  const target = project('unrecorded-empty-replacement');
  const stage = interruptWrite(target, 'before-file-identity', 'fallback');
  const original = identity(stage);
  renameSync(stage, join(target, 'original-empty-file'));
  writeFileSync(stage, '', { flag: 'wx' });
  const unowned = identity(stage);
  assert.notEqual(unowned, original);
  const { result } = await install(target);
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.ok(existsSync(stage), 'recovery must preserve an empty file with no recorded identity');
  assert.equal(readFileSync(stage, 'utf8'), '');
  assert.equal(identity(stage), unowned);
});

for (const mode of [0o600, 0o400]) test(`Windows removes the unrecorded staging name when the installer is killed (${mode === 0o400 ? 'read-only' : 'writable'} file)`, { skip: process.platform !== 'win32' }, async () => {
  const target = project(`windows-before-file-identity-${mode.toString(8)}`);
  const folder = join(target, 'notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'unrelated.txt'), 'Keep me.\n');
  const document = policy(false);
  document.selections[0].recipe.inline.operations[0].mode = mode;
  const stage = interruptWrite(target, 'before-file-identity', '', document);
  assert.equal(existsSync(stage), false, 'no unrecorded staging name survives a process kill');
  assert.deepEqual(readdirSync(folder), ['unrelated.txt']);
  const prepared = await prepare({ useCase: 'policy', policy: document, target: { project: target } }, { logging: 'off' });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
  const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off' });
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.deepEqual(readdirSync(folder).sort(), [...Object.keys(FILES), 'unrelated.txt'].sort());
  assert.equal(readFileSync(join(folder, 'unrelated.txt'), 'utf8'), 'Keep me.\n');
  assert.equal(lstatSync(join(folder, 'SKILL.md')).mode & 0o200, mode & 0o200);
});

test('Windows keeps exactly the recorded link when the installer is killed during staging handoff', { skip: process.platform !== 'win32' }, async () => {
  const target = project('windows-staging-handoff');
  const folder = join(target, 'notes');
  const stage = interruptWrite(target, 'after-staging-handoff');
  assert.equal(readFileSync(stage, 'utf8'), '');
  assert.deepEqual(readdirSync(folder), [basename(stage)]);
  assert.equal(lstatSync(stage, { bigint: true }).nlink, 1n);
  const { result } = await install(target);
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.deepEqual(readdirSync(folder).sort(), Object.keys(FILES).sort());
});

test('Windows creates and replaces managed files with the same inherited ACL as a file opened in the destination', { skip: process.platform !== 'win32' }, async () => {
  const { windowsPowerShell } = await import('../dist/core/internal/system-root.js');
  const target = project('windows-inherited-acl');
  const folder = join(target, 'notes');
  mkdirSync(folder);
  const acl = (script, paths = []) => {
    const result = spawnSync(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], {
      env: { ...process.env, AIHQ_TEST_ACL_FOLDER: folder, AIHQ_TEST_ACL_FILES: JSON.stringify(paths) }, encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // A direct-child file ACE is lost if the writer creates the inode under a different parent or another subdirectory.
  acl(`$folder=$env:AIHQ_TEST_ACL_FOLDER
    $acl=[System.IO.Directory]::GetAccessControl($folder)
    $sid=New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-12121212-13131313-14141414-1234')
    $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'Read','ObjectInherit','NoPropagateInherit','Allow')
    $acl.AddAccessRule($rule)
    [System.IO.Directory]::SetAccessControl($folder,$acl)`);
  const baseline = join(folder, 'baseline.txt');
  const replaced = join(folder, 'SKILL.md');
  writeFileSync(baseline, 'Control.\n');
  writeFileSync(replaced, 'Previous bytes.\n');
  const prepared = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target },
    resolutions: [{ selectionId: 'notes', operationId: 'skill', choice: 'replace', observedSha256: sha256('Previous bytes.\n') }] }, { logging: 'off' });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
  assert.equal(prepared.review.operations.find(operation => operation.id === 'notes/skill').effects, 'replace-file');
  const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off' });
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.equal(readFileSync(replaced, 'utf8'), FILES['SKILL.md']);

  const rows = acl(`foreach($file in (ConvertFrom-Json $env:AIHQ_TEST_ACL_FILES)) {
    $acl=[System.IO.File]::GetAccessControl($file)
    [Console]::WriteLine($acl.GetSecurityDescriptorSddlForm('Owner,Access'))
  }`, [baseline, replaced, join(folder, 'LICENSE')]).split(/\r?\n/);
  assert.match(rows[0], /S-1-5-21-12121212-13131313-14141414-1234/);
  assert.deepEqual(rows.slice(1), [rows[0], rows[0]]);
  assert.deepEqual(readdirSync(folder).sort(), [...Object.keys(FILES), basename(baseline)].sort());
});

test('a reviewed finish leaves an unowned replacement even when it uses the exact staged name and bytes', async () => {
  const target = project('staged-replacement');
  const stage = interruptWrite(target, 'before-publication');
  const moved = join(dirname(dirname(stage)), 'moved.md');
  renameSync(stage, moved);
  writeFileSync(stage, FILES['SKILL.md']);
  const unowned = identity(stage);
  const { result } = await install(target);
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  assert.equal(readFileSync(stage, 'utf8'), FILES['SKILL.md']);
  assert.equal(identity(stage), unowned);
  assert.equal(readFileSync(moved, 'utf8'), FILES['SKILL.md']);
});

test('an interrupted user-scope install in Core content is found, settled, finished and removed', async () => {
  const target = project('user-scope');
  const ownership = join(state(), 'ownership');
  const before = new Set(existsSync(ownership) ? readdirSync(ownership) : []);
  const { result } = await install(target, true, 'userState');
  assert.equal(result.completion, 'incomplete');
  const receiptFile = readdirSync(ownership).filter(name => !before.has(name) && /^[a-f0-9]{64}\.json$/.test(name))
    .map(name => join(ownership, name)).find(file => recordOf(readFileSync(file, 'utf8')).items);
  const content = JSON.parse(readFileSync(receiptFile, 'utf8')).target;
  assert.match(content, /content[\\/][a-f0-9]{64}$/);
  const listed = await row(target, 'user');
  assert.deepEqual([listed.installState, listed.members.map(member => basename(member.path))], ['interrupted', ['LICENSE', 'SKILL.md']]);
  // A crash right after reference.md was published in the content root: its custody is SKILL.md's, for that file.
  const skill = recordOf(readFileSync(receiptFile, 'utf8')).members[keyOf('notes/SKILL.md')];
  const owner = { ...skill, sha256: sha256(FILES['reference.md']), descriptor: { ...skill.descriptor, path: 'notes/reference.md' } };
  const path = join(content, 'notes', 'reference.md');
  writeFileSync(path, FILES['reference.md'], { mode: 0o600 });
  plant(receiptFile, owner, identity(path));
  assert.deepEqual((await row(target, 'user')).members.map(member => [basename(member.path), member.fileState]),
    [['LICENSE', 'matches'], ['SKILL.md', 'matches'], ['reference.md', 'matches']]);
  // The run also stopped before removing the staged name: the next Prepare finishes that in the content root too.
  const staged = join(content, 'notes', '.aih-owned-file.4242.00000000-0000-4000-8000-000000000000.tmp');
  linkSync(path, staged);
  const finish = await prepare({ useCase: 'policy', policy: policy(false, 'userState'), target: { project: target } }, { logging: 'off' });
  assert.equal(finish.status, 'ready', JSON.stringify(finish.diagnostics));
  assert.deepEqual([existsSync(staged), lstatSync(path, { bigint: true }).nlink], [false, 1n]);
  assert.equal(finish.review.operations.find(operation => operation.id === 'notes/reference').effects, 'already-satisfied');
  assert.equal((await apply(finish.prepared, approve(finish.review), { logging: 'off' })).completion, 'complete');
  assert.equal((await row(target, 'user')).installState, 'complete');
  const removal = await prepareManagedRemoval({ target: { project: target }, managementId: 'notes-managed', scope: 'user', mode: 'vibe' }, { logging: 'off' });
  assert.equal(removal.preparation.status, 'ready', JSON.stringify(removal.preparation.diagnostics));
  assert.equal((await apply(removal.preparation.prepared, approve(removal.preparation.review), { logging: 'off' })).completion, 'complete');
  assert.equal(await row(target, 'user'), undefined);
  for (const name of Object.keys(FILES)) assert.equal(existsSync(join(content, 'notes', name)), false, name);
});

test('a pending owner must belong to its item, or the receipt is not trusted', async () => {
  const target = project('foreign');
  await install(target, true);
  const receipt = readReceipt(target);
  const id = Object.keys(receipt.items)[0];
  const owner = { ...receipt.members[keyOf('notes/SKILL.md')], claims: [{ managementId: 'other', scope: 'project', sets: [], requires: [] }] };
  receipt.items[id].pending = [{ key: 'notes/SKILL.md', descriptor: owner.descriptor, owner }];
  writeFileSync(receiptPath(target), receiptText(receipt));
  const listed = await listManagedSelections({ target: { project: target }, scope: 'project', format: 'urn:aihq:core:managed-inventory-result:1.1.0' });
  assert.equal(listed.status, 'incomplete');
  assert.equal(listed.diagnostics[0].reason, 'ownership-unverifiable');
});

test('an undescribed selection records no item facts, in the one receipt format', async () => {
  const target = project('undescribed');
  const { item: _item, tool: _tool, name: _name, kind: _kind, origins: _origins, ...bare } = policy(false).selections[0];
  const document = { ...policy(false), schema: 'urn:aihq:core:execution-policy:1.3.0', selections: [bare] };
  const prepared = await prepare({ useCase: 'policy', policy: document, target: { project: target } }, { logging: 'off' });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
  const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off' });
  assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  const receipt = readReceipt(target);
  assert.equal(receipt.items, undefined);
  assert.equal(receipt.schema, 'urn:aihq:core:receipt:0.1.0');
});

test('a lock left by a process that no longer runs on this host, or an empty leftover, is reclaimed; any other lock is kept', async () => {
  const target = project('locks');
  const lock = join(state(), `lock-${sha256(target)}`);
  mkdirSync(state(), { recursive: true, mode: 0o700 });
  const ended = spawnSync(process.execPath, ['-e', '0']).pid;
  const longAgo = new Date(Date.now() - 3_600_000);
  // A guarded case: another reclaimer holds the guard, so this run does not race it. A stale empty guard is a leftover.
  // A kept lock is waited on until the run's signal ends the wait.
  for (const [holder, reclaimed, guarded, stale] of [[{ pid: ended, host: hostname() }, true], [{ pid: process.ppid, host: hostname() }, false],
    [{ pid: ended, host: `${hostname()}-elsewhere` }, false], [null, false], [null, true, false, 'lock'],
    [{ pid: ended, host: hostname() }, false, true], [{ pid: ended, host: hostname() }, true, true, 'guard']]) {
    rmSync(join(target, 'notes'), { recursive: true, force: true });
    mkdirSync(lock, { mode: 0o700 });
    if (guarded) mkdirSync(`${lock}.reclaim`, { mode: 0o700 });
    if (holder) writeFileSync(join(lock, 'holder.json'), JSON.stringify(holder), { mode: 0o600 });
    if (stale === 'lock') utimesSync(lock, longAgo, longAgo);
    if (stale === 'guard') utimesSync(`${lock}.reclaim`, longAgo, longAgo);
    const prepared = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target } }, { logging: 'off' });
    const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off', ...(reclaimed ? {} : { signal: AbortSignal.timeout(1500) }) });
    assert.equal(result.completion === 'complete', reclaimed, JSON.stringify([holder, result.completion, result.diagnostics]));
    assert.equal(existsSync(lock), !reclaimed, 'a reclaimed lock is released after the run; a kept lock stays');
    if (guarded && !stale) rmdirSync(`${lock}.reclaim`);
    assert.equal(existsSync(`${lock}.reclaim`), false, 'no reclaim guard is left behind');
    if (!reclaimed) { rmSync(join(lock, 'holder.json'), { force: true }); rmdirSync(lock); }
    else {
      const removal = await prepare({ useCase: 'policy', policy: { schema: 'urn:aihq:core:execution-policy:1.4.0', mode: 'vibe', selections: [],
        removals: [{ managementId: 'notes-managed', scope: 'project' }] }, target: { project: target } }, { logging: 'off' });
      assert.equal((await apply(removal.prepared, approve(removal.review), { logging: 'off' })).completion, 'complete');
    }
  }
});

test('an Apply waits while another process holds the lock, then runs once it is released', async () => {
  const target = project('lock-wait');
  const lock = join(state(), `lock-${sha256(target)}`);
  mkdirSync(state(), { recursive: true, mode: 0o700 });
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, 'holder.json'), JSON.stringify({ pid: process.ppid, host: hostname() }), { mode: 0o600 });
  const prepared = await prepare({ useCase: 'policy', policy: policy(false), target: { project: target } }, { logging: 'off' });
  const release = setTimeout(() => { rmSync(join(lock, 'holder.json')); rmdirSync(lock); }, 500);
  try {
    const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off' });
    assert.equal(result.completion, 'complete', JSON.stringify(result.diagnostics));
  } finally { clearTimeout(release); }
  assert.equal(existsSync(lock), false);
});

test('the identity a write announces before publishing is the published file\'s', async () => {
  const { OwnedFileTransaction } = await import('../dist/core/internal/owned-file-transaction.js');
  const root = project('staged');
  const tx = new OwnedFileTransaction(root, { label: 'test', maxFileBytes: 1024, contentDirectoryMode: 0o700, stateDirectoryMode: 0o700,
    statePaths: new Set(), assertOwnedPath() {}, assertResolvedSegments() {} });
  for (const expect of [{ absent: true }, { sha256: sha256('one') }]) {
    const announced = [];
    tx.commit([{ action: 'write', path: 'file.txt', mode: 0o600, contents: Buffer.from(expect.absent ? 'one' : 'two'), expect,
      ...(expect.absent ? {} : { prior: Buffer.from('one') }) }],
      (path, staged) => { announced.push([path, staged, existsSync(join(root, 'file.txt')) && readFileSync(join(root, 'file.txt'), 'utf8')]); });
    assert.deepEqual(announced, [['file.txt', identity(join(root, 'file.txt')), expect.absent ? false : 'one']], 'announced before the destination changed');
  }
  // A throwing announcement leaves the destination untouched.
  assert.throws(() => tx.commit([{ action: 'write', path: 'file.txt', mode: 0o600, contents: Buffer.from('three'), expect: { sha256: sha256('two') }, prior: Buffer.from('two') }],
    () => { throw new Error('write-ahead failed'); }));
  assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'two');
  assert.deepEqual(readdirSync(root), ['file.txt']);
});

test('a staged name is released only beside a final name that is not itself named like a staged file', async () => {
  const { releaseStagedName } = await import('../dist/core/internal/owned-file-transaction.js');
  const root = project('staged-names');
  const [first, second] = ['1', '2'].map(n => `.aih-owned-file.${n}.00000000-0000-4000-8000-00000000000${n}.tmp`);
  // A target named like a staged file, whose other name is the person's: neither name goes.
  writeFileSync(join(root, first), 'theirs'); linkSync(join(root, first), join(root, 'mine.txt'));
  assert.equal(releaseStagedName(root, first, identity(join(root, first))), false);
  // The ordinary case beside it: the staged name goes and the final name stays.
  writeFileSync(join(root, 'final.txt'), 'ours'); linkSync(join(root, 'final.txt'), join(root, second));
  assert.equal(releaseStagedName(root, 'final.txt', identity(join(root, 'final.txt'))), true);
  assert.deepEqual(readdirSync(root).sort(), [first, 'final.txt', 'mine.txt'].sort());
});

test('a run whose process ran is incomplete, not rejected, when a later step stops it', async () => {
  const target = project('process-then-stale');
  writeFileSync(join(target, 'kept.txt'), 'same\n');
  // The process changes a file the next, already-satisfied step reviewed, so that step finds its review stale.
  const document = { schema: 'urn:aihq:core:execution-policy:1.4.0', mode: 'vibe', selections: [{ id: 'run', managementId: 'run-managed', scope: 'project',
    configuration: {}, requires: [], recipe: { inline: { schema: 'urn:aihq:core:recipe:1.0.0', id: 'run', description: 'Run', inputs: {}, materials: [],
      targets: ['project'], prerequisites: [], checks: [], operations: [
        { id: 'touch', purpose: 'Change a file', kind: 'process.run', scope: 'project', requires: [], checks: [], executable: { name: process.execPath },
          args: [literal('-e'), literal("require('node:fs').writeFileSync('kept.txt', 'changed\\n')")], cwd: { root: 'project', segments: [] }, env: {},
          timeoutMs: 20000, maxOutputBytes: 1024, acceptedExitCodes: [0], effects: ['Changes kept.txt'] },
        { id: 'kept', purpose: 'Keep a file', kind: 'file.write', scope: 'project', requires: ['touch'], checks: [],
          target: { root: 'project', segments: [literal('kept.txt')] }, content: literal('same\n') }] } } }] };
  const prepared = await prepare({ useCase: 'policy', policy: document, target: { project: target } }, { logging: 'off' });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared.diagnostics));
  assert.equal(prepared.review.operations.find(operation => operation.id === 'run/kept').effects, 'already-satisfied');
  const result = await apply(prepared.prepared, approve(prepared.review), { logging: 'off' });
  assert.equal(result.operations[0].application, 'applied');
  assert.equal(result.completion, 'incomplete', JSON.stringify(result.diagnostics));
  assert.equal(readFileSync(join(target, 'kept.txt'), 'utf8'), 'changed\n');
});
