// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdir,
  readFile,
  readdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { binding, tempBridgeHome } from './helpers.js';
import {
  findThreadsBySession,
  isThreadDetached,
  listThreads,
  markThreadDetached,
  newTurnId,
  parseThreadBinding,
  pruneTurnFiles,
  readThread,
  removeThread,
  writeThread,
  writeTurnText,
} from '../src/registry.js';

import type { BridgePaths } from '../src/types.js';

let paths: BridgePaths;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ paths, cleanup } = await tempBridgeHome());
});
afterEach(async () => {
  await cleanup();
});

describe('thread registry', () => {
  it('round-trips a binding with private permissions', async () => {
    await writeThread(binding(), paths);

    expect(await readThread('thread-1', paths)).toEqual(binding());
    const file = join(paths.threadsDir, 'thread-1.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.threadsDir)).mode & 0o777).toBe(0o700);
    expect(await readdir(paths.threadsDir)).toEqual(['thread-1.json']);
  });

  it('overwrites an existing binding', async () => {
    await writeThread(binding(), paths);
    await writeThread(binding({ nodeId: 'node-2' }), paths);

    expect((await readThread('thread-1', paths))?.nodeId).toBe('node-2');
  });

  it('returns null for a missing or corrupt binding', async () => {
    expect(await readThread('absent', paths)).toBeNull();

    await mkdir(paths.threadsDir, { recursive: true });
    await writeFile(join(paths.threadsDir, 'broken.json'), '{not json');
    await writeFile(
      join(paths.threadsDir, 'renamed.json'),
      JSON.stringify(binding()),
    );
    expect(await readThread('broken', paths)).toBeNull();
    expect(await readThread('renamed', paths)).toBeNull();
  });

  it.each(['../escape', 'a/b', '', '.hidden', 'x'.repeat(202), 'a b'])(
    'rejects unsafe thread id %j',
    async (threadId) => {
      await expect(readThread(threadId, paths)).rejects.toThrow(
        'Invalid Huabu thread id',
      );
      await expect(removeThread(threadId, paths)).rejects.toThrow();
      await expect(writeThread(binding({ threadId }), paths)).rejects.toThrow(
        'Invalid thread binding',
      );
    },
  );

  it('rejects a binding with a wrong shape', async () => {
    expect(parseThreadBinding({ ...binding(), version: 2 })).toBeNull();
    expect(parseThreadBinding({ ...binding(), cwd: 1 })).toBeNull();
    expect(
      parseThreadBinding({ ...binding(), hostSessionId: undefined }),
    ).toBeNull();
    expect(parseThreadBinding({ ...binding(), extra: 'x' })).toEqual(binding());
    expect(parseThreadBinding(null)).toBeNull();
  });

  it('keeps the spawned mark only when it is exactly true', async () => {
    const spawned = binding({ hostSessionId: null, spawned: true });
    await writeThread(spawned, paths);
    expect(await readThread('thread-1', paths)).toEqual(spawned);
    // Files written before the mark existed, and odd values, read as attached.
    expect(parseThreadBinding(binding())).not.toHaveProperty('spawned');
    expect(
      parseThreadBinding({ ...binding(), spawned: 'yes' }),
    ).not.toHaveProperty('spawned');
    await writeFile(join(paths.threadsDir, 'thread-1.lock'), '{}');
    expect((await listThreads(paths)).map((item) => item.threadId)).toEqual([
      'thread-1',
    ]);
  });

  it('keeps a detached mark until a binding is written for the thread again', async () => {
    expect(await isThreadDetached('thread-1', paths)).toBe(false);
    await markThreadDetached('thread-1', paths);
    await markThreadDetached('thread-2', paths);
    expect(await isThreadDetached('thread-1', paths)).toBe(true);
    const marker = join(paths.threadsDir, 'thread-1.detached');
    expect((await stat(marker)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.threadsDir)).mode & 0o777).toBe(0o700);
    // Not a binding: the registry does not list it.
    expect(await listThreads(paths)).toEqual([]);
    expect(await readThread('thread-1', paths)).toBeNull();

    await writeThread(binding(), paths);
    expect(await isThreadDetached('thread-1', paths)).toBe(false);
    expect(await isThreadDetached('thread-2', paths)).toBe(true);
    await expect(markThreadDetached('../x', paths)).rejects.toThrow(
      'Invalid Huabu thread id',
    );
    await expect(isThreadDetached('a/b', paths)).rejects.toThrow(
      'Invalid Huabu thread id',
    );
  });

  it('lists newest first and skips unrelated files', async () => {
    expect(await listThreads(paths)).toEqual([]);

    await writeThread(
      binding({ threadId: 'old', createdAt: '2026-01-01T00:00:00.000Z' }),
      paths,
    );
    await writeThread(
      binding({ threadId: 'new', createdAt: '2026-02-01T00:00:00.000Z' }),
      paths,
    );
    await writeFile(join(paths.threadsDir, 'notes.txt'), 'x');
    await writeFile(join(paths.threadsDir, 'bad.json'), '[]');

    expect((await listThreads(paths)).map((item) => item.threadId)).toEqual([
      'new',
      'old',
    ]);
  });

  it('finds bindings by host or CLI session id', async () => {
    await writeThread(binding({ threadId: 'a' }), paths);
    await writeThread(
      binding({
        threadId: 'b',
        hostSessionId: null,
        cliSessionId: 'cli-other',
        createdAt: '2026-03-01T00:00:00.000Z',
      }),
      paths,
    );

    const ids = async (id: string) =>
      (await findThreadsBySession(id, paths)).map((item) => item.threadId);
    expect(await ids('local_11111111-2222-3333-4444-555555555555')).toEqual([
      'a',
    ]);
    expect(await ids('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toEqual(['a']);
    expect(await ids('cli-other')).toEqual(['b']);
    expect(await ids('unknown')).toEqual([]);
    expect(await ids('')).toEqual([]);
  });

  it('removes a binding and reports whether it existed', async () => {
    await writeThread(binding(), paths);

    expect(await removeThread('thread-1', paths)).toBe(true);
    expect(await removeThread('thread-1', paths)).toBe(false);
    expect(await readThread('thread-1', paths)).toBeNull();
  });
});

describe('turn files', () => {
  it('writes the full text privately', async () => {
    const turnId = newTurnId();
    expect(turnId).toMatch(/^[0-9a-f]{8}$/);

    const file = await writeTurnText(turnId, 'hello <world>', paths);

    expect(file).toBe(join(paths.turnsDir, `${turnId}.md`));
    expect(await readFile(file, 'utf8')).toBe('hello <world>');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('prunes old turn files and leaves recent and unrelated ones', async () => {
    const old = await writeTurnText('00000001', 'old', paths);
    const recent = await writeTurnText('00000002', 'recent', paths);
    const other = join(paths.turnsDir, 'notes.txt');
    await writeFile(other, 'keep');
    const day = 24 * 60 * 60 * 1000;
    await utimes(
      old,
      new Date(Date.now() - 30 * day),
      new Date(Date.now() - 30 * day),
    );
    await utimes(
      other,
      new Date(Date.now() - 30 * day),
      new Date(Date.now() - 30 * day),
    );

    expect(await pruneTurnFiles(14 * day, paths)).toBe(1);

    await expect(stat(old)).rejects.toThrow();
    expect((await stat(recent)).isFile()).toBe(true);
    expect((await stat(other)).isFile()).toBe(true);
  });

  it('rejects a turn id that is not 8 hex chars', async () => {
    await expect(writeTurnText('../../x', 'text', paths)).rejects.toThrow(
      'Invalid turn id',
    );
  });
});
