// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  bridgePaths,
  isValidThreadId,
  threadDetachedPath,
  threadFilePath,
  turnFilePath,
} from './paths.js';

import type { BridgePaths, ThreadBinding } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

/** Returns the binding when `value` has the exact v1 shape, else null. */
export function parseThreadBinding(value: unknown): ThreadBinding | null {
  if (!isRecord(value) || value.version !== 1) {
    return null;
  }
  const strings = [
    'canvasId',
    'nodeId',
    'origin',
    'cliSessionId',
    'cwd',
    'title',
    'createdAt',
  ] as const;
  if (!isValidThreadId(value.threadId)) {
    return null;
  }
  for (const key of strings) {
    if (typeof value[key] !== 'string') {
      return null;
    }
  }
  if (value.hostSessionId !== null && typeof value.hostSessionId !== 'string') {
    return null;
  }
  return {
    version: 1,
    threadId: value.threadId,
    canvasId: value.canvasId as string,
    nodeId: value.nodeId as string,
    origin: value.origin as string,
    hostSessionId: value.hostSessionId,
    cliSessionId: value.cliSessionId as string,
    cwd: value.cwd as string,
    title: value.title as string,
    createdAt: value.createdAt as string,
    ...(value.spawned === true ? { spawned: true as const } : {}),
  };
}

export async function writePrivateFile(
  target: string,
  content: string,
): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Reads `threads/<threadId>.json`; null when absent or not a valid binding. */
export async function readThread(
  threadId: string,
  paths: BridgePaths = bridgePaths(),
): Promise<ThreadBinding | null> {
  const file = threadFilePath(paths, threadId);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
  try {
    const binding = parseThreadBinding(JSON.parse(raw));
    return binding && binding.threadId === threadId ? binding : null;
  } catch {
    return null;
  }
}

/**
 * Atomically writes the binding (file 0600, dir 0700). A binding supersedes
 * an earlier `detach` of the thread, so its detached mark is cleared.
 */
export async function writeThread(
  binding: ThreadBinding,
  paths: BridgePaths = bridgePaths(),
): Promise<void> {
  const valid = parseThreadBinding(binding);
  if (!valid) {
    throw new Error('Invalid thread binding');
  }
  await writePrivateFile(
    threadFilePath(paths, valid.threadId),
    `${JSON.stringify(valid, null, 2)}\n`,
  );
  await rm(threadDetachedPath(paths, valid.threadId), { force: true });
}

/** Records that `detach` removed the binding of `threadId`. */
export async function markThreadDetached(
  threadId: string,
  paths: BridgePaths = bridgePaths(),
  now: Date = new Date(),
): Promise<void> {
  await writePrivateFile(
    threadDetachedPath(paths, threadId),
    `${JSON.stringify({ version: 1, threadId, detachedAt: now.toISOString() })}\n`,
  );
}

/** True when `detach` removed the thread's binding and nothing re-attached it. */
export async function isThreadDetached(
  threadId: string,
  paths: BridgePaths = bridgePaths(),
): Promise<boolean> {
  try {
    await stat(threadDetachedPath(paths, threadId));
    return true;
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  }
}

/** All valid bindings, newest first. Corrupt files are skipped. */
export async function listThreads(
  paths: BridgePaths = bridgePaths(),
): Promise<ThreadBinding[]> {
  let names: string[];
  try {
    names = await readdir(paths.threadsDir);
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
  const bindings: ThreadBinding[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const threadId = name.slice(0, -'.json'.length);
    if (!isValidThreadId(threadId)) {
      continue;
    }
    const binding = await readThread(threadId, paths);
    if (binding) {
      bindings.push(binding);
    }
  }
  return bindings.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      a.threadId.localeCompare(b.threadId),
  );
}

/** Removes the binding file; resolves false when it did not exist. */
export async function removeThread(
  threadId: string,
  paths: BridgePaths = bridgePaths(),
): Promise<boolean> {
  const file = threadFilePath(paths, threadId);
  try {
    await rm(file);
    return true;
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  }
}

/** Bindings whose hostSessionId or cliSessionId equals the id, newest first. */
export async function findThreadsBySession(
  hostOrCliId: string,
  paths: BridgePaths = bridgePaths(),
): Promise<ThreadBinding[]> {
  if (!hostOrCliId) {
    return [];
  }
  const all = await listThreads(paths);
  return all.filter(
    (binding) =>
      binding.hostSessionId === hostOrCliId ||
      binding.cliSessionId === hostOrCliId,
  );
}

/** 8 lowercase hex chars. */
export function newTurnId(): string {
  return randomBytes(4).toString('hex');
}

/** Stores the full relayed user message at `turns/<turnId>.md`; returns the path. */
export async function writeTurnText(
  turnId: string,
  text: string,
  paths: BridgePaths = bridgePaths(),
): Promise<string> {
  const file = turnFilePath(paths, turnId);
  await writePrivateFile(file, text);
  return file;
}

/**
 * Deletes turn files last modified more than `maxAgeMs` ago; returns how many.
 * Best effort: files that cannot be read or removed are skipped.
 */
export async function pruneTurnFiles(
  maxAgeMs: number,
  paths: BridgePaths = bridgePaths(),
  now: number = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(paths.turnsDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{8}\.md$/.test(name)) continue;
    const file = join(paths.turnsDir, name);
    try {
      if (now - (await stat(file)).mtimeMs <= maxAgeMs) continue;
      await rm(file);
      removed += 1;
    } catch {
      continue;
    }
  }
  return removed;
}
