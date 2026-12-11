// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { isValidThreadId } from '../paths.js';
import { listThreads, removeThread } from '../registry.js';
import {
  bindingsOfSessions,
  CommandError,
  currentSessionIds,
  reportError,
  resolveContext,
} from './shared.js';

import type { CommandContext } from './context.js';

export interface DetachOptions {
  /** `--thread <id>`: remove one binding. */
  thread?: string;
  /** `--session <id>`: remove every binding of that session. */
  session?: string;
  /** `--all`: remove every binding. */
  all?: boolean;
  json?: boolean;
}

/**
 * Removes registry bindings (canvas nodes stay). With no selector it detaches
 * the current session's bindings. Returns the exit code.
 */
export async function runDetach(
  options: DetachOptions,
  context: CommandContext = {},
): Promise<number> {
  const { env, paths, out, err } = resolveContext(context);
  try {
    const selectors = [options.thread, options.session, options.all].filter(
      (value) => value !== undefined && value !== false,
    );
    if (selectors.length > 1) {
      throw new CommandError('Use only one of --thread, --session and --all.');
    }
    let threadIds: string[];
    if (options.all) {
      threadIds = (await listThreads(paths)).map((item) => item.threadId);
    } else if (options.thread !== undefined) {
      if (!isValidThreadId(options.thread)) {
        throw new CommandError('Invalid --thread id.');
      }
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
      threadIds = (await bindingsOfSessions(ids, paths)).map(
        (item) => item.threadId,
      );
    }
    const removed: string[] = [];
    for (const threadId of threadIds) {
      if (await removeThread(threadId, paths)) {
        removed.push(threadId);
      }
    }
    if (options.json) {
      out(`${JSON.stringify({ removed })}\n`);
    } else if (removed.length === 0) {
      out('No bindings removed.\n');
    } else {
      out(
        `Detached ${removed.length} thread(s): ${removed.join(', ')}\n` +
          'The Agent Nodes stay on the canvas; they no longer reach this session.\n',
      );
    }
    return 0;
  } catch (error) {
    return reportError(error, err);
  }
}
