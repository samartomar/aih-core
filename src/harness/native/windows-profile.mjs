import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, win32 } from 'node:path';
import { promisify } from 'node:util';
import { isRecord, parseStrictJson } from './canonical.mjs';

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

export function signedInProfileAnchor(text, profileRoot, expected) {
  try {
    const status = parseStrictJson(text);
    if (!isRecord(status) || status.loggedIn !== true || status.authMethod !== 'claude.ai' ||
        typeof status.configDirectory !== 'string' || !same(status.configDirectory, profileRoot)) return null;
    const organizationId = status.orgId ?? status.organizationId;
    const accountUuid = status.accountUuid;
    const email = status.email;
    if (Object.hasOwn(status, 'accountUuid') && !uuid.test(accountUuid ?? '')) return null;
    const namesOrganization = Object.hasOwn(status, 'orgId') || Object.hasOwn(status, 'organizationId');
    if (namesOrganization && (!uuid.test(organizationId ?? '') || status.orgId != null && status.organizationId != null &&
        status.orgId !== status.organizationId)) return null;
    if (expected) {
      if (namesOrganization && organizationId !== expected.organizationId || accountUuid != null && accountUuid !== expected.accountUuid) return null;
      return { ...expected };
    }
    if (!namesOrganization) return null;
    if (uuid.test(accountUuid ?? '')) return { accountUuid, organizationId };
    if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
    return { email, organizationId };
  } catch { return null; }
}

// Observe only directory metadata. A profile's children are never listed, opened, staged or removed.
function directoryIdentity(profileRoot, homes) {
  if (typeof profileRoot !== 'string' || !/^[A-Za-z]:\\[^<>:"/|?*\x00-\x1f]+$/.test(profileRoot) ||
      !same(win32.resolve(profileRoot), profileRoot) || profileRoot.split('\\').slice(1).some(part => !part || /[. ]$/.test(part))) return null;
  const root = profileRoot.toLowerCase();
  for (const home of homes.filter(Boolean)) {
    const normal = win32.resolve(home).toLowerCase();
    const defaultProfile = win32.join(normal, '.claude');
    if (root === normal || normal.startsWith(root + '\\') || root === defaultProfile || root.startsWith(defaultProfile + '\\')) return null;
  }
  for (let part = profileRoot; part !== win32.parse(part).root; part = win32.dirname(part)) {
    const row = lstatSync(part, { bigint: true });
    if (!row.isDirectory() || row.isSymbolicLink() || !same(realpathSync.native(part), part)) return null;
  }
  const stats = lstatSync(profileRoot, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

// No PowerShell profile, provider or content cmdlets. Read the access and owner descriptors for the
// exact directory, and require the calling standard user, SYSTEM or Administrators as trustees.
const aclScript = [
  "$ErrorActionPreference='Stop'",
  '$id=[System.Security.Principal.WindowsIdentity]::GetCurrent()',
  'if ($id.Groups.Value -contains "S-1-5-32-544") {exit 1}',
  '$sections=[System.Security.AccessControl.AccessControlSections]"Access,Owner"',
  '$acl=[System.IO.Directory]::GetAccessControl($env:AIHQ_NATIVE_SELECTED_PROFILE,$sections)',
  '$sid=[System.Security.Principal.SecurityIdentifier]',
  '$owner=$id.User.Value',
  'if ($acl.GetOwner($sid).Value -ne $owner) {exit 1}',
  '$allowed=@($owner,"S-1-5-18","S-1-5-32-544")',
  '$rules=@($acl.GetAccessRules($true,$true,$sid))',
  'if (!($rules | Where-Object {$_.IdentityReference.Value -eq $owner})) {exit 1}',
  'foreach ($rule in $rules) {if ($rule.AccessControlType -ne "Allow" -or $rule.IdentityReference.Value -notin $allowed) {exit 1}}',
].join(';');

export async function observeWindowsSignInProfile(profileRoot, { deadline, signal } = {}) {
  if (process.platform !== 'win32' || signal?.aborted) return null;
  try {
    const homes = [process.env.USERPROFILE, process.env.HOME];
    const first = directoryIdentity(profileRoot, homes);
    if (!first || !process.env.SystemRoot) return null;
    const timeout = Math.min(5000, Math.floor(deadline - performance.now()));
    if (!(timeout > 0)) return null;
    await exec(win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(aclScript, 'utf16le').toString('base64')],
      { signal, timeout, maxBuffer: 4096, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, AIHQ_NATIVE_SELECTED_PROFILE: profileRoot } });
    const last = directoryIdentity(profileRoot, homes);
    return last && first.dev === last.dev && first.ino === last.ino ? last : null;
  } catch { return null; }
}
