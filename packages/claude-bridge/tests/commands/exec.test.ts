// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runChild, runExec, runRfs } from '../../src/commands/exec.js';
import { writeThread } from '../../src/registry.js';
import {
  capture,
  FAKE_TOKEN,
  fakeHuabu,
  ORIGIN,
  testEnv,
} from '../fake-huabu.js';
import { binding, tempBridgeHome } from '../helpers.js';

import type { RunFn } from '../../src/commands/exec.js';
import type { BridgePaths } from '../../src/types.js';

const HOST = 'local_11111111-2222-3333-4444-555555555555';

let paths: BridgePaths;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ paths, cleanup } = await tempBridgeHome());
});
afterEach(async () => {
  await cleanup();
});

describe('runExec', () => {
  it('injects the reachback environment and propagates the exit code', async () => {
    await writeThread(
      binding({ threadId: 'old', createdAt: '2026-01-01T00:00:00.000Z' }),
      paths,
    );
    await writeThread(
      binding({
        threadId: 'new',
        canvasId: 'canvas-2',
        createdAt: '2026-02-01T00:00:00.000Z',
      }),
      paths,
    );
    const server = fakeHuabu();
    const io = capture();
    const run = vi.fn<RunFn>(async () => 7);

    const code = await runExec(
      { command: ['echo', '$(id)', '; rm -rf /'] },
      {
        env: testEnv(paths, { hostSessionId: HOST }),
        paths,
        cwd: '/work',
        fetch: server.fetch,
        run,
        baseEnv: { PATH: '/bin', HUABU_RFS_TOKEN: 'stale' },
        rfsCli: '/repo/rfs.js',
        ...io,
      },
    );

    expect(code).toBe(7);
    expect(run).toHaveBeenCalledWith('echo', ['$(id)', '; rm -rf /'], {
      cwd: '/work',
      env: {
        PATH: '/bin',
        HUABU_RFS_URL: `${ORIGIN}/api/rfs/canvas-2`,
        HUABU_RFS_TOKEN: FAKE_TOKEN,
        HUABU_THREAD_ID: 'new',
        HUABU_RFS_ENTRY: '/repo/rfs.js',
      },
    });
    expect([...io.out, ...io.err].join('')).not.toContain(FAKE_TOKEN);
  });

  it('honours --thread and rejects an unsafe thread id', async () => {
    await writeThread(binding({ threadId: 'old' }), paths);
    const server = fakeHuabu();
    const run = vi.fn<RunFn>(async () => 0);
    const io = capture();
    const context = {
      env: testEnv(paths),
      paths,
      fetch: server.fetch,
      run,
      baseEnv: {},
      ...io,
    };

    expect(await runExec({ thread: 'old', command: ['true'] }, context)).toBe(
      0,
    );
    expect(run.mock.calls[0][2].env.HUABU_THREAD_ID).toBe('old');

    expect(
      await runExec({ thread: '../../etc/passwd', command: ['true'] }, context),
    ).toBe(1);
    expect(io.err.join('')).toContain('Invalid --thread');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('fails without a session or a binding, before fetching a token', async () => {
    const server = fakeHuabu();
    const run = vi.fn<RunFn>(async () => 0);
    const io = capture();

    expect(
      await runExec(
        { command: ['true'] },
        { env: testEnv(paths), paths, fetch: server.fetch, run, ...io },
      ),
    ).toBe(1);
    expect(
      await runExec(
        { command: ['true'] },
        {
          env: testEnv(paths, { cliSessionId: 'unattached' }),
          paths,
          fetch: server.fetch,
          run,
          ...io,
        },
      ),
    ).toBe(1);

    expect(io.err.join('')).toContain('not attached');
    expect(run).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
  });

  it('reports a refused token request', async () => {
    await writeThread(binding(), paths);
    const server = fakeHuabu({ credentialsStatus: 403 });
    const run = vi.fn<RunFn>(async () => 0);
    const io = capture();

    const code = await runExec(
      { command: ['true'] },
      {
        env: testEnv(paths, { hostSessionId: HOST }),
        paths,
        fetch: server.fetch,
        run,
        ...io,
      },
    );

    expect(code).toBe(1);
    expect(io.err.join('')).toContain('403');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('runRfs', () => {
  it('runs node on the RFS CLI with the arguments unchanged', async () => {
    await writeThread(binding(), paths);
    const server = fakeHuabu();
    const run = vi.fn<RunFn>(async () => 0);
    const rfsCli = `${paths.home}/rfs.js`;
    const { writeFile } = await import('node:fs/promises');
    await writeFile(rfsCli, '');

    const code = await runRfs(
      { args: ['query', '--json', '{"type":"SEARCH"}'] },
      {
        env: testEnv(paths, { hostSessionId: HOST }),
        paths,
        fetch: server.fetch,
        run,
        baseEnv: {},
        nodePath: '/usr/bin/node',
        rfsCli,
        ...capture(),
      },
    );

    expect(code).toBe(0);
    expect(run.mock.calls[0][0]).toBe('/usr/bin/node');
    expect(run.mock.calls[0][1]).toEqual([
      rfsCli,
      'query',
      '--json',
      '{"type":"SEARCH"}',
    ]);
  });

  it('explains how to build a missing RFS CLI', async () => {
    const io = capture();
    const code = await runRfs(
      { args: ['get-skill'] },
      { env: testEnv(paths), paths, rfsCli: `${paths.home}/missing.js`, ...io },
    );
    expect(code).toBe(1);
    expect(io.err.join('')).toContain('pnpm build:client-runtime');
  });
});

describe('runChild', () => {
  const node = process.execPath;
  const options = { env: { ...process.env }, cwd: process.cwd() };

  it('passes the environment and resolves with the exit code', async () => {
    const code = await runChild(
      node,
      ['-e', "process.exit(process.env.HUABU_TEST_FLAG === 'on' ? 7 : 1)"],
      { ...options, env: { ...process.env, HUABU_TEST_FLAG: 'on' } },
    );
    expect(code).toBe(7);
  });

  it('maps a signal to a shell-style exit code', async () => {
    expect(
      await runChild(
        node,
        [
          '-e',
          "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);",
        ],
        options,
      ),
    ).toBe(143);
    expect(
      await runChild(
        node,
        [
          '-e',
          "process.kill(process.pid, 'SIGINT'); setInterval(() => {}, 1000);",
        ],
        options,
      ),
    ).toBe(130);
  });

  it('rejects with exit code 127 for a missing command', async () => {
    await expect(
      runChild('/nonexistent/huabu-claude-bridge-test/tool', [], options),
    ).rejects.toMatchObject({ exitCode: 127 });
  });
});
