// Adapted from ai-harness f5d5f84b9006b628778983dab56dd92dc8888156 (Apache-2.0).
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isProxy } from "node:util/types";
import { containedPath, inspectContainedRelativePath } from "./contained-path.js";
import { readRegularFileWithStats, retryTransient } from "./fsxn.js";

export type OwnedFileRead =
  | { state: "absent" }
  | { state: "present"; bytes: Buffer; mode: number }
  | { state: "unreadable"; detail: string };

/** A regular file's device and inode, or `undefined` when it is absent or not a regular file. */
export function fileIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isFile() ? `${stats.dev}:${stats.ino}` : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The name a write stages its file under, in the destination's own folder. */
const stagedName = (): string => `.aih-owned-file.${process.pid}.${randomUUID()}.tmp`;
const STAGED_NAME = /^\.aih-owned-file\.[0-9]+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const STAGE_FOLDER = /^\.aih-owned-stage\.[0-9]+\.[0-9a-f-]{36}$/;
const DELETE_ON_CLOSE = (constants as Record<string, number | undefined>).UV_FS_O_TEMPORARY ?? 0;

export type StageReservation =
  | { name: string; identity: string; file: string }
  | { kind: "link"; identity: string; file: string };

export function validStageReservation(value: unknown): value is StageReservation {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
  const reservation = value as StageReservation;
  if (typeof reservation.identity !== 'string' || !/^\d{1,40}:[1-9]\d{0,39}$/.test(reservation.identity) ||
      typeof reservation.file !== 'string' || !STAGED_NAME.test(reservation.file)) return false;
  return 'kind' in reservation ? reservation.kind === 'link' : typeof reservation.name === 'string' && STAGE_FOLDER.test(reservation.name);
}

export class StagedCleanupPending extends Error {
  constructor(cause: unknown) { super('staging-cleanup-pending', { cause }); }
}

function retryStageCleanup<T>(cleanup: () => T): T | undefined {
  try { return retryTransient(cleanup); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StagedCleanupPending(cause);
  }
}

/** Remove only a proven staging name. A dedicated staging directory can also be removed once empty. */
export function releaseRecordedStage(folder: string, final: string, stage: StageReservation, identity?: string): void {
  if (!validStageReservation(stage) || !nativeRealpath || final.toLowerCase() === stage.file.toLowerCase()) return;
  retryStageCleanup(() => {
    if (nativeRealpath(folder) !== folder) return;
    const directory = 'name' in stage ? join(folder, stage.name) : folder;
    const stillOwned = () => {
      const stats = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      return stats?.isDirectory() && `${stats.dev}:${stats.ino}` === stage.identity && nativeRealpath(directory) === directory;
    };
    if (!stillOwned()) return;
    const temporary = join(directory, stage.file);
    const stats = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    if (stats) {
      if (!stats.isFile() || stats.ino === 0n || `${stats.dev}:${stats.ino}` !== identity) return;
      if (stats.nlink !== 1n && (stats.nlink !== 2n || fileIdentity(join(folder, final)) !== identity)) return;
      if (!stillOwned() || fileIdentity(temporary) !== identity) return;
      unlinkSync(temporary);
    }
    if ('name' in stage && stillOwned()) {
      try { rmdirSync(directory); }
      catch (error) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    }
  });
}

/** Unsupported filesystem primitives, or permission to open the extra delete-on-close lease was refused. */
function unavailableLease(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES', 'EPERM'].includes(code);
}

/**
 * Windows removes the original link on close, including process exit. Record the exact inode before making a second
 * link, which survives close. Creating the inode in the destination folder gives it the destination's inherited ACL.
 */
function writeLeasedStage({ directory, final, pinned, contents, mode, assertDestination, staged, publish }: {
  directory: string; final: string; pinned: string; contents: Buffer; mode: number;
  assertDestination: () => void;
  staged: (identity: string, stage: StageReservation) => void;
  publish: (temporary: string, identity: string) => void;
}): boolean {
  const lease = join(directory, stagedName());
  const stage: StageReservation = { kind: 'link', identity: pinned, file: stagedName() };
  const temporary = join(directory, stage.file);
  let file: number;
  // Windows refuses delete-on-close for a file created with the read-only attribute. Set the reviewed mode before publication.
  try { file = openSync(lease, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | DELETE_ON_CLOSE, mode | 0o200); }
  catch (error) { if (unavailableLease(error)) return false; throw error; }
  let recorded: string | undefined;
  try {
    try {
      const stats = fstatSync(file, { bigint: true });
      const identity = `${stats.dev}:${stats.ino}`;
      staged(identity, stage);
      recorded = identity;
      assertDestination();
      if (fileIdentity(lease) !== identity) throw new Error('staging file changed before handoff');
      try { retryTransient(() => linkSync(lease, temporary)); }
      catch (error) { if (unavailableLease(error)) return false; throw error; }
      writeFileSync(file, contents);
      fchmodSync(file, mode);
    } finally { closeSync(file); }
    publish(temporary, recorded);
  } finally {
    releaseRecordedStage(directory, final, stage, recorded);
  }
  return true;
}

/**
 * Finish a new file's publication that stopped halfway. An exclusive write links its staged file to the final name and
 * then removes the staged name; a process ended between the two leaves the file with both names, and every later read
 * refuses it as an alias. `folder` is a canonical folder; the staged name is removed only when the file `name` in it has
 * `identity` and exactly two names, `name` is not itself a staged name, the other name is the one staged name in that
 * folder with that identity, and the folder is still the one first checked. Returns whether it was removed; anything
 * else leaves every name as it was.
 */
export function releaseStagedName(folder: string, name: string, identity: string): boolean {
  if (STAGED_NAME.test(name) || typeof nativeRealpath !== "function") return false;
  return retryStageCleanup(() => {
    const folderIdentity = (): string | undefined => {
      const stats = lstatSync(folder, { bigint: true });
      return stats.isDirectory() && !stats.isSymbolicLink() && nativeRealpath(folder) === folder ? `${stats.dev}:${stats.ino}` : undefined;
    };
    const pinned = folderIdentity();
    if (pinned === undefined) return false;
    const stats = lstatSync(join(folder, name), { bigint: true });
    if (!stats.isFile() || stats.ino === 0n || stats.nlink !== 2n || `${stats.dev}:${stats.ino}` !== identity) return false;
    const staged = readdirSync(folder).filter(entry => STAGED_NAME.test(entry) && fileIdentity(join(folder, entry)) === identity);
    if (staged.length !== 1 || folderIdentity() !== pinned) return false;
    unlinkSync(join(folder, staged[0] as string));
    return true;
  }) ?? false;
}

export type OwnedFileAction = "assert" | "write" | "remove";

export type OwnedFileExpectation = { absent: true } | { sha256: string; mode?: number };

export interface OwnedFileStep {
  action?: OwnedFileAction;
  path: string;
  mode: number;
  contents?: Buffer;
  expect: OwnedFileExpectation;
  prior?: Buffer;
  priorMode?: number;
}

export interface OwnedFilePolicy {
  label: string;
  maxFileBytes: number;
  contentDirectoryMode: number;
  stateDirectoryMode: number;
  statePaths: ReadonlySet<string>;
  assertOwnedPath(path: string, ownState: boolean): void;
  assertResolvedSegments(segments: readonly string[], requested: string, ownState: boolean): void;
  assertAction?(path: string, action: OwnedFileAction, ownState: boolean): void;
}

const MAX_STEPS = 100_000;
const MAX_TOTAL_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const SAFE_LABEL = /^[\x20-\x7e]{1,80}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const UNSAFE_PATH_TEXT = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const STEP_KEYS = new Set([
  "action",
  "path",
  "mode",
  "contents",
  "expect",
  "prior",
  "priorMode",
]);

interface SnapshotPolicy extends OwnedFilePolicy {
  statePaths: ReadonlySet<string>;
}

const nativeRealpath = (realpathSync as unknown as { native?: (path: string) => string }).native;

function safeText(value: string): string {
  const bounded = [...value].slice(0, 512).join("");
  return bounded.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
}

function ownData(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) {
    throw new Error("invalid owned file transaction steps");
  }
  return descriptor.value;
}

function optionalOwnData(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor) || !descriptor.enumerable) {
    throw new Error("invalid owned file transaction steps");
  }
  return descriptor.value;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validMode(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" && value >= 0 && value <= 0o777;
}

function validPath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > 1_024 ||
    isAbsolute(path) ||
    path.includes("\\") ||
    path.includes(":") ||
    UNSAFE_PATH_TEXT.test(path)
  ) {
    return false;
  }
  const segments = path.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function snapshotExpectation(value: unknown): OwnedFileExpectation {
  if (!plainObject(value) || Object.getOwnPropertySymbols(value).length !== 0) {
    throw new Error("invalid owned file transaction steps");
  }
  const names = Object.getOwnPropertyNames(value);
  if (names.length === 1 && names[0] === "absent" && ownData(value, "absent") === true) {
    return { absent: true };
  }
  if (
    (names.length === 1 || names.length === 2) &&
    names.includes("sha256") &&
    names.every((name) => name === "sha256" || name === "mode")
  ) {
    const digest = ownData(value, "sha256");
    const hasMode = names.includes("mode");
    const mode = optionalOwnData(value, "mode");
    if (typeof digest === "string" && SHA256.test(digest) && (!hasMode || validMode(mode))) {
      return { sha256: digest, ...(hasMode ? { mode: mode as number } : {}) };
    }
  }
  throw new Error("invalid owned file transaction steps");
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function snapshotSteps(input: readonly OwnedFileStep[], policy: SnapshotPolicy): OwnedFileStep[] {
  if (
    isProxy(input) ||
    !Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    Object.getOwnPropertySymbols(input).length !== 0 ||
    input.length > MAX_STEPS
  ) {
    throw new Error("invalid owned file transaction steps");
  }
  const names = Object.getOwnPropertyNames(input);
  if (
    names.length !== input.length + 1 ||
    !names.includes("length") ||
    names.some((name) => name !== "length" && !/^(?:0|[1-9][0-9]*)$/.test(name))
  ) {
    throw new Error("invalid owned file transaction steps");
  }

  let totalBytes = 0;
  const snapshots: OwnedFileStep[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const candidate = ownData(input, String(index));
    if (!plainObject(candidate) || Object.getOwnPropertySymbols(candidate).length !== 0) {
      throw new Error("invalid owned file transaction steps");
    }
    const keys = Object.getOwnPropertyNames(candidate);
    if (keys.some((key) => !STEP_KEYS.has(key))) {
      throw new Error("invalid owned file transaction steps");
    }
    const path = ownData(candidate, "path");
    const mode = ownData(candidate, "mode");
    const expect = snapshotExpectation(ownData(candidate, "expect"));
    const rawAction = optionalOwnData(candidate, "action");
    const rawContents = optionalOwnData(candidate, "contents");
    const rawPrior = optionalOwnData(candidate, "prior");
    const priorMode = optionalOwnData(candidate, "priorMode");
    const action =
      rawAction === undefined ? (rawContents === undefined ? "remove" : "write") : rawAction;
    if (
      !validPath(path) ||
      !validMode(mode) ||
      (action !== "assert" && action !== "write" && action !== "remove") ||
      (rawContents !== undefined && !Buffer.isBuffer(rawContents)) ||
      (rawPrior !== undefined && !Buffer.isBuffer(rawPrior)) ||
      (priorMode !== undefined && !validMode(priorMode))
    ) {
      throw new Error("invalid owned file transaction steps");
    }
    const contents = rawContents === undefined ? undefined : Buffer.from(rawContents);
    const prior = rawPrior === undefined ? undefined : Buffer.from(rawPrior);
    if (
      (contents !== undefined && contents.byteLength > policy.maxFileBytes) ||
      (prior !== undefined && prior.byteLength > policy.maxFileBytes)
    ) {
      throw new Error("invalid owned file transaction steps");
    }
    totalBytes += (contents?.byteLength ?? 0) + (prior?.byteLength ?? 0);
    if (totalBytes > MAX_TOTAL_SNAPSHOT_BYTES) {
      throw new Error("invalid owned file transaction steps");
    }
    const mutation = action !== "assert";
    if (
      (action === "assert" &&
        (contents !== undefined || prior !== undefined || priorMode !== undefined)) ||
      (action === "write" && contents === undefined) ||
      (action === "remove" && contents !== undefined) ||
      ("absent" in expect && (prior !== undefined || priorMode !== undefined)) ||
      ("sha256" in expect &&
        mutation &&
        (prior === undefined ||
          sha256(prior) !== expect.sha256 ||
          (expect.mode !== undefined && priorMode !== expect.mode)))
    ) {
      throw new Error("invalid owned file transaction steps");
    }
    const ownState = policy.statePaths.has(path);
    policy.assertOwnedPath(path, ownState);
    policy.assertAction?.(path, "assert", ownState);
    if (action !== "assert") {
      policy.assertAction?.(path, action, ownState);
      policy.assertAction?.(path, prior === undefined ? "remove" : "write", ownState);
    }
    snapshots.push({
      action,
      path,
      mode,
      ...(contents === undefined ? {} : { contents }),
      expect,
      ...(prior === undefined ? {} : { prior }),
      ...(priorMode === undefined ? {} : { priorMode }),
    });
  }
  return snapshots;
}

function snapshotPolicy(policy: OwnedFilePolicy): SnapshotPolicy {
  if (isProxy(policy)) {
    throw new Error("invalid owned file transaction policy");
  }
  const label = SAFE_LABEL.test(policy.label) ? policy.label : "owned file transaction";
  const actionDescriptor = Object.getOwnPropertyDescriptor(policy, "assertAction");
  const inheritedAction = actionDescriptor === undefined && "assertAction" in policy;
  const assertAction =
    actionDescriptor === undefined
      ? undefined
      : "value" in actionDescriptor && actionDescriptor.enumerable
        ? actionDescriptor.value
        : null;
  if (
    inheritedAction ||
    !Number.isSafeInteger(policy.maxFileBytes) ||
    policy.maxFileBytes < 0 ||
    !validMode(policy.contentDirectoryMode) ||
    !validMode(policy.stateDirectoryMode) ||
    !(policy.statePaths instanceof Set) ||
    typeof policy.assertOwnedPath !== "function" ||
    typeof policy.assertResolvedSegments !== "function" ||
    (assertAction !== undefined && typeof assertAction !== "function")
  ) {
    throw new Error("invalid owned file transaction policy");
  }
  return {
    label,
    maxFileBytes: policy.maxFileBytes,
    contentDirectoryMode: policy.contentDirectoryMode,
    stateDirectoryMode: policy.stateDirectoryMode,
    statePaths: new Set(policy.statePaths),
    assertOwnedPath: policy.assertOwnedPath,
    assertResolvedSegments: policy.assertResolvedSegments,
    ...(assertAction === undefined
      ? {}
      : { assertAction: assertAction as OwnedFilePolicy["assertAction"] }),
  };
}

function lstatOrAbsent(path: string, label: string): Stats | undefined {
  try {
    return retryTransient(() => lstatSync(path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(`${label} path is inaccessible: ${safeText(path)} (${code ?? "unknown"})`);
  }
}

export function resolveOwnedFileRoot(root: string, label: string): string {
  const safeLabel = SAFE_LABEL.test(label) ? label : "owned file transaction";
  if (typeof nativeRealpath !== "function") {
    throw new Error(
      `${safeLabel} requires fs.realpathSync.native; the JS implementation does not resolve filesystem aliases and would defeat the reserved-path guard`,
    );
  }
  if (!isAbsolute(root)) throw new Error(`${safeLabel} root must be an absolute path`);
  const stats = lstatOrAbsent(root, safeLabel);
  if (stats === undefined) {
    throw new Error(`${safeLabel} root is not a directory: ${safeText(root)}`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${safeLabel} root must be a real directory: ${safeText(root)}`);
  }
  return nativeRealpath(root);
}

export class OwnedFileTransaction {
  private readonly root: string;
  private readonly policy: SnapshotPolicy;
  constructor(root: string, policy: OwnedFilePolicy, private readonly directoryCreated?: (path: string) => void) {
    this.policy = snapshotPolicy(policy);
    this.root = resolveOwnedFileRoot(root, this.policy.label);
  }

  private ownState(path: string): boolean {
    return this.policy.statePaths.has(path);
  }

  private assertAction(path: string, action: OwnedFileAction): void {
    this.policy.assertAction?.(path, action, this.ownState(path));
  }

  private assertSafeParents(path: string): void {
    const ownState = this.ownState(path);
    this.policy.assertOwnedPath(path, ownState);
    const segments = path.split("/");
    let current = this.root;
    for (let index = 0; index < segments.length; index += 1) {
      const isLeaf = index === segments.length - 1;
      current = resolve(current, segments[index] as string);
      const stats = lstatOrAbsent(current, this.policy.label);
      if (stats === undefined) return;
      if (stats.isSymbolicLink()) {
        throw new Error(
          isLeaf
            ? `refusing a symlinked ${this.policy.label} destination: ${safeText(path)}`
            : `refusing a symlinked ${this.policy.label} destination parent: ${safeText(path)}`,
        );
      }
      if (!isLeaf && !stats.isDirectory()) {
        throw new Error(
          `${this.policy.label} destination parent is not a directory: ${safeText(path)}`,
        );
      }
      if (typeof nativeRealpath !== "function") {
        throw new Error(`invalid ${this.policy.label} filesystem boundary`);
      }
      const canonical = nativeRealpath(current);
      if (!containedPath(this.root, canonical)) {
        throw new Error(`${this.policy.label} destination escapes its root: ${safeText(path)}`);
      }
      const resolvedSegments = relative(this.root, canonical)
        .split(/[\\/]/)
        .filter((segment) => segment.length > 0);
      this.policy.assertResolvedSegments(resolvedSegments, path, ownState);
      current = canonical;
    }
  }

  inspect(path: string): OwnedFileRead {
    try {
      if (!validPath(path)) throw new Error(`invalid ${this.policy.label} destination path`);
      this.assertAction(path, "assert");
      this.assertSafeParents(path);
      const inspected = inspectContainedRelativePath(this.root, path);
      if (inspected.state === "absent") return { state: "absent" };
      if (inspected.state === "unsafe") {
        return {
          state: "unreadable",
          detail:
            inspected.reason === "symlink"
              ? `${this.policy.label} destination is a symlink: ${safeText(path)}`
              : `${this.policy.label} destination is unsafe (${inspected.reason}): ${safeText(path)}`,
        };
      }
      if (inspected.kind !== "file") {
        return {
          state: "unreadable",
          detail: `${this.policy.label} destination is not a regular file: ${safeText(path)}`,
        };
      }
      const opened = readRegularFileWithStats(inspected.realPath, {
        maxBytes: this.policy.maxFileBytes,
      });
      if (opened === undefined || opened.stats.nlink > 1) {
        return {
          state: "unreadable",
          detail: `${this.policy.label} destination is not a bounded unambiguous regular file: ${safeText(path)}`,
        };
      }
      return {
        state: "present",
        bytes: Buffer.from(opened.contents),
        mode: opened.stats.mode & 0o777,
      };
    } catch (error) {
      return { state: "unreadable", detail: (error as Error).message };
    }
  }

  read(path: string): Buffer | undefined {
    const live = this.inspect(path);
    if (live.state === "unreadable") throw new Error(`refusing ${live.detail}`);
    return live.state === "absent" ? undefined : Buffer.from(live.bytes);
  }

  private prepareDirectory(path: string): string {
    const ownState = this.ownState(path);
    const segments = path.split("/");
    let current = this.root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = join(current, segments[index] as string);
      const stats = lstatOrAbsent(current, this.policy.label);
      if (stats === undefined) {
        mkdirSync(current, {
          recursive: false,
          mode: ownState ? this.policy.stateDirectoryMode : this.policy.contentDirectoryMode,
        });
        this.directoryCreated?.(segments.slice(0, index + 1).join('/'));
      } else if (stats.isSymbolicLink()) {
        throw new Error(
          `refusing a symlinked ${this.policy.label} destination parent: ${safeText(path)}`,
        );
      } else if (!stats.isDirectory()) {
        throw new Error(
          `${this.policy.label} destination parent is not a directory: ${safeText(path)}`,
        );
      }
      if (typeof nativeRealpath !== "function") {
        throw new Error(`invalid ${this.policy.label} filesystem boundary`);
      }
      const canonical = nativeRealpath(current);
      if (!containedPath(this.root, canonical)) {
        throw new Error(`${this.policy.label} destination escapes its root: ${safeText(path)}`);
      }
      const resolvedSegments = relative(this.root, canonical)
        .split(/[\\/]/)
        .filter((segment) => segment.length > 0);
      this.policy.assertResolvedSegments(resolvedSegments, path, ownState);
      current = canonical;
    }
    return current;
  }

  /** `staged` receives the empty file's identity before any payload is written. A throw leaves the destination untouched. */
  writeAtomic(path: string, contents: Buffer, mode: number, exclusive = false, staged?: (identity: string, stage?: StageReservation) => void,
    journaled = false): void {
    if (!validPath(path) || !Buffer.isBuffer(contents) || !validMode(mode) || (journaled && !staged)) {
      throw new Error(`invalid ${this.policy.label} write`);
    }
    this.assertAction(path, "write");
    const snapshot = Buffer.from(contents);
    if (snapshot.byteLength > this.policy.maxFileBytes) {
      throw new Error(`invalid ${this.policy.label} write`);
    }
    this.assertSafeParents(path);
    const directory = this.prepareDirectory(path);
    // The final name is placed in the canonical folder just checked, never re-resolved from the root by path.
    const pinned = this.directoryIdentity(directory, path);
    const final = path.split("/").at(-1)!;
    const target = join(directory, final);
    if (lstatOrAbsent(target, this.policy.label)?.isSymbolicLink() === true) {
      throw new Error(
        `refusing to write through a symlinked ${this.policy.label} destination: ${safeText(path)}`,
      );
    }
    const assertDestination = () => {
      if (this.directoryIdentity(directory, path) !== pinned)
        throw new Error(`${this.policy.label} destination parent changed before commit: ${safeText(path)}`);
    };
    const publish = (temporary: string, identity: string | undefined) => {
      assertDestination();
      if (fileIdentity(temporary) !== identity) throw new Error(`${this.policy.label} staging file changed before commit: ${safeText(path)}`);
      // A newly reviewed file must not replace a file created by another process after assertExpected.
      if (exclusive) retryTransient(() => linkSync(temporary, target));
      else retryTransient(() => renameSync(temporary, target));
    };
    if (journaled && staged && process.platform === 'win32' && DELETE_ON_CLOSE !== 0 &&
        writeLeasedStage({ directory, final, pinned, contents: snapshot, mode, assertDestination, staged, publish })) return;

    const name = stagedName();
    const stage: StageReservation | undefined = journaled ? { kind: 'link', identity: pinned, file: name } : undefined;
    const temporary = join(directory, name);
    let identity: string | undefined;
    let recordedIdentity: string | undefined;
    try {
      const file = openSync(temporary, "wx", mode);
      try {
        const stats = fstatSync(file, { bigint: true });
        identity = `${stats.dev}:${stats.ino}`;
        if (staged) staged(identity, stage);
        if (stage) recordedIdentity = identity;
        writeFileSync(file, snapshot);
        fchmodSync(file, mode);
      } finally { closeSync(file); }
      publish(temporary, identity);
    } finally {
      if (stage) releaseRecordedStage(directory, final, stage, recordedIdentity);
      else if (identity !== undefined && identity === fileIdentity(temporary)) rmSync(temporary, { force: true });
    }
  }

  /** A checked folder's identity (device, inode and canonical place); throws when it is no longer a contained real folder. */
  private directoryIdentity(directory: string, path: string): string {
    const stats = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory() || typeof nativeRealpath !== "function" ||
        nativeRealpath(directory) !== directory || !containedPath(this.root, directory)) {
      throw new Error(`${this.policy.label} destination parent changed before commit: ${safeText(path)}`);
    }
    return `${stats.dev}:${stats.ino}`;
  }

  remove(path: string): void {
    if (!validPath(path)) throw new Error(`invalid ${this.policy.label} removal`);
    this.assertAction(path, "remove");
    this.assertSafeParents(path);
    const target = join(this.root, ...path.split("/"));
    const stats = lstatOrAbsent(target, this.policy.label);
    if (stats === undefined) return;
    if (stats.isSymbolicLink()) {
      throw new Error(
        `refusing to remove a symlinked ${this.policy.label} destination: ${safeText(path)}`,
      );
    }
    rmSync(target, { force: true });
  }

  private assertExpected(step: OwnedFileStep): void {
    const live = this.inspect(step.path);
    if (live.state === "unreadable") {
      throw new Error(
        `${this.policy.label} destination became unreadable before commit: ${safeText(step.path)}`,
      );
    }
    const unchanged =
      "absent" in step.expect
        ? live.state === "absent"
        : live.state === "present" &&
          sha256(live.bytes) === step.expect.sha256 &&
          (step.expect.mode === undefined || live.mode === step.expect.mode);
    if (!unchanged) {
      throw new Error(
        `${this.policy.label} destination changed before commit: ${safeText(step.path)}`,
      );
    }
  }

  /** `staged` is called for each written step, before its destination changes (see `writeAtomic`). */
  commit(input: readonly OwnedFileStep[], staged?: (path: string, identity: string, stage?: StageReservation) => void,
    journaled = false): void {
    const steps = snapshotSteps(input, this.policy);
    for (const step of steps) this.assertSafeParents(step.path);
    const applied: OwnedFileStep[] = [];
    try {
      for (const step of steps) {
        this.assertExpected(step);
        if (step.action === "assert") continue;
        if (step.action === "remove") this.remove(step.path);
        else this.writeAtomic(step.path, step.contents as Buffer, step.mode, 'absent' in step.expect,
          staged && ((identity, stage) => staged(step.path, identity, stage)), journaled);
        applied.push(step);
      }
    } catch (error) {
      const unrestored = this.rollback(applied);
      if (unrestored.length === 0) throw error;
      const original =
        error instanceof Error ? error.message : `invalid ${this.policy.label} failure`;
      throw new Error(
        `${original}; rollback did not restore ${unrestored.map(safeText).join(", ")}`,
      );
    }
  }

  private rollback(applied: readonly OwnedFileStep[]): string[] {
    const unrestored: string[] = [];
    for (const step of [...applied].reverse()) {
      try {
        const live = this.inspect(step.path);
        const asLeft =
          step.action === "remove"
            ? live.state === "absent"
            : live.state === "present" &&
              step.contents !== undefined &&
              sha256(live.bytes) === sha256(step.contents) &&
              (process.platform === "win32" || live.mode === step.mode);
        if (!asLeft) {
          unrestored.push(step.path);
          continue;
        }
        if (step.prior === undefined) {
          this.remove(step.path);
          continue;
        }
        this.writeAtomic(step.path, step.prior, step.priorMode ?? step.mode);
      } catch {
        unrestored.push(step.path);
      }
    }
    return unrestored;
  }
}
