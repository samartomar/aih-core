// Stop an ordinary Apply at a filesystem boundary. All completed filesystem calls are real, and SIGKILL bypasses
// the writer's finally block. The parent sees the last completed effect without interposing in recovery.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';

const [, , member, phase, request, staging] = process.argv;
const folder = dirname(member);
const stop = path => {
  fs.writeSync(1, JSON.stringify({ phase, path }));
  process.kill(process.pid, 'SIGKILL');
};
const isStage = path => typeof path === 'string' && dirname(path) === folder && basename(path).startsWith('.aih-owned-file.');
const open = fs.openSync;
fs.openSync = (path, flags, mode) => {
  const leased = typeof flags === 'number' && Boolean(flags & fs.constants.UV_FS_O_TEMPORARY);
  if (leased && staging === 'fallback') throw Object.assign(new Error('delete on close unavailable'), { code: 'ENOTSUP' });
  const result = open(path, flags, mode);
  if (phase === 'before-file-identity' && (flags === 'wx' || leased) && isStage(path)) stop(path);
  return result;
};
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (phase === 'before-publication' && to === member) stop(from);
  link(from, to);
  if (phase === 'after-staging-handoff' && isStage(from) && isStage(to)) stop(to);
  if (phase === 'after-publication' && to === member) stop(from);
};
syncBuiltinESMExports();

const { prepare, apply } = await import('../../dist/core/engine-api.js');
const ready = await prepare(JSON.parse(request), { logging: 'off' });
if (ready.status !== 'ready') throw new Error(JSON.stringify(ready.diagnostics));
await apply(ready.prepared, { approved: true, origin: 'automation', reviewDigest: ready.review.reviewDigest }, { logging: 'off' });
