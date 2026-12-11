// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildLaunchCommand,
  buildShimLaunchCommand,
  defaultServerLauncher,
  PROFILE_ALIAS,
  runAttach,
  serverEnv,
} from '../../src/commands/attach.js';
import { ensureBridgeDirs } from '../../src/paths.js';
import { listThreads, readThread, writeThread } from '../../src/registry.js';
import {
  capture,
  FAKE_TOKEN,
  fakeHuabu,
  LOCAL_DEVICE,
  ORIGIN,
  testEnv,
} from '../fake-huabu.js';
import { binding, tempBridgeHome } from '../helpers.js';

import type {
  AttachContext,
  AttachResult,
  ServerLauncher,
} from '../../src/commands/attach.js';
import type { BridgePaths, LiveSession } from '../../src/types.js';
import type { FakeHuabu } from '../fake-huabu.js';

const HOST = 'local_11111111-2222-3333-4444-555555555555';
const CLI = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NODE = '/opt/node/bin/node';
const CLI_JS = '/repo/packages/claude-bridge/dist/cli.js';
const COMMAND = `'${NODE}' '${CLI_JS}' acp`;

const live: LiveSession = {
  pid: 4242,
  cliSessionId: CLI,
  hostSessionId: HOST,
  socketPath: '/tmp/cc-socks/4242.sock',
  cwd: '/Users/me/project',
  name: 'Fix the parser',
  status: 'idle',
  entrypoint: 'claude-desktop',
};

const sessions = vi.hoisted(() => ({
  currentSessionFromEnv: vi.fn<() => Promise<LiveSession | null>>(),
  resolveLiveSession: vi.fn<(id: string) => Promise<LiveSession | null>>(),
}));
vi.mock('../../src/claude/sessions.js', () => sessions);

let paths: BridgePaths;
let cleanup: () => Promise<void>;
let io: ReturnType<typeof capture>;

function context(
  server: FakeHuabu,
  extra: Partial<AttachContext> = {},
): AttachContext {
  return {
    env: testEnv(paths, { hostSessionId: HOST, cliSessionId: CLI }),
    paths,
    cwd: '/Users/me/fallback',
    fetch: server.fetch,
    sleep: async () => undefined,
    nodePath: NODE,
    cliPath: CLI_JS,
    now: () => new Date('2026-03-04T05:06:07.000Z'),
    ...io,
    ...extra,
  };
}

function result(): AttachResult {
  return JSON.parse(io.out.join('')) as AttachResult;
}

beforeEach(async () => {
  ({ paths, cleanup } = await tempBridgeHome());
  io = capture();
  sessions.currentSessionFromEnv.mockResolvedValue(live);
  sessions.resolveLiveSession.mockResolvedValue(null);
});
afterEach(async () => {
  await cleanup();
  vi.clearAllMocks();
});

describe('buildLaunchCommand', () => {
  it('single-quotes both paths and escapes embedded quotes', () => {
    expect(buildLaunchCommand(NODE, CLI_JS)).toBe(COMMAND);
    expect(buildLaunchCommand("/o'pt/$(id)/node", '/a b/cli.js')).toBe(
      "'/o'\\''pt/$(id)/node' '/a b/cli.js' acp",
    );
  });

  it('rejects relative paths and control characters', () => {
    expect(() => buildLaunchCommand('node', CLI_JS)).toThrow();
    expect(() => buildLaunchCommand(NODE, '/a\nb/cli.js')).toThrow();
  });
});

describe('runAttach', () => {
  it('creates the profile, a Space and a create-only Agent Node', async () => {
    const server = fakeHuabu();

    expect(await runAttach({ json: true }, context(server))).toBe(0);

    const attached = result();
    expect(attached).toEqual({
      url: `${ORIGIN}/canvas/${attached.canvasId}?node=${attached.nodeId}`,
      origin: ORIGIN,
      canvasId: server.state.canvases[0].canvasId,
      nodeId: attached.nodeId,
      threadId: attached.threadId,
      profileId: 'profile-1',
      hostSessionId: HOST,
      cliSessionId: CLI,
      reused: false,
    });
    expect(server.state.canvases[0].title).toBe('Claude · Fix the parser');
    expect(server.calls('POST', '/api/acp/profiles')[0].body).toEqual({
      alias: PROFILE_ALIAS,
      agentletId: LOCAL_DEVICE,
      workingDirPath: paths.workspaceDir,
      launch: { kind: 'acp-command', command: COMMAND },
    });
    const [node] = server.calls('POST', `/api/rfs/${attached.canvasId}/agent`);
    expect(node.headers['x-huabu-agent-start']).toBe('false');
    expect(node.body).toEqual({
      profileId: 'profile-1',
      workingDirPath: '/Users/me/project',
    });
    expect(await readThread(attached.threadId, paths)).toEqual({
      version: 1,
      threadId: attached.threadId,
      canvasId: attached.canvasId,
      nodeId: attached.nodeId,
      origin: ORIGIN,
      hostSessionId: HOST,
      cliSessionId: CLI,
      cwd: '/Users/me/project',
      title: 'Fix the parser',
      createdAt: '2026-03-04T05:06:07.000Z',
    });
    expect([...io.out, ...io.err].join('')).not.toContain(FAKE_TOKEN);
  });

  it('reuses an existing profile and an existing Space', async () => {
    const server = fakeHuabu({
      canvases: [{ canvasId: 'canvas-7', title: 'Mine' }],
      profiles: [
        {
          id: 'profile-old',
          alias: PROFILE_ALIAS,
          agentletId: LOCAL_DEVICE,
          workingDirPath: '/x',
          launch: { kind: 'acp-command', command: COMMAND },
        },
        {
          id: 'profile-other-device',
          alias: PROFILE_ALIAS,
          agentletId: 'device-remote',
          workingDirPath: '/x',
          launch: { kind: 'acp-command', command: COMMAND },
        },
      ],
    });

    expect(
      await runAttach({ space: 'canvas-7', title: 'Custom' }, context(server)),
    ).toBe(0);

    expect(server.calls('POST', '/api/acp/profiles')).toHaveLength(0);
    expect(server.calls('POST', '/api/canvas')).toHaveLength(0);
    expect(server.calls('POST', '/api/rfs/canvas-7/agent')[0].body).toEqual({
      profileId: 'profile-old',
      workingDirPath: '/Users/me/project',
    });
    expect(io.out.join('')).toContain(`Open: ${ORIGIN}/canvas/canvas-7?node=`);
    expect((await listThreads(paths))[0].title).toBe('Custom');
  });

  it('reuses the binding when the session is already attached', async () => {
    const server = fakeHuabu({
      canvases: [{ canvasId: 'canvas-1', title: 'A' }],
    });
    await writeThread(
      binding({ hostSessionId: HOST, cliSessionId: 'old-cli-id' }),
      paths,
    );

    expect(await runAttach({ json: true }, context(server))).toBe(0);

    expect(result()).toMatchObject({
      reused: true,
      threadId: 'thread-1',
      canvasId: 'canvas-1',
      nodeId: 'node-1',
      profileId: null,
    });
    expect(server.requests.filter((item) => item.method === 'POST')).toEqual(
      [],
    );
    expect(await listThreads(paths)).toHaveLength(1);
    expect((await readThread('thread-1', paths))?.cliSessionId).toBe(CLI);
  });

  it('creates a new node in the same Space with --new', async () => {
    const server = fakeHuabu({
      canvases: [{ canvasId: 'canvas-1', title: 'A' }],
    });
    await writeThread(binding({ hostSessionId: HOST }), paths);

    expect(await runAttach({ new: true, json: true }, context(server))).toBe(0);

    expect(result()).toMatchObject({ reused: false, canvasId: 'canvas-1' });
    expect(result().threadId).not.toBe('thread-1');
    expect(server.calls('POST', '/api/canvas')).toHaveLength(0);
    expect(await listThreads(paths)).toHaveLength(2);
  });

  it('launches through the installed shim when it exists', async () => {
    const server = fakeHuabu();
    await mkdir(dirname(paths.shimPath), { recursive: true });
    await writeFile(paths.shimPath, '#!/bin/sh\n');

    expect(
      await runAttach(
        { json: true },
        context(server, { nodePath: undefined, cliPath: undefined }),
      ),
    ).toBe(0);

    expect(buildShimLaunchCommand("/h/it's/shim")).toBe(
      "'/h/it'\\''s/shim' acp",
    );
    expect(() => buildShimLaunchCommand('shim')).toThrow('absolute');
    expect(server.calls('POST', '/api/acp/profiles')[0]?.body).toMatchObject({
      launch: { kind: 'acp-command', command: `'${paths.shimPath}' acp` },
    });
  });

  it('exits 2 without starting a second server when the server requires sign-in', async () => {
    const server = fakeHuabu({ gateStatus: 401 });
    const launcher: ServerLauncher = {
      artifactsPresent: () => true,
      build: async () => 0,
      start: vi.fn(async () => undefined),
    };

    expect(
      await runAttach({ start: true }, context(server, { launcher })),
    ).toBe(2);

    expect(launcher.start).not.toHaveBeenCalled();
    expect(io.err.join('')).toContain('requires sign-in');
  });

  it('stops waiting when the started server exits right away', async () => {
    const server = fakeHuabu({ up: false });
    let sleeps = 0;
    const launcher: ServerLauncher = {
      artifactsPresent: () => true,
      build: async () => 0,
      start: async () => ({ exited: () => true }),
    };

    expect(
      await runAttach(
        { start: true },
        context(server, {
          launcher,
          sleep: async () => void (sleeps += 1),
        }),
      ),
    ).toBe(1);

    expect(sleeps).toBe(0);
    expect(io.err.join('')).toContain('did not become reachable');
  });

  it('attaches to another Space instead of reusing a different one', async () => {
    const server = fakeHuabu({
      canvases: [
        { canvasId: 'canvas-1', title: 'A' },
        { canvasId: 'canvas-2', title: 'B' },
      ],
    });
    await writeThread(binding({ hostSessionId: HOST }), paths);

    expect(
      await runAttach({ space: 'canvas-2', json: true }, context(server)),
    ).toBe(0);

    expect(result()).toMatchObject({ reused: false, canvasId: 'canvas-2' });
    expect(await listThreads(paths)).toHaveLength(2);
  });

  it('creates a new Space when the bound one was deleted', async () => {
    const server = fakeHuabu();
    await writeThread(binding({ hostSessionId: HOST }), paths);

    expect(await runAttach({ json: true }, context(server))).toBe(0);

    expect(result().reused).toBe(false);
    expect(server.calls('POST', '/api/canvas')).toHaveLength(1);
  });

  it('falls back to the environment when the session file is missing', async () => {
    sessions.currentSessionFromEnv.mockResolvedValue(null);
    const server = fakeHuabu();

    expect(await runAttach({ json: true }, context(server))).toBe(0);

    const stored = await readThread(result().threadId, paths);
    expect(stored).toMatchObject({
      hostSessionId: HOST,
      cliSessionId: CLI,
      cwd: '/Users/me/fallback',
      title: 'fallback',
    });
  });

  it('attaches another live session with --session', async () => {
    sessions.resolveLiveSession.mockResolvedValue({
      ...live,
      hostSessionId: null,
      cliSessionId: 'other-cli',
    });
    const server = fakeHuabu();

    expect(
      await runAttach({ session: 'other-cli', json: true }, context(server)),
    ).toBe(0);
    expect(sessions.resolveLiveSession).toHaveBeenCalledWith('other-cli', {});
    expect(result()).toMatchObject({
      hostSessionId: null,
      cliSessionId: 'other-cli',
    });

    sessions.resolveLiveSession.mockResolvedValue(null);
    expect(await runAttach({ session: 'gone' }, context(server))).toBe(1);
    expect(await runAttach({ session: '../x' }, context(server))).toBe(1);
  });

  it('fails outside a Claude session', async () => {
    sessions.currentSessionFromEnv.mockResolvedValue(null);
    const server = fakeHuabu();
    expect(await runAttach({}, context(server, { env: testEnv(paths) }))).toBe(
      1,
    );
    expect(io.err.join('')).toContain('Not inside a Claude session');
    expect(server.requests).toHaveLength(0);
  });

  it('exits 2 with the start command when the server is down', async () => {
    const server = fakeHuabu({ up: false });
    const launcher: ServerLauncher = {
      artifactsPresent: vi.fn(() => true),
      build: vi.fn(async () => 0),
      start: vi.fn(async () => undefined),
    };

    expect(await runAttach({}, context(server, { launcher }))).toBe(2);

    expect(io.err.join('')).toContain('pnpm start:web');
    expect(launcher.start).not.toHaveBeenCalled();
    expect(await listThreads(paths)).toHaveLength(0);
  });

  it('builds when needed, starts the server and waits for it with --start', async () => {
    const server = fakeHuabu({ up: false, devices: [] });
    let built = false;
    let sleeps = 0;
    const launcher: ServerLauncher = {
      artifactsPresent: vi.fn(() => built),
      build: vi.fn(async () => {
        built = true;
        return 0;
      }),
      start: vi.fn(async () => undefined),
    };
    const sleep = async () => {
      sleeps += 1;
      if (sleeps === 2) server.state.up = true;
      if (sleeps === 4) server.state.devices = [LOCAL_DEVICE];
    };

    expect(
      await runAttach(
        { start: true, json: true },
        context(server, { launcher, sleep }),
      ),
    ).toBe(0);

    expect(launcher.build).toHaveBeenCalledTimes(1);
    expect(launcher.start).toHaveBeenCalledWith(3001);
    expect(result().reused).toBe(false);
  });

  it('reports a failed build and a server that never comes up', async () => {
    const server = fakeHuabu({ up: false });
    const failing: ServerLauncher = {
      artifactsPresent: () => false,
      build: async () => 127,
      start: vi.fn(async () => undefined),
    };
    expect(
      await runAttach({ start: true }, context(server, { launcher: failing })),
    ).toBe(2);
    expect(failing.start).not.toHaveBeenCalled();

    const silent: ServerLauncher = {
      artifactsPresent: () => true,
      build: async () => 0,
      start: async () => undefined,
    };
    expect(
      await runAttach(
        { start: true },
        context(server, { launcher: silent, startTimeoutMs: 1000 }),
      ),
    ).toBe(1);
    expect(io.err.join('')).toContain('did not become reachable');
  });

  it('refuses to start a non-loopback origin', async () => {
    const server = fakeHuabu({ up: false });
    const launcher: ServerLauncher = {
      artifactsPresent: () => true,
      build: async () => 0,
      start: vi.fn(async () => undefined),
    };
    expect(
      await runAttach(
        { start: true, origin: 'https://huabu.example.com' },
        context(server, { launcher }),
      ),
    ).toBe(2);
    expect(launcher.start).not.toHaveBeenCalled();
  });

  it('gives Huabu the --home folder when it has no Home folder yet', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'hb-home-')));
    const server = fakeHuabu({ configured: false });
    expect(await runAttach({ home, json: true }, context(server))).toBe(0);
    expect(server.calls('PUT', '/api/workspace').map((r) => r.body)).toEqual([
      { path: home },
    ]);
    expect(io.err.join('')).toBe(
      `Huabu had no Home folder; set it to ${home}\n`,
    );
    expect(JSON.parse(io.out.join('')).url).toContain('/canvas/');
  });

  const attachFrom = async (cwd: string, server: FakeHuabu) => {
    sessions.currentSessionFromEnv.mockResolvedValue({ ...live, cwd });
    return runAttach({}, context(server));
  };
  const homePut = (server: FakeHuabu) =>
    server.calls('PUT', '/api/workspace').map((r) => r.body);

  it('defaults the Home folder to an empty session cwd', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hb-cwd-')));
    const server = fakeHuabu({ configured: false });
    expect(await attachFrom(cwd, server)).toBe(0);
    expect(homePut(server)).toEqual([{ path: cwd }]);
  });

  it('reuses a session cwd that already is a Home folder', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hb-cwd-')));
    await writeFile(join(cwd, '.workspace.json'), '{}');
    await mkdir(join(cwd, 'Some Space'));
    const server = fakeHuabu({ configured: false });
    expect(await attachFrom(cwd, server)).toBe(0);
    expect(homePut(server)).toEqual([{ path: cwd }]);
  });

  it('uses a Huabu folder inside a session cwd that holds other things', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hb-cwd-')));
    await mkdir(join(cwd, 'project'));
    await writeFile(join(cwd, 'project', 'canvas.json'), '{}');
    const server = fakeHuabu({ configured: false });
    expect(await attachFrom(cwd, server)).toBe(0);
    expect(homePut(server)).toEqual([{ path: join(cwd, 'Huabu') }]);
  });

  it('exits 2 when the session cwd offers no safe Home folder', async () => {
    const taken = await realpath(await mkdtemp(join(tmpdir(), 'hb-cwd-')));
    await mkdir(join(taken, 'Huabu', 'src'), { recursive: true });
    for (const cwd of [taken, '/', '/Users/me/project']) {
      const server = fakeHuabu({ configured: false });
      expect(await attachFrom(cwd, server)).toBe(2);
      expect(homePut(server)).toEqual([]);
    }
    expect(io.err.join('')).toContain('--home <dir>');
  });

  it('leaves no Huabu folder behind when the server refuses the default', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hb-cwd-')));
    await writeFile(join(cwd, 'notes.txt'), 'x');
    const server = fakeHuabu({ configured: false, setHomeStatus: 403 });
    expect(await attachFrom(cwd, server)).toBe(2);
    expect(homePut(server)).toEqual([{ path: join(cwd, 'Huabu') }]);
    expect(await readdir(cwd)).toEqual(['notes.txt']);
  });

  it('does not set a Home folder on a server that is not local', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hb-home-'));
    const server = fakeHuabu({ configured: false });
    expect(
      await runAttach(
        { home, origin: 'https://huabu.example.com' },
        context(server),
      ),
    ).toBe(2);
    expect(homePut(server)).toEqual([]);
  });

  it('never changes a Home folder that is already set', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hb-home-'));
    const server = fakeHuabu();
    expect(await runAttach({ home }, context(server))).toBe(0);
    expect(server.calls('PUT', '/api/workspace')).toEqual([]);
    expect(io.err.join('')).toContain('--home was ignored.\n');
  });

  it('refuses a relative path, a file, and the filesystem root as Home folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hb-home-'));
    const file = join(dir, 'file.txt');
    await writeFile(file, 'x');
    for (const home of ['relative/dir', file, '/']) {
      const server = fakeHuabu({ configured: false });
      expect(await runAttach({ home }, context(server))).toBe(1);
      expect(server.calls('PUT', '/api/workspace')).toEqual([]);
    }
  });

  it('exits 2 with the browser instruction when the server refuses the Home folder', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hb-home-'));
    const server = fakeHuabu({ configured: false, setHomeStatus: 403 });
    expect(await runAttach({ home }, context(server))).toBe(2);
    expect(io.err.join('')).toContain('Open http');
    expect(server.requests.filter((item) => item.method === 'POST')).toEqual(
      [],
    );
  });

  it('creates no Space when the server refuses the connection token', async () => {
    const server = fakeHuabu({ credentialsStatus: 403 });
    expect(await runAttach({}, context(server))).not.toBe(0);
    expect(server.calls('POST', '/api/canvas')).toHaveLength(0);
    expect(server.state.canvases).toEqual([]);
    expect(await listThreads(paths)).toEqual([]);
  });

  it('fails when the local device never connects or the Space is unknown', async () => {
    const offline = fakeHuabu({ devices: ['device-remote'] });
    expect(
      await runAttach({}, context(offline, { deviceTimeoutMs: 2000 })),
    ).toBe(1);
    expect(io.err.join('')).toContain('local agent device');
    expect(offline.calls('POST', '/api/acp/profiles')).toHaveLength(0);
    expect(offline.calls('POST', '/api/canvas')).toHaveLength(0);

    expect(await runAttach({ space: 'nope' }, context(fakeHuabu()))).toBe(1);
    expect(await runAttach({ origin: 'ftp://x' }, context(fakeHuabu()))).toBe(
      1,
    );
  });
});

describe('defaultServerLauncher', () => {
  it('strips the calling session identity from the server environment', () => {
    const env = serverEnv(
      {
        PATH: '/usr/bin',
        SERVER_PORT: '1',
        CLAUDE_CODE_SESSION_ID: CLI,
        CLAUDE_CODE_HOST_SESSION_ID: HOST,
        CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc-socks/1.sock',
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
        CLAUDE_PID: '1',
        CLAUDECODE: '1',
      },
      3001,
    );
    expect(env).toEqual({ PATH: '/usr/bin', SERVER_PORT: '3001' });
  });

  it('reports missing build artifacts of a checkout', () => {
    const launcher = defaultServerLauncher(paths, { root: paths.home });
    expect(launcher.artifactsPresent()).toBe(false);
  });

  it('starts the script detached with the port, without the session identity', async () => {
    await ensureBridgeDirs(paths);
    const script = join(paths.home, 'fake-server.mjs');
    const seen = join(paths.home, 'seen.json');
    await writeFile(
      script,
      [
        "import { writeFileSync } from 'node:fs';",
        "console.log('fake server up');",
        `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({`,
        '  port: process.env.SERVER_PORT,',
        '  session: process.env.CLAUDE_CODE_SESSION_ID ?? null,',
        '  kept: process.env.HUABU_TEST_KEPT ?? null,',
        '}));',
      ].join('\n'),
    );
    const launcher = defaultServerLauncher(paths, {
      root: paths.home,
      startScript: script,
      env: {
        ...process.env,
        CLAUDE_CODE_SESSION_ID: CLI,
        HUABU_TEST_KEPT: 'yes',
      },
    });
    const handle = await launcher.start(4567);
    await vi.waitFor(() => expect(handle?.exited()).toBe(true), {
      timeout: 10_000,
    });
    expect(JSON.parse(await readFile(seen, 'utf8'))).toEqual({
      port: '4567',
      session: null,
      kept: 'yes',
    });
    expect(await readFile(paths.serverLog, 'utf8')).toContain('fake server up');
  });
});
