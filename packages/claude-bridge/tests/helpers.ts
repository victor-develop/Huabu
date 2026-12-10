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
