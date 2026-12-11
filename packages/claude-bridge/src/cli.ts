// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

/**
 * Builds the dispatcher. Each command lazily imports its module so the `acp`
 * path loads nothing it does not need and never writes to stdout itself.
 */
export function buildProgram(setExitCode: (code: number) => void): Command {
  const program = new Command()
    .name('huabu-claude-bridge')
    .description(
      'Connect Huabu Space chats to Claude sessions on this machine: attach a live session, or let a new Agent Node start one',
    )
    .exitOverride()
    .enablePositionalOptions();

  program
    .command('acp')
    .description('Serve the ACP stdio agent (launched by Huabu, not by hand)')
    .action(async () => {
      const { runAcpServer } = await import('./acp/server.js');
      await runAcpServer();
    });

  program
    .command('attach')
    .description('Attach this Claude session to a Huabu Space')
    .option('--session <id>', 'attach another live session by id')
    .option('--space <canvasId>', 'attach to an existing Space')
    .option('--origin <url>', 'Huabu origin (default http://127.0.0.1:3001)')
    .option(
      '--home <dir>',
      "Home folder to give Huabu when it has none (default: the session's cwd)",
    )
    .option('--title <title>', 'title of the new Space')
    .option('--new', 'create a new Agent Node even when already attached')
    .option('--start', 'start the local Huabu server when it is not running')
    .option('--json', 'print JSON')
    .action(async (options) => {
      const { runAttach } = await import('./commands/attach.js');
      setExitCode(await runAttach(options));
    });

  program
    .command('status')
    .description(
      'List bound threads, whether their sessions are live, and which Huabu started',
    )
    .option('--json', 'print JSON')
    .action(async (options) => {
      const { runStatus } = await import('./commands/status.js');
      setExitCode(await runStatus(options));
    });

  program
    .command('detach')
    .description(
      'Remove bindings (canvas nodes are kept); stops sessions Huabu started',
    )
    .option('--thread <id>', 'remove one binding')
    .option('--session <id>', 'remove every binding of a session')
    .option('--all', 'remove every binding')
    .option('--json', 'print JSON')
    .action(async (options) => {
      const { runDetach } = await import('./commands/detach.js');
      setExitCode(await runDetach(options));
    });

  program
    .command('exec')
    .description('Run a command with the HUABU_RFS_* environment injected')
    .option('--thread <id>', 'binding to use when the session has several')
    .argument('<command...>', 'command and arguments, after --')
    .passThroughOptions()
    .action(async (command: string[], options: { thread?: string }) => {
      const { runExec } = await import('./commands/exec.js');
      setExitCode(await runExec({ thread: options.thread, command }));
    });

  program
    .command('rfs')
    .description('Run the Huabu RFS CLI against the attached Space')
    .option('--thread <id>', 'binding to use when the session has several')
    .argument('[args...]', 'arguments passed to the RFS CLI')
    .passThroughOptions()
    .helpOption(false)
    .allowUnknownOption()
    .action(async (args: string[], options: { thread?: string }) => {
      const { runRfs } = await import('./commands/exec.js');
      setExitCode(await runRfs({ thread: options.thread, args }));
    });

  return program;
}

/** Parses `argv` (without node and script) and resolves with the exit code. */
export async function runCli(argv: readonly string[]): Promise<number> {
  let exitCode = 0;
  const program = buildProgram((code) => {
    exitCode = code;
  });
  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`huabu-claude-bridge: ${message}\n`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
