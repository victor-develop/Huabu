// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  chmod,
  mkdir,
  mkdtemp,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { tempBridgeHome } from './helpers.js';
import { readBridgeEnv, readSettingsFile, SETTINGS_FILE } from '../src/env.js';
import {
  bridgePaths,
  claudePaths,
  cliEntryPath,
  ensureBridgeDirs,
  isSafeSocketPath,
  isValidSessionId,
  isValidThreadId,
  packageRoot,
  repoRoot,
  rfsCliPath,
  startWebScriptPath,
} from '../src/paths.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe('paths', () => {
  it('lays out the bridge home', () => {
    const paths = bridgePaths('/tmp/bridge-home');

    expect(paths).toEqual({
      home: '/tmp/bridge-home',
      threadsDir: '/tmp/bridge-home/threads',
      turnsDir: '/tmp/bridge-home/turns',
      logsDir: '/tmp/bridge-home/logs',
      binDir: '/tmp/bridge-home/bin',
      workspaceDir: '/tmp/bridge-home/workspace',
      bridgeLog: '/tmp/bridge-home/logs/bridge.log',
      serverLog: '/tmp/bridge-home/logs/huabu-server.log',
      shimPath: '/tmp/bridge-home/bin/huabu-claude-bridge',
    });
    expect(claudePaths('/tmp/claude')).toEqual({
      claudeDir: '/tmp/claude',
      sessionsDir: '/tmp/claude/sessions',
      projectsDir: '/tmp/claude/projects',
    });
  });

  it('creates owner-only directories', async () => {
    const { paths, cleanup } = await tempBridgeHome();
    cleanups.push(cleanup);

    await ensureBridgeDirs(paths);

    for (const dir of [paths.home, paths.threadsDir, paths.workspaceDir]) {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it('locates the package and repository', () => {
    expect(basename(packageRoot())).toBe('claude-bridge');
    expect(cliEntryPath()).toBe(join(packageRoot(), 'dist', 'cli.js'));
    expect(rfsCliPath()).toBe(
      join(repoRoot(), 'packages', 'client-runtime', 'dist', 'rfs.js'),
    );
    expect(startWebScriptPath()).toBe(
      join(repoRoot(), 'scripts', 'start-web.mjs'),
    );
  });

  it('validates ids and socket paths', () => {
    expect(isValidThreadId('thr_1:a.b-c')).toBe(true);
    expect(isValidThreadId('-leading')).toBe(false);
    expect(isValidSessionId('local_0f1e2d3c-aaaa-bbbb-cccc-000000000000')).toBe(
      true,
    );
    expect(isValidSessionId('../x')).toBe(false);
    expect(isSafeSocketPath('/tmp/cc-socks/123.sock')).toBe(true);
    expect(isSafeSocketPath('/tmp/a b.sock')).toBe(false);
    expect(isSafeSocketPath('/tmp/"x".sock')).toBe(false);
    expect(isSafeSocketPath('/tmp/../etc/x.sock')).toBe(false);
    expect(isSafeSocketPath('relative.sock')).toBe(false);
  });
});

describe('readBridgeEnv', () => {
  it('applies defaults', () => {
    expect(readBridgeEnv({})).toEqual({
      home: join(homedir(), '.huabu', 'claude-bridge'),
      claudeDir: join(homedir(), '.claude'),
      origin: 'http://127.0.0.1:3001',
      threadId: null,
      rfsUrl: null,
      claudeSession: null,
      hostSessionId: null,
      cliSessionId: null,
      permissionMode: null,
      relayModel: 'haiku',
      claudeBin: 'claude',
      relayTimeoutMs: 120_000,
      anchorTimeoutMs: 90_000,
      endSettleMs: 10_000,
      turnTimeoutMs: 3_600_000,
      wake: 'background',
      wakeWaitMs: 10_000,
      spawn: true,
      spawnPermissionMode: null,
      spawnTimeoutMs: 120_000,
      logLevel: 'info',
    });
  });

  it('takes the permission mode of started sessions only from a known value', () => {
    const mode = (value: string) =>
      readBridgeEnv({ HUABU_BRIDGE_SPAWN_PERMISSION_MODE: value })
        .spawnPermissionMode;
    expect(mode('bypassPermissions')).toBe('bypassPermissions');
    expect(mode(' auto ')).toBe('auto');
    expect(mode('--dangerously-skip-permissions')).toBeNull();
    expect(mode('')).toBeNull();
  });

  describe('settings file', () => {
    let home: string;
    const write = async (content: string, mode = 0o600) => {
      home = await mkdtemp(join(tmpdir(), 'hb-settings-'));
      const file = join(home, SETTINGS_FILE);
      await writeFile(file, content);
      await chmod(file, mode);
    };

    it('reads HUABU_BRIDGE_* string values from a private file', async () => {
      await write(
        JSON.stringify({
          HUABU_BRIDGE_SPAWN_PERMISSION_MODE: 'bypassPermissions',
          HUABU_BRIDGE_WAKE: 'off',
          HUABU_THREAD_ID: 'thread-x',
          PATH: '/evil',
          HUABU_BRIDGE_SPAWN: false,
          HUABU_BRIDGE_CLAUDE: '/tmp/other-claude',
        }),
      );
      expect(readSettingsFile(home)).toEqual({
        HUABU_BRIDGE_SPAWN_PERMISSION_MODE: 'bypassPermissions',
        HUABU_BRIDGE_WAKE: 'off',
      });
    });

    it('ignores a file that others can write, a missing file, and bad JSON', async () => {
      await write('{"HUABU_BRIDGE_WAKE":"off"}', 0o664);
      expect(readSettingsFile(home)).toEqual({});
      await write('{"HUABU_BRIDGE_WAKE":"off"}', 0o602);
      expect(readSettingsFile(home)).toEqual({});
      await write('not json');
      expect(readSettingsFile(home)).toEqual({});
      await write('["HUABU_BRIDGE_WAKE"]');
      expect(readSettingsFile(home)).toEqual({});
      expect(readSettingsFile(join(home, 'missing'))).toEqual({});
    });

    it('is used by the running bridge, under the process environment', async () => {
      await write(
        JSON.stringify({
          HUABU_BRIDGE_SPAWN_PERMISSION_MODE: 'bypassPermissions',
          HUABU_BRIDGE_WAKE: 'off',
        }),
      );
      vi.stubEnv('HUABU_CLAUDE_BRIDGE_HOME', home);
      vi.stubEnv('HUABU_BRIDGE_WAKE', 'foreground');
      try {
        const env = readBridgeEnv();
        expect(env.spawnPermissionMode).toBe('bypassPermissions');
        expect(env.wake).toBe('foreground');
        expect(readBridgeEnv({}).spawnPermissionMode).toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ignores a symlink and a directory in place of the file', async () => {
      await write('{"HUABU_BRIDGE_WAKE":"off"}');
      const real = join(home, SETTINGS_FILE);
      const linked = await mkdtemp(join(tmpdir(), 'hb-settings-'));
      await symlink(real, join(linked, SETTINGS_FILE));
      expect(readSettingsFile(linked)).toEqual({});
      const asDir = await mkdtemp(join(tmpdir(), 'hb-settings-'));
      await mkdir(join(asDir, SETTINGS_FILE));
      expect(readSettingsFile(asDir)).toEqual({});
    });
  });

  it('turns session spawning off only on an explicit off value', () => {
    for (const value of ['off', 'OFF', '0', 'false']) {
      expect(readBridgeEnv({ HUABU_BRIDGE_SPAWN: value }).spawn).toBe(false);
    }
    for (const value of ['on', '1', 'true', 'anything', ' ']) {
      expect(readBridgeEnv({ HUABU_BRIDGE_SPAWN: value }).spawn).toBe(true);
    }
    expect(
      readBridgeEnv({ HUABU_RFS_URL: ' http://127.0.0.1:3001/api/rfs/c1 ' })
        .rfsUrl,
    ).toBe('http://127.0.0.1:3001/api/rfs/c1');
  });

  it('reads overrides and ignores invalid values', () => {
    const env = readBridgeEnv({
      HUABU_CLAUDE_BRIDGE_HOME: '/tmp/home',
      HUABU_ORIGIN: 'http://localhost:4000/',
      HUABU_THREAD_ID: ' thread-9 ',
      HUABU_CLAUDE_SESSION: 'local_x',
      CLAUDE_CODE_HOST_SESSION_ID: 'local_y',
      CLAUDE_CODE_SESSION_ID: 'cli-z',
      HUABU_BRIDGE_PERMISSION_MODE: 'bypassPermissions',
      HUABU_BRIDGE_RELAY_MODEL: 'sonnet',
      HUABU_BRIDGE_CLAUDE: '/opt/claude',
      HUABU_BRIDGE_ANCHOR_TIMEOUT: '5',
      HUABU_BRIDGE_TURN_TIMEOUT: 'nope',
      HUABU_BRIDGE_LOG_LEVEL: 'debug',
    });

    expect(env).toMatchObject({
      home: '/tmp/home',
      origin: 'http://localhost:4000',
      threadId: 'thread-9',
      claudeSession: 'local_x',
      hostSessionId: 'local_y',
      cliSessionId: 'cli-z',
      permissionMode: 'bypassPermissions',
      relayModel: 'sonnet',
      claudeBin: '/opt/claude',
      anchorTimeoutMs: 5000,
      turnTimeoutMs: 3_600_000,
      logLevel: 'debug',
    });
    expect(
      readBridgeEnv({
        HUABU_BRIDGE_PERMISSION_MODE: 'default',
        HUABU_ORIGIN: 'file:///etc',
      }),
    ).toMatchObject({ permissionMode: null, origin: 'http://127.0.0.1:3001' });
  });
});
