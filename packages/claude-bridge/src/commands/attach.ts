// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { mkdir, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, parse } from 'node:path';

import {
  currentSessionFromEnv,
  resolveLiveSession,
} from '../claude/sessions.js';
import { normalizeOrigin } from '../env.js';
import {
  canvasNodeUrl,
  createHuabuClient,
  HuabuHttpError,
} from '../huabu/client.js';
import {
  cliEntryPath,
  ensureBridgeDirs,
  isValidSessionId,
  isValidThreadId,
  repoRoot,
  startWebScriptPath,
} from '../paths.js';
import { writeThread } from '../registry.js';
import {
  bindingsOfSessions,
  CommandError,
  reportError,
  resolveContext,
} from './shared.js';

import type { CommandContext } from './context.js';
import type {
  HuabuAgentProfile,
  HuabuClient,
  HuabuProfileDirectory,
} from '../huabu/client.js';
import type { BridgePaths, ThreadBinding } from '../types.js';

export interface AttachOptions {
  /** `--session <id>`: attach another live session (host or CLI id). */
  session?: string;
  /** `--space <canvasId>`: reuse an existing Space. */
  space?: string;
  /** `--origin <url>`; falls back to `HUABU_ORIGIN`, then the default. */
  origin?: string;
  /**
   * `--home <dir>`: folder to use as Huabu's Home folder when it has none yet.
   * Default: the session's cwd when it is empty or already a Home folder,
   * otherwise a `Huabu` folder inside it. An existing Home folder is never
   * changed.
   */
  home?: string;
  /** `--title <t>`: Space / binding title override. */
  title?: string;
  /**
   * `--new`: create a new Agent Node even when this session is already
   * attached (for example after the old node was deleted from the canvas).
   */
  new?: boolean;
  /** `--start`: start the local Huabu server when it is down. */
  start?: boolean;
  /** `--json`: print one JSON object instead of text. */
  json?: boolean;
}

/** `--json` output of `attach`. */
export interface AttachResult {
  url: string;
  origin: string;
  canvasId: string;
  nodeId: string;
  threadId: string;
  /** Null when an existing binding was reused. */
  profileId: string | null;
  hostSessionId: string | null;
  cliSessionId: string;
  /** True when an existing binding for this session + Space was reused. */
  reused: boolean;
}

/** Starts the repository's production web server; injected in tests. */
export interface ServerLauncher {
  /** True when `scripts/start-web.mjs` has every build artifact it imports. */
  artifactsPresent(): boolean;
  /** Runs `pnpm build:web`; resolves with its exit code (127: no pnpm). */
  build(): Promise<number>;
  /**
   * Spawns the server detached, listening on `port`. The returned handle, if
   * any, tells whether that process has already exited.
   */
  start(port: number): Promise<{ exited(): boolean } | void>;
}

export interface AttachContext extends CommandContext {
  launcher?: ServerLauncher;
  sleep?: (ms: number) => Promise<void>;
  /** Overrides the node binary of the launch command (disables the shim). */
  nodePath?: string;
  /** Overrides the CLI entry of the launch command (disables the shim). */
  cliPath?: string;
  /** How long to wait for a started server, default 90000. */
  startTimeoutMs?: number;
  /** How long to wait for the local agent device, default 30000. */
  deviceTimeoutMs?: number;
  now?: () => Date;
}

export const PROFILE_ALIAS = 'Claude Desktop session';

const USER_ACTION = 2;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// Identity of the calling Claude session; a server it starts must not carry it.
const SESSION_ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_PID',
  'CLAUDECODE',
];

function shellQuote(value: string): string {
  if (value.includes('\0') || /[\r\n]/.test(value)) {
    throw new Error('Path contains a control character');
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Agent Profile launch command: `'<node>' '<cli.js>' acp`, each path wrapped
 * in single quotes with embedded single quotes escaped as `'\''`.
 */
export function buildLaunchCommand(nodePath: string, cliPath: string): string {
  if (!isAbsolute(nodePath) || !isAbsolute(cliPath)) {
    throw new Error('Launch command paths must be absolute');
  }
  return `${shellQuote(nodePath)} ${shellQuote(cliPath)} acp`;
}

/**
 * Launch command through the installed shim: `'<shim>' acp`. The shim is a
 * stable path, so reinstalling it repairs every existing Agent Node after the
 * node binary or the checkout moved; a Profile recipe is snapshotted per
 * thread and could not be fixed otherwise.
 */
export function buildShimLaunchCommand(shimPath: string): string {
  if (!isAbsolute(shimPath)) {
    throw new Error('Launch command paths must be absolute');
  }
  return `${shellQuote(shimPath)} acp`;
}

/** Environment of a server started by `attach --start`. */
export function serverEnv(
  base: NodeJS.ProcessEnv,
  port: number,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, SERVER_PORT: String(port) };
  for (const key of SESSION_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

export interface ServerLauncherOverrides {
  /** Repository root; defaults to the checkout this package lives in. */
  root?: string;
  /** Script `start` runs with Node.js; defaults to `scripts/start-web.mjs`. */
  startScript?: string;
  /** Environment the server extends; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export function defaultServerLauncher(
  paths: BridgePaths,
  overrides: ServerLauncherOverrides = {},
): ServerLauncher {
  const root = overrides.root ?? repoRoot();
  const startScript = overrides.startScript ?? startWebScriptPath();
  const openLog = () => openSync(paths.serverLog, 'a', 0o600);
  return {
    artifactsPresent: () =>
      [
        'apps/server/dist-bundle/server.js',
        'apps/web/dist/index.html',
        'packages/client-runtime/dist/bootstrap.js',
      ].every((file) => existsSync(join(root, file))),

    build: () =>
      new Promise((resolve) => {
        const log = openLog();
        const child = spawn('pnpm', ['build:web'], {
          cwd: root,
          stdio: ['ignore', log, log],
          shell: false,
        });
        const done = (code: number) => {
          closeSync(log);
          resolve(code);
        };
        child.once('error', () => done(127));
        child.once('exit', (code) => done(code ?? 1));
      }),

    start: (port) =>
      new Promise((resolve, reject) => {
        const log = openLog();
        const child = spawn(process.execPath, [startScript], {
          cwd: root,
          detached: true,
          stdio: ['ignore', log, log],
          shell: false,
          env: serverEnv(overrides.env ?? process.env, port),
        });
        child.once('error', (error) => {
          closeSync(log);
          reject(error);
        });
        let exited = false;
        child.once('exit', () => {
          exited = true;
        });
        child.once('spawn', () => {
          closeSync(log);
          child.unref();
          resolve({ exited: () => exited });
        });
      }),
  };
}

interface SessionIdentity {
  hostSessionId: string | null;
  cliSessionId: string;
  cwd: string;
  name: string | null;
}

async function waitUntil<T>(
  probe: () => Promise<T | null>,
  timeoutMs: number,
  intervalMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<T | null> {
  for (let waited = 0; ; waited += intervalMs) {
    const value = await probe();
    if (value !== null || waited >= timeoutMs) {
      return value;
    }
    await sleep(intervalMs);
  }
}

function pickLocalDevice(directory: HuabuProfileDirectory): string | null {
  const connected = directory.connectedDevices.map((item) => item.agentletId);
  if (directory.localAgentletId !== null) {
    return connected.includes(directory.localAgentletId)
      ? directory.localAgentletId
      : null;
  }
  return connected.length === 1 ? connected[0] : null;
}

async function ensureServer(
  client: HuabuClient,
  options: AttachOptions,
  context: AttachContext,
  paths: BridgePaths,
  note: (text: string) => void,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (await client.isReachable()) {
    return;
  }
  const manual = `cd ${shellQuote(repoRoot())} && pnpm start:web`;
  if (!options.start) {
    throw new CommandError(
      `Huabu is not running at ${client.origin}. Start it with:\n  ${manual}\nor rerun attach with --start.`,
      USER_ACTION,
    );
  }
  const url = new URL(client.origin);
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new CommandError(
      `--start only starts a loopback server; ${client.origin} is not one.`,
      USER_ACTION,
    );
  }
  const launcher = context.launcher ?? defaultServerLauncher(paths);
  if (!launcher.artifactsPresent()) {
    note(
      'Building the Huabu web app (pnpm build:web); this can take minutes...\n',
    );
    const code = await launcher.build();
    if (code !== 0 || !launcher.artifactsPresent()) {
      throw new CommandError(
        code === 127
          ? `pnpm was not found on PATH. Build and start Huabu yourself:\n  ${manual}`
          : `pnpm build:web failed (exit ${code}); see ${paths.serverLog}.`,
        code === 127 ? USER_ACTION : 1,
      );
    }
  }
  note(`Starting Huabu at ${client.origin} (log: ${paths.serverLog})...\n`);
  const server = await launcher.start(Number(url.port) || 80);
  const up = await waitUntil(
    async () => {
      if (await client.isReachable()) return true;
      // A server that already exited (port taken, bad build) never comes up.
      return server?.exited() ? false : null;
    },
    context.startTimeoutMs ?? 90_000,
    500,
    sleep,
  );
  if (!up) {
    throw new CommandError(
      `Huabu did not become reachable at ${client.origin}; see ${paths.serverLog}.`,
    );
  }
}

async function ensureProfile(
  client: HuabuClient,
  command: string,
  paths: BridgePaths,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<HuabuAgentProfile> {
  let directory: HuabuProfileDirectory = {
    profiles: [],
    connectedDevices: [],
    localAgentletId: null,
  };
  // The server's own agentlet connects shortly after the server starts.
  const agentletId = await waitUntil(
    async () => {
      directory = await client.getProfileDirectory();
      return pickLocalDevice(directory);
    },
    timeoutMs,
    1000,
    sleep,
  );
  if (agentletId === null) {
    throw new CommandError(
      directory.connectedDevices.length > 1
        ? 'Several agent devices are connected and the local one cannot be identified.'
        : "Huabu's local agent device is not connected. Check Settings > Agent in Huabu, then retry.",
    );
  }
  const existing = directory.profiles.find(
    (profile) =>
      profile.agentletId === agentletId &&
      profile.launch.kind === 'acp-command' &&
      profile.launch.command === command,
  );
  return (
    existing ??
    (await client.createProfile({
      alias: PROFILE_ALIAS,
      agentletId,
      command,
      workingDirPath: paths.workspaceDir,
    }))
  );
}

async function identifySession(
  options: AttachOptions,
  context: AttachContext,
): Promise<SessionIdentity> {
  const { env, cwd, sessionDeps } = resolveContext(context);
  if (options.session !== undefined) {
    if (!isValidSessionId(options.session)) {
      throw new CommandError('Invalid --session id.');
    }
    const live = await resolveLiveSession(options.session, sessionDeps);
    if (!live) {
      throw new CommandError(
        `No live Claude session matches ${options.session}.`,
      );
    }
    return live;
  }
  const live = await currentSessionFromEnv(env, sessionDeps);
  if (live) {
    return live;
  }
  if (env.cliSessionId === null) {
    throw new CommandError(
      'Not inside a Claude session (CLAUDE_CODE_SESSION_ID is unset). Run this from the session, or pass --session <id>.',
    );
  }
  return {
    hostSessionId: env.hostSessionId,
    cliSessionId: env.cliSessionId,
    cwd,
    name: null,
  };
}

const DEFAULT_HOME_NAME = 'Huabu';
const HOME_MARKER = '.workspace.json';

/** `candidate` with symlinks resolved when it is a directory other than the filesystem root. */
async function usableDirectory(candidate: string): Promise<string | null> {
  if (!isAbsolute(candidate)) return null;
  try {
    const dir = await realpath(candidate);
    if (!(await stat(dir)).isDirectory()) return null;
    return dir === parse(dir).root ? null : dir;
  } catch {
    return null;
  }
}

/** True when Huabu can take `dir` over without touching anything else in it. */
async function isFreeForHuabu(dir: string): Promise<boolean> {
  const entries = await readdir(dir);
  return entries.length === 0 || entries.includes(HOME_MARKER);
}

/**
 * The Home folder to give Huabu for a session working in `cwd`. Huabu treats
 * every folder in its Home folder as a Space and migrates what it finds, so a
 * directory that holds other things is never handed over as it is: Huabu gets
 * a `Huabu` folder inside it. Null when no safe folder can be offered.
 */
async function defaultHomeFolder(cwd: string): Promise<string | null> {
  const dir = await usableDirectory(cwd);
  if (!dir) return null;
  try {
    if (await isFreeForHuabu(dir)) return dir;
    const inside = join(dir, DEFAULT_HOME_NAME);
    await mkdir(inside, { recursive: true });
    const home = await usableDirectory(inside);
    return home && (await isFreeForHuabu(home)) ? home : null;
  } catch {
    return null;
  }
}

/**
 * Attaches the current (or `--session`) Claude session to a Huabu Space and
 * prints the browser URL. Returns the exit code: 0 ok, 1 error, 2 when the
 * user must act first (server down without `--start`, no Home folder, a
 * server that requires sign-in).
 */
export async function runAttach(
  options: AttachOptions,
  context: AttachContext = {},
): Promise<number> {
  const { env, paths, fetch, out, err } = resolveContext(context);
  const sleep =
    context.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    let origin = env.origin;
    if (options.origin !== undefined) {
      try {
        origin = normalizeOrigin(options.origin);
      } catch {
        throw new CommandError('Invalid --origin: expected an http(s) URL.');
      }
    }
    const session = await identifySession(options, context);
    if (
      !isValidSessionId(session.cliSessionId) ||
      (session.hostSessionId !== null &&
        !isValidSessionId(session.hostSessionId))
    ) {
      throw new CommandError('The Claude session id has an unexpected format.');
    }
    if (!isAbsolute(session.cwd)) {
      throw new CommandError('The Claude session cwd is not an absolute path.');
    }
    const sessionTitle =
      options.title?.trim() || session.name?.trim() || basename(session.cwd);

    await ensureBridgeDirs(paths);
    const client = createHuabuClient({ origin, fetch });
    await ensureServer(client, options, context, paths, err, sleep);

    const workspace = await client.getWorkspace();
    if (workspace.configured) {
      if (options.home !== undefined) {
        err('Huabu already has a Home folder; --home was ignored.\n');
      }
    } else {
      const choose = `Open ${origin} in a browser and choose one, or run attach again with --home <dir>.`;
      if (!LOOPBACK_HOSTS.has(new URL(origin).hostname)) {
        throw new CommandError(
          `Huabu has no Home folder yet. ${choose}`,
          USER_ACTION,
        );
      }
      let home: string | null;
      if (options.home !== undefined) {
        home = await usableDirectory(options.home);
        if (!home) {
          throw new CommandError(
            `Cannot use ${options.home} as the Huabu Home folder: it must be an absolute path to an existing directory other than the filesystem root.`,
          );
        }
      } else {
        home = await defaultHomeFolder(session.cwd);
        if (!home) {
          throw new CommandError(
            `Huabu has no Home folder yet and none could be prepared in ${session.cwd}. ${choose}`,
            USER_ACTION,
          );
        }
      }
      let configured = false;
      let reason = 'the server did not accept it';
      try {
        configured = (await client.setWorkspacePath(home)).configured;
      } catch (error) {
        reason = (error as Error).message;
      }
      if (!configured) {
        // Only removes the empty `Huabu` folder this run may have created.
        if (options.home === undefined && basename(home) === DEFAULT_HOME_NAME)
          await rmdir(home).catch(() => undefined);
        throw new CommandError(
          `Huabu has no Home folder yet and ${home} could not be set as one (${reason}). ${choose}`,
          USER_ACTION,
        );
      }
      err(`Huabu had no Home folder; set it to ${home}\n`);
    }

    const spaces = await client.listSpaces();
    const hasSpace = (canvasId: string) =>
      spaces.some((space) => space.canvasId === canvasId);
    if (options.space !== undefined && !hasSpace(options.space)) {
      throw new CommandError(`Space ${options.space} was not found.`);
    }

    const sessionIds = [session.hostSessionId, session.cliSessionId].filter(
      (id): id is string => id !== null,
    );
    const sameSpace = (await bindingsOfSessions(sessionIds, paths)).find(
      (item) =>
        item.origin === origin &&
        (options.space !== undefined
          ? item.canvasId === options.space
          : hasSpace(item.canvasId)),
    );
    const previous = options.new ? undefined : sameSpace;

    let binding: ThreadBinding;
    let profileId: string | null = null;
    if (previous) {
      // The CLI session id changes when Desktop restarts the process.
      binding = {
        ...previous,
        hostSessionId: session.hostSessionId ?? previous.hostSessionId,
        cliSessionId: session.cliSessionId,
        cwd: session.cwd,
      };
    } else {
      const profile = await ensureProfile(
        client,
        context.nodePath === undefined &&
          context.cliPath === undefined &&
          existsSync(paths.shimPath)
          ? buildShimLaunchCommand(paths.shimPath)
          : buildLaunchCommand(
              context.nodePath ?? process.execPath,
              context.cliPath ?? cliEntryPath(),
            ),
        paths,
        context.deviceTimeoutMs ?? 30_000,
        sleep,
      );
      // Fetched before anything is created: a server that refuses the token
      // must not leave an empty Space behind.
      const token = await client.getConnectionToken();
      // `--new` keeps the Space the session is already attached to.
      let canvasId = options.space ?? sameSpace?.canvasId;
      if (canvasId === undefined) {
        if (!workspace.canCreateSpaces) {
          throw new CommandError(
            'This Huabu Workspace does not allow creating Spaces. Pass --space <canvasId>.',
            USER_ACTION,
          );
        }
        canvasId = (await client.createSpace(`Claude · ${sessionTitle}`))
          .canvasId;
      }
      const node = await client.createAgentNode({
        canvasId,
        profileId: profile.id,
        workingDirPath: session.cwd,
        token,
      });
      if (!isValidThreadId(node.threadId)) {
        throw new CommandError('Huabu returned an unexpected thread id.');
      }
      profileId = node.profileId;
      binding = {
        version: 1,
        threadId: node.threadId,
        canvasId,
        nodeId: node.nodeId,
        origin,
        hostSessionId: session.hostSessionId,
        cliSessionId: session.cliSessionId,
        cwd: session.cwd,
        title: sessionTitle,
        createdAt: (context.now?.() ?? new Date()).toISOString(),
      };
    }
    await writeThread(binding, paths);

    const result: AttachResult = {
      url: canvasNodeUrl(origin, binding.canvasId, binding.nodeId),
      origin,
      canvasId: binding.canvasId,
      nodeId: binding.nodeId,
      threadId: binding.threadId,
      profileId,
      hostSessionId: binding.hostSessionId,
      cliSessionId: binding.cliSessionId,
      reused: previous !== undefined,
    };
    if (options.json) {
      out(`${JSON.stringify(result)}\n`);
    } else {
      out(
        `${result.reused ? 'Already attached' : 'Attached'} Claude session "${binding.title}" to Huabu.\n` +
          `Open: ${result.url}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (
      error instanceof HuabuHttpError &&
      (error.status === 401 || error.status === 403)
    ) {
      err(
        `huabu-claude-bridge: ${error.message} The Huabu server at this origin requires sign-in; the bridge only works against a loopback server in local mode without Basic Auth.\n`,
      );
      return USER_ACTION;
    }
    return reportError(error, err);
  }
}
