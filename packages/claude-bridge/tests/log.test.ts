// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile, stat } from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { tempBridgeHome } from './helpers.js';
import { createLogger } from '../src/log.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe('createLogger', () => {
  it('filters by level and redacts secret-looking fields', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'info',
      scope: 'acp',
      write: (line) => lines.push(line),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    logger.debug('hidden');
    logger.info('relay sent', { turnId: 'abcd1234', token: 'secret-value' });
    logger.error('failed', { error: new Error('boom') });

    expect(lines).toEqual([
      '2026-01-01T00:00:00.000Z INFO [acp] relay sent {"turnId":"abcd1234","token":"[redacted]"}\n',
      '2026-01-01T00:00:00.000Z ERROR [acp] failed {"error":"boom"}\n',
    ]);
  });

  it('writes to a private file and stderr, never stdout', async () => {
    const { paths, cleanup } = await tempBridgeHome();
    cleanups.push(cleanup);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    createLogger({ file: paths.bridgeLog }).warn('careful');

    expect(await readFile(paths.bridgeLog, 'utf8')).toMatch(/WARN careful\n$/);
    expect((await stat(paths.bridgeLog)).mode & 0o777).toBe(0o600);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stdout).not.toHaveBeenCalled();
  });
});
