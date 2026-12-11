// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBridgeEnv } from './env.js';

import type { BridgePaths, ClaudePaths } from './types.js';

export const PACKAGE_NAME = '@huabu/claude-bridge';
export const SHIM_NAME = 'huabu-claude-bridge';

const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const TURN_ID_PATTERN = /^[0-9a-f]{8}$/;
const SOCKET_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidThreadId(value: unknown): value is string {
  return typeof value === 'string' && THREAD_ID_PATTERN.test(value);
}

export function assertValidThreadId(value: unknown): asserts value is string {
  if (!isValidThreadId(value)) {
    throw new Error('Invalid Huabu thread id');
  }
}

export function isValidTurnId(value: unknown): value is string {
  return typeof value === 'string' && TURN_ID_PATTERN.test(value);
}

/** Accepts `local_<uuid>` host ids and CLI session uuids. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/** The socket path is quoted into the relay prompt, so only plain path chars pass. */
export function isSafeSocketPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SOCKET_PATH_PATTERN.test(value) &&
    !value.split('/').includes('..')
  );
}

export function bridgePaths(home: string = readBridgeEnv().home): BridgePaths {
  const root = resolve(home);
  const logsDir = join(root, 'logs');
  const binDir = join(root, 'bin');
  return {
    home: root,
    threadsDir: join(root, 'threads'),
    turnsDir: join(root, 'turns'),
    logsDir,
    binDir,
    workspaceDir: join(root, 'workspace'),
    bridgeLog: join(logsDir, 'bridge.log'),
    serverLog: join(logsDir, 'huabu-server.log'),
    shimPath: join(binDir, SHIM_NAME),
  };
}

export function claudePaths(
  claudeDir: string = readBridgeEnv().claudeDir,
): ClaudePaths {
  const root = resolve(claudeDir);
  return {
    claudeDir: root,
    sessionsDir: join(root, 'sessions'),
    projectsDir: join(root, 'projects'),
  };
}

/** Creates the bridge home tree with owner-only permissions. */
export async function ensureBridgeDirs(paths: BridgePaths): Promise<void> {
  for (const dir of [
    paths.home,
    paths.threadsDir,
    paths.turnsDir,
    paths.logsDir,
    paths.binDir,
    paths.workspaceDir,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
}

function childPath(dir: string, name: string): string {
  const root = resolve(dir);
  const target = resolve(root, name);
  if (dirname(target) !== root || !target.startsWith(root + sep)) {
    throw new Error('Path escapes the bridge home');
  }
  return target;
}

/** `threads/<threadId>.json`; throws on an id that fails validation. */
export function threadFilePath(paths: BridgePaths, threadId: string): string {
  assertValidThreadId(threadId);
  return childPath(paths.threadsDir, `${threadId}.json`);
}

/**
 * `threads/<threadId>.lock`, held while the bridge starts a session for the
 * thread. Not a `.json` file, so the registry never lists it.
 */
export function threadLockPath(paths: BridgePaths, threadId: string): string {
  assertValidThreadId(threadId);
  return childPath(paths.threadsDir, `${threadId}.lock`);
}

/**
 * `threads/<threadId>.detached`, left by `detach`: the thread had a binding
 * that the user removed, so the bridge must not start a session for it.
 */
export function threadDetachedPath(
  paths: BridgePaths,
  threadId: string,
): string {
  assertValidThreadId(threadId);
  return childPath(paths.threadsDir, `${threadId}.detached`);
}

/** `turns/<turnId>.md`; throws unless the id is 8 lowercase hex chars. */
export function turnFilePath(paths: BridgePaths, turnId: string): string {
  if (!isValidTurnId(turnId)) {
    throw new Error('Invalid turn id');
  }
  return childPath(paths.turnsDir, `${turnId}.md`);
}

/** Package root, found by walking up from this module (works from src and dist). */
export function packageRoot(from: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(from));
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
          name?: unknown;
        };
        if (parsed.name === PACKAGE_NAME) {
          return dir;
        }
      } catch {
        // Keep walking: an unreadable manifest is not ours.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Cannot locate the ${PACKAGE_NAME} package root`);
    }
    dir = parent;
  }
}

export function repoRoot(from: string = import.meta.url): string {
  return resolve(packageRoot(from), '..', '..');
}

/** Built CLI entry the Agent Profile launch command and the shim point at. */
export function cliEntryPath(from: string = import.meta.url): string {
  return join(packageRoot(from), 'dist', 'cli.js');
}

/** Built RFS CLI of `@huabu/client-runtime`. */
export function rfsCliPath(from: string = import.meta.url): string {
  return join(repoRoot(from), 'packages', 'client-runtime', 'dist', 'rfs.js');
}

/** `scripts/start-web.mjs`, the production web+API server launcher. */
export function startWebScriptPath(from: string = import.meta.url): string {
  return join(repoRoot(from), 'scripts', 'start-web.mjs');
}

/** The `/huabu` skill file in this checkout; a spawned session is pointed at it. */
export function skillFilePath(from: string = import.meta.url): string {
  return join(
    repoRoot(from),
    'integrations',
    'claude-desktop',
    'skills',
    'huabu',
    'SKILL.md',
  );
}
