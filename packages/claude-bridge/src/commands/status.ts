// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { listLiveSessions } from '../claude/sessions.js';
import {
  canvasNodeUrl,
  canvasUrl,
  createHuabuClient,
} from '../huabu/client.js';
import { listThreads } from '../registry.js';
import { reportError, resolveContext } from './shared.js';

import type { CommandContext } from './context.js';
import type { LiveSession, ThreadBinding } from '../types.js';

export interface StatusOptions {
  json?: boolean;
}

export interface StatusEntry {
  binding: ThreadBinding;
  /** True when a live process currently backs the bound session. */
  live: boolean;
  /** True when the bridge started the session itself (New Agent Node). */
  spawned: boolean;
  url: string;
}

/** `--json` output of `status`. */
export interface StatusResult {
  bindings: StatusEntry[];
  /** Reachability per distinct origin (bindings' origins plus the default). */
  servers: { origin: string; reachable: boolean }[];
}

function isLive(binding: ThreadBinding, sessions: LiveSession[]): boolean {
  return sessions.some((session) =>
    binding.hostSessionId !== null
      ? session.hostSessionId === binding.hostSessionId
      : session.cliSessionId === binding.cliSessionId,
  );
}

/** Lists bindings, session liveness and server reachability. Returns the exit code. */
export async function runStatus(
  options: StatusOptions,
  context: CommandContext = {},
): Promise<number> {
  const { env, paths, fetch, sessionDeps, out, err } = resolveContext(context);
  try {
    const bindings = await listThreads(paths);
    const sessions = await listLiveSessions(sessionDeps);
    const origins = [
      ...new Set([env.origin, ...bindings.map((item) => item.origin)]),
    ];
    const servers = await Promise.all(
      origins.map(async (origin) => ({
        origin,
        reachable: await createHuabuClient({
          origin,
          fetch,
          timeoutMs: 3000,
        }).isReachable(),
      })),
    );
    const result: StatusResult = {
      bindings: bindings.map((binding) => ({
        binding,
        live: isLive(binding, sessions),
        spawned: binding.spawned === true,
        // The node of a session the bridge started is not known to it.
        url: binding.nodeId
          ? canvasNodeUrl(binding.origin, binding.canvasId, binding.nodeId)
          : canvasUrl(binding.origin, binding.canvasId),
      })),
      servers,
    };
    if (options.json) {
      out(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    for (const server of servers) {
      out(
        `Huabu ${server.origin}: ${server.reachable ? 'reachable' : 'not reachable'}\n`,
      );
    }
    if (result.bindings.length === 0) {
      out('No attached threads.\n');
      return 0;
    }
    for (const entry of result.bindings) {
      const session = entry.binding.hostSessionId ?? entry.binding.cliSessionId;
      out(
        `\n${entry.binding.title}\n` +
          `  session ${session} (${entry.live ? 'live' : 'not running'}${entry.spawned ? ', started by Huabu' : ''})\n` +
          `  thread  ${entry.binding.threadId}\n` +
          `  url     ${entry.url}\n`,
      );
    }
    return 0;
  } catch (error) {
    return reportError(error, err);
  }
}
