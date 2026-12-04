import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordWindowsTrustValues, planWindowsTrustRestore, supportsWindowsTrustRestoration } from '../dist/core/internal/windows-trust-environment.js';
import { internalManagementId } from '../dist/harness/public-ids.mjs';
import { windowsRepairEnvironmentBindings } from '../dist/harness/runtime.mjs';

const name = 'NODE_EXTRA_CA_CERTS';
const baseline = { kind: 'ExpandString', value: '%CERT_ROOT%\\before.pem' };
const first = { kind: 'String', value: 'C:\\guest\\managed.pem' };
const next = { kind: 'String', value: 'C:\\guest\\updated.pem' };
const observation = (before, after) => ({ name, before, after });

test('each public Windows environment repair routes removal to its shipped internal ownership key', () => {
  for (const id of ['node-npm-ca', 'node-os-trust', 'user-tools-ca']) assert.ok(supportsWindowsTrustRestoration(internalManagementId(id)), id);
  for (const id of ['jvm-ca', 'own-repair']) assert.equal(supportsWindowsTrustRestoration(internalManagementId(id)), false, id);
});

test('Windows restore bindings come from the shipped variant’s declared effects', () => {
  assert.deepEqual(windowsRepairEnvironmentBindings(internalManagementId('node-os-trust'), 'node-os-trust/win32/system-ca'),
    [{ operationId: 'node-persist', name: 'NODE_USE_SYSTEM_CA' }]);
  assert.deepEqual(windowsRepairEnvironmentBindings(internalManagementId('node-npm-ca'), 'node-npm-ca/win32/npm/off'), []);
  assert.deepEqual(windowsRepairEnvironmentBindings(internalManagementId('user-tools-ca'), 'user-tools-ca/win32/python/off'),
    [{ operationId: 'python-persist-ssl', name: 'SSL_CERT_FILE' }, { operationId: 'python-persist-requests', name: 'REQUESTS_CA_BUNDLE' }]);
});

test('a fresh or repeated trust application restores the original registry bytes and type', () => {
  const initial = recordWindowsTrustValues([], [observation(baseline, first)]);
  const updated = recordWindowsTrustValues(initial, [observation(first, next)]);
  assert.deepEqual(updated, [observation(baseline, next)]);
  assert.deepEqual(planWindowsTrustRestore(updated, { [name]: next }), [{ name, before: next, after: baseline }]);
  assert.deepEqual(planWindowsTrustRestore(updated, { [name]: { ...next, kind: 'ExpandString' } }), []);
});

test('removal deletes only the exact value a new repair recorded over an absent setting', () => {
  const recorded = recordWindowsTrustValues([], [observation(null, first)]);
  assert.deepEqual(planWindowsTrustRestore(recorded, { [name]: first }), [{ name, before: first, after: null }]);
  assert.deepEqual(planWindowsTrustRestore(recorded, { [name]: null }), []);
  assert.deepEqual(planWindowsTrustRestore(recorded, { [name]: next }), []);
  assert.deepEqual(recordWindowsTrustValues([], [observation(first, first)]), []);
});

test('a newly approved replacement keeps the user’s edit made after an earlier repair', () => {
  const edited = { kind: 'ExpandString', value: '%USERPROFILE%\\replacement.pem' };
  const receipt = recordWindowsTrustValues([observation(baseline, first)], [observation(edited, next)]);
  assert.deepEqual(planWindowsTrustRestore(receipt, { [name]: next }), [observation(next, edited)]);
});
