// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bridgePaths } from '../src/paths.js';

import type { BridgePaths, ThreadBinding } from '../src/types.js';

/** Fresh bridge home under the OS temp dir plus its cleanup. */
export async function tempBridgeHome(): Promise<{
  paths: BridgePaths;
  cleanup: () => Promise<void>;
}> {
  const home = await mkdtemp(join(tmpdir(), 'huabu-claude-bridge-'));
  return {
    paths: bridgePaths(home),
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

export function binding(overrides: Partial<ThreadBinding> = {}): ThreadBinding {
  return {
    version: 1,
    threadId: 'thread-1',
    canvasId: 'canvas-1',
    nodeId: 'node-1',
    origin: 'http://127.0.0.1:3001',
    hostSessionId: 'local_11111111-2222-3333-4444-555555555555',
    cliSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    cwd: '/tmp/project',
    title: 'Session',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export interface RelayStreamOptions {
  /** Final `result` text of the relay model. Defaults to `DELIVERED`. */
  summary?: string;
  /** `to` of the SendMessage call; defaults to the one the prompt asks for. */
  to?: string;
  /** Tool result text; null leaves the tool result out. */
  reply?: string | null;
  isError?: boolean;
  /** False when the relay model never calls SendMessage. */
  call?: boolean;
}

/**
 * `claude -p --output-format stream-json` output of a relay run for the given
 * stdin prompt: init, one SendMessage call, its tool result and the result.
 */
export function relayStream(
  stdin: string,
  options: RelayStreamOptions = {},
): string {
  const to = options.to ?? /"(uds:[^"]+)"/.exec(stdin)?.[1] ?? '';
  const message = /<relay>\n([\s\S]*)\n<\/relay>/.exec(stdin)?.[1] ?? '';
  const reply =
    options.reply === undefined ? '{"success":true}' : options.reply;
  const events: unknown[] = [{ type: 'system', subtype: 'init' }];
  if (options.call !== false) {
    events.push({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_relay',
            name: 'SendMessage',
            input: { to, message },
          },
        ],
      },
    });
    if (reply !== null) {
      events.push({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_relay',
              content: [{ type: 'text', text: reply }],
              ...(options.isError ? { is_error: true } : {}),
            },
          ],
        },
      });
    }
  }
  events.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: options.summary ?? 'DELIVERED',
  });
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}
