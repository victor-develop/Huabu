// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { claudePaths, isSafeSocketPath, isValidSessionId } from '../paths.js';

import type {
  BridgeEnv,
  ClaudePaths,
  LiveSession,
  PermissionMode,
} from '../types.js';

export interface SessionDeps {
  /** Defaults to `claudePaths()`. */
  paths?: ClaudePaths;
  /** Defaults to `process.kill(pid, 0)` succeeding (EPERM counts as alive). */
  isPidAlive?: (pid: number) => boolean;
}

const TAIL_CHUNK_BYTES = 256 * 1024;
const TAIL_MAX_BYTES = 16 * 1024 * 1024;

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSessionRecord(value: unknown): LiveSession | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const pid = record.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
    return null;
  const cliSessionId = record.sessionId;
  if (!isValidSessionId(cliSessionId)) return null;
  const socketPath = record.messagingSocketPath;
  if (!isSafeSocketPath(socketPath)) return null;
  const hostSessionId = record.hostSessionId;
  const status = record.status;
  return {
    pid,
    cliSessionId,
    hostSessionId: isValidSessionId(hostSessionId) ? hostSessionId : null,
    socketPath,
    cwd: asString(record.cwd) ?? '',
    name: asString(record.name),
    status: status === 'idle' || status === 'busy' ? status : 'unknown',
    entrypoint: asString(record.entrypoint),
  };
}

function recordStamp(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const record = value as Record<string, unknown>;
  for (const key of ['updatedAt', 'statusUpdatedAt', 'startedAt']) {
    const raw = record[key];
    const stamp =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string'
          ? Date.parse(raw)
          : Number.NaN;
    if (Number.isFinite(stamp)) return stamp;
  }
  return 0;
}

/**
 * Reads every `<sessionsDir>/<pid>.json` and returns the entries whose pid is
 * alive and whose `messagingSocketPath` passes `isSafeSocketPath`. Unreadable
 * or malformed files are skipped; the most recently updated record comes
 * first. Never throws when the directory is missing.
 */
export async function listLiveSessions(
  deps: SessionDeps = {},
): Promise<LiveSession[]> {
  const paths = deps.paths ?? claudePaths();
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  let names: string[];
  try {
    names = await readdir(paths.sessionsDir);
  } catch {
    return [];
  }
  const sessions: { session: LiveSession; stamp: number }[] = [];
  for (const name of names.sort()) {
    if (!/^\d+\.json$/.test(name)) continue;
    let session: LiveSession | null = null;
    let stamp = 0;
    try {
      const raw = await readFile(join(paths.sessionsDir, name), 'utf8');
      const record: unknown = JSON.parse(raw);
      session = parseSessionRecord(record);
      stamp = recordStamp(record);
    } catch {
      continue;
    }
    if (!session || !isPidAlive(session.pid)) continue;
    sessions.push({ session, stamp });
  }
  // Newest first: a stale record whose pid was reused must not shadow the
  // record of the process Desktop started later for the same session.
  return sessions
    .sort((a, b) => b.stamp - a.stamp)
    .map((entry) => entry.session);
}

/**
 * Finds the live session whose `hostSessionId` or `sessionId` equals `id`
 * (a `local_<uuid>` or a CLI session uuid). Null when no live process matches.
 * Must be called again for every prompt: pid, socket and CLI session id change
 * when Desktop restarts the process.
 */
export async function resolveLiveSession(
  id: string,
  deps: SessionDeps = {},
): Promise<LiveSession | null> {
  if (!isValidSessionId(id)) return null;
  const sessions = await listLiveSessions(deps);
  return (
    sessions.find((session) => session.hostSessionId === id) ??
    sessions.find((session) => session.cliSessionId === id) ??
    null
  );
}

/**
 * Identifies the session the current shell runs in, from
 * `env.hostSessionId` (preferred) then `env.cliSessionId`. Null when neither
 * is set or no live session matches.
 */
export async function currentSessionFromEnv(
  env: BridgeEnv,
  deps: SessionDeps = {},
): Promise<LiveSession | null> {
  for (const id of [env.hostSessionId, env.cliSessionId]) {
    if (!id) continue;
    const session = await resolveLiveSession(id, deps);
    if (session) return session;
  }
  return null;
}

/**
 * Locates `<projectsDir>/<project-dir>/<cliSessionId>.jsonl` by scanning the
 * project directories for that file name. `cliSessionId` must pass
 * `isValidSessionId`; null when not found.
 */
export async function findTranscriptPath(
  cliSessionId: string,
  deps: SessionDeps = {},
): Promise<string | null> {
  if (!isValidSessionId(cliSessionId)) return null;
  const paths = deps.paths ?? claudePaths();
  let projects: string[];
  try {
    projects = await readdir(paths.projectsDir);
  } catch {
    return null;
  }
  for (const project of projects.sort()) {
    const candidate = join(paths.projectsDir, project, `${cliSessionId}.jsonl`);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function permissionModeOfLine(line: string): string | null {
  if (!line.includes('"permissionMode"')) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.type !== 'user' || parsed.isSidechain === true) return null;
    return asString(parsed.permissionMode);
  } catch {
    return null;
  }
}

/**
 * Returns the `permissionMode` of the last non-sidechain `user` line in the
 * transcript (raw value, e.g. `bypassPermissions`, `default`), or null. Reads
 * from the tail so large transcripts stay cheap.
 */
export async function readLastPermissionMode(
  transcriptPath: string,
): Promise<string | null> {
  let handle;
  try {
    handle = await open(transcriptPath, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    let end = size;
    // Bytes of a line whose start lies in an earlier chunk.
    let pending: Buffer = Buffer.alloc(0);
    let scanned = 0;
    while (end > 0 && scanned < TAIL_MAX_BYTES) {
      const length = Math.min(TAIL_CHUNK_BYTES, end);
      const start = end - length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, start);
      scanned += length;
      const data = Buffer.concat([chunk, pending]);
      const firstNewline = data.indexOf(0x0a);
      const complete =
        start === 0
          ? data
          : firstNewline === -1
            ? null
            : data.subarray(firstNewline + 1);
      if (complete) {
        const lines = complete.toString('utf8').split('\n');
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const mode = permissionModeOfLine(lines[index] ?? '');
          if (mode) return mode;
        }
      }
      pending =
        start === 0 || firstNewline === -1
          ? data
          : data.subarray(0, firstNewline + 1);
      end = start;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Maps a transcript `permissionMode` to a valid `claude --permission-mode`
 * choice (see `PERMISSION_MODES`); null when there is no safe equivalent.
 */
export function toCliPermissionMode(raw: string | null): PermissionMode | null {
  switch (raw) {
    case 'bypassPermissions':
    case 'bypass':
      return 'bypassPermissions';
    case 'acceptEdits':
      return 'acceptEdits';
    case 'auto':
      return 'auto';
    case 'plan':
      return 'plan';
    case 'dontAsk':
      return 'dontAsk';
    case 'manual':
    case 'default':
      return 'manual';
    default:
      return null;
  }
}

/**
 * Relay permission mode for a target transcript: `env.permissionMode`, else
 * the mapped last transcript mode, else `auto`.
 */
export async function resolveRelayPermissionMode(
  env: BridgeEnv,
  transcriptPath: string | null,
): Promise<PermissionMode> {
  if (env.permissionMode) return env.permissionMode;
  if (transcriptPath) {
    const mapped = toCliPermissionMode(
      await readLastPermissionMode(transcriptPath),
    );
    if (mapped) return mapped;
  }
  return 'auto';
}
