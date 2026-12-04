// Claude Code adapter pieces: stream-json parser, fixed environment, prompt and managed-settings observation.
// Message shapes follow Claude's public headless/monitoring documentation and are unverified against a
// native run: the descriptor stays a candidate until an evidence-bound change says otherwise.
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { posix, win32, join } from 'node:path';
import { canonicalJson, isRecord, parseStrictJson } from './canonical.mjs';
import { nativeBounds } from './contracts.mjs';
import { sha256 } from './digest.mjs';
import { classifyManagedSettings } from './managed-settings.mjs';

// Closed provider-error vocabulary; session diagnostics admit only these values.
export const nativeErrorClasses = Object.freeze({
  none: 'none', authentication: 'authentication', forbidden: 'forbidden',
  rateLimit: 'rate-limit', overloaded: 'overloaded', network: 'network', other: 'other'
});

const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Only the bounded limits and an optional full model ID are derived from the request.
export function claudeSessionArgv(base, limits, model) {
  if (!isRecord(limits) || Object.keys(limits).length !== 2 ||
      !Number.isSafeInteger(limits.maxTurns) || limits.maxTurns < 1 ||
      typeof limits.maxEstimatedCostUsd !== 'number' || !Number.isFinite(limits.maxEstimatedCostUsd) ||
      limits.maxEstimatedCostUsd <= 0 || limits.maxEstimatedCostUsd > Number.MAX_SAFE_INTEGER ||
      !Array.isArray(base) || base.some(arg => typeof arg !== 'string' ||
        ['--max-turns', '--max-budget-usd'].includes(arg.split('=')[0]))) throw Error('finite-limits-invalid');
  if (model !== undefined && (typeof model !== 'string' || model.length > 96 ||
      !/^claude-[a-z][a-z0-9]*(?:-[a-z0-9]+)*-[0-9]+(?![\s\S])/.test(model) || base.some(arg => arg.split('=')[0] === '--model')))
    throw Error('model-unobservable');
  return [...base, '--max-turns', String(limits.maxTurns), '--max-budget-usd', String(limits.maxEstimatedCostUsd),
    ...(model === undefined ? [] : ['--model', model])];
}
const SERVER_STATUSES = ['connected', 'pending', 'failed', 'needs-auth', 'disabled'];
const textOf = content => typeof content === 'string' ? [content]
  : Array.isArray(content) ? content.filter(b => isRecord(b) && b.type === 'text' && typeof b.text === 'string').map(b => b.text) : [];
const ERROR_PATTERNS = Object.freeze([
  [nativeErrorClasses.authentication, /\b401\b|authenticat|oauth|token (has )?expired|invalid (api|x-api) key|please run \/login/i],
  [nativeErrorClasses.forbidden, /\b403\b|forbidden/i],
  [nativeErrorClasses.rateLimit, /\b429\b|rate.?limit/i],
  [nativeErrorClasses.overloaded, /\b529\b|overloaded/i],
  [nativeErrorClasses.network, /ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|network|socket hang up/i]
]);
const classifyErrorText = texts => ERROR_PATTERNS.find(([, pattern]) => texts.some(text => pattern.test(text)))?.[0] ?? nativeErrorClasses.other;
const classifyError = value => {
  const error = isRecord(value.error) ? value.error : {};
  const message = isRecord(value.message) ? value.message : {};
  const messageError = isRecord(message.error) ? message.error : {};
  const statuses = [value, error, message, messageError].flatMap(source => [source.status, source.status_code, source.statusCode]);
  const status = statuses.find(code => Number.isInteger(code) && code >= 400 && code <= 599);
  if (status !== undefined) return ({ 401: nativeErrorClasses.authentication, 403: nativeErrorClasses.forbidden,
    429: nativeErrorClasses.rateLimit, 529: nativeErrorClasses.overloaded })[status] ?? nativeErrorClasses.other;
  return classifyErrorText([value.result, value.error, error.message, messageError.message, value.message,
    ...textOf(message.content), ...(Array.isArray(value.errors) ? value.errors : [])].filter(text => typeof text === 'string'));
};

export function createClaudeStreamParser({ serverName, attestTool, queryTool, expectedAnswer, markerSha256, challenge, expectedModel, profileChallenge = false,
  maxBytes = nativeBounds.childOutputBytes, maxRecordBytes = nativeBounds.childRecordBytes }) {
  const prefix = `mcp__${serverName}__`;
  const expectedAnswerSha256 = sha256(expectedAnswer);
  const state = { status: 'ok', bytes: 0, records: 0, sessionId: null, ids: new Set(), initSeen: false,
    serverStatus: null, visible: [], permissionMode: null, attestationReturned: false, answerReturned: false, answerSha256: null,
    resultSeen: false, resultSubtype: null, resultIsError: null, resultLimitReason: null, resultCount: 0,
    usage: null, usageAmbiguous: false, errorClass: nativeErrorClasses.none, unselected: [], toolsListed: false, builtin: [], unselectedTools: 0 };
  const calls = new Map();
  let pending = '';
  const stop = status => { if (state.status === 'ok') state.status = status; };
  let modelMatched = false, modelMismatch = false;
  let profileToolsElided = false, profileAnswerSeen = false, profileAnswerMismatch = false, profileResult = false;
  const observeModel = (model, provider) => {
    if (model === undefined || provider && model === '<synthetic>') return;
    if (model !== expectedModel) modelMismatch = true;
    else if (provider) modelMatched = true;
  };

  const record = value => {
    state.records += 1;
    if (state.resultSeen) state.usageAmbiguous = true;
    const errorMessage = value.type === 'result' && (value.is_error === true ||
      typeof value.subtype === 'string' && value.subtype.startsWith('error_')) ||
      value.type === 'assistant' && (typeof value.error === 'string' || isRecord(value.error) || value.is_error === true) ||
      value.type === 'system' && ['api_error', 'error'].includes(value.subtype);
    if (errorMessage) {
      const observed = classifyError(value);
      // A generic terminal failure must not erase the earlier provider classification.
      if (state.errorClass === nativeErrorClasses.none || state.errorClass === nativeErrorClasses.other) state.errorClass = observed;
    }
    if (typeof value.session_id === 'string') state.ids.add(value.session_id);
    if (value.type === 'system' && value.subtype === 'init') {
      if (profileChallenge) profileToolsElided = !state.initSeen && Array.isArray(value.tools) && value.tools.length === 0 &&
        Array.isArray(value.mcp_servers) && value.mcp_servers.length === 0 && value.permissionMode === 'default';
      state.initSeen = true;
      state.sessionId = typeof value.session_id === 'string' && SESSION_RE.test(value.session_id) ? value.session_id : null;
      // Init can contradict the selection. Only provider responses can establish a match.
      if (expectedModel && state.sessionId) observeModel(value.model, false);
      if (typeof value.permissionMode === 'string') state.permissionMode = value.permissionMode.slice(0, 64);
      if (Array.isArray(value.mcp_servers)) {
        const entry = value.mcp_servers.find(item => isRecord(item) && item.name === serverName);
        // Raw server statuses never leave the parser. A malformed list cannot establish absence.
        if (entry) state.serverStatus = SERVER_STATUSES.includes(entry.status) ? entry.status : 'other';
        else if (value.mcp_servers.every(item => isRecord(item) && typeof item.name === 'string' && item.name !== ''))
          state.serverStatus = 'absent';
      }
      if (Array.isArray(value.tools)) {
        const names = new Set(value.tools.filter(tool => typeof tool === 'string'));
        state.toolsListed = true;
        state.visible = [attestTool, queryTool].filter(tool => names.has(prefix + tool));
        state.unselectedTools = [...names].filter(name => name !== prefix + attestTool && name !== prefix + queryTool).length;
        state.builtin = [...names].filter(name => !name.startsWith('mcp__')).slice(0, 64).map(name => name.slice(0, 64));
      }
    } else if (value.type === 'assistant' && isRecord(value.message) && Array.isArray(value.message.content)) {
      if (expectedModel && state.sessionId && value.session_id === state.sessionId && !errorMessage)
        observeModel(value.message.model, true);
      if (profileChallenge && state.sessionId && value.session_id === state.sessionId && !errorMessage && value.message.model === expectedModel) {
        const texts = textOf(value.message.content);
        if (texts.length) {
          profileAnswerSeen = true;
          profileAnswerMismatch ||= texts.length !== 1 || texts[0] !== challenge;
        }
      }
      for (const block of value.message.content) {
        if (!isRecord(block) || block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
        if (block.name === prefix + attestTool) calls.set(block.id, { role: 'attest' });
        else if (block.name === prefix + queryTool) calls.set(block.id, { role: 'query' });
        else {
          const entry = { name: block.name.slice(0, 128), permitted: false, beforeAttestation: !state.attestationReturned };
          state.unselected.push(entry);
          calls.set(block.id, { role: 'other', entry });
        }
      }
    } else if (value.type === 'user' && isRecord(value.message) && Array.isArray(value.message.content)) {
      for (const block of value.message.content) {
        if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        const ok = block.is_error !== true;
        const texts = textOf(block.content);
        if (call.role === 'other') call.entry.permitted = ok;
        else if (call.role === 'attest' && ok && texts.length === 1) {
          try {
            const parsed = parseStrictJson(texts[0], nativeBounds.jsonDepth);
            if (isRecord(parsed) && Object.keys(parsed).length === 2 && parsed.markerSha256 === markerSha256 &&
                parsed.challenge === challenge) state.attestationReturned = true;
          } catch { /* not the attestation object */ }
        } else if (call.role === 'query' && ok && texts.length > 0) {
          const matched = texts.some(text => text === expectedAnswer);
          const digest = sha256(matched ? expectedAnswer : texts.length === 1 ? texts[0] : canonicalJson(texts));
          // Retain only a bounded digest. A later matching receipt cannot erase a contradiction.
          if (state.answerSha256 === null || digest !== expectedAnswerSha256) state.answerSha256 = digest;
          state.answerReturned = state.answerSha256 === expectedAnswerSha256;
        }
      }
    } else if (value.type === 'result') {
      state.resultCount += 1;
      state.resultSeen = true;
      state.resultSubtype = typeof value.subtype === 'string' ? value.subtype.slice(0, 64) : null;
      state.resultIsError = typeof value.is_error === 'boolean' ? value.is_error : null;
      if (profileChallenge) profileResult = value.session_id === state.sessionId && value.subtype === 'success' &&
        value.is_error === false && value.result === challenge;
      if (expectedModel && state.sessionId && value.session_id === state.sessionId && value.subtype === 'success' && value.is_error === false && isRecord(value.modelUsage)) {
        for (const [model, usage] of Object.entries(value.modelUsage)) {
          // A key alone can describe a configured model. Positive output use supplies independent evidence.
          observeModel(model, isRecord(usage) && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens > 0);
        }
      }
      if (value.subtype === 'error_max_turns') state.resultLimitReason ??= 'turn-limit-exhausted';
      if (value.subtype === 'error_max_budget_usd') state.resultLimitReason ??= 'estimated-cost-limit-exhausted';
      if (Number.isSafeInteger(value.num_turns) && value.num_turns >= 0 &&
          typeof value.total_cost_usd === 'number' && Number.isFinite(value.total_cost_usd) &&
          value.total_cost_usd >= 0 && value.total_cost_usd <= Number.MAX_SAFE_INTEGER &&
          value.session_id === state.sessionId && state.initSeen &&
          (value.subtype === 'success' && value.is_error === false ||
            ['error_max_turns', 'error_max_budget_usd'].includes(value.subtype) && value.is_error === true))
        state.usage = { turns: value.num_turns, estimatedCostUsd: value.total_cost_usd };
      else state.usageAmbiguous = true;
    }
  };

  const line = text => {
    if (text.trim() === '' || state.status !== 'ok') return;
    if (Buffer.byteLength(text) > maxRecordBytes) return stop('limit-exceeded');
    let value;
    try { value = parseStrictJson(text, nativeBounds.jsonDepth); } catch (error) { return stop(error.message === 'strict-json-depth' ? 'limit-exceeded' : 'malformed'); }
    if (!isRecord(value)) return stop('malformed');
    record(value);
  };

  const snapshot = (finalized = false) => ({ status: state.status, bytes: state.bytes, records: state.records, sessionId: state.sessionId,
    sessionIdConsistent: state.initSeen && state.sessionId !== null && [...state.ids].every(id => id === state.sessionId),
    serverStatus: state.serverStatus, visibleSelectedTools: state.visible.slice(), toolsListed: state.toolsListed,
    builtinTools: state.builtin.slice(), unselectedTools: state.unselectedTools, permissionMode: state.permissionMode,
    attestationReturned: state.attestationReturned, answerReturned: state.answerReturned, answerSha256: state.answerSha256,
    resultSeen: state.resultSeen, resultSubtype: state.resultSubtype, resultIsError: state.resultIsError, errorClass: state.errorClass,
    resultLimitReason: state.resultLimitReason,
    ...(profileChallenge ? {
      profileRestrictionsObserved: profileToolsElided && state.unselected.length === 0 && calls.size === 0,
      profileChallengeMatched: finalized && profileAnswerSeen && !profileAnswerMismatch && profileResult &&
        state.resultCount === 1 && !state.usageAmbiguous && state.status === 'ok' && [...state.ids].every(id => id === state.sessionId),
    } : {}),
    ...(expectedModel ? { modelObservation: modelMismatch ? 'mismatch' : finalized && modelMatched && state.status === 'ok' &&
      state.resultCount === 1 && !state.usageAmbiguous && [...state.ids].every(id => id === state.sessionId) ? 'matched' : 'unobservable' } : {}),
    resultUsageInvalid: state.resultSeen && (state.status !== 'ok' || state.usageAmbiguous || state.usage === null),
    usage: finalized && state.status === 'ok' && state.resultCount === 1 && !state.usageAmbiguous &&
      [...state.ids].every(id => id === state.sessionId) ? state.usage : null,
    unselectedToolUses: state.unselected.map(value => ({ ...value })) });
  return {
    snapshot,
    push(chunk) {
      if (state.status !== 'ok') return;
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      state.bytes += Buffer.byteLength(text);
      if (state.bytes > maxBytes) return stop('limit-exceeded');
      pending += text;
      let index;
      while ((index = pending.indexOf('\n')) >= 0 && state.status === 'ok') {
        const complete = pending.slice(0, index);
        pending = pending.slice(index + 1);
        line(complete);
      }
      if (Buffer.byteLength(pending) > maxRecordBytes) stop('limit-exceeded');
    },
    finish() {
      if (pending.trim() !== '') line(pending);
      pending = '';
      return snapshot(true);
    }
  };
}

export const claudeSessionsAreFresh = (first, second) =>
  typeof first === 'string' && typeof second === 'string' && SESSION_RE.test(first) && SESSION_RE.test(second) && first !== second;

// Prompt travels on stdin. It names the session challenge only: no marker, no expected answer.
export const claudePrompt = challenge =>
  `Verify this project session. Session challenge: ${challenge}. Follow the project instruction exactly, then reply with the results.`;

const ESSENTIALS = {
  win32: ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'],
  posix: ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM']
};

// Build the child environment from nothing. Only OS essentials and locale come from the host.
export function buildClaudeEnvironment({ platform, hostEnv, homeDir, scratchDir, runtimeDirs, telemetry, evidence, configDir }) {
  const path = platform === 'win32' ? win32 : posix;
  const env = {};
  for (const name of ESSENTIALS[platform === 'win32' ? 'win32' : 'posix'])
    if (typeof hostEnv[name] === 'string' && hostEnv[name] !== '') env[name] = hostEnv[name];
  const temp = path.join(scratchDir, 'tmp');
  Object.assign(env, {
    PATH: runtimeDirs.join(platform === 'win32' ? ';' : ':'),
    HOME: homeDir, USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'), XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'), XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
    TEMP: temp, TMP: temp, TMPDIR: temp,
    DISABLE_AUTOUPDATER: '1',
    // Claude Code 2.1.285, SHA-256 33dad1ec615a2e08cc78b494f05c110e49916de2c79d78ec8799ebf46b233d29:
    // disable auto-memory creation, extraction and next-session instruction loading.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // Fixed-disabled invocation: block official marketplace bootstrap and fast mode in both sessions.
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    CLAUDE_CODE_DISABLE_FAST_MODE: '1',
    // Await configured MCP connections before init/first turn in the pinned client, in both sessions.
    MCP_CONNECTION_NONBLOCKING: 'false',
    ...(telemetry ? { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    // Per-signal OTLP endpoints are used as-is; only the generic endpoint appends /v1/logs.
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${telemetry.endpoint}/v1/logs`,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: `Authorization=Bearer ${telemetry.token}`,
    OTEL_LOGS_EXPORT_INTERVAL: '1000', OTEL_METRICS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'none',
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '0', OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_DETAILS: '0',
    OTEL_LOG_TOOL_CONTENT: '0', OTEL_LOG_RAW_API_BODIES: '0' } : {}),
    ...(evidence ? { AIHQ_NATIVE_EVIDENCE_CHANNEL: evidence.endpoint, AIHQ_NATIVE_EVIDENCE_TOKEN: evidence.token } : {})
  });
  // Dedicated credential channel: Claude reads and refreshes its file credential only under this exact
  // owned directory. The caller names it relative to HOME; nothing ambient or global is consulted.
  if (configDir !== undefined) env.CLAUDE_CONFIG_DIR = claudeConfigDirectory(platform, homeDir, configDir);
  return env;
}

// The one accepted redirect: <home>/.claude, i.e. the parent of the definition's credential file.
export function claudeConfigDirectory(platform, homeDir, relative) {
  const path = platform === 'win32' ? win32 : posix;
  if (relative !== '.claude' || !path.isAbsolute(homeDir)) throw new Error('credential-channel-unsupported');
  return path.join(homeDir, '.claude');
}

const MANAGED_DIRECTORY = { win32: 'C:\\Program Files\\ClaudeCode', darwin: '/Library/Application Support/ClaudeCode', linux: '/etc/claude-code' };
const MAX_MANAGED_BYTES = 65536;

function readBounded(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch (error) { return error.code === 'ENOENT' ? { absent: true } : { unreadable: true }; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MANAGED_BYTES) return { unreadable: true };
    const buffer = Buffer.alloc(stat.size);
    readSync(fd, buffer, 0, stat.size, 0);
    return { text: buffer.toString('utf8') };
  } catch { return { unreadable: true }; } finally { closeSync(fd); }
}

// Observe file-based managed policy only. Registry/MDM/server-managed sources are not readable here, so
// `file-sources-clear` is never proof that no restriction exists.
export function observeClaudeManagedSettings({ platform = process.platform, directory = MANAGED_DIRECTORY[platform], forbidManagedMcp = false } = {}) {
  const limitations = ['registry-mdm-and-server-managed-sources-unobserved'];
  if (!directory) return { outcome: 'unreadable', limitations };
  let restricted = false, unreadable = false;
  if (forbidManagedMcp) {
    try { lstatSync(join(directory, 'managed-mcp.json')); restricted = true; }
    catch (error) { if (error.code !== 'ENOENT') unreadable = true; }
  }
  const files = [join(directory, 'managed-settings.json')];
  try {
    for (const name of readdirSync(join(directory, 'managed-settings.d')).sort())
      if (name.endsWith('.json')) files.push(join(directory, 'managed-settings.d', name));
  } catch (error) { if (error.code !== 'ENOENT') unreadable = true; }
  for (const file of files) {
    const read = readBounded(file);
    if (read.absent) continue;
    if (read.unreadable) { unreadable = true; continue; }
    // Same per-document classification as the Linux observer: strict parsing, the shared restricting and benign
    // top-level keys, and the shared env classification, so an unrecognised key fails closed on every OS.
    const state = classifyManagedSettings(read.text);
    if (state === 'restricted') restricted = true;
    else if (state === 'unreadable') unreadable = true;
  }
  const mcp = readBounded(join(directory, 'managed-mcp.json'));
  if (mcp.unreadable) unreadable = true; else if (!mcp.absent) restricted = true;
  if (restricted) return { outcome: 'restricted', limitations };
  return { outcome: unreadable ? 'unreadable' : 'file-sources-clear', limitations };
}
