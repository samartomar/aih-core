import { dirname } from 'node:path';
import { nativeBounds } from './contracts.mjs';
import { claudeSessionArgv } from './claude.mjs';
import { signedInProfileAnchor } from './windows-profile.mjs';

const none = () => ({ sessionId: null, resumed: false, loading: 'unobservable', restrictions: 'unobservable',
  authentication: 'missing', discovery: { complete: false, clientTools: [], serverList: false },
  instructions: { nativeSha256: [], attestations: [], rejected: false, alternateRead: false },
  query: { correlated: false, challengeMatched: false, resultSha256: null, answerSha256: null },
  isolation: 'unobservable', serverPeerBound: false, counts: { observedBytes: 0, telemetryEvents: 0, rpcMessages: 0 } });
const unavailable = (reason, fields = {}) => ({ outcome: 'unavailable', reason, ...fields });
const clockStop = input => input.signal?.aborted ? 'cancelled' : performance.now() >= input.deadline ? 'budget-exhausted' : null;

export function createWindowsProfileRuntime(module, { terminateBounded, observeFacility }) {
  const envFor = (input, profileRoot, telemetry) => ({
    ...module.buildClaudeEnvironment({ platform: 'win32', hostEnv: input.environment, homeDir: input.cell.home,
      scratchDir: input.cell.scratch, runtimeDirs: [dirname(input.pin.executable)], telemetry }),
    CLAUDE_CONFIG_DIR: profileRoot,
    CLAUDE_CODE_SAFE_MODE: '1',
  });
  const contextFor = async input => observeFacility(await module.prepareLifecycleContext({
    lifecycleId: input.definition.lifecycleId, os: 'win32', directory: input.cell.observations,
    deadline: input.deadline, signal: input.signal,
    runtimePins: [{ path: input.pin.executable, sha256: input.definition.executableSha256, byteLength: input.pin.byteLength }],
  }));

  // Both commands use the same pinned lifecycle and restricted environment. Only the main client
  // receives the profile location. No fixture subprocess or data channel gets that environment.
  async function launch(input, profileRoot, argv, telemetry) {
    if (input.pin.sha256 !== input.definition.executableSha256 ||
        !Number.isSafeInteger(input.pin.byteLength) || input.pin.byteLength < 1) return unavailable('executable-changed');
    const initialStop = clockStop(input);
    if (initialStop) return unavailable(initialStop);
    let context, process, stopped, cleanupStartedAt, cleaning, timer, abort, resume;
    const stopNotification = new Promise(resolve => { resume = resolve; });
    const detach = () => {
      clearTimeout(timer);
      if (abort) input.signal?.removeEventListener('abort', abort);
    };
    const cleanup = ({ deadline, graceMs }) => {
      detach();
      return cleaning ??= terminateBounded(process ?? context, deadline, graceMs);
    };
    const stop = reason => {
      stopped ??= reason;
      cleanupStartedAt ??= performance.now();
      void cleanup({ deadline: cleanupStartedAt + nativeBounds.cleanupAllowanceMs, graceMs: nativeBounds.killGraceMs }).finally(resume);
    };
    async function failure(reason) {
      if (!context) return unavailable(reason);
      cleanupStartedAt ??= performance.now();
      const receipt = await cleanup({ deadline: cleanupStartedAt + nativeBounds.cleanupAllowanceMs, graceMs: nativeBounds.killGraceMs });
      return unavailable(receipt.confirmed ? reason : 'termination-unresolved', { cleanup: receipt, cleanupStartedAt });
    }
    try {
      const prepared = await contextFor(input);
      if (prepared.status !== 'ready') return unavailable(clockStop(input) ?? 'termination-unresolved');
      context = prepared.context;
      const blocked = clockStop(input);
      if (blocked) return await failure(blocked);
      if (input.checkProfile && !await input.checkProfile()) return await failure('identity-binding-invalid');
      const afterProfile = clockStop(input);
      if (afterProfile) return await failure(afterProfile);
      const started = await context.start({ file: input.pin.executable, argv, cwd: input.cell.project, env: envFor(input, profileRoot, telemetry) });
      process = started.handle ?? started.partial;
      if (started.status !== 'started' || !process) return await failure(clockStop(input) ?? 'session-launch-failed');
      abort = () => stop('cancelled');
      input.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('budget-exhausted'), Math.max(1, input.deadline - performance.now()));
      if (input.signal?.aborted) abort();
      return { process, stop, detach, cleanup, get stopped() { return stopped; }, get cleanupStartedAt() { return cleanupStartedAt; },
        exited: Promise.race([process.exited, stopNotification]) };
    } catch {
      return await failure(clockStop(input) ?? 'session-launch-failed');
    }
  }

  function collect(run, limit, read) {
    let outputBytes = 0;
    const count = (chunk, use) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > limit) run.stop('limit-exceeded');
      else if (use) read(chunk);
    };
    run.process.stdout.on('data', chunk => count(chunk, true));
    run.process.stderr.on('data', chunk => count(chunk, false));
    return () => Math.max(outputBytes, run.process.failure?.observedBytes ?? 0);
  }

  return {
    async status(input, profileRoot, expected) {
      const run = await launch(input, profileRoot, ['auth', 'status']);
      if (!run.process) return run;
      const chunks = [];
      collect(run, 8192, chunk => chunks.push(Buffer.from(chunk)));
      let anchor = null;
      try {
        run.process.stdin.end();
        const exit = await run.exited;
        if (!run.stopped && exit?.code === 0 && exit.signal == null && !exit.reason && !run.process.failure)
          anchor = signedInProfileAnchor(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), profileRoot, expected);
      } catch { /* Nonsecret status evidence is unavailable. */ }
      finally { for (const chunk of chunks) chunk.fill(0); }
      const cleanupStartedAt = run.cleanupStartedAt ?? performance.now();
      const receipt = await run.cleanup({ deadline: cleanupStartedAt + nativeBounds.cleanupAllowanceMs, graceMs: nativeBounds.killGraceMs });
      observeFacility({ cleanup: receipt, cleanupStartedAt });
      if (!receipt.confirmed) return unavailable('termination-unresolved');
      return anchor && !clockStop(input) ? { anchor } : unavailable(run.stopped ?? clockStop(input) ?? 'authentication-unavailable');
    },

    async session(input) {
      let argv;
      if (!input.model) return unavailable('model-unobservable');
      try { argv = claudeSessionArgv(input.definition.sessionArgv, input.limits, input.model); }
      catch { return unavailable('finite-limits-required'); }
      const collector = module.createClaudeCollector({ expected: input.identity.expected, clientOwned: true, expectedModel: input.model });
      let run;
      try {
        const telemetry = await collector.start();
        run = await launch(input, input.identity.profileRoot, argv, telemetry);
        if (!run.process) { await collector.cancel(); return run; }
      } catch {
        await collector.cancel();
        return unavailable(clockStop(input) ?? 'authentication-unavailable');
      }
      const parser = module.createClaudeStreamParser({ serverName: 'unused', attestTool: 'unused', queryTool: 'unused',
        expectedAnswer: input.challenge, markerSha256: '', challenge: input.challenge, expectedModel: input.model, profileChallenge: true });
      const outputBytes = collect(run, nativeBounds.childOutputBytes, chunk => parser.push(chunk));
      const launchedAtMs = Date.now();
      const status = stream => ({
        ...none(), sessionId: stream.sessionIdConsistent ? stream.sessionId : null,
        modelObservation: stream.modelObservation === 'mismatch' ? 'mismatch' : 'unobservable',
        counts: { observedBytes: outputBytes(), telemetryEvents: 0, rpcMessages: 0 },
      });
      const cleanup = async input => {
        try { return await run.cleanup(input); }
        finally { await collector.cancel(); }
      };
      const finish = async () => {
        try {
          run.process.stdin.end(`Respond with exactly this code and nothing else: ${input.challenge}`);
          const exit = await run.exited;
          const stream = parser.finish();
          const observation = status(stream);
          const stop = run.stopped ?? clockStop(input) ?? run.process.failure?.reason;
          if (stop) return { ...observation, failure: { reason: stop, outcome: 'unavailable' } };
          collector.bindSession(observation.sessionId);
          const telemetry = await collector.drain({ launchedAtMs, closedAtMs: Date.now(),
            timeoutMs: Math.min(nativeBounds.telemetryDrainMs, Math.max(0, input.deadline - performance.now())) });
          const normalizedExit = exit?.signal == null && !exit?.reason && (
            exit?.code === 0 && stream.resultSubtype === 'success' ||
            exit?.code === 1 && ['error_max_turns', 'error_max_budget_usd'].includes(stream.resultSubtype));
          const usage = normalizedExit && !stream.resultUsageInvalid ? stream.usage : null;
          const matched = telemetry.outcome === 'passed' && stream.modelObservation === 'matched';
          const modelObservation = telemetry.reason === 'model-mismatch' || stream.modelObservation === 'mismatch' ? 'mismatch' :
            matched ? 'matched' : 'unobservable';
          const failure = clockStop(input) ?? (stream.status === 'limit-exceeded' ? 'limit-exceeded' :
            stream.status !== 'ok' || !observation.sessionId ? 'session-identity-unobservable' :
              usage ? stream.resultLimitReason : 'usage-unavailable');
          return { ...observation, usage, modelObservation,
            authentication: telemetry.outcome === 'passed' ? 'matched' : telemetry.reason === 'identity-conflict' ? 'conflict' :
              telemetry.reason === 'identity-session-mismatch' ? 'wrong-session' : telemetry.reason === 'limit-exceeded' ? 'limited' : 'missing',
            ...(matched ? { accountUuid: telemetry.accountUuid } : {}),
            restrictions: stream.profileRestrictionsObserved ? 'observed' : 'unobservable',
            profileChallengeMatched: stream.profileChallengeMatched,
            counts: { observedBytes: outputBytes() + telemetry.bytes, telemetryEvents: telemetry.counts.events, rpcMessages: 0 },
            ...(failure ? { failure: { reason: failure, outcome: 'unavailable' } } : {}) };
        } catch {
          return { ...status(parser.snapshot()), failure: { reason: clockStop(input) ?? 'native-internal', outcome: 'unavailable' } };
        } finally { run.detach(); }
      };
      return { pid: run.process.pid, argv: [input.pin.executable, ...argv], challenge: input.challenge,
        get cleanupStartedAt() { return run.cleanupStartedAt; }, observations: finish(),
        snapshot: () => status(parser.snapshot()), cleanup };
    },
  };
}
