import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { createClaudeCollector } from '../../src/harness/native/collector.mjs';

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '1f8fad5b-d9cb-469f-a165-70867728950e';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const EMAIL = 'someone@example.com';
const expected = { accountUuid: ACCOUNT, organizationId: ORG };
const emptyEventNames = { apiRequest: 0, apiError: 0, userPrompt: 0, assistantResponse: 0, toolResult: 0, toolDecision: 0, other: 0 };
const emptyApiRequestRejected = { missingRequestId: 0, notSuccess: 0, missingSession: 0, wrongSession: 0,
  outsideWindow: 0 };
const emptyApiRequestIdentity = { accountAbsent: 0, organizationAbsent: 0, accountDifferent: 0, organizationDifferent: 0, invalidAttribute: 0 };

const attr = (key, value) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value } });
const event = ({ name = 'api_request', session = SID, request = 'req_1', account = ACCOUNT, org = ORG, at = Date.now() } = {}) => ({
  timeUnixNano: String(BigInt(at) * 1000000n),
  attributes: [attr('event.name', name), attr('session.id', session), attr('request_id', request),
    attr('user.account_uuid', account), attr('organization.id', org), attr('user.email', EMAIL), attr('model', 'secret-model')]
});
const body = (...events) => JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: events }] }] });

function post(collector, { path = '/v1/logs', method = 'POST', headers = {}, payload = body(event()), auth = true } = {}) {
  const url = new URL(collector.endpoint);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, path, method, headers: {
      'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${collector.token}` } : {}), ...headers } },
    res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(payload);
  });
}
const times = () => ({ launchedAtMs: Date.now() - 5000, closedAtMs: Date.now() + 5000 });
const make = (options = {}) => createClaudeCollector({ sessionId: SID, expected, ...options });

test('each matching partial identity passes and a qualifying full identity selects stronger proof', async t => {
  for (const omitted of ['user.account_uuid', 'organization.id']) {
    const c = make(); await c.start(); t.after(() => c.cancel());
    const partial = event(); partial.attributes = partial.attributes.filter(a => a.key !== omitted);
    await post(c, { payload: body(partial, partial) });
    const result = await c.drain({ ...times(), timeoutMs: 0 });
    assert.equal(result.outcome, 'passed');
    assert.equal(result.stats.authenticationProofKind, 'provisioning-bound-session');
    assert.deepEqual(result.stats.qualifyingSuccesses, { telemetryIdentity: 0, provisioningBound: 1 });
    assert.equal(result.counts.duplicates, 1);
    assert.deepEqual(result.stats.apiRequestIdentity, { ...emptyApiRequestIdentity,
      ...(omitted === 'user.account_uuid' ? { accountAbsent: 2 } : { organizationAbsent: 2 }) });
  }
  const c = make(); await c.start(); t.after(() => c.cancel());
  const missing = event(); missing.attributes = missing.attributes.filter(a => !['user.account_uuid', 'organization.id'].includes(a.key));
  await post(c, { payload: body(missing, event({ request: 'full' }), event({ request: 'full' })) });
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.stats.authenticationProofKind, 'telemetry-identity');
  assert.deepEqual(result.stats.qualifyingSuccesses, { telemetryIdentity: 1, provisioningBound: 1 });
});

test('client-owned sign-in requires same-session account, organization and model evidence', async t => {
  const requireModel = 'claude-opus-5-5';
  for (const missing of ['user.account_uuid', 'organization.id', 'model', null]) {
    const c = make({ clientOwned: true, expectedModel: requireModel });
    await c.start(); t.after(() => c.cancel());
    const record = event();
    record.attributes = record.attributes.filter(a => a.key !== missing && a.key !== 'model');
    if (missing !== 'model') record.attributes.push(attr('model', requireModel));
    await post(c, { payload: body(record) });
    const result = await c.drain({ ...times(), timeoutMs: 0 });
    assert.equal(result.outcome, missing ? 'unavailable' : 'passed', String(missing));
    assert.equal(result.accountUuid, missing ? undefined : ACCOUNT);
  }
});

test('email-anchored client-owned sign-in refuses an account conflict on any bound event', async t => {
  const otherAccount = '33333333-3333-4333-8333-333333333333';
  const expectedModel = 'claude-opus-5-5';
  const success = event();
  success.attributes = [...success.attributes.filter(value => value.key !== 'model'), attr('model', expectedModel)];
  for (const [records, reason] of [
    [[success, event({ name: 'api_error', account: otherAccount })], 'identity-conflict'],
    [[event({ name: 'api_error', account: otherAccount }), success], 'identity-conflict'],
    [[event({ name: 'api_error', account: otherAccount, session: OTHER }), success], 'observed'],
  ]) {
    const c = make({ clientOwned: true, expected: { email: EMAIL, organizationId: ORG }, expectedModel });
    await c.start(); t.after(() => c.cancel());
    await post(c, { payload: body(...records) });
    const result = await c.drain({ ...times(), timeoutMs: 0 });
    assert.equal(result.reason, reason);
    assert.equal(result.accountUuid, reason === 'observed' ? ACCOUNT : undefined);
    assert.doesNotMatch(JSON.stringify(result.stats), new RegExp(otherAccount));
  }
});

test('matching identities without api_request never authenticate and absence does not bypass the time window', async t => {
  for (const record of [event({ name: 'user_prompt' }), event({ at: Date.now() - 60000 })]) {
    const c = make(); await c.start(); t.after(() => c.cancel());
    if (record.attributes.some(a => a.key === 'event.name' && a.value.stringValue === 'api_request'))
      record.attributes = record.attributes.filter(a => !['user.account_uuid', 'organization.id'].includes(a.key));
    await post(c, { payload: body(record) });
    const result = await c.drain({ ...times(), timeoutMs: 0 });
    assert.equal(result.reason, 'authentication-unavailable');
    assert.equal(result.stats.authenticationProofKind, null);
    assert.deepEqual(result.stats.qualifyingSuccesses, { telemetryIdentity: 0, provisioningBound: 0 });
  }
});

test('contradictory and invalid attributes on every non-API bucket conflict only for the bound session', async t => {
  for (const name of ['api_error', 'user_prompt', 'assistant_response', 'tool_result', 'tool_decision', 'private-other']) {
    for (const bad of [{ account: 'wrong-account' }, { org: 'wrong-organization' }, { account: '' }]) {
      const c = make(); await c.start(); t.after(() => c.cancel());
      await post(c, { payload: body(event({ name, ...bad, session: OTHER })) });
      assert.equal(c.snapshot(times()).stats.conflict, false);
      assert.equal(c.snapshot(times()).stats.boundSessionEvents, 0);
      await post(c, { payload: body(event({ name, ...bad }), event()) });
      assert.equal(c.snapshot(times()).reason, 'identity-conflict');
      const result = await c.drain({ ...times(), timeoutMs: 0 });
      assert.equal(result.reason, 'identity-conflict');
      assert.equal(result.stats.boundSessionEvents, 2);
      assert.equal(result.stats.authenticationProofKind, null);
    }
  }
});

test('duplicate identity omissions must agree and malformed wrong-session requests never qualify', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const omitted = event(); omitted.attributes = omitted.attributes.filter(a => a.key !== 'user.account_uuid');
  await post(c, { payload: body(omitted, event()) });
  assert.equal((await c.drain({ ...times(), timeoutMs: 0 })).reason, 'identity-conflict');
  const d = make(); await d.start(); t.after(() => d.cancel());
  await post(d, { payload: body(event({ session: OTHER, account: '' }), event()) });
  const result = await d.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.stats.boundSessionEvents, 1);
  assert.deepEqual(result.stats.qualifyingSuccesses, { telemetryIdentity: 1, provisioningBound: 0 });
  assert.equal(result.stats.apiRequestIdentity.invalidAttribute, 0);
});

test('absent API request identity attributes pass with provisioning-bound-session proof', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const missing = event();
  missing.attributes = missing.attributes.filter(a => !['user.account_uuid', 'organization.id'].includes(a.key));
  await post(c, { payload: body(missing) });
  assert.equal(c.snapshot(times()).reason, 'authentication-unavailable');
  assert.equal(c.snapshot(times()).stats.authenticationProofKind, null);
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(final.outcome, 'passed');
  assert.equal(final.stats.authenticationProofKind, 'provisioning-bound-session');
  assert.deepEqual(final.stats.qualifyingSuccesses, { telemetryIdentity: 0, provisioningBound: 1 });
  assert.deepEqual(final.stats.apiRequestIdentity, {
    accountAbsent: 1, organizationAbsent: 1, accountDifferent: 0, organizationDifferent: 0, invalidAttribute: 0
  });
  assert.equal(final.stats.boundSessionEvents, 1);
});

test('malformed and repeated identity attributes invalidate bound-session evidence at parsing', async t => {
  const cases = [
    [{ stringValue: ACCOUNT }, { stringValue: ACCOUNT }],
    [{ stringValue: '' }], [{ intValue: '1' }], [{ boolValue: true }], [{ arrayValue: { values: [] } }],
    [{ kvlistValue: { values: [] } }], [null], [{}], [{ stringValue: ACCOUNT, intValue: '1' }],
    [{ stringValue: 'wrong' }, { stringValue: ACCOUNT }]
  ];
  for (const key of ['user.account_uuid', 'organization.id']) for (const values of cases) {
    const c = make(); await c.start(); t.after(() => c.cancel());
    const malformed = event();
    malformed.attributes = malformed.attributes.filter(a => a.key !== key);
    // Matching duplicate values still invalidate; differing attributes must not be overwritten by the match.
    for (const value of values) malformed.attributes.push({ key, value: value?.stringValue === ACCOUNT
      ? { ...value, stringValue: key === 'user.account_uuid' ? ACCOUNT : ORG } : value });
    await post(c, { payload: body(malformed) });
    assert.equal(c.snapshot(times()).reason, 'identity-conflict', JSON.stringify(values));
    const final = await c.drain({ ...times(), timeoutMs: 0 });
    assert.equal(final.reason, 'identity-conflict');
    assert.equal(final.stats.apiRequestIdentity.invalidAttribute, 1);
    assert.equal(final.stats.apiRequestIdentity.accountAbsent, 0);
    assert.equal(final.stats.apiRequestIdentity.organizationAbsent, 0);
    assert.equal(final.stats.authenticationProofKind, null);
  }
});

test('a late non-API identity conflict is sticky before binding and after matches and closure', async t => {
  const c = make({ sessionId: null }); await c.start(); t.after(() => c.cancel());
  await post(c);
  await post(c, { payload: body(event({ name: 'user_prompt', account: 'wrong-account' })) });
  c.bindSession(SID);
  assert.equal(c.snapshot(times()).reason, 'identity-conflict');
  await post(c, { payload: body(event({ name: 'tool_result' })) });
  assert.equal(c.snapshot(times()).reason, 'identity-conflict');
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(final.reason, 'identity-conflict');
  assert.equal(final.stats.authenticationProofKind, null);
  assert.equal(final.stats.boundSessionEvents, 3);
  assert.equal(c.snapshot(times()).reason, 'identity-conflict');
});

test('a later matching user prompt diagnoses identity timing without upgrading provisioning proof', async t => {
  const c = make({ sessionId: null }); await c.start(); t.after(() => c.cancel());
  const missing = event();
  missing.attributes = missing.attributes.filter(a => !['user.account_uuid', 'organization.id'].includes(a.key));
  const noSession = event({ name: 'user_prompt' });
  noSession.attributes = noSession.attributes.filter(a => a.key !== 'session.id');
  await post(c, { payload: body(event({ session: OTHER }), missing, noSession,
    event({ name: 'user_prompt', session: OTHER }), event({ name: 'user_prompt' })) });
  const unbound = c.snapshot(times());
  assert.deepEqual(unbound.stats.identityByEvent, {
    accountPresent: 0, accountMatches: 0, organizationPresent: 0, organizationMatches: 0
  });
  assert.equal(unbound.stats.firstMatchingEventIndex, null);
  c.bindSession(SID);
  const partial = c.snapshot(times());
  assert.equal(partial.reason, 'authentication-unavailable');
  assert.equal(partial.outcome, 'unavailable');
  assert.equal(partial.counts.matched, 1);
  assert.deepEqual(partial.stats.apiRequestRejected, { ...emptyApiRequestRejected, wrongSession: 1 });
  assert.deepEqual(partial.stats.identityByEvent, {
    accountPresent: 1, accountMatches: 1, organizationPresent: 1, organizationMatches: 1
  });
  assert.equal(partial.stats.firstMatchingEventIndex, 2, 'only bound-session events occupy positions');
  assert.deepEqual(c.snapshot(times()).stats, partial.stats);
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(final.reason, 'observed');
  assert.equal(final.outcome, 'passed');
  assert.deepEqual(final.stats, { ...partial.stats, authenticationProofKind: 'provisioning-bound-session' });
  assert.equal(final.stats.boundSessionEvents, 2);
  assert.deepEqual(final.stats.apiRequestIdentity, { ...emptyApiRequestIdentity, accountAbsent: 1, organizationAbsent: 1 });
  for (const value of [ACCOUNT, ORG, SID, OTHER, EMAIL, 'secret-model'])
    assert.equal(JSON.stringify(final.stats).includes(value), false);
});

test('empty API identity values are invalid while present unequal values count as different', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  await post(c, { payload: body(event({ account: '', org: '' }),
    event({ request: 'different', account: 'wrong-account', org: 'wrong-organization' })) });
  const partial = c.snapshot(times());
  assert.equal(partial.reason, 'identity-conflict');
  assert.equal(partial.outcome, 'unavailable');
  assert.deepEqual(partial.stats.apiRequestRejected, emptyApiRequestRejected);
  assert.deepEqual(partial.stats.apiRequestIdentity, { ...emptyApiRequestIdentity,
    invalidAttribute: 1, accountDifferent: 1, organizationDifferent: 1 });
  assert.deepEqual(partial.stats.identityByEvent, { accountPresent: 2, accountMatches: 0, organizationPresent: 2, organizationMatches: 0 });
  assert.equal(partial.stats.firstMatchingEventIndex, null);
  assert.deepEqual(c.snapshot(times()).stats, partial.stats);
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(final.reason, 'identity-conflict');
  assert.equal(final.outcome, 'unavailable');
  assert.deepEqual(final.stats, partial.stats);
  for (const value of ['wrong-account', 'wrong-organization']) assert.equal(JSON.stringify(final.stats).includes(value), false);
});

test('all bound-session event buckets reject contradictory identity without granting authentication', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const failed = event({ request: 'failed' }); failed.attributes.push(attr('success', 'false'));
  await post(c, { payload: body(event({ request: '', account: '', org: '' }),
    event({ name: 'api_error', account: 'wrong-account' }), event({ name: 'user_prompt', org: 'wrong-organization' }),
    event({ name: 'assistant_response', at: Date.now() - 60000 }), event({ name: 'tool_result' }),
    event({ name: 'tool_decision' }), event({ name: 'unknown-event' }), failed) });
  const partial = c.snapshot(times());
  assert.equal(partial.reason, 'identity-conflict');
  assert.equal(partial.outcome, 'unavailable');
  assert.equal(partial.counts.matched, 0);
  assert.equal(partial.stats.conflict, true);
  assert.deepEqual(partial.stats.apiRequestRejected, { ...emptyApiRequestRejected, missingRequestId: 1, notSuccess: 1 });
  assert.deepEqual(partial.stats.identityByEvent, { accountPresent: 8, accountMatches: 6, organizationPresent: 8, organizationMatches: 6 });
  assert.equal(partial.stats.firstMatchingEventIndex, 4, 'diagnostic timing is independent of API request eligibility');
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(final.reason, 'identity-conflict');
  assert.equal(final.outcome, 'unavailable');
  assert.deepEqual(final.stats, partial.stats);
});

test('diagnostics count HTTP rejection reasons and ignored and matched events without retaining content', async t => {
  const c = make();
  await c.start();
  t.after(() => c.cancel());
  assert.equal(await post(c, { auth: false }), 401);
  assert.equal(await post(c, { headers: { 'content-encoding': 'gzip' } }), 415);
  assert.equal(await post(c, { headers: { 'content-type': 'application/x-protobuf' } }), 415);
  assert.equal(await post(c, { payload: body(event({ name: 'claude_code.tool_result' })) }), 200);
  assert.equal(await post(c), 200);
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.deepEqual(result.counts, { requests: 2, events: 2, matched: 1, wrongSession: 0, duplicates: 0, ignored: 1 });
  assert.deepEqual(result.stats, {
    requests: 5, accepted: 2,
    rejected: { auth: 1, method: 0, path: 0, contentType: 1, contentEncoding: 1, size: 0, parse: 0, other: 0 },
    contentTypes: { json: 4, protobuf: 1, other: 0, none: 0 }, contentEncodings: { none: 4, gzip: 1, other: 0 },
    events: 2, eventNames: { ...emptyEventNames, apiRequest: 1, toolResult: 1 },
    apiRequestRejected: emptyApiRequestRejected, apiRequestIdentity: emptyApiRequestIdentity,
    qualifyingSuccesses: { telemetryIdentity: 1, provisioningBound: 0 }, authenticationProofKind: 'telemetry-identity',
    boundSessionEvents: 2, ignored: 1, matched: 1,
    identityByEvent: { accountPresent: 2, accountMatches: 2, organizationPresent: 2, organizationMatches: 2 }, firstMatchingEventIndex: 1,
    duplicates: 0, wrongSession: 0, conflict: false
  });
  assert.deepEqual(c.snapshot(times()).stats, result.stats);
  for (const secret of [EMAIL, ACCOUNT, ORG, 'secret-model', c.token, 'req_1', 'claude_code.tool_result'])
    assert.equal(JSON.stringify(result.stats).includes(secret), false);
});

test('diagnostics classify api_error and unknown events while preserving ignored-success evidence', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const failed = event({ request: 'failed' }); failed.attributes.push(attr('success', 'false'));
  assert.equal(await post(c, { payload: body(event({ name: 'claude_code.api_error' }),
    event({ name: 'client-private-name' }), failed, null) }), 200);
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.reason, 'authentication-unavailable');
  assert.deepEqual(result.stats.eventNames, { ...emptyEventNames, apiRequest: 1, apiError: 1, other: 2 });
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, notSuccess: 1 });
  assert.equal(result.stats.ignored, 4);
  assert.equal(result.stats.matched, 0);
  assert.equal(JSON.stringify(result.stats).includes('client-private-name'), false);
});

test('the isolated reachability probe uses a separate token and cannot establish identity', async () => {
  const c = make(); const started = await c.start();
  try {
    assert.match(started.probeToken, /^[a-f0-9]{64}$/);
    assert.notEqual(started.probeToken, c.token);
    assert.equal(await post(c, { method: 'GET', path: '/aih-native-probe', payload: '' }), 401);
    assert.equal(await post(c, { method: 'GET', path: '/aih-native-probe', payload: '',
      headers: { authorization: 'Bearer ' + started.probeToken } }), 200);
    const result = c.snapshot(times());
    assert.equal(result.outcome, 'unavailable');
    assert.equal(result.counts.events, 0);
    assert.equal(result.counts.requests, 0);
    assert.equal(result.stats.requests, 0);
    assert.equal(result.stats.accepted, 0);
    assert.equal(result.stats.rejected.auth, 0);
    assert.equal(JSON.stringify(result).includes(started.probeToken), false);
  } finally { await c.cancel(); }
});

test('a matched api_request event proves identity and retains no content', async () => {
  const c = make();
  await c.start();
  assert.match(c.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await post(c), 200);
  const result = await c.drain({ ...times(), timeoutMs: 500 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.reason, 'observed');
  assert.deepEqual(result.counts, { requests: 1, events: 1, matched: 1, wrongSession: 0, duplicates: 0, ignored: 0 });
  const text = JSON.stringify(result);
  for (const secret of [EMAIL, ACCOUNT, ORG, 'secret-model', c.token, 'req_1']) assert.ok(!text.includes(secret), secret);
});

test('unauthorized, wrong-type, compressed and misrouted requests never count', async () => {
  const c = make();
  await c.start();
  assert.equal(await post(c, { auth: false }), 401);
  assert.equal(await post(c, { headers: { authorization: `Bearer ${'0'.repeat(64)}` } }), 401);
  assert.equal(await post(c, { headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(await post(c, { headers: { 'content-encoding': 'gzip' } }), 415);
  assert.equal(await post(c, { method: 'GET' }), 405);
  assert.equal(await post(c, { path: '/v1/metrics' }), 404);
  assert.equal(await post(c, { path: '/v1/logs?x=1' }), 404);
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.outcome, 'unavailable');
  assert.equal(result.reason, 'authentication-unavailable');
  assert.equal(result.counts.events, 0);
  assert.deepEqual(result.stats.rejected, { auth: 2, method: 1, path: 2, contentType: 1, contentEncoding: 1, size: 0, parse: 0, other: 0 });
});

test('deep, duplicate-key and malformed UTF-8 bodies are rejected without crashing the collector', async () => {
  const c = make();
  await c.start();
  try {
    for (const payload of [
      '{"nested":' + '['.repeat(20000) + '0' + ']'.repeat(20000) + '}',
      '{"resourceLogs":[],"resourceLogs":[]}',
      Buffer.from([0xff])
    ]) assert.equal(await post(c, { payload }), 400);
    assert.equal(await post(c), 200, 'the listener still handles a valid bounded event');
    const result = await c.drain({ ...times(), timeoutMs: 50 });
    assert.equal(result.reason, 'observed');
    assert.equal(result.counts.events, 1);
    assert.equal(result.stats.rejected.parse, 3);
  } finally { await c.cancel(); }
});

test('events for another session are mismatched evidence, not authentication', async () => {
  const c = make();
  await c.start();
  await post(c, { payload: body(event({ session: OTHER })) });
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.reason, 'identity-session-mismatch');
  assert.equal(result.counts.wrongSession, 1);
  assert.equal(result.stats.wrongSession, 1);
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, wrongSession: 1 });
});

test('a wrong-session event beside a match does not become an immediate identity negative', async () => {
  const c = make();
  await c.start();
  try {
    await post(c, { payload: body(event(), event({ session: OTHER, request: 'other-session' })) });
    const partial = c.snapshot(times());
    assert.equal(partial.outcome, 'unavailable');
    assert.equal(partial.reason, 'authentication-unavailable', 'positive authentication still needs final drain');
    assert.equal(partial.counts.matched, 1);
    assert.equal(partial.counts.wrongSession, 1);
    const final = await c.drain({ ...times(), timeoutMs: 50 });
    assert.equal(final.outcome, 'passed');
    assert.equal(final.reason, 'observed');
  } finally { await c.cancel(); }
});

test('a wrong account or organization conflicts even beside a good event', async () => {
  for (const bad of [{ account: '33333333-3333-4333-8333-333333333333' }, { org: '44444444-4444-4444-8444-444444444444' }]) {
    const c = make();
    await c.start();
    await post(c, { payload: body(event({ request: 'a' }), event({ request: 'b', ...bad })) });
    const result = await c.drain({ ...times(), timeoutMs: 50 });
    assert.equal(result.reason, 'identity-conflict');
    assert.equal(result.outcome, 'unavailable');
    assert.equal(result.stats.conflict, true);
    assert.deepEqual(result.stats.apiRequestRejected, emptyApiRequestRejected);
    assert.deepEqual(result.stats.apiRequestIdentity, { ...emptyApiRequestIdentity,
      ...(bad.account ? { accountDifferent: 1 } : { organizationDifferent: 1 }) });
  }
});

test('identical duplicates count once and conflicting duplicates invalidate', async () => {
  const c = make();
  await c.start();
  await post(c, { payload: body(event(), event()) });
  const ok = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(ok.outcome, 'passed');
  assert.equal(ok.counts.matched, 1);
  assert.equal(ok.counts.duplicates, 1);
  assert.equal(ok.stats.duplicates, 1);
  assert.deepEqual(ok.stats.apiRequestRejected, emptyApiRequestRejected);
  const d = make();
  await d.start();
  await post(d, { payload: body(event(), event({ account: '33333333-3333-4333-8333-333333333333' })) });
  const conflict = await d.drain({ ...times(), timeoutMs: 50 });
  assert.equal(conflict.reason, 'identity-conflict');
  assert.deepEqual(conflict.stats.apiRequestRejected, emptyApiRequestRejected);
  assert.deepEqual(conflict.stats.apiRequestIdentity, { ...emptyApiRequestIdentity, accountDifferent: 1 });
});

test('only api_request events inside the launch-to-close window count', async () => {
  const c = make();
  await c.start();
  await post(c, { payload: body(event({ name: 'claude_code.tool_result', request: 'x' }), event({ request: 'late', at: Date.now() + 60000 }),
    event({ request: 'early', at: Date.now() - 60000 })) });
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.reason, 'authentication-unavailable');
  assert.equal(result.counts.matched, 0);
  assert.equal(result.counts.ignored, 3);
  assert.equal(result.stats.ignored, 3);
  assert.deepEqual(result.stats.eventNames, { ...emptyEventNames, apiRequest: 2, toolResult: 1 });
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, outsideWindow: 2 });
});

test('body-text names and other attributes cannot establish identity', async () => {
  const c = make(); await c.start();
  const fallback = event({ request: 'body' });
  fallback.attributes = fallback.attributes.filter(value => value.key !== 'event.name');
  fallback.body = { stringValue: 'claude_code.api_request' };
  const alias = event({ name: 'api-request', request: 'alias' });
  alias.attributes.push(attr('name', 'api_request'));
  await post(c, { payload: body(fallback, alias) });
  assert.equal(c.snapshot(times()).outcome, 'unavailable');
  assert.equal((await c.drain({ ...times(), timeoutMs: 0 })).reason, 'authentication-unavailable');
});

test('a snapshot preserves a known identity conflict and cannot finalize affirmative authentication', async () => {
  const c = make(); await c.start(); await post(c);
  assert.equal(c.snapshot(times()).outcome, 'unavailable');
  await post(c, { payload: body(event({ account: '33333333-3333-4333-8333-333333333333' })) });
  assert.equal(c.snapshot(times()).reason, 'identity-conflict');
  await c.cancel();
});

test('an event without a request id or with a non-success flag is ignored', async () => {
  const c = make();
  await c.start();
  const noRequest = event(); noRequest.attributes = noRequest.attributes.filter(a => a.key !== 'request_id');
  const failed = event({ request: 'f' }); failed.attributes.push(attr('success', 'false'));
  await post(c, { payload: body(noRequest, failed) });
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.reason, 'authentication-unavailable');
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, missingRequestId: 1, notSuccess: 1 });
});

test('bare and qualified documented event names share closed diagnostic buckets', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const names = ['api_request', 'api_error', 'user_prompt', 'assistant_response', 'tool_result', 'tool_decision'];
  const events = names.flatMap(name => [event({ name, request: name }), event({ name: 'claude_code.' + name, request: name + '-prefixed' })]);
  await post(c, { payload: body(...events) });
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.counts.matched, 2);
  assert.deepEqual(result.stats.eventNames, { apiRequest: 2, apiError: 2, userPrompt: 2, assistantResponse: 2, toolResult: 2, toolDecision: 2, other: 0 });
  assert.deepEqual(result.stats.apiRequestRejected, emptyApiRequestRejected);
  assert.equal(result.stats.ignored, 10);
});

test('an explicit true success flag remains accepted', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const successful = event(); successful.attributes.push(attr('success', 'true'));
  await post(c, { payload: body(successful) });
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.counts.matched, 1);
});

test('every present success value other than true is ignored, including unsupported OTLP values', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  const values = [{ stringValue: 'false' }, { stringValue: '' }, { stringValue: 'TRUE' }, { intValue: '1' },
    { boolValue: false }, { doubleValue: 1 }, { arrayValue: { values: [] } }, {}, null];
  const events = values.map((value, index) => {
    const record = event({ request: 'not-success-' + index });
    record.attributes.push({ key: 'success', value });
    return record;
  });
  await post(c, { payload: body(...events) });
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.reason, 'authentication-unavailable');
  assert.equal(result.counts.matched, 0);
  assert.equal(result.counts.ignored, 9);
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, notSuccess: 9 });
});

test('missing and empty session attributes stay wrong-session evidence with distinct diagnostics', async t => {
  const c = make({ sessionId: null }); await c.start(); t.after(() => c.cancel());
  const missing = event({ request: 'missing' }); missing.attributes = missing.attributes.filter(a => a.key !== 'session.id');
  await post(c, { payload: body(missing, event({ session: '', request: 'empty' }), event({ session: OTHER })) });
  c.bindSession(SID);
  const partial = c.snapshot(times());
  assert.equal(partial.reason, 'identity-session-mismatch');
  assert.equal(partial.counts.wrongSession, 3);
  assert.deepEqual(partial.stats.apiRequestRejected, { ...emptyApiRequestRejected, missingSession: 2, wrongSession: 1 });
  assert.deepEqual(c.snapshot(times()).stats, partial.stats);
  const final = await c.drain({ ...times(), timeoutMs: 0 });
  assert.deepEqual(final.stats, partial.stats);
});

test('identity conflicts outside the window retain both rejection diagnostics', async t => {
  const c = make(); await c.start(); t.after(() => c.cancel());
  await post(c, { payload: body(event({ account: 'wrong-account', at: Date.now() - 60000 })) });
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.reason, 'identity-conflict');
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, outsideWindow: 1 });
  assert.deepEqual(result.stats.apiRequestIdentity, { ...emptyApiRequestIdentity, accountDifferent: 1 });
});

test('request ID rejection precedes success and unbound candidates are reevaluated after binding', async t => {
  const c = make({ sessionId: null }); await c.start(); t.after(() => c.cancel());
  const invalid = event({ request: '' }); invalid.attributes.push(attr('success', 'false'));
  await post(c, { payload: body(invalid, event()) });
  const before = c.snapshot(times());
  assert.equal(before.counts.matched, 0);
  assert.deepEqual(before.stats.apiRequestRejected, { ...emptyApiRequestRejected, missingRequestId: 1, wrongSession: 1 });
  c.bindSession(SID);
  const result = await c.drain({ ...times(), timeoutMs: 0 });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.counts.matched, 1);
  assert.deepEqual(result.stats.apiRequestRejected, { ...emptyApiRequestRejected, missingRequestId: 1 });
});

test('request, event and size caps stop acceptance as limit-exceeded', async () => {
  const many = make();
  await many.start();
  const statuses = [];
  for (let i = 0; i < 65; i++) statuses.push(await post(many, { payload: body(event({ request: `r${i}` })) }));
  assert.equal(statuses.at(-1), 429);
  const requestLimit = await many.drain({ ...times(), timeoutMs: 50 });
  assert.equal(requestLimit.reason, 'limit-exceeded');
  assert.equal(requestLimit.stats.requests, 65);
  assert.equal(requestLimit.stats.rejected.other, 1);

  const big = make();
  await big.start();
  assert.equal(await post(big, { payload: 'x'.repeat(262145) }), 413);
  const sizeLimit = await big.drain({ ...times(), timeoutMs: 50 });
  assert.equal(sizeLimit.reason, 'limit-exceeded');
  assert.equal(sizeLimit.stats.rejected.size, 1);

  const events = make();
  await events.start();
  const lots = Array.from({ length: 513 }, (_, i) => event({ request: `e${i}` }));
  assert.equal(await post(events, { payload: body(...lots.slice(0, 256)) }), 200);
  assert.equal(await post(events, { payload: body(...lots.slice(256)) }), 200);
  const eventLimit = await events.drain({ ...times(), timeoutMs: 50 });
  assert.equal(eventLimit.reason, 'limit-exceeded');
  assert.equal(eventLimit.counts.events, 512);
  assert.equal(eventLimit.stats.events, 513);
  assert.equal(eventLimit.stats.ignored, 1);
});

test('a stalled body is cut off by the body timeout', async () => {
  const c = make({ bodyTimeoutMs: 150 });
  await c.start();
  const url = new URL(c.endpoint);
  const closed = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(`POST /v1/logs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${c.token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
    });
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => resolve(true));
    setTimeout(() => reject(new Error('not closed')), 3000).unref();
  });
  assert.equal(closed, true);
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.counts.events, 0);
  assert.equal(result.stats.rejected.other, 1);
});

test('cancel stops acceptance immediately and leaves authentication unavailable', async () => {
  const c = make();
  await c.start();
  await c.cancel();
  await assert.rejects(post(c));
  const result = await c.drain({ ...times(), timeoutMs: 50 });
  assert.equal(result.outcome, 'unavailable');
  assert.equal(result.reason, 'cancelled');
});

test('the listener is closed after drain', async () => {
  const c = make();
  await c.start();
  await c.drain({ ...times(), timeoutMs: 20 });
  await assert.rejects(post(c));
});

test('timing diagnostics attribute events by a keyed tag and never keep the raw session ID', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/harness/native/collector.mjs', import.meta.url), 'utf8');
  const push = /state\.identityEvents\.push\(\{([^}]*)\}/.exec(source)?.[1] ?? '';
  assert.match(push, /tag: attribution\(attrs\.get\('session\.id'\)\)/);
  assert.doesNotMatch(push, /session:/);
});

test('closure keeps only the identity timing aggregate and discards the tagged history', async () => {
  for (const close of [c => c.drain({ ...times(), timeoutMs: 0 }), async c => { await c.cancel(); return c.snapshot(times()); }]) {
    const c = make();
    await c.start();
    await post(c, { payload: body(event({ name: 'user_prompt' }), event({ name: 'user_prompt', session: OTHER, account: '' })) });
    const closed = await close(c);
    assert.deepEqual(closed.stats.identityByEvent, { accountPresent: 1, accountMatches: 1, organizationPresent: 1, organizationMatches: 1 });
    assert.equal(closed.stats.firstMatchingEventIndex, 1);
    // A rebinding after closure cannot re-attribute history that no longer exists.
    c.bindSession(OTHER);
    const after = c.snapshot(times()).stats;
    assert.deepEqual(after.identityByEvent, closed.stats.identityByEvent);
    assert.equal(after.firstMatchingEventIndex, 1);
  }
});
