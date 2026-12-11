// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { PERMISSION_MODES, WAKE_MODES } from './types.js';

import type { BridgeEnv, LogLevel, PermissionMode, WakeMode } from './types.js';

export const DEFAULT_ORIGIN = 'http://127.0.0.1:3001';

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function text(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function seconds(value: string | undefined, fallback: number): number {
  const parsed = Number(text(value));
  return Number.isFinite(parsed) && parsed > 0
    ? parsed * 1000
    : fallback * 1000;
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return (PERMISSION_MODES as readonly unknown[]).includes(value);
}

/** Strips trailing slashes; rejects anything that is not an http(s) URL. */
export function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported Huabu origin: ${value}`);
  }
  return url.origin;
}

/** Resolves every environment-driven setting once; never throws on bad values. */
function wakeMode(value: string | null | undefined): WakeMode {
  const mode = value?.toLowerCase();
  if (mode === '0' || mode === 'false') return 'off';
  return WAKE_MODES.find((known) => known === mode) ?? 'background';
}

function spawnEnabled(value: string | null): boolean {
  const mode = value?.toLowerCase();
  return mode !== 'off' && mode !== '0' && mode !== 'false';
}

export const SETTINGS_FILE = 'settings.json';
// Which program the bridge runs is not for a file to decide.
const ENV_ONLY_SETTINGS = new Set(['HUABU_BRIDGE_CLAUDE']);

/**
 * `HUABU_BRIDGE_*` values from `<bridge home>/settings.json`. Huabu starts the
 * bridge with an environment the user does not control, so this file is how a
 * setting reaches it. Because a setting can widen what a started session may
 * do, the file only counts when it belongs to this user and nobody else can
 * write it; anything else is ignored.
 */
export function readSettingsFile(home: string): Record<string, string> {
  let fd: number | undefined;
  try {
    // Opened once and never through a link, so what is checked is what is read.
    fd = openSync(
      join(home, SETTINGS_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const info = fstatSync(fd);
    const uid = process.getuid?.();
    if (
      !info.isFile() ||
      uid === undefined ||
      info.uid !== uid ||
      (info.mode & 0o022) !== 0
    )
      return {};
    const data: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (typeof data !== 'object' || data === null || Array.isArray(data))
      return {};
    const settings: Record<string, string> = {};
    for (const [key, value] of Object.entries(data)) {
      if (
        /^HUABU_BRIDGE_[A-Z_]+$/.test(key) &&
        !ENV_ONLY_SETTINGS.has(key) &&
        typeof value === 'string'
      )
        settings[key] = value;
    }
    return settings;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function bridgeHome(env: NodeJS.ProcessEnv): string {
  return resolve(
    text(env.HUABU_CLAUDE_BRIDGE_HOME) ??
      join(homedir(), '.huabu', 'claude-bridge'),
  );
}

/**
 * Settings of the running bridge: the process environment over the settings
 * file. An explicit `env` is taken as it is, without the file.
 */
export function readBridgeEnv(explicit?: NodeJS.ProcessEnv): BridgeEnv {
  const env = explicit ?? {
    ...readSettingsFile(bridgeHome(process.env)),
    ...process.env,
  };
  const spawnMode = text(env.HUABU_BRIDGE_SPAWN_PERMISSION_MODE);
  const mode = text(env.HUABU_BRIDGE_PERMISSION_MODE);
  const level = text(env.HUABU_BRIDGE_LOG_LEVEL) as LogLevel | null;
  let origin = DEFAULT_ORIGIN;
  try {
    origin = normalizeOrigin(text(env.HUABU_ORIGIN) ?? DEFAULT_ORIGIN);
  } catch {
    origin = DEFAULT_ORIGIN;
  }
  return {
    home: bridgeHome(env),
    claudeDir: resolve(
      text(env.CLAUDE_CONFIG_DIR) ?? join(homedir(), '.claude'),
    ),
    origin,
    threadId: text(env.HUABU_THREAD_ID),
    rfsUrl: text(env.HUABU_RFS_URL),
    claudeSession: text(env.HUABU_CLAUDE_SESSION),
    hostSessionId: text(env.CLAUDE_CODE_HOST_SESSION_ID),
    cliSessionId: text(env.CLAUDE_CODE_SESSION_ID),
    permissionMode: isPermissionMode(mode) ? mode : null,
    relayModel: text(env.HUABU_BRIDGE_RELAY_MODEL) ?? 'haiku',
    claudeBin: text(env.HUABU_BRIDGE_CLAUDE) ?? 'claude',
    relayTimeoutMs: seconds(env.HUABU_BRIDGE_RELAY_TIMEOUT, 120),
    anchorTimeoutMs: seconds(env.HUABU_BRIDGE_ANCHOR_TIMEOUT, 90),
    turnTimeoutMs: seconds(env.HUABU_BRIDGE_TURN_TIMEOUT, 3600),
    wake: wakeMode(text(env.HUABU_BRIDGE_WAKE)),
    wakeWaitMs: seconds(env.HUABU_BRIDGE_WAKE_WAIT, 10),
    endSettleMs: seconds(env.HUABU_BRIDGE_END_SETTLE, 10),
    spawn: spawnEnabled(text(env.HUABU_BRIDGE_SPAWN)),
    spawnPermissionMode: isPermissionMode(spawnMode) ? spawnMode : null,
    spawnTimeoutMs: seconds(env.HUABU_BRIDGE_SPAWN_TIMEOUT, 120),
    logLevel: level && LOG_LEVELS.includes(level) ? level : 'info',
  };
}
