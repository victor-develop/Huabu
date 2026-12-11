// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomBytes } from 'node:crypto';
import { readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, parse } from 'node:path';

import {
  ensureBridgeDirs,
  isValidSessionId,
  isValidThreadId,
  threadLockPath,
} from '../paths.js';
import {
  isThreadDetached,
  listThreads,
  readThread,
  writeThread,
} from '../registry.js';
import { spawnProcess } from './relay.js';
import {
  findTranscriptPath,
  listLiveSessions,
  resolveLiveSession,
} from './sessions.js';

import type { SpawnFn, SpawnOutcome } from './relay.js';
import type { SessionDeps } from './sessions.js';
import type { BridgePaths, LiveSession, ThreadBinding } from '../types.js';

export interface SpawnDeps {
  /** Runs the Claude CLI launcher; defaults to `spawnProcess` (no shell). */
  launch?: SpawnFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Liveness of the process that holds a thread lock. */
  isPidAlive?: (pid: number) => boolean;
  /** Environment the launcher extends; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
}

/** A session could not be started, resumed or stopped; the message is user-facing. */
export class SpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpawnError';
  }
}

/** The caller's signal fired before a session was started or resumed. */
export class SpawnAbortedError extends Error {
  constructor() {
    super('Cancelled before a Claude session was started.');
    this.name = 'SpawnAbortedError';
  }
}

/** Answer for a thread whose binding `detach` removed. */
export const DETACHED_THREAD_MESSAGE =
  'This thread is not attached to a Claude session: it was detached, and a detached node cannot be attached again. ' +
  'Add a new Agent Node for a fresh session, or run /huabu claude inside a Claude session to put that session on the canvas as a new node.';

const POLL_MS = 500;
const LAUNCH_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 30_000;
const STOP_WAIT_MS = 10_000;
/** How long the session a dead bridge launched gets to show up before it is given up. */
const ORPHAN_WAIT_MS = 10_000;
/**
 * Extra reads, `POLL_MS` apart, that must all miss before a session counts as
 * gone. Resuming a session that is in fact running makes the CLI start a copy,
 * and a single read can miss a record that is being rewritten.
 */
const GONE_PROBES = 3;
const JOB_ID_SHAPE = /^[0-9a-f]{8}$/;
const DETAIL_LIMIT = 300;
const JOB_ID_PATTERN = /backgrounded · ([0-9a-f]{8})\b/;
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/**
 * Thread ids Huabu gives to work that is not a chat on a canvas node: Utility
 * Agent jobs (titles, labels) and the capability probe. Each would otherwise
 * start a full Claude session of its own.
 */
const NON_CHAT_THREAD_PREFIXES = ['acp-job-', 'capability-probe-'];
/**
 * Never handed to a session the bridge starts: Huabu's reachback credentials
 * (the session goes through the shim instead) and the identity of whatever
 * Claude session the Huabu server was started from.
 */
export const SESSION_ENV_BLOCKLIST = [
  'HUABU_RFS_TOKEN',
  'HUABU_RFS_URL',
  'HUABU_RFS_ENTRY',
  'HUABU_SERVICE_SDK_URL',
  'HUABU_THREAD_ID',
  'HUABU_CLAUDE_SESSION',
  'AGENTLET_TOKEN',
  'AGENTLET_SERVER',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_PID',
  'CLAUDECODE',
];

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function clip(text: string): string {
  const flat = text.replace(ANSI_PATTERN, '').replace(/\s+/g, ' ').trim();
  return flat.length > DETAIL_LIMIT ? `${flat.slice(0, DETAIL_LIMIT)}…` : flat;
}

export function sessionEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of SESSION_ENV_BLOCKLIST) {
    delete env[key];
  }
  return env;
}

/** False for Utility Agent jobs and probes, which must never start a session. */
export function isChatThread(threadId: string): boolean {
  return (
    isValidThreadId(threadId) &&
    !NON_CHAT_THREAD_PREFIXES.some((prefix) => threadId.startsWith(prefix))
  );
}

/**
 * Origin and Space of `HUABU_RFS_URL` (`<origin>/api/rfs/[w/<workspaceId>/]<canvasId>`).
 * Null when the URL is absent or has another shape.
 */
export function parseRfsUrl(
  value: string | null,
): { origin: string; canvasId: string } | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api' || segments[1] !== 'rfs') return null;
  const rest = segments.slice(2);
  const encoded = rest[0] === 'w' && rest.length >= 3 ? rest[2] : rest[0];
  if (!encoded || (rest[0] === 'w' && rest.length < 3)) return null;
  try {
    const canvasId = decodeURIComponent(encoded);
    return canvasId ? { origin: url.origin, canvasId } : null;
  } catch {
    return null;
  }
}

export interface OpeningPromptInput {
  threadId: string;
  shimPath: string;
  /** Absolute path of the `/huabu` skill file. */
  skillFile: string;
}

/**
 * First message of a session the bridge starts. It points at the skill file
 * instead of repeating it, and states only what differs for a session nobody
 * sits in front of.
 */
export function buildOpeningPrompt(input: OpeningPromptInput): string {
  const { threadId, shimPath, skillFile } = input;
  return [
    `You are a Claude session that Huabu started for one Agent Node on a Huabu canvas (thread ${threadId}). ` +
      "The user talks to you only through that node's chat box in the browser; their messages arrive as cross-session messages that start with `[Huabu turn <id>]`. Nobody watches this session in the Claude app or a terminal.",
    `Read ${skillFile} now and follow its "While attached" and "Canvas access" sections for every such message. ` +
      'You are already attached: do not run `attach`, `detach` or `/huabu` yourself.',
    'What differs for you:',
    '- Nobody can answer a permission prompt or a question asked in this session. When an action needs approval, or is destructive or irreversible, do not start it: say what you need in your final reply and wait for the next Huabu message.',
    `- Canvas commands take the thread explicitly: \`${shimPath} rfs --thread ${threadId} <args>\` and \`${shimPath} exec --thread ${threadId} -- <command>\`.`,
    'Reply to this message with the single word: ready',
  ].join('\n');
}

export function buildStartArgs(input: {
  name: string;
  prompt: string;
}): string[] {
  // No `--permission-mode` on purpose: a session nobody watches always gets
  // the CLI's own default, whatever mode other sessions of the Space are in.
  return ['--bg', '-n', input.name, input.prompt];
}

/**
 * Resume takes no other flag on purpose: the CLI treats any option passed
 * here as a request for a copy of the session under a new id.
 */
export function buildResumeArgs(cliSessionId: string): string[] {
  return ['--bg', '--resume', cliSessionId];
}

/** Job id of a background session: the first 8 chars of its session id. */
export function jobIdOf(cliSessionId: string): string {
  return cliSessionId.slice(0, 8);
}

/** True for the 8 hex chars `claude --bg` prints; anything else never reaches argv. */
export function isJobId(value: string): boolean {
  return JOB_ID_SHAPE.test(value);
}

/**
 * How to look at a session the bridge started. It has no window in the Claude
 * desktop app, so the terminal commands are the only way in.
 */
export function inspectHint(cliSessionId: string): string {
  const jobId = jobIdOf(cliSessionId);
  return isJobId(jobId)
    ? `Huabu started this session, so it is not in the Claude desktop app: open it with \`claude attach ${jobId}\` in a terminal (\`claude agents\` lists it)`
    : 'Huabu started this session, so it is not in the Claude desktop app: find it with `claude agents` in a terminal';
}

async function usableDirectory(candidate: string): Promise<string | null> {
  if (!candidate || !isAbsolute(candidate)) return null;
  try {
    const dir = await realpath(candidate);
    if (!(await stat(dir)).isDirectory()) return null;
    return dir === parse(dir).root ? null : dir;
  } catch {
    return null;
  }
}

export interface SpawnSource {
  cwd: string;
  /** Thread whose working directory was inherited, if any. */
  mirroredThreadId: string | null;
}

/**
 * Where a new session starts: in the working directory of the most recently
 * bound session of the same Space; without one, in `fallbackCwd`. Only the
 * directory is inherited, never a permission mode.
 */
export async function pickSpawnSource(input: {
  threadId: string;
  origin: string;
  canvasId: string;
  fallbackCwd: string;
  paths: BridgePaths;
}): Promise<SpawnSource> {
  if (input.canvasId) {
    for (const other of await listThreads(input.paths)) {
      if (
        other.threadId === input.threadId ||
        other.canvasId !== input.canvasId ||
        other.origin !== input.origin
      ) {
        continue;
      }
      const cwd = await usableDirectory(other.cwd);
      if (cwd) return { cwd, mirroredThreadId: other.threadId };
    }
  }
  const cwd = await usableDirectory(input.fallbackCwd);
  if (!cwd) {
    throw new SpawnError(
      `Cannot start a Claude session for this Agent Node: no working directory is available (${input.fallbackCwd || 'none given'} is not a usable directory). ` +
        'Set a working directory on the Agent Node, or attach a Claude session to this Space first (/huabu space <canvasId>) so new nodes start where it works.',
    );
  }
  return { cwd, mirroredThreadId: null };
}

/** Runs the Claude CLI from an argument array; a throwing launcher reads as not started. */
async function runCli(
  claudeBin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  deps: SpawnDeps,
): Promise<SpawnOutcome> {
  const launch = deps.launch ?? spawnProcess;
  try {
    return await launch(claudeBin, args, {
      stdin: '',
      cwd,
      timeoutMs,
      env: sessionEnv(deps.baseEnv ?? process.env),
    });
  } catch (error) {
    return {
      code: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      spawnError: (error as Error).message,
    };
  }
}

interface SessionRef {
  claudeBin: string;
  jobId: string;
  cwd: string;
}

/**
 * `claude rm <job id>`: takes a stopped background session off the
 * `claude agents` list (its conversation is kept). Best effort.
 */
export async function removeBackgroundSession(
  ref: SessionRef,
  deps: SpawnDeps = {},
): Promise<boolean> {
  if (!isJobId(ref.jobId)) return false;
  const outcome = await runCli(
    ref.claudeBin,
    ['rm', ref.jobId],
    ref.cwd,
    STOP_TIMEOUT_MS,
    deps,
  );
  return outcome.spawnError === undefined && outcome.code === 0;
}

/**
 * Stops and removes a session that was launched but that no binding points
 * at, so a failed start never leaves a Claude session running unseen. Returns
 * a sentence for the error message: what happened to the session.
 */
async function discardSession(
  ref: SessionRef,
  deps: SpawnDeps,
): Promise<string> {
  const stop = await runCli(
    ref.claudeBin,
    ['stop', ref.jobId],
    ref.cwd,
    STOP_TIMEOUT_MS,
    deps,
  );
  // `rm` also works on a session that already exited, so it runs either way.
  await removeBackgroundSession(ref, deps);
  return stop.spawnError === undefined && stop.code === 0
    ? 'It was stopped again.'
    : `It could not be stopped from here: run \`claude stop ${ref.jobId}\` and \`claude rm ${ref.jobId}\` yourself.`;
}

interface LaunchRequest {
  claudeBin: string;
  args: readonly string[];
  cwd: string;
}

interface Launched {
  jobId: string;
  /** The launcher printed the job id but did not exit in time. */
  timedOut: boolean;
}

/** Runs the `claude --bg ...` launcher and returns the job id it reports. */
async function launchBackground(
  request: LaunchRequest,
  deps: SpawnDeps,
): Promise<Launched> {
  const outcome = await runCli(
    request.claudeBin,
    request.args,
    request.cwd,
    LAUNCH_TIMEOUT_MS,
    deps,
  );
  if (outcome.spawnError !== undefined) {
    throw new SpawnError(
      `Could not start the Claude CLI "${request.claudeBin}" (${clip(outcome.spawnError)}). ` +
        'Install Claude Code, or set HUABU_BRIDGE_CLAUDE to the path of the claude executable.',
    );
  }
  const jobId = JOB_ID_PATTERN.exec(
    outcome.stdout.replace(ANSI_PATTERN, ''),
  )?.[1];
  // A printed job id means a session exists, even when the launcher hung
  // afterwards: the caller must bind it or stop it, never forget it.
  if (jobId) return { jobId, timedOut: outcome.timedOut };
  const detail = clip(outcome.stderr) || clip(outcome.stdout);
  if (/not trusted/i.test(outcome.stderr)) {
    throw new SpawnError(
      `Claude does not trust the working directory ${request.cwd} yet, so no session was started. ` +
        'Run `claude` in that directory once and accept the trust prompt, or set another working directory on the Agent Node, then send the message again.',
    );
  }
  throw new SpawnError(
    outcome.timedOut
      ? `Starting a Claude session timed out after ${LAUNCH_TIMEOUT_MS / 1000}s${detail ? `: ${detail}` : '.'}`
      : `Could not start a Claude session (claude --bg exited with code ${String(outcome.code)})${detail ? `: ${detail}` : '.'}`,
  );
}

async function findByJobId(
  jobId: string,
  sessionDeps: SessionDeps,
): Promise<LiveSession | null> {
  const sessions = await listLiveSessions(sessionDeps);
  return (
    sessions.find(
      (session) =>
        session.hostSessionId === null &&
        session.cliSessionId.startsWith(jobId),
    ) ?? null
  );
}

async function waitFor<T>(
  probe: () => Promise<T | null>,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<T | null> {
  // Counted in sleeps, not wall time, so an injected sleep keeps tests bounded.
  for (let waited = 0; ; waited += POLL_MS) {
    const value = await probe();
    if (value !== null || waited >= timeoutMs || signal?.aborted) return value;
    await sleep(POLL_MS);
  }
}

/**
 * Waits until the session finished its opening turn (idle, with a transcript).
 * Best effort: a session that is still busy at the deadline is used anyway,
 * the relayed message then waits in its queue.
 */
async function waitUntilSettled(
  cliSessionId: string,
  timeoutMs: number,
  deps: SpawnDeps,
  sessionDeps: SessionDeps,
  signal?: AbortSignal,
): Promise<void> {
  await waitFor(
    async () => {
      const live = await resolveLiveSession(cliSessionId, sessionDeps);
      if (!live) return true;
      return live.status === 'idle' &&
        (await findTranscriptPath(cliSessionId, sessionDeps))
        ? true
        : null;
    },
    timeoutMs,
    deps.sleep ?? defaultSleep,
    signal,
  );
}

interface ThreadLock {
  pid: number;
  at: number;
  token: string;
  /** Job id of a session the holder already launched but has not bound yet. */
  jobId?: string;
}

async function readLock(file: string): Promise<ThreadLock | null> {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = await readFile(file, 'utf8');
    mtimeMs = (await stat(file)).mtimeMs;
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Partial<ThreadLock>;
    if (
      typeof value.pid === 'number' &&
      typeof value.at === 'number' &&
      typeof value.token === 'string'
    ) {
      return {
        pid: value.pid,
        at: value.at,
        token: value.token,
        ...(typeof value.jobId === 'string' && isJobId(value.jobId)
          ? { jobId: value.jobId }
          : {}),
      };
    }
  } catch {
    // Half-written or foreign content: judged by its age below.
  }
  return { pid: 0, at: mtimeMs, token: '' };
}

async function writeLock(
  file: string,
  lock: ThreadLock,
  flag: 'wx' | 'w',
): Promise<boolean> {
  try {
    await writeFile(file, JSON.stringify(lock), { mode: 0o600, flag });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Runs `task` while holding `threads/<threadId>.lock`, so two bridge
 * processes serving one thread never both start a session. `settled` is asked
 * before each attempt and again under the lock; a non-null answer is returned
 * without running `task`. A lock whose holder died is taken over, and the job
 * id it recorded, if any, is passed on so the orphaned session can be adopted.
 * An aborted `signal` ends the wait for the lock; it never interrupts `task`.
 */
async function withThreadLock<T>(
  input: {
    threadId: string;
    paths: BridgePaths;
    waitMs: number;
    signal?: AbortSignal;
    settled: () => Promise<T | null>;
    task: (lock: {
      orphanJobId: string | null;
      record: (jobId: string) => Promise<void>;
    }) => Promise<T>;
  },
  deps: SpawnDeps,
): Promise<T> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const file = threadLockPath(input.paths, input.threadId);
  const staleMs = input.waitMs * 2;
  let orphanJobId: string | null = null;
  for (let waited = 0; waited <= input.waitMs; ) {
    const done = await input.settled();
    if (done !== null) return done;
    if (input.signal?.aborted) throw new SpawnAbortedError();
    const mine: ThreadLock = {
      pid: process.pid,
      at: now(),
      token: randomBytes(8).toString('hex'),
    };
    if (await writeLock(file, mine, 'wx')) {
      try {
        const again = await input.settled();
        if (again !== null) return again;
        return await input.task({
          orphanJobId,
          record: async (jobId) => {
            await writeLock(file, { ...mine, jobId }, 'w');
          },
        });
      } finally {
        if ((await readLock(file))?.token === mine.token) {
          await rm(file, { force: true });
        }
      }
    }
    const held = await readLock(file);
    if (
      held &&
      ((held.pid > 0 && !isPidAlive(held.pid)) || now() - held.at > staleMs)
    ) {
      // Checked again right before removal: another process may have taken
      // the stale lock over in the meantime.
      const current = await readLock(file);
      if (current && current.token === held.token && current.at === held.at) {
        orphanJobId = held.jobId ?? orphanJobId;
        await rm(file, { force: true });
      }
      continue;
    }
    await sleep(POLL_MS);
    waited += POLL_MS;
  }
  throw new SpawnError(
    'Another bridge process is still starting a Claude session for this thread. Send the message again in a moment.',
  );
}

export interface EnsureSpawnedRequest {
  threadId: string;
  /** Huabu origin of the thread's Space. */
  origin: string;
  /** Space of the thread; empty when Huabu did not name one. */
  canvasId: string;
  /** Working directory when no session of the Space can be mirrored. */
  fallbackCwd: string;
  claudeBin: string;
  shimPath: string;
  skillFile: string;
  /** Budget for the session to register and finish its opening turn. */
  timeoutMs: number;
  paths: BridgePaths;
  /**
   * The prompt that asked for the session was cancelled. Nothing is started
   * after that; a session that already was is still bound, only the wait for
   * its opening turn is skipped.
   */
  signal?: AbortSignal;
  /** Called once, right before a session is actually started. */
  onStart?: (source: SpawnSource) => void;
}

export interface EnsureSpawnedResult {
  binding: ThreadBinding;
  /** True when this call started (or adopted) the session. */
  started: boolean;
}

/**
 * Returns the binding of `threadId`, starting a background Claude session
 * (`claude --bg`) and binding the thread to it when there is none. Safe to
 * call concurrently and from several processes: one session per thread. A
 * session this call launched either ends up bound or is stopped again.
 */
export async function ensureSpawnedBinding(
  request: EnsureSpawnedRequest,
  deps: SpawnDeps = {},
  sessionDeps: SessionDeps = {},
): Promise<EnsureSpawnedResult> {
  const { threadId, paths, signal } = request;
  const sleep = deps.sleep ?? defaultSleep;
  await ensureBridgeDirs(paths);

  const bind = async (live: LiveSession): Promise<ThreadBinding> => {
    const binding: ThreadBinding = {
      version: 1,
      threadId,
      canvasId: request.canvasId,
      // Huabu does not tell the agent process which node the thread is on.
      nodeId: '',
      origin: request.origin,
      hostSessionId: null,
      cliSessionId: live.cliSessionId,
      cwd: live.cwd || request.fallbackCwd,
      title: live.name ?? sessionName(threadId),
      createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
      spawned: true,
    };
    await writeThread(binding, paths);
    return binding;
  };

  return withThreadLock<EnsureSpawnedResult>(
    {
      threadId,
      paths,
      signal,
      waitMs: request.timeoutMs + LAUNCH_TIMEOUT_MS,
      settled: async () => {
        const binding = await readThread(threadId, paths);
        return binding ? { binding, started: false } : null;
      },
      task: async ({ orphanJobId, record }) => {
        // `detach` may have run since the caller looked.
        if (await isThreadDetached(threadId, paths)) {
          throw new SpawnError(DETACHED_THREAD_MESSAGE);
        }
        // The session a dead bridge launched may still be registering.
        const orphan = orphanJobId
          ? await waitFor(
              () => findByJobId(orphanJobId, sessionDeps),
              ORPHAN_WAIT_MS,
              sleep,
            )
          : null;
        if (orphan) {
          return { binding: await bind(orphan), started: true };
        }
        const source = await pickSpawnSource({
          threadId,
          origin: request.origin,
          canvasId: request.canvasId,
          fallbackCwd: request.fallbackCwd,
          paths,
        });
        const ref = (jobId: string): SessionRef => ({
          claudeBin: request.claudeBin,
          jobId,
          cwd: source.cwd,
        });
        if (orphanJobId) await discardSession(ref(orphanJobId), deps);
        if (signal?.aborted) throw new SpawnAbortedError();
        request.onStart?.(source);
        const { jobId, timedOut } = await launchBackground(
          {
            claudeBin: request.claudeBin,
            cwd: source.cwd,
            args: buildStartArgs({
              name: sessionName(threadId),
              prompt: buildOpeningPrompt({
                threadId,
                shimPath: request.shimPath,
                skillFile: request.skillFile,
              }),
            }),
          },
          deps,
        );
        if (timedOut) {
          throw new SpawnError(
            `Starting a Claude session timed out after ${LAUNCH_TIMEOUT_MS / 1000}s although a session (id ${jobId}) had been created, so this node is not bound to it. ` +
              `${await discardSession(ref(jobId), deps)} Send the message again.`,
          );
        }
        let live: LiveSession | null;
        try {
          await record(jobId);
          live = await waitFor(
            () => findByJobId(jobId, sessionDeps),
            request.timeoutMs,
            sleep,
          );
        } catch (error) {
          throw new SpawnError(
            `A Claude session was started (id ${jobId}) but could not be tracked (${clip((error as Error).message)}), so this node is not bound to it. ` +
              `${await discardSession(ref(jobId), deps)} Send the message again.`,
          );
        }
        if (!live) {
          throw new SpawnError(
            `A Claude session was started (id ${jobId}) but did not register within ${Math.round(request.timeoutMs / 1000)}s, so this node is not bound to it. ` +
              `${await discardSession(ref(jobId), deps)} Send the message again.`,
          );
        }
        // Bound before the opening turn ends: a bridge that is killed while
        // waiting must not leave a session no thread points at.
        let binding: ThreadBinding;
        try {
          binding = await bind(live);
        } catch (error) {
          throw new SpawnError(
            `A Claude session was started (id ${jobId}) but this node could not be bound to it (${clip((error as Error).message)}). ` +
              `${await discardSession(ref(jobId), deps)}`,
          );
        }
        if (!signal?.aborted) {
          await waitUntilSettled(
            live.cliSessionId,
            request.timeoutMs,
            deps,
            sessionDeps,
            signal,
          );
        }
        return { binding, started: true };
      },
    },
    deps,
  );
}

/** Name shown by `claude agents`; long thread ids are cut to keep it readable. */
export function sessionName(threadId: string): string {
  return `Huabu node ${threadId.slice(0, 24)}`;
}

/**
 * Brings a bridge-started session whose process is gone (idle background
 * sessions are stopped by Claude Code after a while) back under the same
 * session id with `claude --bg --resume`. Returns the binding: unchanged when
 * the session turned out to be running after all, updated when the CLI
 * resumed the conversation under another id.
 */
export async function reviveSpawnedSession(
  request: {
    binding: ThreadBinding;
    claudeBin: string;
    timeoutMs: number;
    paths: BridgePaths;
    /** See `EnsureSpawnedRequest.signal`. */
    signal?: AbortSignal;
    /** Called once, right before the session is actually resumed. */
    onResume?: () => void;
  },
  deps: SpawnDeps = {},
  sessionDeps: SessionDeps = {},
): Promise<ThreadBinding> {
  const { paths, signal } = request;
  const { threadId } = request.binding;
  const sleep = deps.sleep ?? defaultSleep;
  const hint = `To give up on it, run \`huabu-claude-bridge detach --thread ${threadId}\` and add a new Agent Node.`;
  const isLive = async (cliSessionId: string): Promise<boolean> =>
    (await resolveLiveSession(cliSessionId, sessionDeps)) !== null;
  return withThreadLock<ThreadBinding>(
    {
      threadId,
      paths,
      signal,
      waitMs: request.timeoutMs + LAUNCH_TIMEOUT_MS,
      settled: async () => {
        const binding = await readThread(threadId, paths);
        if (!binding?.spawned) return binding ?? request.binding;
        return (await isLive(binding.cliSessionId)) ? binding : null;
      },
      task: async () => {
        const binding = (await readThread(threadId, paths)) ?? request.binding;
        const { cliSessionId } = binding;
        for (let probe = 0; probe < GONE_PROBES; probe += 1) {
          await sleep(POLL_MS);
          if (await isLive(cliSessionId)) return binding;
        }
        if (!isValidSessionId(cliSessionId)) {
          throw new SpawnError(
            `The Claude session of this node is not running and its recorded id is not a session id, so it cannot be resumed. ${hint}`,
          );
        }
        const cwd = await usableDirectory(binding.cwd);
        if (!cwd) {
          throw new SpawnError(
            `The Claude session of this node is not running and its working directory ${binding.cwd} no longer exists. ${hint}`,
          );
        }
        if (signal?.aborted) throw new SpawnAbortedError();
        request.onResume?.();
        let launched: Launched;
        try {
          launched = await launchBackground(
            {
              claudeBin: request.claudeBin,
              cwd,
              args: buildResumeArgs(cliSessionId),
            },
            deps,
          );
        } catch (error) {
          throw new SpawnError(
            `The Claude session of this node is not running and could not be resumed. ${(error as Error).message} ${hint}`,
          );
        }
        const { jobId } = launched;
        const ref: SessionRef = { claudeBin: request.claudeBin, jobId, cwd };
        // Another job id means the CLI made a new session instead of bringing
        // the bound one back. Until the binding names it, nothing points at it.
        const copied = jobId !== jobIdOf(cliSessionId);
        if (copied && (await isLive(cliSessionId))) {
          // The bound session was running after all: keep it, drop the copy.
          await discardSession(ref, deps);
          return binding;
        }
        if (copied && launched.timedOut) {
          throw new SpawnError(
            `Resuming the Claude session of this node timed out after ${LAUNCH_TIMEOUT_MS / 1000}s. ${await discardSession(ref, deps)} Send the message again.`,
          );
        }
        const live = await waitFor(
          () => findByJobId(jobId, sessionDeps),
          request.timeoutMs,
          sleep,
        );
        if (!live) {
          const state = copied
            ? ` ${await discardSession(ref, deps)}`
            : ` Check it with \`claude attach ${jobId}\` in a terminal (\`claude agents\` lists it).`;
          throw new SpawnError(
            `The Claude session of this node was resumed (id ${jobId}) but did not register within ${Math.round(request.timeoutMs / 1000)}s.${state} Then send the message again.`,
          );
        }
        let next = binding;
        if (live.cliSessionId !== cliSessionId) {
          next = { ...binding, cliSessionId: live.cliSessionId };
          try {
            await writeThread(next, paths);
          } catch (error) {
            throw new SpawnError(
              `The Claude session of this node was resumed under a new id (${jobId}) but the node could not be bound to it (${clip((error as Error).message)}). ` +
                `${await discardSession(ref, deps)}`,
            );
          }
        }
        if (!signal?.aborted) {
          await waitUntilSettled(
            live.cliSessionId,
            request.timeoutMs,
            deps,
            sessionDeps,
            signal,
          );
        }
        return next;
      },
    },
    deps,
  );
}

export interface StopResult {
  stopped: boolean;
  /** Why nothing was stopped, or what went wrong. Empty on success. */
  detail: string;
}

/**
 * The live session `detach` may stop for `binding`: only a session the bridge
 * started (`spawned`), that is still the background CLI session the binding
 * names. Anything else, a desktop session included, is left alone.
 */
export function stoppableSession(
  binding: ThreadBinding,
  sessions: readonly LiveSession[],
): LiveSession | null {
  if (binding.spawned !== true || binding.hostSessionId !== null) return null;
  return (
    sessions.find(
      (session) =>
        session.cliSessionId === binding.cliSessionId &&
        session.hostSessionId === null &&
        session.kind === 'bg',
    ) ?? null
  );
}

/** `claude stop <job id>`, then waits for the session to leave the registry. */
export async function stopBackgroundSession(
  request: { claudeBin: string; session: LiveSession; cwd: string },
  deps: SpawnDeps = {},
  sessionDeps: SessionDeps = {},
): Promise<StopResult> {
  const { cliSessionId } = request.session;
  const jobId = jobIdOf(cliSessionId);
  if (!isJobId(jobId)) {
    return { stopped: false, detail: 'its id is not a background job id' };
  }
  const outcome = await runCli(
    request.claudeBin,
    ['stop', jobId],
    request.cwd,
    STOP_TIMEOUT_MS,
    deps,
  );
  if (outcome.spawnError !== undefined) {
    return {
      stopped: false,
      detail: `could not run "${request.claudeBin}" (${clip(outcome.spawnError)})`,
    };
  }
  if (outcome.code !== 0) {
    return {
      stopped: false,
      detail: outcome.timedOut
        ? 'claude stop timed out'
        : `claude stop exited with code ${String(outcome.code)}${outcome.stderr.trim() ? `: ${clip(outcome.stderr)}` : ''}`,
    };
  }
  const gone = await waitFor(
    async () =>
      (await resolveLiveSession(cliSessionId, sessionDeps)) ? null : true,
    STOP_WAIT_MS,
    deps.sleep ?? defaultSleep,
  );
  return gone
    ? { stopped: true, detail: '' }
    : { stopped: false, detail: 'the session is still running after stop' };
}
