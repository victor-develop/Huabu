// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import { createHuabuClient, rfsUrl } from '../huabu/client.js';
import { rfsCliPath } from '../paths.js';
import {
  CommandError,
  reportError,
  resolveContext,
  resolveCurrentBinding,
} from './shared.js';

import type { CommandContext } from './context.js';

export interface ExecOptions {
  /** `--thread <id>`: pick a binding when the session has several. */
  thread?: string;
  /** Command and arguments after `--`; spawned without a shell. */
  command: string[];
}

export interface RfsOptions {
  thread?: string;
  /** Arguments passed through to the RFS CLI unchanged. */
  args: string[];
}

/** Runs a child with inherited stdio and resolves with its exit code. */
export type RunFn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string },
) => Promise<number>;

export interface ExecContext extends CommandContext {
  /** Defaults to `child_process.spawn` without a shell, stdio inherited. */
  run?: RunFn;
  /** Environment the child extends; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Defaults to `process.execPath`. */
  nodePath?: string;
  /** Defaults to `<repo>/packages/client-runtime/dist/rfs.js`. */
  rfsCli?: string;
}

const SIGNAL_EXIT_BASE = 128;

/**
 * Default `RunFn`: spawns without a shell with inherited stdio. A missing
 * command rejects with exit code 127; a child killed by a signal resolves
 * with 130 (SIGINT) or 143 (any other signal).
 */
export const runChild: RunFn = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      cwd: options.cwd,
      stdio: 'inherit',
      shell: false,
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(new CommandError(`Command not found: ${command}`, 127));
      } else {
        reject(error);
      }
    });
    child.once('exit', (code, signal) => {
      if (code !== null) {
        resolve(code);
      } else {
        resolve(SIGNAL_EXIT_BASE + (signal === 'SIGINT' ? 2 : 15));
      }
    });
  });

/**
 * Runs `command` with `HUABU_RFS_URL`, `HUABU_RFS_TOKEN` and `HUABU_THREAD_ID`
 * injected for the current session's binding (most recent wins unless
 * `--thread`). The token is fetched in memory and never printed or stored.
 * stdio is inherited; resolves with the child's exit code.
 */
export async function runExec(
  options: ExecOptions,
  context: ExecContext = {},
): Promise<number> {
  const { env, paths, cwd, fetch, err } = resolveContext(context);
  try {
    const [command, ...args] = options.command;
    if (!command) {
      throw new CommandError('Usage: huabu-claude-bridge exec -- <command...>');
    }
    const binding = await resolveCurrentBinding(options.thread, env, paths);
    const client = createHuabuClient({ origin: binding.origin, fetch });
    const token = await client.getConnectionToken();
    const rfsCli = context.rfsCli ?? rfsCliPath();
    const childEnv: NodeJS.ProcessEnv = {
      ...(context.baseEnv ?? process.env),
      HUABU_RFS_URL: rfsUrl(binding.origin, binding.canvasId),
      HUABU_RFS_TOKEN: token,
      HUABU_THREAD_ID: binding.threadId,
      HUABU_RFS_ENTRY: rfsCli,
    };
    return await (context.run ?? runChild)(command, args, {
      env: childEnv,
      cwd,
    });
  } catch (error) {
    return reportError(error, err);
  }
}

/** `runExec` of `<node> <repo>/packages/client-runtime/dist/rfs.js <args>`. */
export async function runRfs(
  options: RfsOptions,
  context: ExecContext = {},
): Promise<number> {
  const rfsCli = context.rfsCli ?? rfsCliPath();
  if (!existsSync(rfsCli)) {
    return reportError(
      new CommandError(
        `The RFS CLI is not built (${rfsCli}). Run \`pnpm build:client-runtime\` in the Huabu repository.`,
      ),
      resolveContext(context).err,
    );
  }
  return runExec(
    {
      thread: options.thread,
      command: [context.nodePath ?? process.execPath, rfsCli, ...options.args],
    },
    { ...context, rfsCli },
  );
}
