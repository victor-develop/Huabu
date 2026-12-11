// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readBridgeEnv } from '../env.js';
import { HuabuHttpError } from '../huabu/client.js';
import { bridgePaths, isValidThreadId } from '../paths.js';
import { findThreadsBySession, readThread } from '../registry.js';

import type { CommandContext } from './context.js';
import type { SessionDeps } from '../claude/sessions.js';
import type { FetchFn } from '../huabu/client.js';
import type { BridgeEnv, BridgePaths, ThreadBinding } from '../types.js';

export interface ResolvedContext {
  env: BridgeEnv;
  paths: BridgePaths;
  cwd: string;
  fetch: FetchFn | undefined;
  sessionDeps: SessionDeps;
  out: (text: string) => void;
  err: (text: string) => void;
}

export function resolveContext(context: CommandContext): ResolvedContext {
  const env = context.env ?? readBridgeEnv();
  return {
    env,
    paths: context.paths ?? bridgePaths(env.home),
    cwd: context.cwd ?? process.cwd(),
    fetch: context.fetch,
    sessionDeps: context.sessionDeps ?? {},
    out: context.stdout ?? ((text) => void process.stdout.write(text)),
    err: context.stderr ?? ((text) => void process.stderr.write(text)),
  };
}

/** Ids of the session this shell runs in: host id first, then CLI id. */
export function currentSessionIds(env: BridgeEnv): string[] {
  return [env.hostSessionId, env.cliSessionId].filter(
    (id): id is string => id !== null,
  );
}

/** Bindings of any of `ids`, deduplicated, newest first. */
export async function bindingsOfSessions(
  ids: readonly string[],
  paths: BridgePaths,
): Promise<ThreadBinding[]> {
  const seen = new Map<string, ThreadBinding>();
  for (const id of ids) {
    for (const binding of await findThreadsBySession(id, paths)) {
      seen.set(binding.threadId, binding);
    }
  }
  return [...seen.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = 1,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

/**
 * Binding for the current session: `--thread` when given, else the most
 * recently created binding of the session named by the environment.
 */
export async function resolveCurrentBinding(
  thread: string | undefined,
  env: BridgeEnv,
  paths: BridgePaths,
): Promise<ThreadBinding> {
  if (thread !== undefined) {
    if (!isValidThreadId(thread)) {
      throw new CommandError('Invalid --thread id.');
    }
    const binding = await readThread(thread, paths);
    if (!binding) {
      throw new CommandError(`No binding for thread ${thread}.`);
    }
    return binding;
  }
  const ids = currentSessionIds(env);
  if (ids.length === 0) {
    throw new CommandError(
      'Not inside a Claude session (CLAUDE_CODE_SESSION_ID is unset). Pass --thread <id>.',
    );
  }
  const [binding] = await bindingsOfSessions(ids, paths);
  if (!binding) {
    throw new CommandError(
      'This Claude session is not attached to a Huabu Space. Run /huabu claude first.',
    );
  }
  return binding;
}

/** Maps a thrown error to an exit code after printing one line to `err`. */
export function reportError(
  error: unknown,
  err: (text: string) => void,
): number {
  if (error instanceof CommandError) {
    err(`huabu-claude-bridge: ${error.message}\n`);
    return error.exitCode;
  }
  if (error instanceof HuabuHttpError) {
    const hint =
      error.status === 403
        ? ' The server did not accept this process as the local owner; the bridge only works against a loopback Huabu server without Basic Auth.'
        : '';
    err(`huabu-claude-bridge: ${error.message}${hint}\n`);
    return 1;
  }
  const message = error instanceof Error ? error.message : String(error);
  err(`huabu-claude-bridge: ${message}\n`);
  return 1;
}
