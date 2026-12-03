import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { readRegularFile } from './fsxn.js';
import { sha256, userHomeRoot } from './host-files.js';
import { memberKey } from './recipe-lifecycle.js';
import { readOwnership, stateRoot } from './state.js';
import { windowsPowerShell } from './system-root.js';
import { repairIndex } from '../../harness/contracts.mjs';
import type { ProcessOperation, Recipe } from '../types.js';

const receiptPath = ['windows-environment', 'prior.json'];
const receiptFile = receiptPath.join('/');
const valueNames = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE'] as const;
const restorable = new Set(repairIndex.filter(repair => ['node-npm-ca', 'node-os-trust', 'user-tools-ca'].includes(repair.id)).map(repair => repair.managementId));
export const supportsWindowsTrustRestoration = (managementId: string) => restorable.has(managementId);
type Name = typeof valueNames[number];
type Value = { kind: 'String' | 'ExpandString'; value: string } | null;
interface Change { name: Name; before: Value; after: Value }
type Values = Partial<Record<Name, Value>>;
const nameIsKnown = (name: Name) => valueNames.includes(name);
const same = (a: Value | undefined, b: Value) => a === null || b === null ? a === b : a?.kind === b.kind && a.value === b.value;

export function recordWindowsTrustValues(recorded: readonly Change[], observed: readonly Change[]): Change[] {
  const changes = new Map(recorded.map(row => [row.name, row]));
  for (const row of observed) {
    const prior = changes.get(row.name);
    if (prior && same(row.before, prior.after)) changes.set(row.name, { ...row, before: prior.before });
    else if (!same(row.before, row.after)) changes.set(row.name, row);
    else changes.delete(row.name);
  }
  return [...changes.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function planWindowsTrustRestore(recorded: readonly Change[], current: Values): Change[] {
  return recorded.filter(row => same(current[row.name], row.after) && !same(row.before, row.after))
    .map(row => ({ name: row.name, before: row.after, after: row.before }));
}

const readScript = String.raw`
$ErrorActionPreference='Stop'
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
function Get-Value($name) {
  if ($null -eq $key -or $key.GetValueNames() -notcontains $name) { return $null }
  $kind=[string]$key.GetValueKind($name)
  if ($kind -notin 'String','ExpandString') { throw 'Unsupported user environment value type.' }
  @{kind=$kind;value=[string]$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
}
`;
const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const args = (script: string) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encode(script)];
const transitionScript = readScript + String.raw`
$change=$env:AIHQ_WINDOWS_TRUST_CHANGE | ConvertFrom-Json
if ($change.receipt) {
  $hash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($change.receipt.path))).Replace('-','').ToLowerInvariant()
  if ($hash -cne $change.receipt.sha256) { throw 'User environment custody changed.' }
}
function Test-Value($a,$b) {
  if ($null -eq $a -or $null -eq $b) { return ($null -eq $a -and $null -eq $b) }
  return $a.kind -ceq $b.kind -and [String]::Equals($a.value,$b.value,[StringComparison]::Ordinal)
}
if (-not (Test-Value (Get-Value $change.name) $change.before)) { throw 'User environment changed.' }
$changed=$false
if (-not (Test-Value $change.before $change.after)) {
  $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  if (-not (Test-Value (Get-Value $change.name) $change.before)) { throw 'User environment changed.' }
  if ($null -eq $change.after) { $key.DeleteValue($change.name,$false) }
  else { $key.SetValue($change.name,[string]$change.after.value,[Microsoft.Win32.RegistryValueKind]$change.after.kind) }
  $changed=$true
}
if (-not (Test-Value (Get-Value $change.name) $change.after)) { throw 'User environment readback failed.' }
if ($changed) {
  try {
    Add-Type -Namespace Aihq -Name EnvironmentNotice -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint message, System.UIntPtr wparam, string settings, uint flags, uint timeout, out System.UIntPtr result);
'@
    $result=[UIntPtr]::Zero
    [void][Aihq.EnvironmentNotice]::SendMessageTimeout([IntPtr]0xffff,0x1a,[UIntPtr]::Zero,'Environment',2,500,[ref]$result)
  } catch {
    # The registry already passed exact readback. This notice only refreshes open desktop applications.
    $null = $_
  }
}
`;
const verifyScript = readScript + String.raw`
$change=$env:AIHQ_WINDOWS_TRUST_CHANGE | ConvertFrom-Json
$value=Get-Value $change.name
if ($null -ne $value -or $null -ne $change.after) {
  if ($null -eq $value -or $null -eq $change.after -or $value.kind -cne $change.after.kind -or -not [String]::Equals($value.value,$change.after.value,[StringComparison]::Ordinal)) { exit 1 }
}
[Console]::WriteLine('matched')
`;

function readValues(names: readonly Name[]): Values {
  if (names.some(name => !nameIsKnown(name))) throw new Error('user-environment-invalid');
  const values = names.map(name => `$values['${name}']=Get-Value '${name}'`).join('\n');
  const script = readScript + "\n$values=@{}\n" + values + '\n$json=ConvertTo-Json -Compress $values; [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))';
  const outcome = spawnSync(windowsPowerShell(), args(script), { encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true });
  if (outcome.status !== 0) throw new Error('user-environment-unavailable');
  const result = JSON.parse(Buffer.from(outcome.stdout, 'base64').toString('utf8')) as Values;
  if (names.some(name => !Object.hasOwn(result, name) || !validValue(result[name]))) throw new Error('user-environment-invalid');
  return result;
}

function validValue(value: unknown): value is Value {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const item = value as NonNullable<Value>;
  return Object.keys(item).length === 2 && (item.kind === 'String' || item.kind === 'ExpandString') &&
    typeof item.value === 'string' && item.value.length <= 4096 && !item.value.includes('\0');
}

const scopeDir = (managementId: string) => join(stateRoot(), 'content', sha256(`${userHomeRoot()}\0user\0${managementId}`));

function readReceipt(managementId: string) {
  const directory = scopeDir(managementId), path = join(directory, receiptFile);
  const bytes = readRegularFile(path, { maxBytes: 64 * 1024 });
  const owner = readOwnership(directory).value.members[memberKey({ kind: 'file', path: receiptFile })];
  if (!bytes && !owner) return undefined;
  if (!bytes || !owner?.claims?.some(claim => claim.managementId === managementId && claim.scope === 'user') || owner.sha256 !== sha256(bytes))
    throw new Error('user-environment-custody-conflict');
  const parsed = JSON.parse(bytes.toString('utf8')) as Change[];
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > valueNames.length || new Set(parsed.map(row => row?.name)).size !== parsed.length ||
      parsed.some(row => !row || Object.keys(row).length !== 3 || !nameIsKnown(row.name) || !validValue(row.before) || !validValue(row.after) || row.after?.kind !== 'String'))
    throw new Error('user-environment-custody-conflict');
  return { path, sha256: owner.sha256, recorded: parsed };
}

const literal = (value: string) => ({ literal: value });
export function windowsTrustTransition(change: Change, input: string, operation: Pick<ProcessOperation, 'id' | 'purpose' | 'requires' | 'checks'>): ProcessOperation {
  return { ...operation, kind: 'process.run', scope: 'user', executable: { name: windowsPowerShell() },
    args: args(transitionScript).map(literal), cwd: { root: 'userHome', segments: [] }, env: { AIHQ_WINDOWS_TRUST_CHANGE: { input } },
    timeoutMs: 15000, maxOutputBytes: 4096, acceptedExitCodes: [0], effects: [`HKCU\\Environment\\${change.name}`] };
}

export const windowsTrustReadback = (payload: string) => ({ args: args(verifyScript), expect: 'matched', env: { AIHQ_WINDOWS_TRUST_CHANGE: payload } });

const privateString = { type: 'string', required: true, sensitive: true, maxLength: 65536 } as const;
export { privateString as windowsTrustInput };

export function bindWindowsTrustRecipe(recipe: Recipe, managementId: string, managedPath: string,
    variantRef: string, observations: readonly { operationId: string; expectedRaw: string }[]) {
  if (process.platform !== 'win32' || !observations.length) return undefined;
  if (dirname(managedPath).toLowerCase() !== scopeDir(managementId).toLowerCase()) throw new Error('user-environment-custody-conflict');
  const operations = observations.map(observation => {
    const name: Name = observation.operationId === 'node-persist' ? variantRef.endsWith('/system-ca') ? 'NODE_USE_SYSTEM_CA' : 'NODE_EXTRA_CA_CERTS' :
      observation.operationId === 'python-persist-ssl' ? 'SSL_CERT_FILE' : 'REQUESTS_CA_BUNDLE';
    if (!['node-persist', 'python-persist-ssl', 'python-persist-requests'].includes(observation.operationId)) throw new Error('user-environment-invalid');
    return { name, operationId: observation.operationId, expected: Buffer.from(observation.expectedRaw.slice(6), 'base64').toString('utf8') };
  });
  const names = operations.map(row => row.name);
  const snapshot = readValues(names);
  const observed: Change[] = operations.map(row => ({ name: row.name, before: snapshot[row.name]!, after: { kind: 'String', value: row.expected } }));
  const prior = readReceipt(managementId);
  for (const other of [...restorable].filter(id => id !== managementId)) {
    const held = readReceipt(other)?.recorded;
    if (held?.some(record => observed.some(row => row.name === record.name && same(row.before, record.after)))) throw new Error('user-environment-custody-conflict');
  }
  const recorded = recordWindowsTrustValues(prior?.recorded ?? [], observed);
  const bindings: Record<string, string> = {};
  if (recorded.length) {
    const id = 'windows-environment-custody';
    recipe.inputs[id] = privateString;
    bindings[id] = JSON.stringify(recorded);
    recipe.operations.unshift({ id, purpose: 'Record the prior Windows user environment for reviewed removal', kind: 'file.write', scope: 'user',
      target: { root: 'userState', segments: receiptPath.map(literal) }, content: { input: id }, mode: 0o600, requires: [], checks: [] });
  }
  for (const [index, row] of operations.entries()) {
    const at = recipe.operations.findIndex(item => item.id === row.operationId);
    const operation = recipe.operations[at];
    if (operation?.kind !== 'process.run') throw new Error('user-environment-invalid');
    const change = observed[index]!, id = `windows-environment-${index}`;
    recipe.inputs[id] = privateString;
    bindings[id] = JSON.stringify(change);
    recipe.operations[at] = windowsTrustTransition(change, id, { id: operation.id, purpose: operation.purpose, checks: operation.checks,
      requires: [...operation.requires, ...(recorded.length ? ['windows-environment-custody'] : [])] });
  }
  return { bindings, binding: sha256(JSON.stringify(observed)), recheck() {
    const live = readValues(names);
    if (observed.some(item => !same(live[item.name], item.before) && !same(live[item.name], item.after))) throw new Error('review-stale');
  } };
}

export function reviewWindowsTrustRemoval(managementId: string) {
  if (process.platform !== 'win32' || !supportsWindowsTrustRestoration(managementId)) return undefined;
  const receipt = readReceipt(managementId);
  if (!receipt) return undefined;
  const { path, sha256, recorded } = receipt;
  const current = readValues(recorded.map(row => row.name));
  return { receipt: { path, sha256 }, changes: planWindowsTrustRestore(recorded, current), recorded: recorded.map(row => row.name),
    kept: recorded.filter(row => !same(current[row.name], row.before) && !same(current[row.name], row.after)).map(row => row.name) };
}
