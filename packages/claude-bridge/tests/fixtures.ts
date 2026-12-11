// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claudePaths } from '../src/paths.js';

import type { ClaudePaths } from '../src/types.js';

export const HOST_ID = 'local_11111111-2222-3333-4444-555555555555';
export const CLI_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

type Line = Record<string, unknown>;

const base = { isSidechain: false, sessionId: CLI_ID, cwd: '/tmp/project' };

/** Peer message that starts a new turn (target session was idle). */
export function peerUserLine(text: string, mode = 'bypassPermissions'): Line {
  return {
    ...base,
    type: 'user',
    isMeta: true,
    message: {
      role: 'user',
      content: `Message from another session:\n${text}`,
    },
    permissionMode: mode,
    origin: { kind: 'peer', from: 'uds:/tmp/x.sock', fromMode: 'bypass' },
  };
}

/** Peer message absorbed between tool calls of a running turn. */
export function queuedCommandLine(text: string): Line {
  return {
    ...base,
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      prompt: `wrapped: ${text}`,
      commandMode: 'prompt',
      origin: { kind: 'peer', from: 'uds:/tmp/x.sock', body: text },
    },
  };
}

export function humanUserLine(text: string, mode = 'bypassPermissions'): Line {
  return {
    ...base,
    type: 'user',
    message: { role: 'user', content: text },
    permissionMode: mode,
    origin: { kind: 'human' },
  };
}

export function assistantLine(
  block: Record<string, unknown>,
  stopReason: string | null,
  extra: Line = {},
): Line {
  return {
    ...base,
    type: 'assistant',
    message: {
      role: 'assistant',
      type: 'message',
      content: [block],
      stop_reason: stopReason,
    },
    ...extra,
  };
}

export const textBlock = (text: string) => ({ type: 'text', text });
export const thinkingBlock = (thinking: string) => ({
  type: 'thinking',
  thinking,
});
export const toolUseBlock = (id: string, name: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name,
  input,
});

export function toolResultLine(
  toolUseId: string,
  content: unknown,
  isError = false,
): Line {
  return {
    ...base,
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

export const stopHookLine = (): Line => ({
  ...base,
  type: 'system',
  subtype: 'stop_hook_summary',
  preventedContinuation: false,
});

/** Feedback of a Stop hook that sends the session back to work. */
export function stopHookFeedbackLine(): Line {
  return {
    ...base,
    type: 'user',
    isMeta: true,
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Stop hook feedback:\n- keep going' }],
    },
  };
}

/** Written when a busy session accepts a message into its queue. */
export const enqueueLine = (text: string): Line => ({
  type: 'queue-operation',
  operation: 'enqueue',
  sessionId: CLI_ID,
  content: `Message from another session:\n${text}`,
});

export const jsonl = (...lines: Line[]): string =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join('');

export async function appendLines(file: string, ...lines: Line[]) {
  await appendFile(file, jsonl(...lines));
}

export interface FakeClaude {
  paths: ClaudePaths;
  transcriptPath: string;
  writeSession(record: Record<string, unknown>): Promise<void>;
  cleanup(): Promise<void>;
}

/** Fake `~/.claude` with one project dir and an empty transcript. */
export async function fakeClaudeDir(
  cliSessionId = CLI_ID,
): Promise<FakeClaude> {
  const dir = await mkdtemp(join(tmpdir(), 'huabu-claude-dir-'));
  const paths = claudePaths(dir);
  const project = join(paths.projectsDir, '-tmp-project');
  await mkdir(paths.sessionsDir, { recursive: true });
  await mkdir(project, { recursive: true });
  const transcriptPath = join(project, `${cliSessionId}.jsonl`);
  await writeFile(transcriptPath, '');
  return {
    paths,
    transcriptPath,
    writeSession: (record) =>
      writeFile(
        join(paths.sessionsDir, `${String(record.pid)}.json`),
        JSON.stringify(record),
      ),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export function sessionRecord(overrides: Record<string, unknown> = {}) {
  return {
    pid: 4242,
    sessionId: CLI_ID,
    hostSessionId: HOST_ID,
    messagingSocketPath: '/tmp/cc-socks/4242.sock',
    cwd: '/tmp/project',
    name: 'Session',
    status: 'idle',
    entrypoint: 'claude-desktop',
    kind: 'interactive',
    ...overrides,
  };
}
