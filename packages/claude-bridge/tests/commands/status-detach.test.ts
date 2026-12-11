// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runDetach } from '../../src/commands/detach.js';
import { runStatus } from '../../src/commands/status.js';
import {
  isThreadDetached,
  listThreads,
  writeThread,
} from '../../src/registry.js';
import { capture, fakeHuabu, ORIGIN, testEnv } from '../fake-huabu.js';
import { binding, tempBridgeHome } from '../helpers.js';

import type { SpawnFn } from '../../src/claude/relay.js';
import type { StatusResult } from '../../src/commands/status.js';
import type {
  BridgePaths,
  LiveSession,
  ThreadBinding,
} from '../../src/types.js';

const HOST_A = 'local_aaaaaaaa-2222-3333-4444-555555555555';
const HOST_B = 'local_bbbbbbbb-2222-3333-4444-555555555555';

const sessions = vi.hoisted(() => ({
  listLiveSessions: vi.fn<() => Promise<LiveSession[]>>(async () => []),
  resolveLiveSession: vi.fn<() => Promise<LiveSession | null>>(
    async () => null,
  ),
}));
vi.mock('../../src/claude/sessions.js', () => sessions);

const SPAWNED_CLI = 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee';

function spawnedBinding(overrides: Partial<ThreadBinding> = {}) {
  return binding({
    threadId: 's1',
    hostSessionId: null,
    cliSessionId: SPAWNED_CLI,
    nodeId: '',
    spawned: true,
    ...overrides,
  });
}

function bgSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    pid: 7,
    cliSessionId: SPAWNED_CLI,
    hostSessionId: null,
    socketPath: '/tmp/cc-socks/7.sock',
    cwd: '/tmp/project',
    name: 'Huabu node s1',
    status: 'idle',
    entrypoint: 'cli',
    kind: 'bg',
    ...overrides,
  };
}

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
  // clearAllMocks keeps implementations: one test's live session must not
  // leak into the next.
  sessions.listLiveSessions.mockResolvedValue([]);
  sessions.resolveLiveSession.mockResolvedValue(null);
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
    expect(text).not.toContain('started by Huabu');
  });

  it('marks sessions the bridge started', async () => {
    await writeThread(spawnedBinding(), paths);
    sessions.listLiveSessions.mockResolvedValue([bgSession()]);
    const server = fakeHuabu();
    const context = { env: testEnv(paths), paths, fetch: server.fetch };

    const json = capture();
    expect(await runStatus({ json: true }, { ...context, ...json })).toBe(0);
    const entry = (JSON.parse(json.out.join('')) as StatusResult).bindings.find(
      (item) => item.binding.threadId === 's1',
    )!;
    expect(entry).toMatchObject({ live: true, spawned: true });
    expect(entry.url).toBe(`${ORIGIN}/canvas/canvas-1`);

    const text = capture();
    expect(await runStatus({}, { ...context, ...text })).toBe(0);
    expect(text.out.join('')).toContain(
      `session ${SPAWNED_CLI} (live, started by Huabu)`,
    );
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
    // Only threads whose binding was removed are marked.
    expect(await isThreadDetached('a1', paths)).toBe(true);
    expect(await isThreadDetached('a2', paths)).toBe(true);
    expect(await isThreadDetached('b1', paths)).toBe(false);
  });

  it('marks nothing for a thread that had no binding', async () => {
    const io = capture();
    expect(
      await runDetach(
        { thread: 'never-bound', json: true },
        { env: testEnv(paths), paths, ...io },
      ),
    ).toBe(0);
    expect(JSON.parse(io.out.join(''))).toEqual({ removed: [], stopped: [] });
    expect(await isThreadDetached('never-bound', paths)).toBe(false);
  });

  it('says that a detached node starts no new session', async () => {
    const io = capture();
    await runDetach({ thread: 'a1' }, { env: testEnv(paths), paths, ...io });
    expect(io.out.join('')).toContain('starts no new session');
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

  describe('sessions the bridge started', () => {
    const ok = { code: 0, stdout: 'stopped', stderr: '', timedOut: false };

    function stopper(calls: (readonly string[])[], outcome = ok) {
      const launch: SpawnFn = async (command, args, options) => {
        expect(command).toBe('claude');
        expect(options.env?.HUABU_RFS_TOKEN).toBeUndefined();
        calls.push(args);
        return outcome;
      };
      return {
        launch,
        sleep: async () => undefined,
        baseEnv: { PATH: '/usr/bin', HUABU_RFS_TOKEN: 'tok-secret' },
      };
    }

    it('stops the live background session of a removed binding', async () => {
      await writeThread(spawnedBinding(), paths);
      sessions.listLiveSessions.mockResolvedValue([bgSession()]);
      const calls: (readonly string[])[] = [];
      const io = capture();
      const code = await runDetach(
        { thread: 's1', json: true },
        { env: testEnv(paths), paths, spawnDeps: stopper(calls), ...io },
      );
      expect(code).toBe(0);
      expect(calls).toEqual([
        ['stop', 'cccccccc'],
        ['rm', 'cccccccc'],
      ]);
      expect(JSON.parse(io.out.join(''))).toEqual({
        removed: ['s1'],
        stopped: [SPAWNED_CLI],
      });
      expect(io.err.join('')).toBe('');
      expect(await threadIds()).toEqual(['a1', 'a2', 'b1']);
      expect(await isThreadDetached('s1', paths)).toBe(true);
    });

    it('does not count a session as stopped while it is still live after claude stop', async () => {
      await writeThread(spawnedBinding(), paths);
      sessions.listLiveSessions.mockResolvedValue([bgSession()]);
      sessions.resolveLiveSession.mockResolvedValue(bgSession());
      const calls: (readonly string[])[] = [];
      const io = capture();
      const code = await runDetach(
        { thread: 's1', json: true },
        { env: testEnv(paths), paths, spawnDeps: stopper(calls), ...io },
      );
      expect(code).toBe(0);
      // Not removed from the list either: it is still running.
      expect(calls).toEqual([['stop', 'cccccccc']]);
      expect(sessions.resolveLiveSession.mock.calls.length).toBeGreaterThan(1);
      expect(JSON.parse(io.out.join(''))).toEqual({
        removed: ['s1'],
        stopped: [],
      });
      expect(io.err.join('')).toContain('still running after stop');
      expect(io.err.join('')).toContain(
        'claude stop cccccccc && claude rm cccccccc',
      );
    });

    it('says how to remove a stopped session that claude rm left listed', async () => {
      await writeThread(spawnedBinding(), paths);
      sessions.listLiveSessions.mockResolvedValue([bgSession()]);
      const calls: (readonly string[])[] = [];
      const deps = stopper(calls);
      const io = capture();
      await runDetach(
        { thread: 's1', json: true },
        {
          env: testEnv(paths),
          paths,
          spawnDeps: {
            ...deps,
            launch: async (command, args, options) => {
              await deps.launch(command, args, options);
              return args[0] === 'rm' ? { ...ok, code: 1 } : ok;
            },
          },
          ...io,
        },
      );
      expect(JSON.parse(io.out.join(''))).toMatchObject({
        stopped: [SPAWNED_CLI],
      });
      expect(io.err.join('')).toContain(
        'Remove it yourself with: claude rm cccccccc',
      );
    });

    it('takes an already exited started session off the list without stopping anything', async () => {
      await writeThread(spawnedBinding(), paths);
      sessions.listLiveSessions.mockResolvedValue([]);
      const calls: (readonly string[])[] = [];
      const io = capture();
      await runDetach(
        { thread: 's1', json: true },
        { env: testEnv(paths), paths, spawnDeps: stopper(calls), ...io },
      );
      expect(calls).toEqual([['rm', 'cccccccc']]);
      expect(JSON.parse(io.out.join(''))).toEqual({
        removed: ['s1'],
        stopped: [],
      });
    });

    it('stops nothing it did not start or cannot verify', async () => {
      // Attached sessions, even when a live background session matches.
      await writeThread(spawnedBinding({ spawned: undefined }), paths);
      // A started session whose id is now used by a desktop session.
      await writeThread(
        spawnedBinding({ threadId: 's2', cliSessionId: 'cli-desktop' }),
        paths,
      );
      // A started session that is no longer a background session.
      await writeThread(
        spawnedBinding({ threadId: 's3', cliSessionId: 'cli-interactive' }),
        paths,
      );
      // A started session that is not running and whose id is no job id.
      await writeThread(
        spawnedBinding({ threadId: 's4', cliSessionId: 'cli-gone' }),
        paths,
      );
      sessions.listLiveSessions.mockResolvedValue([
        bgSession(),
        bgSession({ cliSessionId: 'cli-desktop', hostSessionId: HOST_A }),
        bgSession({ cliSessionId: 'cli-interactive', kind: 'interactive' }),
        bgSession({ cliSessionId: 'cli-a', hostSessionId: HOST_A }),
      ]);
      const calls: (readonly string[])[] = [];
      const io = capture();
      const code = await runDetach(
        { all: true, json: true },
        { env: testEnv(paths), paths, spawnDeps: stopper(calls), ...io },
      );
      expect(code).toBe(0);
      expect(calls).toEqual([]);
      expect(
        (JSON.parse(io.out.join('')) as { stopped: string[] }).stopped,
      ).toEqual([]);
      expect(await threadIds()).toEqual([]);
    });

    it('stops each started session once with --all', async () => {
      await writeThread(spawnedBinding(), paths);
      await writeThread(
        spawnedBinding({ threadId: 's2', cliSessionId: 'dddddddd-1' }),
        paths,
      );
      sessions.listLiveSessions.mockResolvedValue([
        bgSession(),
        bgSession({ pid: 8, cliSessionId: 'dddddddd-1' }),
      ]);
      const calls: (readonly string[])[] = [];
      const io = capture();
      await runDetach(
        { all: true },
        { env: testEnv(paths), paths, spawnDeps: stopper(calls), ...io },
      );
      expect(calls.map((args) => args.join(' ')).sort()).toEqual([
        'rm cccccccc',
        'rm dddddddd',
        'stop cccccccc',
        'stop dddddddd',
      ]);
      expect(io.out.join('')).toContain('Stopped 2 Claude session(s)');
      expect(await threadIds()).toEqual([]);
    });

    it('keeps a session another binding still uses, and says how to stop one that would not stop', async () => {
      await writeThread(spawnedBinding(), paths);
      await writeThread(spawnedBinding({ threadId: 's2' }), paths);
      sessions.listLiveSessions.mockResolvedValue([bgSession()]);
      const calls: (readonly string[])[] = [];
      const context = { env: testEnv(paths), paths };
      await runDetach(
        { thread: 's1' },
        { ...context, spawnDeps: stopper(calls), ...capture() },
      );
      expect(calls).toEqual([]);

      const io = capture();
      const code = await runDetach(
        { thread: 's2' },
        {
          ...context,
          spawnDeps: stopper(calls, { ...ok, code: 1, stderr: 'no such job' }),
          ...io,
        },
      );
      expect(code).toBe(0);
      expect(io.err.join('')).toContain('claude stop cccccccc');
      expect(io.err.join('')).toContain('no such job');
      expect(await threadIds()).toEqual(['a1', 'a2', 'b1']);
    });
  });
});
