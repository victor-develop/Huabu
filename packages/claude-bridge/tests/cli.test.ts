// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli.js';

const mocks = vi.hoisted(() => ({
  runAcpServer: vi.fn(async () => undefined),
  runAttach: vi.fn(async () => 0),
  runStatus: vi.fn(async () => 0),
  runDetach: vi.fn(async () => 0),
  runExec: vi.fn(async () => 0),
  runRfs: vi.fn(async () => 0),
}));

vi.mock('../src/acp/server.js', () => ({ runAcpServer: mocks.runAcpServer }));
vi.mock('../src/commands/attach.js', () => ({ runAttach: mocks.runAttach }));
vi.mock('../src/commands/status.js', () => ({ runStatus: mocks.runStatus }));
vi.mock('../src/commands/detach.js', () => ({ runDetach: mocks.runDetach }));
vi.mock('../src/commands/exec.js', () => ({
  runExec: mocks.runExec,
  runRfs: mocks.runRfs,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('runCli', () => {
  it('dispatches acp without touching stdout', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    expect(await runCli(['acp'])).toBe(0);

    expect(mocks.runAcpServer).toHaveBeenCalledTimes(1);
    expect(stdout).not.toHaveBeenCalled();
  });

  it('passes attach options and propagates the exit code', async () => {
    mocks.runAttach.mockResolvedValueOnce(2);

    const code = await runCli([
      'attach',
      '--session',
      'local_x',
      '--space',
      'canvas-1',
      '--origin',
      'http://127.0.0.1:3001',
      '--title',
      'My session',
      '--start',
      '--json',
    ]);

    expect(code).toBe(2);
    expect(mocks.runAttach).toHaveBeenCalledWith({
      session: 'local_x',
      space: 'canvas-1',
      origin: 'http://127.0.0.1:3001',
      title: 'My session',
      start: true,
      json: true,
    });
  });

  it('dispatches status and detach', async () => {
    await runCli(['status', '--json']);
    await runCli(['detach', '--thread', 't-1']);
    await runCli(['detach', '--all']);

    expect(mocks.runStatus).toHaveBeenCalledWith({ json: true });
    expect(mocks.runDetach).toHaveBeenNthCalledWith(1, { thread: 't-1' });
    expect(mocks.runDetach).toHaveBeenNthCalledWith(2, { all: true });
  });

  it('keeps the wrapped command of exec verbatim', async () => {
    mocks.runExec.mockResolvedValueOnce(7);

    const code = await runCli([
      'exec',
      '--thread',
      't-1',
      '--',
      'node',
      '--version',
      '--thread',
      'not-ours',
    ]);

    expect(code).toBe(7);
    expect(mocks.runExec).toHaveBeenCalledWith({
      thread: 't-1',
      command: ['node', '--version', '--thread', 'not-ours'],
    });
  });

  it('passes rfs arguments through, including flags and --help', async () => {
    await runCli(['rfs', 'query', '--json', '{"a":1}']);
    await runCli(['rfs', '--help']);
    await runCli(['rfs', '--thread', 't-2', 'get-skill']);

    expect(mocks.runRfs).toHaveBeenNthCalledWith(1, {
      thread: undefined,
      args: ['query', '--json', '{"a":1}'],
    });
    expect(mocks.runRfs).toHaveBeenNthCalledWith(2, {
      thread: undefined,
      args: ['--help'],
    });
    expect(mocks.runRfs).toHaveBeenNthCalledWith(3, {
      thread: 't-2',
      args: ['get-skill'],
    });
  });

  it('reports an unknown command and a thrown error on stderr', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mocks.runStatus.mockRejectedValueOnce(new Error('boom'));

    expect(await runCli(['nope'])).toBe(1);
    expect(await runCli(['status'])).toBe(1);

    expect(stderr).toHaveBeenCalledWith('huabu-claude-bridge: boom\n');
  });
});
