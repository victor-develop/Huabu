// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { homedir } from 'node:os';

import { listLiveSessions } from '../claude/sessions.js';
import {
  isJobId,
  jobIdOf,
  removeBackgroundSession,
  stopBackgroundSession,
  stoppableSession,
} from '../claude/spawn.js';
import { isValidThreadId } from '../paths.js';
import {
  listThreads,
  markThreadDetached,
  readThread,
  removeThread,
} from '../registry.js';
import {
  bindingsOfSessions,
  CommandError,
  currentSessionIds,
  reportError,
  resolveContext,
} from './shared.js';

import type { CommandContext } from './context.js';
import type { ThreadBinding } from '../types.js';

export interface DetachOptions {
  /** `--thread <id>`: remove one binding. */
  thread?: string;
  /** `--session <id>`: remove every binding of that session. */
  session?: string;
  /** `--all`: remove every binding. */
  all?: boolean;
  json?: boolean;
}

/** `--json` output of `detach`. */
export interface DetachResult {
  removed: string[];
  /** CLI session ids of bridge-started sessions that were stopped. */
  stopped: string[];
}

/**
 * Removes registry bindings (canvas nodes stay). With no selector it detaches
 * the current session's bindings. A session the bridge started itself for a
 * removed binding is stopped and taken off the `claude agents` list as well;
 * attached sessions are never touched. Each removed thread is marked detached,
 * so its next message is refused instead of starting another session.
 * Returns the exit code.
 */
export async function runDetach(
  options: DetachOptions,
  context: CommandContext = {},
): Promise<number> {
  const { env, paths, sessionDeps, out, err } = resolveContext(context);
  try {
    const selectors = [options.thread, options.session, options.all].filter(
      (value) => value !== undefined && value !== false,
    );
    if (selectors.length > 1) {
      throw new CommandError('Use only one of --thread, --session and --all.');
    }
    let threadIds: string[];
    let bindings: ThreadBinding[];
    if (options.all) {
      bindings = await listThreads(paths);
      threadIds = bindings.map((item) => item.threadId);
    } else if (options.thread !== undefined) {
      if (!isValidThreadId(options.thread)) {
        throw new CommandError('Invalid --thread id.');
      }
      const binding = await readThread(options.thread, paths);
      bindings = binding ? [binding] : [];
      threadIds = [options.thread];
    } else {
      const ids =
        options.session !== undefined
          ? [options.session]
          : currentSessionIds(env);
      if (ids.length === 0) {
        throw new CommandError(
          'Not inside a Claude session. Pass --thread, --session or --all.',
        );
      }
      bindings = await bindingsOfSessions(ids, paths);
      threadIds = bindings.map((item) => item.threadId);
    }

    const spawned = bindings.filter((item) => item.spawned === true);
    const stopped: string[] = [];
    if (spawned.length > 0) {
      const sessions = await listLiveSessions(sessionDeps);
      // A session that another binding still uses keeps running.
      const kept = new Set(
        (await listThreads(paths))
          .filter((item) => !threadIds.includes(item.threadId))
          .map((item) => item.cliSessionId),
      );
      const cleaned = new Set<string>();
      for (const binding of spawned) {
        const { cliSessionId } = binding;
        if (
          binding.hostSessionId !== null ||
          kept.has(cliSessionId) ||
          cleaned.has(cliSessionId)
        ) {
          continue;
        }
        const jobId = jobIdOf(cliSessionId);
        const cli = { claudeBin: env.claudeBin, jobId, cwd: homedir() };
        const session = stoppableSession(binding, sessions);
        if (!session) {
          // Already exited: only its entry in `claude agents` is left. A live
          // session with this id that is not ours to stop is left alone.
          const live = sessions.some(
            (item) => item.cliSessionId === cliSessionId,
          );
          if (!live && isJobId(jobId)) {
            cleaned.add(cliSessionId);
            await removeBackgroundSession(cli, context.spawnDeps);
          }
          continue;
        }
        cleaned.add(cliSessionId);
        const result = await stopBackgroundSession(
          { claudeBin: env.claudeBin, session, cwd: homedir() },
          context.spawnDeps,
          sessionDeps,
        );
        if (!result.stopped) {
          err(
            `huabu-claude-bridge: could not stop the Claude session ${cliSessionId} started for thread ${binding.threadId} (${result.detail}). ` +
              `Stop it yourself with: claude stop ${jobId} && claude rm ${jobId}\n`,
          );
          continue;
        }
        stopped.push(cliSessionId);
        if (!(await removeBackgroundSession(cli, context.spawnDeps))) {
          err(
            `huabu-claude-bridge: the Claude session ${cliSessionId} is stopped but still listed by \`claude agents\`. ` +
              `Remove it yourself with: claude rm ${jobId}\n`,
          );
        }
      }
    }

    const removed: string[] = [];
    for (const threadId of threadIds) {
      if (await removeThread(threadId, paths)) {
        await markThreadDetached(threadId, paths);
        removed.push(threadId);
      }
    }
    if (options.json) {
      const result: DetachResult = { removed, stopped };
      out(`${JSON.stringify(result)}\n`);
    } else if (removed.length === 0) {
      out('No bindings removed.\n');
    } else {
      out(
        `Detached ${removed.length} thread(s): ${removed.join(', ')}\n` +
          (stopped.length > 0
            ? `Stopped ${stopped.length} Claude session(s) that Huabu had started: ${stopped.join(', ')}\n`
            : '') +
          'The Agent Nodes stay on the canvas; they no longer reach these sessions. ' +
          'A message sent to one of them is answered with "not attached" and starts no new session; attach a session to it again, or add a new Agent Node.\n',
      );
    }
    return 0;
  } catch (error) {
    return reportError(error, err);
  }
}
