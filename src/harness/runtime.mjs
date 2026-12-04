import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isProxy } from 'node:util/types';
import tls from 'node:tls';
import { contractSupport, helperMetadata, repairIndex, targets } from './contracts.mjs';
import { clientGuidanceTargets, deriveGuidance } from './guidance.mjs';
import { validateSuppliedCa, composeExistingTrust } from './ca.mjs';
import { candidateOrigins, selectTrustCandidateWith } from './candidate.mjs';
import { userToolsRepair } from './user-trust-definitions.mjs';
import { userToolsRecipe, renderUserToolsRepair, prepareUserToolsRepair,
  userToolsObservationRequests, assessUserToolsObservations, renderUserToolsTrustFileRepair } from './user-trust.mjs';
import { jvmRepair } from './jvm-trust-definitions.mjs';
import { jvmRecipe, renderJvmRepair, prepareJvmRepair, renderJvmTrustFileRepair } from './jvm-trust.mjs';
export { validateBaselineStore, parseJvmTrustStore } from './jvm-trust.mjs';
export { inspectJvmRuntime } from './jvm-trust-runtime.mjs';
import { resolveTrustRecipeRef, buildCertificateExportRecipe } from './trust-definitions.mjs';
export { validateSuppliedCa, composeExistingTrust } from './ca.mjs';
/** Definition-owned metadata prevents a convenience operation from treating
 * earlier whole-file configuration custody as newly bounded ownership. Explicit
 * authored whole-file lifecycle operations retain their original meaning. */
export function managedRepairRemovalNeedsReconciliation({ managementId, scope, members, platform }) {
  if (scope !== 'user') return false;
  const definition = [userToolsRepair, jvmRepair].find(item => item.managementId === managementId);
  const paths = definition?.variants.filter(item => item.os === platform).flatMap(item =>
    item.configFiles.filter(file => file.target.root === 'userHome').map(file =>
      file.target.segments.map(part => part.literal).join('/'))) ?? [];
  return members.some(member => member.kind === 'file' && paths.some(path =>
    platform === 'win32' ? member.path.toLowerCase() === path.toLowerCase() : member.path === path));
}
export { readGitHubPolicy } from './github-policy.mjs';
export { readLocalPolicy } from './local-policy.mjs';
export { inspectToolHost } from './tool-host.mjs';
export { inspectUserToolTrust } from './user-trust.mjs';
import { inspectUserToolTrust, windowsDirectory, windowsDirectorySource } from './user-trust.mjs';
export { detectProjectFacts } from './project-facts.mjs';
export { observeClaudePlugins } from './claude-plugins.mjs';
export { renderMacosSessionLaunchAgent,
  observeMacosGuiSession, observeMacosApplication, readMacosGuiDomainKey } from './macos-session-public.mjs';
export { discoverTrustSources, parseTrustOutput, serializeTrustSet, reviewTrustDelta, hashTrustSourceSet,
  canonicalTrustJson, detectTrustPlatform, verifyTrustAdmissionEvidence, getTrustFileIntegration } from './trust.mjs';

const literal = value => ({ literal: value });
const userTarget = (...segments) => ({ root: 'userHome', segments: segments.map(literal) });
const stateTarget = name => ({ root: 'userState', segments: [literal(name)] });
const cwdTarget = { root: 'userHome', segments: [] };
const materialDigestScript = "const fs=require('node:fs'),c=require('node:crypto');" +
  "const data=fs.readFileSync(process.argv[1]);" +
  "process.exit(c.createHash('sha256').update(data).digest('hex')===process.argv[2]?0:1)";
const nodeCheckScript = "const tls=require('node:tls'),c=require('node:crypto');" +
  "const wanted=new Set(process.argv[1].split(','));" +
  "const got=new Set(tls.getCACertificates('extra').map(p=>new c.X509Certificate(p).fingerprint256.replaceAll(':','').toLowerCase()));" +
  "process.exit([...wanted].every(f=>got.has(f))?0:1)";
const nodeTlsScript =
  "const tls=require('node:tls');" +
  "const s=tls.connect({host:'registry.npmjs.org',port:443,servername:'registry.npmjs.org',timeout:15000,rejectUnauthorized:true}," +
  "()=>{const ok=s.authorized;s.end();process.exit(ok?0:1)});" +
  "s.on('error',()=>process.exit(1));s.on('timeout',()=>{s.destroy();process.exit(1)})";
const selectedOriginsTlsScript = "const tls=require('node:tls');let origins;" +
  "try{origins=JSON.parse(process.argv[1])}catch{process.exit(1)};" +
  "if(!Array.isArray(origins)||!origins.length||origins.length>6)process.exit(1);" +
  "(async()=>{for(const origin of origins){const u=new URL(origin);" +
  "if(u.protocol!=='https:'||u.origin!==origin)process.exit(1);" +
  "const ok=await new Promise(resolve=>{const s=tls.connect({host:u.hostname,port:Number(u.port||443)," +
  "servername:u.hostname,timeout:15000,rejectUnauthorized:true},()=>{const a=s.authorized;s.end();resolve(a)});" +
  "s.on('error',()=>resolve(false));s.on('timeout',()=>{s.destroy();resolve(false)})});" +
  "if(!ok)process.exit(1)}process.exit(0)})()";
const npmCheckScript = "const fs=require('node:fs'),cp=require('node:child_process');" +
  "const expected=process.argv[1],config=process.argv[2],offline=process.argv[3]==='1';" +
  "const deadline=Date.now()+23000;const remaining=limit=>{const left=deadline-Date.now();if(left<=0)process.exit(1);return Math.min(limit,left)};" +
  "if(process.env.NODE_TLS_REJECT_UNAUTHORIZED&&!['1'].includes(process.env.NODE_TLS_REJECT_UNAUTHORIZED))process.exit(1);" +
  "const text=fs.readFileSync(config,'utf8');const lines=text.split(/\\r?\\n/).filter(x=>/^\\s*cafile\\s*=/.test(x));" +
  "if(!lines.length||lines.at(-1).split('=').slice(1).join('=').trim()!==expected)process.exit(1);" +
  "if(offline)process.exit(3);" +
  "const file=process.platform==='win32'?'npm.cmd':'npm';" +
  "const env={...process.env,NPM_CONFIG_USERCONFIG:config,NODE_TLS_REJECT_UNAUTHORIZED:'1'};" +
  "delete env.NODE_EXTRA_CA_CERTS;" +
  "const configured=cp.spawnSync(file,['config','get','cafile']," +
  "{shell:process.platform==='win32',env,timeout:remaining(7000),maxBuffer:4096,windowsHide:true});" +
  "if(configured.status!==0||configured.stdout.toString().trim()!==expected)process.exit(1);" +
  "const strict=cp.spawnSync(file,['config','get','strict-ssl']," +
  "{shell:process.platform==='win32',env,timeout:remaining(7000),maxBuffer:4096,windowsHide:true});" +
  "if(strict.status!==0||strict.stdout.toString().trim()!=='true')process.exit(1);" +
  "const registry=cp.spawnSync(file,['config','get','registry']," +
  "{shell:process.platform==='win32',env,timeout:remaining(7000),maxBuffer:4096,windowsHide:true});" +
  "if(registry.status!==0)process.exit(1);" +
  "try{if(new URL(registry.stdout.toString().trim()).protocol!=='https:')process.exit(1)}catch{process.exit(1)};" +
  "const run=cp.spawnSync(file,['ping','--fetch-retries=0','--fetch-timeout=12000']," +
  "{shell:process.platform==='win32',env,timeout:remaining(15000),maxBuffer:4096,windowsHide:true});" +
  "process.exit(run.status===0?0:1)";
const windowsEnvCheckScript = "const cp=require('node:child_process'),p=require('node:path');" +
  "const script=\"$v=[Environment]::GetEnvironmentVariable('NODE_EXTRA_CA_CERTS','User');" +
  "if($null -eq $v){[Console]::Out.Write('ABSENT')}else{[Console]::Out.Write('VALUE:'+" +
  "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)))}\";" +
  "const file=p.join(" + windowsDirectorySource + ",'System32','WindowsPowerShell','v1.0','powershell.exe');" +
  "const r=cp.spawnSync(file,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',timeout:10000,maxBuffer:4096,windowsHide:true});" +
  "process.exit(r.status===0&&r.stdout==='VALUE:'+Buffer.from(process.argv[1]).toString('base64')?0:1)";
const windowsSetxScript = "const cp=require('node:child_process'),p=require('node:path');" +
  "const file=p.join(" + windowsDirectorySource + ",'System32','setx.exe');" +
  "const r=cp.spawnSync(file,['NODE_EXTRA_CA_CERTS',process.argv[1]]," +
  "{shell:false,timeout:10000,maxBuffer:4096,windowsHide:true});" +
  "process.exit(r.status===0?0:1)";
const windowsSystemSetxScript = windowsSetxScript.replaceAll('NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA');
const windowsSystemEnvCheckScript = windowsEnvCheckScript.replaceAll('NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA');

/** Build the finite shipped graphs once, from installed content only. */
function buildShippedRecipe(request, platform) {
  if (!request || Object.getPrototypeOf(request) !== Object.prototype ||
      Reflect.ownKeys(request).some(key => !['id', 'targets', 'bundlePath', 'bundleSha256', 'fingerprints', 'offline'].includes(key)) ||
      request.id !== 'node-npm-ca' || !Array.isArray(request.targets) ||
      !request.targets.length || request.targets.some(id => !['node', 'npm'].includes(id)) ||
      new Set(request.targets).size !== request.targets.length ||
      typeof request.bundlePath !== 'string' || !request.bundlePath || /[\r\n\0]/.test(request.bundlePath) ||
      typeof request.bundleSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(request.bundleSha256) ||
      !Array.isArray(request.fingerprints) || !request.fingerprints.length ||
      request.fingerprints.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) ||
      typeof request.offline !== 'boolean') throw new Error('repair-request');
  const operations = [{ id: 'material', purpose: 'Write validated CA certificates into managed user material',
    kind: 'file.write', scope: 'user', target: stateTarget('trust.pem'), content: { input: 'bundle' },
    mode: 0o600, requires: [], checks: ['material-digest'] }];
  const checks = [{ id: 'material-digest', purpose: 'Check persisted material bytes', kind: 'file.sha256',
    target: stateTarget('trust.pem'), sha256: request.bundleSha256 }];
  if (request.targets.includes('node')) {
    const path = platform === 'win32' ? ['Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'] :
      platform === 'darwin' ? ['.zprofile'] : ['.profile'];
    const assignment = platform === 'win32' ? `$env:NODE_EXTRA_CA_CERTS = '${request.bundlePath.replaceAll("'", "''")}'` :
      `export NODE_EXTRA_CA_CERTS=${"'" + request.bundlePath.replaceAll("'", "'\\''") + "'"}`;
    if (platform === 'win32') {
      if (request.bundlePath.includes('%') || request.bundlePath.length > 1024) throw new Error('setx-value-unsupported');
      operations.push({ id: 'node-persist', purpose: 'Persist NODE_EXTRA_CA_CERTS for future Windows user processes',
        kind: 'process.run', scope: 'user', executable: { name: process.execPath },
        args: [literal('-e'), literal(windowsSetxScript), literal(request.bundlePath)], cwd: cwdTarget, env: {},
        timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0],
        effects: ['HKCU\\Environment\\NODE_EXTRA_CA_CERTS'], requires: ['material'], checks: ['node-user-env'] });
      checks.push({ id: 'node-user-env', purpose: 'Check Windows user environment stores the selected Node CA path',
        kind: 'process.exit', executable: { name: process.execPath },
        args: [literal('-e'), literal(windowsEnvCheckScript), literal(request.bundlePath)], cwd: cwdTarget,
        env: {}, timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
    }
    operations.push({ id: 'node-config', purpose: 'Persist Node extra CA path for future user shell sessions',
      kind: 'text.block', scope: 'user', target: userTarget(...path), blockId: 'node-ca',
      startMarker: '# BEGIN AIHQ NODE CA',
      endMarker: '# END AIHQ NODE CA', action: 'set', content: literal(assignment),
      requires: [platform === 'win32' ? 'node-persist' : 'material'],
      checks: request.offline ? ['node-behavior'] : ['node-behavior', 'node-tls'] });
    checks.push({ id: 'node-behavior', purpose: 'Check Node loaded the selected extra CAs', kind: 'process.exit',
      executable: { name: process.execPath }, args: [literal('-e'), literal(nodeCheckScript),
        literal(request.fingerprints.join(','))],
      cwd: cwdTarget, env: { NODE_EXTRA_CA_CERTS: literal(request.bundlePath), NODE_TLS_REJECT_UNAUTHORIZED: literal('1') },
      timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
    if (!request.offline) checks.push({ id: 'node-tls', purpose: 'Check Node TLS reaches the declared registry', kind: 'process.exit',
      executable: { name: process.execPath }, args: [literal('-e'), literal(nodeTlsScript)], cwd: cwdTarget,
      env: { NODE_EXTRA_CA_CERTS: literal(request.bundlePath), NODE_TLS_REJECT_UNAUTHORIZED: literal('1') },
      timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
  }
  if (request.targets.includes('npm')) {
    operations.push({ id: 'npm-config', purpose: 'Set user npm cafile without changing other npm settings',
      kind: 'text.block', scope: 'user', target: userTarget('.npmrc'), blockId: 'npm-ca',
      startMarker: '# BEGIN AIHQ NPM CA', endMarker: '# END AIHQ NPM CA', action: 'set',
      content: literal(`cafile=${request.bundlePath}`), requires: ['material'], checks: request.offline ? [] : ['npm-behavior'] });
    if (!request.offline) checks.push({ id: 'npm-behavior', purpose: 'Check npm uses the selected cafile and reaches its registry',
      kind: 'process.exit', executable: { name: process.execPath },
      args: [literal('-e'), literal(npmCheckScript), literal(request.bundlePath), literal(join(homedir(), '.npmrc')),
        literal(request.offline ? '1' : '0')], cwd: cwdTarget, env: {},
      timeoutMs: 25000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
  }
  return { schema: 'urn:aihq:core:recipe:1.0.0', id: 'node-npm-ca',
    description: 'User-scope Node/npm CA repair from complete validated supplied input',
    inputs: { bundle: { type: 'string', required: true, sensitive: true, maxLength: 16 * 1024 * 1024 } },
    materials: [], targets: ['user'], prerequisites: [], operations, checks };
}

const shippedRecipes = new Map();
for (const variant of repairIndex[0].variants) {
  const recipe = buildShippedRecipe({ id: 'node-npm-ca', targets: [...variant.targets],
    bundlePath: 'C:/AIHQ_RECIPE_PLACEHOLDER', bundleSha256: '0'.repeat(64),
    fingerprints: ['0'.repeat(64)], offline: variant.network === 'off' }, variant.os);
  recipe.inputs = {
    bundle: { type: 'string', required: true, sensitive: true, maxLength: 16 * 1024 * 1024 },
    bundlePath: { type: 'string', required: true, maxLength: 4096 },
    bundleSha256: { type: 'string', required: true, maxLength: 64 },
    fingerprintCsv: { type: 'string', required: true, maxLength: 16_384 },
    nodeAssignment: { type: 'string', required: true, maxLength: 8192 },
    npmAssignment: { type: 'string', required: true, maxLength: 8192 },
    npmConfigPath: { type: 'string', required: true, maxLength: 4096 }
  };
  recipe.checks[0] = { id: 'material-digest', purpose: 'Check persisted material bytes', kind: 'process.exit',
    executable: { name: process.execPath }, args: [literal('-e'), literal(materialDigestScript),
      { input: 'bundlePath' }, { input: 'bundleSha256' }], cwd: cwdTarget, env: {},
    timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0] };
  for (const operation of recipe.operations) {
    if (operation.id === 'node-persist') operation.args[2] = { input: 'bundlePath' };
    if (operation.id === 'node-config') operation.content = { input: 'nodeAssignment' };
    if (operation.id === 'npm-config') operation.content = { input: 'npmAssignment' };
  }
  for (const check of recipe.checks) {
    if (check.id === 'node-user-env') check.args[2] = { input: 'bundlePath' };
    if (check.id === 'node-behavior') {
      check.args[2] = { input: 'fingerprintCsv' };
      check.env.NODE_EXTRA_CA_CERTS = { input: 'bundlePath' };
    }
    if (check.id === 'node-tls') check.env.NODE_EXTRA_CA_CERTS = { input: 'bundlePath' };
    if (check.id === 'npm-behavior') {
      check.args[2] = { input: 'bundlePath' };
      check.args[3] = { input: 'npmConfigPath' };
    }
  }
  shippedRecipes.set(variant.recipeRef, recipe);
}
for (const variant of repairIndex[1].variants) {
  if (variant.candidate === 'extra-ca') {
    const base = shippedRecipes.get(`node-npm-ca/${variant.os}/node/declared`);
    const recipe = structuredClone(base);
    recipe.id = 'node-os-trust';
    recipe.description = 'User-scope Node extra CA repair from a bounded OS-trusted candidate';
    recipe.inputs.originsJson = { type: 'string', required: true, maxLength: 12288 };
    const check = recipe.checks.find(item => item.id === 'node-tls');
    check.purpose = 'Check Node TLS reaches every reviewed origin with the selected OS-trusted CA';
    check.args = [literal('-e'), literal(selectedOriginsTlsScript), { input: 'originsJson' }];
    check.env.NODE_USE_SYSTEM_CA = literal('0');
    shippedRecipes.set(variant.recipeRef, recipe);
    continue;
  }
  const profilePath = variant.os === 'win32' ? ['Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'] :
    variant.os === 'darwin' ? ['.zprofile'] : ['.profile'];
  const operations = [];
  const checks = [];
  if (variant.os === 'win32') {
    operations.push({ id: 'node-persist', purpose: 'Persist NODE_USE_SYSTEM_CA for future Windows user processes',
      kind: 'process.run', scope: 'user', executable: { name: process.execPath },
      args: [literal('-e'), literal(windowsSystemSetxScript), literal('1')], cwd: cwdTarget, env: {},
      timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0],
      effects: ['HKCU\\Environment\\NODE_USE_SYSTEM_CA'], requires: [], checks: ['node-user-env'] });
    checks.push({ id: 'node-user-env', purpose: 'Check Windows user environment enables Node system CAs',
      kind: 'process.exit', executable: { name: process.execPath },
      args: [literal('-e'), literal(windowsSystemEnvCheckScript), literal('1')], cwd: cwdTarget,
      env: {}, timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
  }
  operations.push({ id: 'node-config', purpose: 'Persist Node system CA selection for future user shell sessions',
    kind: 'text.block', scope: 'user', target: userTarget(...profilePath), blockId: 'node-system-ca',
    startMarker: '# BEGIN AIHQ NODE SYSTEM CA', endMarker: '# END AIHQ NODE SYSTEM CA',
    action: 'set', content: { input: 'nodeAssignment' },
    requires: variant.os === 'win32' ? ['node-persist'] : [], checks: ['node-tls'] });
  checks.push({ id: 'node-tls', purpose: 'Check Node TLS reaches every reviewed origin with system CAs',
    kind: 'process.exit', executable: { name: process.execPath },
    args: [literal('-e'), literal(selectedOriginsTlsScript), { input: 'originsJson' }], cwd: cwdTarget,
    env: { NODE_USE_SYSTEM_CA: literal('1'), NODE_EXTRA_CA_CERTS: literal(''),
      NODE_TLS_REJECT_UNAUTHORIZED: literal('1') },
    timeoutMs: 25000, maxOutputBytes: 4096, acceptedExitCodes: [0] });
  shippedRecipes.set(variant.recipeRef, { schema: 'urn:aihq:core:recipe:1.0.0', id: 'node-os-trust',
    description: 'User-scope Node system CA repair from bounded OS trust diagnosis',
    inputs: { nodeAssignment: { type: 'string', required: true, maxLength: 8192 },
      originsJson: { type: 'string', required: true, maxLength: 12288 } },
    materials: [], targets: ['user'], prerequisites: [], operations, checks });
}

/** The graph is selected from installed content; callers receive a detached copy. */
for (const variant of userToolsRepair.variants) shippedRecipes.set(variant.recipeRef, userToolsRecipe(variant));
for (const variant of jvmRepair.variants) shippedRecipes.set(variant.recipeRef, jvmRecipe(variant));
export function getRepairRecipe(recipeRef) {
  const recipe = shippedRecipes.get(recipeRef);
  return recipe ? structuredClone(recipe) : undefined;
}

/**
 * Resolve a 1.1 recipe reference to its fixed implementation: shipped file recipes, the export generator,
 * or an explicit unavailable result for native variants (never a recipe, so no native effect can execute).
 */
export function getTrustRecipe(recipeRef, bindings) {
  const resolved = resolveTrustRecipeRef(recipeRef);
  if (!resolved) return undefined;
  if (resolved.kind === 'native-unavailable')
    return { status: 'unavailable', code: 'PREREQUISITE_UNAVAILABLE', reason: 'native-route-unsupported' };
  if (resolved.kind === 'shipped') return { status: 'recipe', recipe: getRepairRecipe(recipeRef) };
  const segments = bindings?.outputSegments;
  if (!bindings || typeof bindings !== 'object' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(bindings.materialId ?? '') ||
      typeof bindings.materialPath !== 'string' || !bindings.materialPath || /[\0\r\n]/.test(bindings.materialPath) ||
      !Array.isArray(segments) || !segments.length || segments.length > 8 || segments.some(item => typeof item !== 'string' || !item || /[\0\r\n]/.test(item)) ||
      !/^[a-f0-9]{64}$/.test(bindings.sha256 ?? '') || !Number.isSafeInteger(bindings.byteLength) || bindings.byteLength < 1 || bindings.byteLength > 12_582_912)
    return { status: 'invalid', code: 'INPUT_INVALID', reason: 'repair-bindings' };
  return { status: 'recipe', recipe: buildCertificateExportRecipe(bindings) };
}

/** Render the existing client configuration around Core's complete shared source set. */
export function renderTrustFileRepair(request) {
  if (request?.id === 'user-tools-ca') return renderUserToolsTrustFileRepair(request);
  if (request?.id === 'jvm-ca') return renderJvmTrustFileRepair(request);
  if (request?.id !== 'node-npm-ca') return { status: 'invalid', diagnostics: [
    { code: 'INPUT_INVALID', reason: 'repair-bindings', message: 'Invalid shared trust repair bindings.' }
  ] };
  const result = renderRepair(request);
  return result.status === 'completed' ? { ...result, privateBindings: result.privateBindings ?? {} } : result;
}

/** This transform supplies literal bindings only; it cannot alter an operation graph. */
export function renderRepair(request) {
  if (request?.id === 'jvm-ca') return renderJvmRepair(request);
  if (request?.id === 'user-tools-ca') return renderUserToolsRepair(request);
  const definition = repairIndex.find(item => item.id === request?.id);
  const variant = definition?.variants.find(item => item.recipeRef === request.variantRef &&
    item.os === process.platform && item.architectures.includes(process.arch));
  if (request?.id === 'node-os-trust') {
    const origins = candidateOrigins(request.origins);
    if (!variant || !origins || !shippedRecipes.has(variant.recipeRef))
      return { status: 'invalid', diagnostics: [{ code: 'INPUT_INVALID', reason: 'repair-bindings', message: 'Invalid OS trust bindings.' }] };
    const assignment = variant.os === 'win32' ? "$env:NODE_USE_SYSTEM_CA = '1'" : "export NODE_USE_SYSTEM_CA='1'";
    if (variant.candidate === 'system-ca') return { status: 'completed',
      bindings: { nodeAssignment: assignment, originsJson: JSON.stringify(origins) } };
    const rendered = renderRepair({ ...request, id: 'node-npm-ca',
      variantRef: `node-npm-ca/${variant.os}/node/declared` });
    if (rendered.status !== 'completed') return rendered;
    return { status: 'completed', bindings: { ...rendered.bindings, originsJson: JSON.stringify(origins) } };
  }
  if (!variant || !shippedRecipes.has(variant.recipeRef) ||
      typeof request.bundlePath !== 'string' || !request.bundlePath || /[\r\n\0]/.test(request.bundlePath) ||
      typeof request.bundleSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(request.bundleSha256) ||
      !Array.isArray(request.fingerprints) || !request.fingerprints.length ||
      request.fingerprints.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))
    return { status: 'invalid', diagnostics: [{ code: 'INPUT_INVALID', reason: 'repair-bindings', message: 'Invalid repair bindings.' }] };
  if (variant.os === 'win32' && (request.bundlePath.includes('%') || request.bundlePath.length > 1024))
    return { status: 'invalid', diagnostics: [{ code: 'INPUT_INVALID', reason: 'setx-value-unsupported', message: 'Windows user environment cannot hold this path.' }] };
  const nodeAssignment = variant.os === 'win32' ? `$env:NODE_EXTRA_CA_CERTS = '${request.bundlePath.replaceAll("'", "''")}'` :
    `export NODE_EXTRA_CA_CERTS=${"'" + request.bundlePath.replaceAll("'", "'\\''") + "'"}`;
  return { status: 'completed', bindings: {
    bundlePath: request.bundlePath, bundleSha256: request.bundleSha256,
    fingerprintCsv: request.fingerprints.join(','), nodeAssignment,
    npmAssignment: `cafile=${request.bundlePath}`, npmConfigPath: join(homedir(), '.npmrc') } };
}

/**
 * Managed user configuration the shipped `node-npm-ca` repair persists for new processes on this platform,
 * derived from its recipe and `renderRepair` so the two cannot drift. Pure: it reads no host state.
 */
export function persistedConfigurationMembers() {
  const definition = repairIndex[0];
  const variant = definition.variants.find(item => item.os === process.platform && item.architectures.includes(process.arch) &&
    item.network === 'declared' && item.targets.length === 2);
  const recipe = variant && shippedRecipes.get(variant.recipeRef);
  if (!recipe) return [];
  const spec = [['node-config', 'node-extra-ca-certs', 'node', 'nodeAssignment'], ['npm-config', 'npm-cafile', 'npm', 'npmAssignment']];
  return spec.flatMap(([operationId, id, effect, binding]) => {
    const operation = recipe.operations.find(item => item.id === operationId && item.kind === 'text.block');
    if (!operation) return [];
    const member = Object.freeze({ path: operation.target.segments.map(part => part.literal).join('/'), kind: 'block',
      blockId: operation.blockId, startMarker: operation.startMarker, endMarker: operation.endMarker });
    return [Object.freeze({ id, repair: definition.id, managementId: definition.managementId,
      materialName: definition.materialName, targets: Object.freeze([effect]), effect, member,
      content: materialPath => {
        const rendered = typeof materialPath === 'string' ? renderRepair({ id: definition.id, variantRef: variant.recipeRef,
          bundlePath: materialPath, bundleSha256: '0'.repeat(64), fingerprints: ['0'.repeat(64)] }) : undefined;
        return rendered?.status === 'completed' ? rendered.bindings[binding] : undefined;
      } })];
  });
}

/** Installed vendor logic consumes bounded snapshots; it never reads or mutates the host. */
export function prepareRepairDefinition(request) {
  if (request?.id === 'jvm-ca') return prepareJvmRepair(request);
  if (request?.id === 'user-tools-ca') return prepareUserToolsRepair(request);
  const definition = repairIndex.find(item => item.id === request?.id);
  if (request?.id === 'node-os-trust') {
    const variant = definition?.variants.find(item => item.recipeRef === request.variantRef &&
      item.os === process.platform && item.architectures.includes(process.arch));
    const origins = candidateOrigins(request.candidate?.origins);
    if (!variant || !origins || variant.candidate !== request.candidate?.kind ||
        request.targets?.length !== 1 || request.targets[0] !== 'node' ||
        request.offline || !request.candidate || !['system-ca', 'extra-ca'].includes(request.candidate.kind))
      return { status: 'invalid', diagnostics: [{ code: 'INPUT_INVALID', reason: 'candidate-invalid',
        message: 'A verified OS trust candidate is required.' }] };
    const fingerprints = request.candidate.kind === 'extra-ca' ? request.candidate.certs.map(item => item.fingerprint) : [];
    if (request.validateOnly) return { status: 'completed', fingerprints,
      evaluatedAt: new Date().toISOString(), count: fingerprints.length, duplicates: 0 };
    let bundle;
    if (request.candidate.kind === 'extra-ca') {
      bundle = composeExistingTrust(request.existing, request.candidate.certs.map(item => item.pem).join('\n'),
        { includeNodeDefaults: false });
      if (bundle === undefined || Buffer.byteLength(bundle) > 16 * 1024 * 1024)
        return { status: 'blocked', diagnostics: [{ code: 'STATE_CONFLICT', reason: 'existing-trust-uncomposable',
          message: 'Existing managed trust cannot be safely composed.' }] };
    }
    const rendered = renderRepair({ id: request.id, variantRef: request.variantRef, origins,
      ...(bundle ? { bundlePath: request.managedPath, bundleSha256: createHash('sha256').update(bundle).digest('hex'),
        fingerprints } : {}) });
    if (rendered.status !== 'completed') return rendered;
    return { status: 'completed', bindings: rendered.bindings, ...(bundle ? { bundle } : {}),
      fingerprints, evaluatedAt: new Date().toISOString(), count: fingerprints.length, duplicates: 0 };
  }
  if (!request || !definition || request.id !== 'node-npm-ca' ||
      !definition.variants.some(item => item.recipeRef === request.variantRef &&
        item.os === process.platform && item.architectures.includes(process.arch) &&
        item.targets.length === request.targets?.length && item.targets.every(target => request.targets.includes(target)) &&
        (request.validateOnly || item.network === (request.offline ? 'off' : 'declared'))) || !request.files ||
      !Object.hasOwn(request.files, 'caFile') || !(request.files.caFile instanceof Uint8Array))
    return { status: 'invalid', diagnostics: [{ code: 'INPUT_INVALID', reason: 'repair-input', message: 'Unsupported repair input.' }] };
  const accepted = validateSuppliedCa(request.files.caFile);
  if (!accepted.valid) return { status: 'invalid', assessedBlocks: accepted.assessedBlocks,
    ...(accepted.assessmentLimit ? { assessmentLimit: accepted.assessmentLimit } : {}),
    diagnostics: accepted.diagnostics.map(item => ({ ...item,
      guidance: 'Accepted input is CA-only PEM/Base-64 X.509 text without keys or tool output. Export DER or container certificates to CA-only PEM with an approved local tool, then prepare again.' })) };
  if (request.validateOnly) return { status: 'completed', fingerprints: accepted.certificates.map(item => item.fingerprint),
    evaluatedAt: accepted.evaluatedAt, count: accepted.certificates.length, duplicates: accepted.duplicates };
  const bundle = composeExistingTrust(request.existing, accepted.material,
    { includeNodeDefaults: request.targets.includes('npm') });
  if (bundle === undefined) return { status: 'blocked', diagnostics: [{ code: 'STATE_CONFLICT',
    reason: 'existing-trust-uncomposable', message: 'Existing managed trust cannot be safely composed.' }] };
  if (Buffer.byteLength(bundle) > 16 * 1024 * 1024) return { status: 'blocked', diagnostics: [{ code: 'STATE_CONFLICT',
    reason: 'managed-material-limit', message: 'Managed trust would exceed its bound.' }] };
  const sha256 = createHash('sha256').update(bundle).digest('hex');
  const transformed = renderRepair({ id: request.id, variantRef: request.variantRef, bundlePath: request.managedPath,
    bundleSha256: sha256, fingerprints: accepted.certificates.map(item => item.fingerprint) });
  if (transformed.status !== 'completed') return transformed;
  return { status: 'completed', bindings: transformed.bindings, bundle,
    fingerprints: accepted.certificates.map(item => item.fingerprint),
    evaluatedAt: accepted.evaluatedAt, count: accepted.certificates.length, duplicates: accepted.duplicates };
}

/**
 * Names the Windows user environment values that older repairs set with setx alongside their recorded shell
 * profile blocks. Removal names those legacy values when there is no exact preimage to restore.
 */
export function windowsUserEnvironmentKept(blockIds) {
  const values = { 'node-ca': ['NODE_EXTRA_CA_CERTS'], 'node-system-ca': ['NODE_USE_SYSTEM_CA'], 'python-ca': ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE'] };
  return [...new Set(blockIds.flatMap(id => Object.hasOwn(values, id) ? values[id] : []))];
}

/** Fixed user-environment effects taken from installed Windows repair recipes. */
export function windowsRepairEnvironmentBindings(managementId, variantRef) {
  const definition = repairIndex.find(item => item.managementId === managementId);
  const bindings = new Map();
  for (const variant of definition?.variants ?? []) {
    if (variant.os !== 'win32' || variantRef !== undefined && variant.recipeRef !== variantRef) continue;
    for (const operation of shippedRecipes.get(variant.recipeRef)?.operations ?? []) {
      if (operation.kind !== 'process.run') continue;
      for (const effect of operation.effects ?? []) {
        const name = /^HKCU\\Environment\\([A-Z_][A-Z0-9_]{0,127})$/.exec(effect)?.[1];
        if (name) bindings.set(`${operation.id}\0${name}`, { operationId: operation.id, name });
      }
    }
  }
  return [...bindings.values()];
}

export function windowsRepairEnvironmentManagementIds() {
  return repairIndex.map(item => item.managementId).filter(id => windowsRepairEnvironmentBindings(id).length);
}

/** Fixed, read-only host observations selected by the installed repair definition. */
export function repairObservationRequests(request) {
  if (request.id === 'jvm-ca') return [];
  if (request.id === 'user-tools-ca') return userToolsObservationRequests(request);
  if (!['node-npm-ca', 'node-os-trust'].includes(request.id)) throw new Error('repair-unsupported');
  if (process.platform !== 'win32' || !request.targets.includes('node')) return [];
  const system = request.id === 'node-os-trust' && request.variantRef?.endsWith('/system-ca');
  return [{ id: 'node-user-env', operationId: 'node-persist', executable: join(windowsDirectory(),
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `$v=[Environment]::GetEnvironmentVariable('${system ? 'NODE_USE_SYSTEM_CA' : 'NODE_EXTRA_CA_CERTS'}','User');` +
      "if($null -eq $v){[Console]::Out.Write('ABSENT')}else{[Console]::Out.Write('VALUE:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)))}"],
    timeoutMs: 10000, maxOutputBytes: 4096 }];
}

/** Interpret the fixed probe's output and its reviewed target transition. */
export function assessRepairObservations(request) {
  if (request.id === 'jvm-ca') return [];
  if (request.id === 'user-tools-ca') return assessUserToolsObservations(request);
  if (!['node-npm-ca', 'node-os-trust'].includes(request.id)) throw new Error('repair-unsupported');
  const expected = request.id === 'node-os-trust' && request.variantRef?.endsWith('/system-ca') ? '1' : request.managedPath;
  return request.observations.map(item => {
    if (item.id !== 'node-user-env') throw new Error('observation-unsupported');
    let current = null;
    if (item.output !== 'ABSENT') {
      const encoded = item.output.startsWith('VALUE:') ? item.output.slice(6) : '';
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error('user-environment-invalid');
      current = Buffer.from(encoded, 'base64').toString('utf8');
      if ('VALUE:' + Buffer.from(current).toString('base64') !== item.output) throw new Error('user-environment-invalid');
    }
    return { id: item.id, operationId: 'node-persist', raw: item.output,
      expectedRaw: 'VALUE:' + Buffer.from(expected).toString('base64'),
      conflict: current !== null && current !== expected,
      observedValue: current, reason: current === null ? 'absent' :
        current === expected ? 'already-selected' : 'replace-reviewed' };
  });
}

const profile = helperMetadata.diagnostics[0].profile;
const diagnostic = (code, reason, message) => ({ code, reason, message });
const clean = value => {
  const safe = String(value).replace(/[\p{Cc}\p{Cf}]/gu, '?');
  let detail = ''; let bytes = 0;
  for (const character of safe) {
    const size = Buffer.byteLength(character);
    if (bytes + size > profile.checkDetailBytes) break;
    detail += character;
    bytes += size;
  }
  return detail;
};
const remaining = deadline => Math.max(0, Math.ceil(deadline - performance.now()));
const isCancelled = signal => signal?.aborted === true;
const isMissing = error => ['ENOENT', 'ENOTDIR'].includes(error?.code);
function plain(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !isProxy(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === 'string' && keys.includes(key) && descriptor?.enumerable && 'value' in descriptor;
    });
}
export function validDiagnosticTargets(value) {
  if (value === undefined) return true;
  if (!Array.isArray(value) || isProxy(value) || value.length < 1 || value.length > targets.length) return false;
  if (Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).some(key => key !== 'length' &&
        (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) return false;
  const ids = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string' ||
        !targets.some(target => target.id === descriptor.value)) return false;
    ids.push(descriptor.value);
  }
  return new Set(ids).size === ids.length;
}

// PATH entries in order, without empty ones. On Windows an entry may be quoted (`"C:\Program Files\nodejs"`); the
// quotes are not part of the directory, as Windows' own search reads it.
function pathEntries() {
  const entries = [];
  for (const raw of (process.env.PATH || '').split(delimiter)) {
    const path = process.platform === 'win32' && /^".*"$/.test(raw) ? raw.slice(1, -1) : raw;
    if (path) entries.push(path);
  }
  return entries;
}

function executable(name) {
  if (name === 'node') return process.execPath;
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const path of pathEntries()) {
    for (const extension of extensions) {
      const candidate = join(path, process.platform === 'win32' && !name.toLowerCase().endsWith(extension.toLowerCase()) ? name + extension : name);
      try {
        const stat = lstatSync(candidate);
        if (stat.isFile() || stat.isSymbolicLink()) return candidate;
      } catch { /* A PATH entry may be inaccessible. */ }
    }
  }
}

// Internal probe data keyed by target id; the public TargetDefinition shape is unchanged.
// keytool's own -version exists only in newer JDKs; its documented -J option passes -version
// to the Java launcher on every supported JDK, which prints the runtime version and exits.
const versionArgs = Object.freeze({ keytool: Object.freeze(['-J-version']) });
const resolutionTargets = new Set(['node', 'npm', 'rg', 'fd', 'jq', 'curl', 'keytool', 'bash', 'antigravity', 'zed']);
const clientTargets = new Set(clientGuidanceTargets);
// AI tool targets whose version command output inspect 0.1.0 reads for the profile `checkedWith` hint.
const aiToolTargets = new Set(['claude', 'codex', 'cursor', 'gemini', 'copilot', 'windsurf', 'opencode', 'kimi', 'kiro', 'antigravity', 'zed']);
// Guidance rules accept only their published platforms; other hosts get platform-neutral steps.
const guidancePlatform = ['win32', 'darwin', 'linux'].includes(process.platform) ? process.platform : 'unknown';

const realKey = path => {
  // The native realpath also expands Windows 8.3 short names (`C:\PROGRA~1\nodejs`), which the JS one keeps.
  let real = path;
  try { real = realpathSync.native(path); } catch { try { real = realpathSync(path); } catch { /* Keep the joined path. */ } }
  return process.platform === 'win32' ? real.toLowerCase() : real;
};
// 1-based index of the first PATH entry that holds the resolved executable: the entry is its directory, or holds a link
// to it by the same name. Real paths (as `pathCandidates` keys them) let case, trailing separators and symlinked or
// junctioned entries match; `undefined` when no entry holds it (such as a host `node` started from outside PATH).
function pathIndex(file) {
  const real = realKey(file); const directory = realKey(dirname(file));
  const entries = pathEntries();
  for (let index = 0; index < entries.length; index++) {
    const entry = resolve(entries[index]);
    if (realKey(entry) === directory || realKey(join(entry, basename(file))) === real) return index + 1;
  }
}
// Distinct PATH candidates for a target's binary names, as 1-based PATH-entry index and file name only.
// Real file and directory paths collapse symlinked PATH entries (merged /usr) and alternate names in one install.
function pathCandidates(target) {
  const win = process.platform === 'win32';
  const extensions = win ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const found = []; const seen = new Set();
  let index = 0;
  for (const path of pathEntries()) {
    index++;
    for (const name of target.binaries) for (const extension of extensions) {
      const candidate = join(path, win && !name.toLowerCase().endsWith(extension.toLowerCase()) ? name + extension : name);
      try {
        const stat = lstatSync(candidate);
        if (!stat.isFile() && !stat.isSymbolicLink()) continue;
        const keys = [realKey(candidate), 'dir:' + realKey(dirname(candidate))];
        if (!keys.some(item => seen.has(item))) found.push({ index, file: candidate, real: keys[0] });
        for (const item of keys) seen.add(item);
        break;
      } catch { /* A PATH entry may be inaccessible. */ }
    }
  }
  return found;
}

function configTrace(target, home) {
  for (const relative of target.configDirs) {
    const path = resolve(home, relative);
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory() && !stat.isSymbolicLink()) return relative;
    } catch { /* Absence is inventory, not failure. */ }
  }
}

// Fixed executable and argv come from installed metadata. No caller command runs.
function curlEnvironment() {
  const env = { ...process.env };
  // Keep ordinary proxy routing for corporate hosts, but suppress environment
  // settings that alter TLS trust or write key material. -q disables curlrc.
  for (const key of Object.keys(env)) if ([
    'SSLKEYLOGFILE', 'CURL_CA_BUNDLE', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'CURL_SSL_BACKEND', 'NODE_TLS_REJECT_UNAUTHORIZED'
  ].includes(key.toUpperCase())) delete env[key];
  return env;
}

async function runProcess(file, args, deadline, ceiling, signal, maxBytes = profile.outputBytes, env = process.env,
    collectOutput = false) {
  const stopAt = Math.min(deadline, performance.now() + ceiling);
  if (!remaining(stopAt)) return { kind: 'limit', reason: 'deadline' };
  if (isCancelled(signal)) return { kind: 'cancelled' };
  return new Promise(resolveResult => {
    let child;
    try {
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
        // cmd must receive the exact discovered file, never a basename that a
        // same-named script in cwd could shadow. Reject metacharacters that cmd
        // expands even inside quotes.
        if (/["%*!^&|<>\r\n]/.test(file)) return resolveResult({ kind: 'unavailable', reason: 'probe-invocation' });
        const command = `""${file}" ${args.join(' ')}"`;
        child = spawn(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
          ['/d', '/v:off', '/s', '/c', command], { windowsHide: true, windowsVerbatimArguments: true,
            stdio: ['ignore', 'pipe', 'pipe'], env });
      } else child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (error) { resolveResult({ kind: isMissing(error) ? 'missing' : 'unavailable', reason: 'probe-invocation' }); return; }
    let done = false; let bytes = 0; let overflow = false; let timedOut = false; let cancelled = false;
    const output = [];
    let cleanupTimer;
    const finish = value => { if (done) return; done = true; clearTimeout(timer); clearTimeout(cleanupTimer); signal?.removeEventListener('abort', abort);
      resolveResult(value); };
    const stop = reason => {
      child.kill();
      cleanupTimer ??= setTimeout(() => {
        const aborted = cancelled || isCancelled(signal);
        finish({ kind: aborted ? 'cancelled' : 'limit',
          reason: aborted ? 'cancelled' : reason, initialReason: reason, terminationUnresolved: true });
      }, 2000);
    };
    const abort = () => { cancelled = true; stop('cancelled'); };
    const timer = setTimeout(() => { timedOut = true; stop('deadline'); }, remaining(stopAt));
    signal?.addEventListener('abort', abort, { once: true });
    if (isCancelled(signal)) abort();
    const capture = (chunk, stdout) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { overflow = true; stop('output-bytes'); return; }
      if (stdout && collectOutput) output.push(chunk);
    };
    child.stdout.on('data', chunk => capture(chunk, true)); child.stderr.on('data', chunk => capture(chunk, false));
    child.on('error', error => finish(performance.now() >= stopAt ? { kind: 'limit', reason: 'deadline' } :
      { kind: isMissing(error) ? 'missing' : 'unavailable', reason: 'probe-invocation' }));
    child.on('close', code => finish(cancelled ? { kind: 'cancelled' } :
      timedOut || performance.now() >= stopAt ? { kind: 'limit', reason: 'deadline' } :
      overflow ? { kind: 'limit', reason: 'output-bytes' } :
      { kind: 'complete', code, ...(collectOutput ? { stdout: Buffer.concat(output).toString('utf8') } : {}) }));
  });
}

async function tlsProbe(origin, deadline, signal, ca) {
  const stopAt = Math.min(deadline, performance.now() + profile.networkSocketMs);
  const timeout = remaining(stopAt);
  if (!timeout) return { kind: 'limit', reason: 'deadline' };
  if (isCancelled(signal)) return { kind: 'cancelled' };
  return new Promise(resolveResult => {
    let finished = false; let socket; let timer;
    const url = new URL(origin);
    const finish = value => { if (finished) return; finished = true; clearTimeout(timer);
      signal?.removeEventListener('abort', abort); socket?.destroy(); resolveResult(value); };
    const abort = () => finish({ kind: 'cancelled' });
    try {
      socket = tls.connect({ host: url.hostname, port: Number(url.port || 443), servername: url.hostname,
        rejectUnauthorized: true, timeout, ...(ca ? { ca } : {}) }, () => {
        if (performance.now() >= stopAt) finish({ kind: 'limit', reason: 'deadline' });
        else finish({ kind: socket.authorized ? 'passed' : 'failed', reason: socket.authorized ? 'tls-ok' : 'certificate-chain' });
      });
    } catch { finish({ kind: 'unavailable', reason: 'probe-invocation' }); return; }
    timer = setTimeout(() => finish({ kind: 'limit', reason: 'deadline' }), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('error', error => finish(performance.now() >= stopAt ? { kind: 'limit', reason: 'deadline' } :
      { kind: 'failed', reason: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED'].includes(error.code) ? 'certificate-chain' : 'connection-failed' }));
    socket.on('timeout', () => finish({ kind: 'limit', reason: 'deadline' }));
    if (isCancelled(signal)) abort();
  });
}

// Ask the selected npm process about its own effective config. Never derive npm trust from Core's TLS socket.
async function npmTrustConfiguration(npm, deadline, signal) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '1')
    return { reason: 'tls-verification-disabled' };
  const values = {};
  for (const key of ['registry', 'strict-ssl']) {
    const result = await runProcess(npm, ['config', 'get', key], deadline, 10000, signal, 4096, process.env, true);
    if (result.kind !== 'complete' || result.code !== 0)
      return { reason: result.kind === 'cancelled' ? 'cancelled' : result.reason ?? 'config-unavailable',
        ...(result.terminationUnresolved ? { terminationUnresolved: true } : {}) };
    values[key] = result.stdout.trim();
  }
  if (values['strict-ssl'] !== 'true') return { reason: 'tls-verification-disabled' };
  try {
    const url = new URL(values.registry);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      return { reason: 'config-invalid' };
    return { origin: url.origin };
  } catch { return { reason: 'config-invalid' }; }
}

async function npmTrustProbe(npm, deadline, signal) {
  const config = await npmTrustConfiguration(npm, deadline, signal);
  if (config.reason) return { kind: 'unavailable', reason: config.reason,
    ...(config.terminationUnresolved ? { terminationUnresolved: true } : {}) };
  const result = await runProcess(npm, ['ping', '--fetch-retries=0', '--fetch-timeout=12000'],
    deadline, 15000, signal, 65536);
  return result.kind === 'complete' ? { kind: result.code === 0 ? 'passed' : 'failed',
    reason: result.code === 0 ? 'npm-tls-ok' : 'npm-tls-failed' } :
    { kind: 'unavailable', reason: result.kind === 'cancelled' ? 'cancelled' : result.reason ?? 'probe-invocation',
      ...(result.terminationUnresolved ? { terminationUnresolved: true } : {}) };
}

/** Diagnose an OS-trusted Node candidate with fixed probe kinds and no repair effects. */
async function assessNodeTrustCandidate(request, controls = {}) {
  if (request?.originId !== 'npm-registry' || controls?.budgetMs !== undefined &&
      (!Number.isSafeInteger(controls.budgetMs) || controls.budgetMs < 1 || controls.budgetMs > 120000))
    return { kind: 'unresolved', reason: 'origin-invalid', probes: 0 };
  const started = performance.now();
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '1')
    return { kind: 'unresolved', reason: 'tls-verification-disabled', probes: 0 };
  const npm = executable('npm');
  if (!npm) return { kind: 'unresolved', reason: 'executable-missing', probes: 0 };
  const configured = await runProcess(npm, ['config', 'get', 'registry'],
    started + Math.min(120000, controls.budgetMs ?? 120000), 10000, controls.signal,
    4096, process.env, true);
  if (configured.kind !== 'complete' || configured.code !== 0 || typeof configured.stdout !== 'string')
    return { kind: 'unresolved', reason: configured.kind === 'cancelled' ? 'cancelled' :
      configured.reason ?? 'config-unavailable', probes: 0 };
  let registry;
  try { registry = new URL(configured.stdout.trim()); }
  catch { return { kind: 'unresolved', reason: 'config-invalid', probes: 0 }; }
  if (registry.protocol !== 'https:' || registry.username || registry.password ||
      configured.stdout.trim().length > 2048)
    return { kind: 'unresolved', reason: 'config-invalid', probes: 0 };
  const origins = candidateOrigins([registry.origin]);
  if (!origins) return { kind: 'unresolved', reason: 'config-invalid', probes: 0 };
  let cachedRoots;
  const systemRoots = () => {
    if (cachedRoots) return cachedRoots;
    let roots;
    try { roots = tls.getCACertificates('system'); }
    catch { return { kind: 'unavailable', reason: 'root-inventory' }; }
    if (!Array.isArray(roots) || roots.length > 1024)
      return { kind: 'unavailable', reason: 'root-count' };
    let bytes = 0;
    for (const pem of roots) {
      if (typeof pem !== 'string' || Buffer.byteLength(pem) > 65536)
        return { kind: 'unavailable', reason: 'root-bytes' };
      bytes += Buffer.byteLength(pem);
      if (bytes > 2 * 1024 * 1024) return { kind: 'unavailable', reason: 'output-bytes' };
    }
    cachedRoots = { kind: 'completed', roots };
    return cachedRoots;
  };
  const probe = async (kind, origin, roots, timeoutMs, signal) => {
    if (kind === 'system-ca') {
      const flags = [...nodeOptions(process.env.NODE_OPTIONS ?? ''), ...process.execArgv].map(flag => flag.replaceAll('_', '-'));
      if (flags.filter(flag => ['--use-system-ca', '--no-use-system-ca'].includes(flag)).at(-1) === '--no-use-system-ca' ||
          flags.some(flag => ['--use-bundled-ca', '--use-openssl-ca'].includes(flag)) || process.env.NODE_EXTRA_CA_CERTS ||
          process.env.NODE_USE_SYSTEM_CA !== undefined && process.env.NODE_USE_SYSTEM_CA !== '1')
        return { kind: 'unavailable', reason: 'explicit-trust-override' };
    }
    if (kind === 'os') {
      const curl = executable('curl');
      if (!curl || process.platform === 'win32' && !/\.exe$/i.test(curl))
        return { kind: 'unavailable', reason: 'executable-missing' };
      const result = await runProcess(curl, ['--disable', '--head', '--silent', '--show-error',
        '--proto', '=https', '--max-redirs', '0', '--connect-timeout', '20', '--max-time', '20', origin],
      performance.now() + timeoutMs, timeoutMs, signal, 65536, curlEnvironment());
      return result.kind === 'complete' ? result.code === 0 ? { kind: 'passed' } :
        { kind: 'failed', reason: 'os-tls-failed' } : { kind: 'unavailable', reason: result.reason ?? 'probe-invocation' };
    }
    const inventory = kind === 'system-ca' ? systemRoots() : undefined;
    if (inventory && inventory.kind !== 'completed') return inventory;
    return new Promise(resolveResult => {
      let socket, timer, finished = false;
      const url = new URL(origin);
      const finish = value => { if (finished) return; finished = true; clearTimeout(timer);
        signal?.removeEventListener('abort', abort); socket?.destroy(); resolveResult(value); };
      const abort = () => finish({ kind: 'unavailable', reason: 'cancelled' });
      if (signal?.aborted) return abort();
      try {
        const options = { host: url.hostname, port: Number(url.port || 443), servername: url.hostname,
          rejectUnauthorized: kind !== 'capture', timeout: Math.min(timeoutMs, 20000) };
        if (kind === 'system-ca') options.ca = [...tls.rootCertificates, ...inventory.roots];
        if (kind === 'extra-ca') options.ca = [...tls.rootCertificates, ...roots];
        socket = tls.connect(options, () => {
          if (kind === 'capture') {
            const chain = [], seen = new Set(); let outputBytes = 2;
            let cert = socket.getPeerCertificate(true);
            for (let i = 0; cert?.raw; i++) {
              if (i >= 8) return finish({ kind: 'unavailable', reason: 'peer-count' });
              const key = cert.raw.toString('base64');
              if (seen.has(key)) break;
              outputBytes += Buffer.byteLength(key) + 3;
              if (outputBytes > 65536) return finish({ kind: 'unavailable', reason: 'output-bytes' });
              seen.add(key); chain.push(cert.raw);
              if (!cert.issuerCertificate || cert.issuerCertificate === cert) break;
              cert = cert.issuerCertificate;
            }
            return finish({ kind: 'captured', chain });
          }
          finish(socket.authorized ? { kind: 'passed' } : { kind: 'failed', reason: 'certificate-chain' });
        });
      } catch { return finish({ kind: 'unavailable', reason: 'probe-invocation' }); }
      timer = setTimeout(() => finish({ kind: 'unavailable', reason: 'deadline' }), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      socket.on('error', error => finish({ kind: 'failed', reason: [
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
        'CERT_HAS_EXPIRED', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
      ].includes(error.code) ? 'certificate-chain' : 'connection-failed' }));
      socket.on('timeout', () => finish({ kind: 'unavailable', reason: 'deadline' }));
    });
  };
  const remainingBudget = Math.floor(Math.min(120000, controls.budgetMs ?? 120000) - (performance.now() - started));
  if (remainingBudget < 1) return { kind: 'unresolved', reason: 'deadline', probes: 0 };
  const result = await selectTrustCandidateWith(origins, { probe,
    systemRoots: async () => systemRoots() }, { ...controls, budgetMs: remainingBudget });
  return { ...result, elapsedMs: Math.ceil(performance.now() - started) };
}

export async function assessRepairCandidate(request, controls = {}) {
  if (request?.id !== 'node-os-trust') return { kind: 'unresolved', reason: 'candidate-unsupported', probes: 0 };
  return assessNodeTrustCandidate({ originId: request.inputs?.originId }, controls);
}

const persistedTrustLimits = Object.freeze({ entries: 16, certificates: 1024, certificateBytes: 65536, totalBytes: 16 * 1024 * 1024 });
const persistedEffects = Object.freeze(['node', 'npm']);
const plainList = (list, max) => Array.isArray(list) && !isProxy(list) && Object.getPrototypeOf(list) === Array.prototype &&
  list.length <= max && !Reflect.ownKeys(list).some(name => name !== 'length' &&
    (typeof name !== 'string' || !/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= list.length)) &&
  Array.from({ length: list.length }, (_, index) => Object.getOwnPropertyDescriptor(list, String(index))).every(item => item && 'value' in item);
/**
 * Strict, bounded `[{ effect, certificates }]` applied-material entries (certificate PEM text), or the literal
 * `'unavailable'` when the caller could not read its persisted configuration; `undefined` when malformed.
 */
function persistedTrustEntries(value) {
  if (value === 'unavailable') return value;
  if (!plainList(value, persistedTrustLimits.entries)) return undefined;
  // Several entries may name the same managed material: bound and parse each distinct certificate once.
  const entries = []; const seen = new Set(); let bytes = 0;
  for (const entry of value) {
    if (!plain(entry, ['effect', 'certificates']) || !Object.hasOwn(entry, 'effect') || !Object.hasOwn(entry, 'certificates') ||
        !persistedEffects.includes(entry.effect) || !plainList(entry.certificates, persistedTrustLimits.certificates)) return undefined;
    for (const pem of entry.certificates) {
      if (typeof pem !== 'string') return undefined;
      if (seen.has(pem)) continue;
      const size = Buffer.byteLength(pem);
      bytes += size; seen.add(pem);
      if (size > persistedTrustLimits.certificateBytes || bytes > persistedTrustLimits.totalBytes ||
          seen.size > persistedTrustLimits.certificates) return undefined;
      try { new X509Certificate(pem); } catch { return undefined; }
    }
    entries.push({ effect: entry.effect, certificates: [...entry.certificates] });
  }
  return entries;
}
/**
 * A new process enables system roots only through its inherited environment; this process's own flags do not
 * propagate. NODE_OPTIONS is split like Node splits it (double-quoted options with backslash escapes), and the last
 * of --use-system-ca / --no-use-system-ca wins.
 */
function nodeOptions(value) {
  // Spaces separate options outside quotes; a quoted section joins adjacent text and backslash escapes only inside it.
  const options = []; let current = ''; let quoted = false; let started = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (quoted && character === '\\' && index + 1 < value.length) { current += value[++index]; continue; }
    if (character === '"') { quoted = !quoted; started = true; continue; }
    if (character === ' ' && !quoted) { if (started) options.push(current); current = ''; started = false; continue; }
    current += character; started = true;
  }
  if (started) options.push(current);
  return options;
}
const newProcessUsesSystemCa = () => {
  // Node options override the environment default; this process's execArgv does not propagate.
  const flag = nodeOptions(process.env.NODE_OPTIONS ?? '').map(flag => flag.replaceAll('_', '-'))
    .filter(flag => ['--use-system-ca', '--no-use-system-ca'].includes(flag)).at(-1);
  return flag === undefined ? process.env.NODE_USE_SYSTEM_CA === '1' : flag === '--use-system-ca';
};
/**
 * Explicit `ca` for a Node TLS probe of `targetId` as a new process would trust it from Core's persisted
 * configuration, never this process's own start-time trust: the bundled roots (plus system roots only when a new
 * process would enable them) and the persisted Node extras. An applied npm cafile replaces those roots for npm.
 * `{ reason }` when no trustworthy answer exists.
 */
function persistedAuthority(persistedTrust, targetId) {
  if (persistedTrust === 'unavailable') return { reason: 'persisted-configuration-unavailable' };
  try {
    const certificates = effect => persistedTrust.filter(entry => entry.effect === effect).flatMap(entry => entry.certificates);
    const cafile = targetId === 'npm' ? certificates('npm') : [];
    if (cafile.length) return { ca: [...new Set(cafile)] };
    const base = tls.getCACertificates('bundled');
    return { ca: [...new Set([...base, ...(newProcessUsesSystemCa() ? tls.getCACertificates('system') : []), ...certificates('node')])] };
  } catch { return { reason: 'probe-invocation' }; }
}

function configuredOrigins(selected, home, project) {
  const found = []; const rejected = []; let overflow = false;
  const specs = [
    ['claude', join(project, '.mcp.json'), 'mcpServers'],
    ['cursor', join(project, '.cursor', 'mcp.json'), 'mcpServers'],
    ['copilot', join(project, '.github', 'mcp.json'), 'mcpServers'],
    ['kimi', join(project, '.kimi-code', 'mcp.json'), 'mcpServers'],
    ['gemini', join(home, '.gemini', 'settings.json'), 'mcpServers'],
    ['windsurf', join(home, '.codeium', 'windsurf', 'mcp_config.json'), 'mcpServers'],
    ['opencode', join(home, '.config', 'opencode', 'opencode.json'), 'mcp']
  ];
  for (const [id, path, key] of specs) {
    if (!selected.has(id)) continue;
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1_000_000) { rejected.push('config-unavailable'); continue; }
      let data;
      try { data = JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) { rejected.push(error instanceof SyntaxError ? 'config-invalid' : 'config-unavailable'); continue; }
      if (!data || typeof data !== 'object' || Array.isArray(data)) { rejected.push('config-invalid'); continue; }
      const servers = data?.[key];
      if (servers === undefined) continue;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) { rejected.push('config-invalid'); continue; }
      for (const value of Object.values(servers)) {
        const candidate = value?.url ?? value?.httpUrl;
        if (typeof candidate !== 'string') continue;
        try {
          const url = new URL(candidate);
          if (url.protocol !== 'https:' || url.username || url.password) { rejected.push('endpoint-unsupported'); continue; }
          if (!found.includes(url.origin)) {
            if (found.length < profile.configuredMcpOrigins) found.push(url.origin);
            else overflow = true;
          }
        } catch { rejected.push('endpoint-invalid'); }
      }
    } catch (error) { if (!isMissing(error)) rejected.push('config-unavailable'); }
  }
  return { found, rejected: [...new Set(rejected)].slice(0, 8), overflow };
}

export async function diagnose(request, controls = {}) {
  const invalid = reason => ({
    requestId: 'invalid',
    helper: contractSupport.package, status: 'invalid', tools: [], observations: [], checks: [],
    diagnostics: [diagnostic('INPUT_INVALID', reason, 'Use a published diagnostic and bounded controls.')],
    repairChoices: [], limits: { budgetMs: profile.phaseMs, elapsedMs: 0, maxActiveProbes: profile.maxActiveProbes }
  });
  if (!plain(request, ['requestId', 'targets', 'network', 'probeConfiguredMcp', 'project', 'persistedTrust', 'toolVersions']) ||
      !plain(controls, ['signal', 'budgetMs'])) return invalid('request-field');
  if (typeof request.requestId !== 'string' || request.requestId.length < 1 || request.requestId.length > 128 ||
      !validDiagnosticTargets(request.targets) || request.network !== undefined && !['declared', 'off'].includes(request.network) ||
      request.probeConfiguredMcp !== undefined && typeof request.probeConfiguredMcp !== 'boolean' ||
      request.toolVersions !== undefined && typeof request.toolVersions !== 'boolean' ||
      request.project !== undefined && (typeof request.project !== 'string' || !request.project || request.project.length > 4096) ||
      controls.signal !== undefined && !(controls.signal instanceof AbortSignal) ||
      controls.budgetMs !== undefined && (!Number.isInteger(controls.budgetMs) || controls.budgetMs < 1 || controls.budgetMs > profile.phaseMs))
    return invalid('diagnostic-input');
  const persistedTrust = request.persistedTrust === undefined ? undefined : persistedTrustEntries(request.persistedTrust);
  if (request.persistedTrust !== undefined && !persistedTrust) return invalid('persisted-trust');
  const requestBytes = Buffer.byteLength(request.requestId) +
    Buffer.byteLength(request.project ?? '') + (request.targets ?? []).reduce((size, id) => size + Buffer.byteLength(id), 0) + 256;
  if (requestBytes > 65536) return invalid('request-bytes');
  const started = performance.now();
  const budgetMs = controls.budgetMs ?? profile.phaseMs;
  const deadline = started + budgetMs;
  const checks = []; const observations = []; const diagnostics = []; const tools = []; const repairChoices = [];
  // `toolVersions` (inspect 0.1.0): the version an AI client's own version command printed, for the checkedWith hint.
  const toolVersions = [];
  const versionOf = request.toolVersions === true ? (id, stdout) => aiToolTargets.has(id) ?
    (typeof stdout === 'string' ? stdout.match(/(?<![0-9A-Za-z.])v?(\d{1,9}\.\d{1,9}(?:\.\d{1,9})?(?:-[0-9A-Za-z.]{1,64})?)(?![0-9A-Za-z])/)?.[1] : undefined) : undefined : undefined;
  const selected = new Set(request.targets ?? targets.map(target => target.id));
  const explicit = Array.isArray(request.targets);
  const network = request.network ?? 'declared';
  const mcp = request.probeConfiguredMcp ?? false;
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  const project = request.project ?? process.cwd();
  const push = (id, target, outcome, reason, detail = '') => {
    checks.push({ id, target, outcome, reason, detail: clean(detail) });
    if (outcome === 'failed') diagnostics.push(diagnostic('VERIFICATION_FAILED', reason, 'A performed check did not pass.'));
    if (outcome === 'unavailable') diagnostics.push(diagnostic(
      reason === 'deadline' || reason === 'output-bytes' || reason === 'candidate-count' ? 'DIAGNOSTIC_LIMIT' :
        reason === 'executable-missing' || reason === 'config-unavailable' ? 'PREREQUISITE_UNAVAILABLE' :
        ['config-invalid', 'endpoint-invalid', 'endpoint-unsupported'].includes(reason) ? 'INPUT_INVALID' :
        reason === 'cancelled' ? 'CANCELLED' : 'EXECUTION_FAILED',
      reason, 'A declared check could not complete.'));
  };
  const markUnstarted = reason => {
    const seen = new Set(checks.map(check => check.id));
    for (const target of targets) {
      if (!selected.has(target.id)) continue;
      const ids = [`${target.id}/version`, ...target.origins.flatMap(origin => {
        const host = new URL(origin).host;
        return [`${target.id}/tls/os/${host}`, `${target.id}/tls/node/${host}`];
      })];
      for (const id of ids) if (!seen.has(id)) checks.push({ id, target: target.id, outcome: 'skipped', reason, detail: '' });
    }
    if (mcp && !checks.some(check => check.target === 'mcp'))
      checks.push({ id: 'mcp/configuration', target: 'mcp', outcome: 'skipped', reason, detail: '' });
  };
  if (isCancelled(controls.signal)) {
    markUnstarted('cancelled');
    return {
      requestId: request.requestId, helper: contractSupport.package, status: 'cancelled',
      tools, observations, checks,
      diagnostics: [diagnostic('CANCELLED', 'cancelled', 'Inspection was cancelled.')], repairChoices,
      limits: { budgetMs, elapsedMs: 0, maxActiveProbes: profile.maxActiveProbes }
    };
  }
  let cancelled = false; let halted = false;
  for (const target of targets) {
    if (isCancelled(controls.signal)) { cancelled = true; break; }
    if (!remaining(deadline)) { push('phase', target.id, 'unavailable', 'deadline'); break; }
    const binary = target.binaries.map(executable).find(Boolean);
    const config = configTrace(target, home);
    const detected = !!binary || !!config;
    const requested = explicit && selected.has(target.id);
    const selection = requested ? 'requested' : detected && selected.has(target.id) ? 'detected' : 'unselected';
    const state = binary ? 'binary' : config ? 'config-only' : 'absent';
    tools.push({ id: target.id, label: target.label, state, selection, ...(config ? { config } : {}) });
    if (!selected.has(target.id)) continue;
    if (clientTargets.has(target.id) && detected) {
      observations.push({ id: `${target.id}/loading`, target: target.id,
        detail: 'Installation or configuration observed; native loading was not verified.' });
      const item = deriveGuidance({ kind: 'inspect', platform: guidancePlatform,
        facts: [{ kind: 'observation', id: `${target.id}/loading`, target: target.id, evidenceId: `/observations/${observations.length - 1}` }] })[0];
      repairChoices.push({ target: target.id, kind: 'manual-guidance', reason: 'loading-unverified', guidance: [item.summary, ...item.steps].join(' ') });
    }
    let wsl = false;
    if (binary && resolutionTargets.has(target.id)) {
      // Report the executable that actually runs; de-duplication only counts the alternatives.
      const usedReal = realKey(binary);
      const candidates = pathCandidates(target);
      const others = candidates.filter(item => item.real !== usedReal).length;
      const entry = pathIndex(binary);
      const launcher = /[\\/](?:system32|windowsapps)[\\/]bash(?:\.exe)?$/i;
      wsl = process.platform === 'win32' && target.id === 'bash' && (launcher.test(binary) || launcher.test(usedReal));
      if (wsl || others > 0 || ['node', 'npm'].includes(target.id)) observations.push({ id: `${target.id}/resolution`, target: target.id,
        detail: clean((target.id === 'node' ? `Selected host ${basename(binary)}` +
          (entry !== undefined ? `; PATH entry ${entry} for the host.` : candidates.length ? ', which is not in any PATH entry.' : '; node not found on PATH.') :
          `Used ${basename(binary)}${entry !== undefined ? ` from PATH entry ${entry}` : ', which is not in any PATH entry'}.`) +
          (others > 0 ? ` ${others} other candidate${others === 1 ? ' resolves' : 's resolve'} on PATH.` : '') +
          (wsl ? ' This bash is a WSL launcher (System32 or WindowsApps), not Git Bash; the resolution is ambiguous.' : '')) });
    }
    if (!binary) {
      if (requested) push(`${target.id}/version`, target.id, 'unavailable', 'executable-missing',
        config ? 'Configuration exists, but no runnable executable was found.' : 'The requested executable was not found on PATH.');
      continue;
    }
    // Running the WSL launcher can start a distribution or an install prompt; inspection never does that.
    if (wsl) { push(`${target.id}/version`, target.id, 'skipped', 'wsl-launcher',
      'The resolved bash is the Windows WSL launcher; its version command was not run.'); continue; }
    const version = await runProcess(binary, versionArgs[target.id] ?? ['--version'], deadline, profile.localProcessMs, controls.signal,
      profile.outputBytes, process.env, ['node', 'npm'].includes(target.id) || versionOf !== undefined && aiToolTargets.has(target.id));
    if (version.terminationUnresolved) {
      diagnostics.push(diagnostic('EXECUTION_FAILED', 'termination-unresolved', 'A diagnostic child did not confirm termination.'));
      if (version.initialReason === 'deadline') diagnostics.push(diagnostic('DIAGNOSTIC_LIMIT', 'deadline', 'The diagnostic child exceeded its deadline before cancellation.'));
      push(`${target.id}/version`, target.id, 'unavailable', version.reason);
      cancelled = version.kind === 'cancelled' || isCancelled(controls.signal);
      halted = true;
      break;
    }
    if (version.kind === 'cancelled') { cancelled = true; push(`${target.id}/version`, target.id, 'unavailable', 'cancelled'); break; }
    if (version.kind === 'limit') push(`${target.id}/version`, target.id, 'unavailable', version.reason);
    else if (version.kind === 'complete') {
      if (version.code === 0) {
        push(`${target.id}/version`, target.id, 'passed', 'version-ok', 'The version command exited successfully; its raw output was not retained.');
        tools.at(-1).state = 'runnable';
        if (versionOf && aiToolTargets.has(target.id)) toolVersions.push({ target: target.id, binary: basename(binary).replace(/\.(?:exe|cmd|bat|com)$/i, ''),
          version: versionOf(target.id, version.stdout) ?? null });
        const observed = ['node', 'npm'].includes(target.id) && /^v?\d+\.\d+\.\d+$/.test(version.stdout?.trim() ?? '') ?
          version.stdout.trim().replace(/^v/, '') : undefined;
        observations.push({ id: `${target.id}/version`, target: target.id, detail: observed ?
          `${target.label} ${observed} observed from the selected executable.` : 'Runnable version command observed; version identity unavailable.' });
      } else { tools.at(-1).state = 'broken'; push(`${target.id}/version`, target.id, 'failed', 'version-exit', 'The version command exited unsuccessfully; its raw output was not retained.'); }
    } else push(`${target.id}/version`, target.id, 'unavailable', version.reason ?? 'probe-invocation');
    if (!selected.has(target.id)) continue;
    if (['python', 'pip', 'conda', 'git', 'cargo'].includes(target.id) && tools.at(-1).state === 'runnable') {
      const selectedExecutable = target.id === 'pip' ? executable(process.platform === 'win32' ? 'python' : 'python3') : binary;
      const availableBudget = Math.min(25000, remaining(deadline));
      const effective = selectedExecutable && availableBudget > 0 ? await inspectUserToolTrust({ target: target.id,
        executable: selectedExecutable, project, network,
        ...(target.id === 'cargo' && executable('rustc') ? {rustcExecutable:executable('rustc')} : {}) }, { signal: controls.signal, budgetMs: availableBudget }) :
        { decision: 'blocked', reason: selectedExecutable ? 'deadline' : 'executable-unavailable', observation: {} };
      observations.push({ id: `${target.id}/effective-trust`, target: target.id,
        detail: clean(JSON.stringify(effective.observation)) });
      if(effective.decision==='native-truststore')repairChoices.push({target:target.id,kind:'manual-guidance',
        reason:'native-truststore-available',guidance:'Review ssl_verify: truststore for the observed Conda environment through an explicit configuration policy. No CA-file fallback was prepared.'});
      push(`${target.id}/tls/effective`, target.id,
        network === 'off' ? 'skipped' : effective.decision === 'no-repair' ? 'passed' : effective.decision === 'bundle-fallback' ? 'failed' :
          effective.reason === 'network-off' ? 'skipped' : 'unavailable', network === 'off' ? 'network-off' : effective.reason);
      if (effective.reason === 'termination-unresolved') { halted = true; break; }
      if (effective.reason === 'cancelled') { cancelled = true; break; }
    }
    const authority = persistedTrust && persistedAuthority(persistedTrust, target.id);
    for (const origin of target.origins) {
      const host = new URL(origin).host;
      const osId = `${target.id}/tls/os/${host}`;
      const nodeId = `${target.id}/tls/node/${host}`;
      if (network === 'off') {
        push(osId, target.id, 'skipped', 'network-off');
        push(nodeId, target.id, 'skipped', 'network-off');
        continue;
      }
      if (tools.at(-1).state !== 'runnable') {
        push(osId, target.id, 'skipped', 'not-applicable');
        push(nodeId, target.id, 'skipped', 'not-applicable');
        continue;
      }
      const curl = executable('curl');
      const safeCurl = curl && (process.platform !== 'win32' || /\.exe$/i.test(curl));
      const os = safeCurl ? await runProcess(curl, ['--disable', '--head', '--silent', '--show-error',
        '--proto', '=https', '--max-redirs', '0', '--connect-timeout', '20',
        '--max-time', '20', origin], deadline, profile.networkProcessMs, controls.signal,
        profile.outputBytes, curlEnvironment()) :
        { kind: 'missing', reason: 'executable-missing' };
      if (os.terminationUnresolved) {
        diagnostics.push(diagnostic('EXECUTION_FAILED', 'termination-unresolved', 'A diagnostic child did not confirm termination.'));
        if (os.initialReason === 'deadline') diagnostics.push(diagnostic('DIAGNOSTIC_LIMIT', 'deadline', 'The diagnostic child exceeded its deadline before cancellation.'));
        push(osId, target.id, 'unavailable', os.reason);
        cancelled = os.kind === 'cancelled' || isCancelled(controls.signal);
        halted = true;
        break;
      }
      if (os.kind === 'cancelled') { cancelled = true; push(osId, target.id, 'unavailable', 'cancelled'); break; }
      push(osId, target.id, os.kind === 'complete' ? os.code === 0 ? 'passed' : 'failed' : 'unavailable',
        os.kind === 'complete' ? os.code === 0 ? 'tls-ok' : 'connection-failed' : os.reason ?? 'probe-invocation', origin);
      if (authority?.reason) { push(nodeId, target.id, 'unavailable', authority.reason, origin); continue; }
      const node = await tlsProbe(origin, deadline, controls.signal, authority?.ca);
      if (node.kind === 'cancelled') { cancelled = true; push(nodeId, target.id, 'unavailable', 'cancelled'); break; }
      push(nodeId, target.id, node.kind === 'passed' ? 'passed' : ['limit', 'unavailable'].includes(node.kind) ? 'unavailable' : 'failed',
        node.reason === 'certificate-chain' && os.kind === 'complete' && os.code === 0 ? 'node-certificate-chain' : node.reason, origin);
    }
    if (!cancelled && !halted && target.id === 'npm') {
      if (network === 'off') push('npm/tls/effective', 'npm', 'skipped', 'network-off');
      else if (tools.at(-1).state === 'runnable') {
        const effective = await npmTrustProbe(binary, deadline, controls.signal);
        push('npm/tls/effective', 'npm', effective.kind === 'passed' ? 'passed' : effective.kind === 'failed' ? 'failed' : 'unavailable',
          effective.reason, 'Selected npm process with its effective registry, CA, proxy and strict TLS configuration.');
        if (effective.terminationUnresolved) {
          diagnostics.push(diagnostic('EXECUTION_FAILED', 'termination-unresolved', 'An npm diagnostic child did not confirm termination.'));
          halted = true; break;
        }
        if (effective.reason === 'cancelled') { cancelled = true; break; }
      }
    }
    if (cancelled || halted) break;
  }
  if (mcp && !cancelled && !halted && remaining(deadline)) {
    const { found, rejected, overflow } = configuredOrigins(selected, home, project);
    for (const reason of rejected) push(`mcp/configuration/${reason}`, 'mcp', 'unavailable', reason);
    const mcpDeadline = Math.min(deadline, performance.now() + profile.configuredMcpMs);
    const authority = persistedTrust && persistedAuthority(persistedTrust, 'mcp');
    for (const [index, origin] of found.entries()) {
      const id = `mcp/tls/${index + 1}`;
      if (network === 'off') { push(id, 'mcp', 'skipped', 'network-off'); continue; }
      if (index >= profile.configuredMcpOrigins) { push(id, 'mcp', 'unavailable', 'candidate-count'); continue; }
      if (cancelled || isCancelled(controls.signal)) { cancelled = true; push(id, 'mcp', 'skipped', 'cancelled'); continue; }
      if (authority?.reason) { push(id, 'mcp', 'unavailable', authority.reason, origin); continue; }
      const probe = await tlsProbe(origin, mcpDeadline, controls.signal, authority?.ca);
      if (probe.kind === 'cancelled') { cancelled = true; push(id, 'mcp', 'unavailable', 'cancelled'); continue; }
      push(id, 'mcp', probe.kind === 'passed' ? 'passed' : ['limit', 'unavailable'].includes(probe.kind) ? 'unavailable' : 'failed', probe.reason, origin);
    }
    if (overflow) push('mcp/tls/limit', 'mcp', network === 'off' ? 'skipped' : 'unavailable',
      network === 'off' ? 'network-off' : 'candidate-count');
  }
  cancelled ||= isCancelled(controls.signal);
  if (cancelled) markUnstarted('cancelled');
  else if (halted) markUnstarted('termination-unresolved');
  else if (checks.some(check => check.id === 'phase' && check.reason === 'deadline')) markUnstarted('deadline');
  const detailBytes = checks.reduce((sum, check) => sum + Buffer.byteLength(check.detail), 0);
  if (detailBytes > profile.phaseDetailBytes) {
    let left = profile.phaseDetailBytes;
    for (const check of checks) { const bytes = Buffer.from(check.detail); check.detail = bytes.subarray(0, left).toString('utf8'); left = Math.max(0, left - bytes.length); }
    diagnostics.push(diagnostic('DIAGNOSTIC_LIMIT', 'output-bytes', 'Displayed diagnostic detail was reduced to the phase limit.'));
  }
  for (const check of checks) {
    if (!['node-certificate-chain', 'connection-failed', 'version-exit', 'executable-missing'].includes(check.reason) &&
        !(check.target === 'mcp' && check.reason === 'certificate-chain')) continue;
    const item = deriveGuidance({ kind: 'inspect', platform: guidancePlatform,
      facts: [{ kind: 'check', evidenceId: `/checks/${checks.indexOf(check)}`, ...check }] })[0];
    const guidance = item && [item.summary, ...item.steps].join(' ');
    // One missing helper can affect several probed targets; list each manual choice once.
    if (item && !repairChoices.some(choice => choice.target === item.target && choice.reason === check.reason &&
        choice.guidance === guidance)) repairChoices.push({ target: item.target, kind: 'manual-guidance', reason: check.reason, guidance });
  }
  return { requestId: request.requestId, helper: contractSupport.package,
    status: cancelled ? 'cancelled' : 'completed', tools, observations, checks, diagnostics, repairChoices,
    ...(versionOf ? { toolVersions } : {}),
    limits: { budgetMs, elapsedMs: Math.ceil(performance.now() - started), maxActiveProbes: profile.maxActiveProbes } };
}

