// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runDetach } from '../../src/commands/detach.js';
import { runStatus } from '../../src/commands/status.js';
import { listThreads, writeThread } from '../../src/registry.js';
import { capture, fakeHuabu, ORIGIN, testEnv } from '../fake-huabu.js';
import { binding, tempBridgeHome } from '../helpers.js';

import type { StatusResult } from '../../src/commands/status.js';
import type { BridgePaths, LiveSession } from '../../src/types.js';

const HOST_A = 'local_aaaaaaaa-2222-3333-4444-555555555555';
const HOST_B = 'local_bbbbbbbb-2222-3333-4444-555555555555';

const sessions = vi.hoisted(() => ({
  listLiveSessions: vi.fn<() => Promise<LiveSession[]>>(async () => []),
}));
vi.mock('../../src/claude/sessions.js', () => sessions);

let paths: BridgePaths;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ paths, cleanup } = await tempBridgeHome());
  await writeThread(
    binding({ threadId: 'a1', hostSessionId: HOST_A, cliSessionId: 'cli-a' }),
    paths,
  );
  await writeThread(
    binding({ threadId: 'a2', hostSessionId: HOST_A, cliSessionId: 'cli-a' }),
    paths,
  );
  await writeThread(
    binding({
      threadId: 'b1',
      hostSessionId: HOST_B,
      cliSessionId: 'cli-b',
      origin: 'http://127.0.0.1:4000',
    }),
    paths,
  );
});
afterEach(async () => {
  await cleanup();
  vi.clearAllMocks();
});

describe('runStatus', () => {
  it('reports liveness per binding and reachability per origin', async () => {
    sessions.listLiveSessions.mockResolvedValueOnce([
      {
        pid: 1,
        cliSessionId: 'cli-a-restarted',
        hostSessionId: HOST_A,
        socketPath: '/tmp/cc-socks/1.sock',
        cwd: '/tmp/project',
        name: null,
        status: 'idle',
        entrypoint: 'claude-desktop',
      },
    ]);
    const server = fakeHuabu();
    const fetch: typeof server.fetch = async (input, init) => {
      if (String(input).startsWith('http://127.0.0.1:4000')) {
        throw new TypeError('fetch failed');
      }
      return server.fetch(input, init);
    };
    const io = capture();

    const code = await runStatus(
      { json: true },
      { env: testEnv(paths), paths, fetch, ...io },
    );

    expect(code).toBe(0);
    const result = JSON.parse(io.out.join('')) as StatusResult;
    expect(
      Object.fromEntries(
        result.bindings.map((item) => [item.binding.threadId, item.live]),
      ),
    ).toEqual({ a1: true, a2: true, b1: false });
    expect(result.bindings[0].url).toContain('/canvas/canvas-1?node=node-1');
    expect(result.servers).toEqual([
      { origin: ORIGIN, reachable: true },
      { origin: 'http://127.0.0.1:4000', reachable: false },
    ]);
  });

  it('prints a readable summary', async () => {
    const server = fakeHuabu({ up: false });
    const io = capture();
    expect(
      await runStatus(
        {},
        { env: testEnv(paths), paths, fetch: server.fetch, ...io },
      ),
    ).toBe(0);
    const text = io.out.join('');
    expect(text).toContain(`Huabu ${ORIGIN}: not reachable`);
    expect(text).toContain('thread  b1');
    expect(text).toContain('not running');
  });
});

describe('runDetach', () => {
  const threadIds = async () =>
    (await listThreads(paths)).map((item) => item.threadId).sort();

  it("removes the current session's bindings by default", async () => {
    const io = capture();
    const code = await runDetach(
      { json: true },
      { env: testEnv(paths, { hostSessionId: HOST_A }), paths, ...io },
    );
    expect(code).toBe(0);
    expect(
      (JSON.parse(io.out.join('')) as { removed: string[] }).removed.sort(),
    ).toEqual(['a1', 'a2']);
    expect(await threadIds()).toEqual(['b1']);
  });

  it('removes one thread, a named session, or everything', async () => {
    const context = { env: testEnv(paths), paths, ...capture() };
    expect(await runDetach({ thread: 'a1' }, context)).toBe(0);
    expect(await threadIds()).toEqual(['a2', 'b1']);
    expect(await runDetach({ session: 'cli-b' }, context)).toBe(0);
    expect(await threadIds()).toEqual(['a2']);
    expect(await runDetach({ all: true }, context)).toBe(0);
    expect(await threadIds()).toEqual([]);
  });

  it('refuses ambiguous or unsafe selectors and a missing session', async () => {
    const io = capture();
    const context = { env: testEnv(paths), paths, ...io };
    expect(await runDetach({ thread: 'a1', all: true }, context)).toBe(1);
    expect(await runDetach({ thread: '../x' }, context)).toBe(1);
    expect(await runDetach({}, context)).toBe(1);
    expect(io.err.join('')).toContain('Not inside a Claude session');
    expect(await threadIds()).toEqual(['a1', 'a2', 'b1']);
  });
});
