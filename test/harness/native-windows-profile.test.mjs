import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildClaudeEnvironment, createClaudeStreamParser } from '../../src/harness/native/claude.mjs';
import { createClaudeCollector } from '../../src/harness/native/collector.mjs';
import { nativeVerificationDefinitions } from '../../src/harness/native/contracts.mjs';
import { createWindowsProfileRuntime } from '../../src/harness/native/profile-session.mjs';
import { signedInProfileAnchor } from '../../src/harness/native/windows-profile.mjs';

const MODEL = 'claude-opus-5-5';
const SESSION = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';
const ORG = '00000000-0000-4000-8000-000000000003';
const EMAIL = 'example@example.test';
const PROFILE = 'C:\verified-profile';
const CHALLENGE = 'a9c7e5f1';
const definition = nativeVerificationDefinitions.find(value => value.authenticationMode === 'signed-in-profile');
const authStatus = { loggedIn: true, authMethod: 'claude.ai', configDirectory: PROFILE, orgId: ORG, email: EMAIL };

test('the signed-in profile identity comes from public status for the exact selected profile', () => {
  const anchor = (overrides, expected) => signedInProfileAnchor(JSON.stringify({ ...authStatus, ...overrides }), PROFILE, expected);
  assert.deepEqual(anchor({}), { email: EMAIL, organizationId: ORG });
  assert.deepEqual(anchor({ accountUuid: ACCOUNT }), { accountUuid: ACCOUNT, organizationId: ORG });
  assert.deepEqual(anchor({}, { accountUuid: ACCOUNT, organizationId: ORG }), { accountUuid: ACCOUNT, organizationId: ORG });
  assert.deepEqual(anchor({ orgId: undefined, email: undefined }, { accountUuid: ACCOUNT, organizationId: ORG }), { accountUuid: ACCOUNT, organizationId: ORG });
  assert.equal(anchor({ orgId: '7436d144-e737-4a6a-a559-fe4daacb63c9' }, { accountUuid: ACCOUNT, organizationId: ORG }), null);
  for (const wrong of [{ loggedIn: false }, { authMethod: 'api_key' }, { configDirectory: 'C:\other' },
    { configDirectory: undefined }, { accountUuid: 'invalid' }, { accountUuid: null }, { orgId: undefined }, { email: undefined }])
    assert.equal(anchor(wrong), null);
});

function fixture({ initialization = {}, response = CHALLENGE, stdioSession = SESSION } = {}) {
  const attempts = [];
  let terminations = 0;
  const module = { buildClaudeEnvironment, createClaudeStreamParser, createClaudeCollector,
    async prepareLifecycleContext(input) {
      assert.deepEqual(input.runtimePins, [{ path: 'C:\runtime\claude.exe', sha256: definition.executableSha256, byteLength: 243751072 }]);
      return { status: 'ready', context: { async start(attempt) {
        attempts.push(attempt);
        const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
        stdin.resume();
        const exited = new Promise(resolve => stdin.once('end', async () => {
          if (attempt.argv[0] === 'auth') stdout.write(JSON.stringify(authStatus));
          else {
            const attrs = { 'event.name': 'api_request', 'session.id': SESSION, request_id: 'request-1',
              'user.account_uuid': ACCOUNT, 'organization.id': ORG, 'user.email': EMAIL, model: MODEL };
            const event = { timeUnixNano: String(BigInt(Date.now()) * 1000000n),
              attributes: Object.entries(attrs).map(([key, stringValue]) => ({ key, value: { stringValue } })) };
            const sent = await fetch(attempt.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, {
              method: 'POST', headers: { 'content-type': 'application/json',
                authorization: attempt.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS.slice('Authorization='.length) },
              body: JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [event] }] }] }),
            });
            assert.equal(sent.status, 200);
            for (const row of [
              { type: 'system', subtype: 'init', session_id: SESSION, permissionMode: 'default', mcp_servers: [], tools: [], ...initialization },
              { type: 'assistant', session_id: stdioSession, message: { model: MODEL, content: [{ type: 'text', text: response }] } },
              { type: 'result', session_id: SESSION, subtype: 'success', is_error: false, result: response, num_turns: 1, total_cost_usd: 0.01 },
            ]) stdout.write(JSON.stringify(row) + '\n');
          }
          stdout.end();
          stderr.end();
          resolve({ code: 0, signal: null });
        }));
        return { status: 'started', handle: { pid: 12, stdin, stdout, stderr, exited } };
      } } };
    },
  };
  const runtime = createWindowsProfileRuntime(module, { observeFacility: value => value,
    async terminateBounded() { terminations += 1; return { confirmed: true, survivors: [] }; } });
  const input = { definition, deadline: performance.now() + 5000, model: MODEL, challenge: CHALLENGE,
    limits: { maxTurns: 1, maxEstimatedCostUsd: 1 }, environment: { USERPROFILE: 'C:\other', ANTHROPIC_API_KEY: 'untouched' },
    cell: { home: 'C:\temp\cell\home', project: 'C:\temp\cell\project', scratch: 'C:\temp\cell\scratch' },
    pin: { executable: 'C:\runtime\claude.exe', sha256: definition.executableSha256, byteLength: 243751072 },
    identity: { profileRoot: PROFILE, expected: { email: EMAIL, organizationId: ORG } } };
  return { runtime, input, attempts, get terminations() { return terminations; } };
}

test('the pinned client alone gets the selected sign-in profile and a bounded no-tool session', async () => {
  const run = fixture();
  assert.deepEqual((await run.runtime.status(run.input, PROFILE)).anchor, { email: EMAIL, organizationId: ORG });
  const handle = await run.runtime.session(run.input);
  const evidence = await handle.observations;
  assert.equal(evidence.authentication, 'matched');
  assert.equal(evidence.accountUuid, ACCOUNT);
  assert.equal(evidence.modelObservation, 'matched');
  assert.equal(evidence.profileChallengeMatched, true);
  assert.equal(evidence.restrictions, 'observed');
  assert.equal(evidence.isolation, 'unobservable');
  assert.equal(evidence.serverPeerBound, false);
  assert.deepEqual(evidence.usage, { turns: 1, estimatedCostUsd: 0.01 });
  assert.equal((await handle.cleanup({ deadline: performance.now() + 5000, graceMs: 1000 })).confirmed, true);
  assert.equal(run.terminations, 2);
  assert.deepEqual(run.attempts[0].argv, ['auth', 'status']);
  assert.equal(run.attempts[0].env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, undefined);
  for (const { env, file } of run.attempts) {
    assert.equal(file, 'C:\runtime\claude.exe');
    assert.equal(env.CLAUDE_CONFIG_DIR, PROFILE);
    assert.equal(env.CLAUDE_CODE_SAFE_MODE, '1');
    assert.equal(env.HOME, 'C:\temp\cell\home');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.AIHQ_NATIVE_EVIDENCE_TOKEN, undefined);
  }
  assert.ok(run.attempts[1].argv.includes('--strict-mcp-config'));
  assert.ok(run.attempts[1].argv.includes('--no-session-persistence'));
  assert.ok(run.attempts[1].argv.includes('--model'));
});

test('wrong program or profile binding is refused before the client starts', async () => {
  const run = fixture();
  assert.equal((await run.runtime.session({ ...run.input, pin: { ...run.input.pin, sha256: '0'.repeat(64) } })).reason, 'executable-changed');
  assert.equal((await run.runtime.session({ ...run.input, checkProfile: async () => false })).reason, 'identity-binding-invalid');
  assert.deepEqual(run.attempts, []);
});

test('profile evidence does not credit unexpected tools, a different response or another session', async () => {
  for (const options of [{ initialization: { mcp_servers: [{ name: 'other' }] } }, { initialization: { tools: undefined } },
    { response: 'wrong' }, { stdioSession: '00000000-0000-4000-8000-000000000004' }]) {
    const run = fixture(options), handle = await run.runtime.session(run.input);
    const evidence = await handle.observations;
    if (options.initialization) assert.equal(evidence.restrictions, 'unobservable');
    else assert.equal(evidence.profileChallengeMatched, false);
    await handle.cleanup({ deadline: performance.now() + 5000, graceMs: 1000 });
  }
});
