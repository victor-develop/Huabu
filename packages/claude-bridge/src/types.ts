// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Registry record that ties one Huabu thread to one Claude Desktop session. */
export interface ThreadBinding {
  version: 1;
  threadId: string;
  canvasId: string;
  nodeId: string;
  /** Huabu origin, e.g. `http://127.0.0.1:3001` (no trailing slash). */
  origin: string;
  /** Desktop host session id (`local_<uuid>`); null for plain CLI sessions. */
  hostSessionId: string | null;
  /** CLI session uuid at attach time. Re-resolved on every prompt. */
  cliSessionId: string;
  cwd: string;
  title: string;
  /** ISO-8601 timestamp. */
  createdAt: string;
  /**
   * True when the bridge started the session itself (`claude --bg`) for a
   * thread nobody attached. Only such sessions are stopped by `detach`.
   */
  spawned?: true;
}

/** A live entry of `~/.claude/sessions/<pid>.json` whose pid is alive. */
export interface LiveSession {
  pid: number;
  cliSessionId: string;
  hostSessionId: string | null;
  /** Validated absolute socket path (`/tmp/cc-socks/<pid>.sock`). */
  socketPath: string;
  cwd: string;
  name: string | null;
  status: 'idle' | 'busy' | 'unknown';
  entrypoint: string | null;
  /** `kind` of the registry record (`interactive`, `bg`, ...). */
  kind?: string | null;
}

/** Values accepted by `claude --permission-mode`. */
export const PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface RelayResult {
  delivered: boolean;
  /** `uds:<socket>` address the relay targeted; empty when unresolved. */
  to: string;
  /** Short failure reason or `DELIVERED`. Never contains the message body. */
  detail: string;
  /** True when the session had to be woken through its `claude://` link. */
  woke: boolean;
  /** True when the relay may have sent the message without confirming it. */
  ambiguous?: boolean;
  /** True when the relay process could not be started at all. */
  notStarted?: boolean;
  durationMs: number;
}

/** ACP tool kinds the bridge emits. */
export type ToolKind =
  | 'read'
  | 'edit'
  | 'execute'
  | 'search'
  | 'fetch'
  | 'other';

/** ACP stop reasons the bridge returns from `session/prompt`. */
export type AcpStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'cancelled';

/** Transcript lines after the turn anchor, mapped to bridge events. */
export type TranscriptEvent =
  | { type: 'anchor'; via: 'user' | 'queued_command' }
  /** The session accepted the note while busy; it is not absorbed yet. */
  | { type: 'queued' }
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool_call';
      toolCallId: string;
      toolName: string;
      title: string;
      kind: ToolKind;
      rawInput: unknown;
    }
  | {
      type: 'tool_result';
      toolCallId: string;
      status: 'completed' | 'failed';
      /** Truncated to 4000 chars. */
      text: string;
    }
  | {
      type: 'turn_end';
      /**
       * Raw transcript `stop_reason` (`end_turn`, `max_tokens`, ...). From
       * `mapTranscriptLine` an assistant line's end is only a candidate;
       * `followTurn` yields it once confirmed.
       */
      stopReason: string;
    };

/** Environment-derived settings, see `readBridgeEnv`. */
/**
 * How a suspended desktop session is woken: `background` opens its link and
 * gives focus back to the app that was in front, `foreground` leaves Claude in
 * front, `off` never opens it.
 */
export const WAKE_MODES = ['background', 'foreground', 'off'] as const;
export type WakeMode = (typeof WAKE_MODES)[number];

export interface BridgeEnv {
  /** Bridge home (`HUABU_CLAUDE_BRIDGE_HOME`, default `~/.huabu/claude-bridge`). */
  home: string;
  /** Claude config dir (`CLAUDE_CONFIG_DIR`, default `~/.claude`). */
  claudeDir: string;
  /** `HUABU_ORIGIN`, default `http://127.0.0.1:3001`; no trailing slash. */
  origin: string;
  /** `HUABU_THREAD_ID` injected by agentlet into the ACP process. */
  threadId: string | null;
  /**
   * `HUABU_RFS_URL` injected by agentlet: names the Huabu origin and the Space
   * of the thread. The matching token is never read by the bridge.
   */
  rfsUrl: string | null;
  /** `HUABU_CLAUDE_SESSION` fallback (`local_...` or a CLI session id). */
  claudeSession: string | null;
  /** `CLAUDE_CODE_HOST_SESSION_ID` (inside a Desktop session's shell). */
  hostSessionId: string | null;
  /** `CLAUDE_CODE_SESSION_ID` (inside a Claude session's shell). */
  cliSessionId: string | null;
  /** `HUABU_BRIDGE_PERMISSION_MODE`; null when unset or invalid. */
  permissionMode: PermissionMode | null;
  /** `HUABU_BRIDGE_RELAY_MODEL`, default `haiku`. */
  relayModel: string;
  /** `HUABU_BRIDGE_CLAUDE`, default `claude`. */
  claudeBin: string;
  /** `HUABU_BRIDGE_RELAY_TIMEOUT` seconds, default 120. */
  relayTimeoutMs: number;
  /** `HUABU_BRIDGE_ANCHOR_TIMEOUT` seconds, default 90. */
  anchorTimeoutMs: number;
  /** `HUABU_BRIDGE_TURN_TIMEOUT` seconds, default 3600. */
  turnTimeoutMs: number;
  /** `HUABU_BRIDGE_WAKE`, default `background`. */
  wake: WakeMode;
  /** `HUABU_BRIDGE_WAKE_WAIT` seconds, default 10. */
  wakeWaitMs: number;
  /** `HUABU_BRIDGE_END_SETTLE` seconds, default 10. */
  endSettleMs: number;
  /**
   * `HUABU_BRIDGE_SPAWN`, default on: start a new Claude session for a thread
   * that never had a binding, and resume a session the bridge started when
   * its process is gone. `off`, `0` or `false` turns both off: the bridge then
   * starts no process other than the relay.
   */
  spawn: boolean;
  /**
   * `HUABU_BRIDGE_SPAWN_PERMISSION_MODE`: permission mode a session the bridge
   * starts is given. Null (the default) leaves it to the CLI's own default.
   */
  spawnPermissionMode: PermissionMode | null;
  /** `HUABU_BRIDGE_SPAWN_TIMEOUT` seconds, default 120. */
  spawnTimeoutMs: number;
  /** `HUABU_BRIDGE_LOG_LEVEL`, default `info`. */
  logLevel: LogLevel;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Filesystem layout of the bridge home, see `bridgePaths`. */
export interface BridgePaths {
  home: string;
  threadsDir: string;
  turnsDir: string;
  logsDir: string;
  binDir: string;
  /** Default `workingDirPath` of the bridge Agent Profile. */
  workspaceDir: string;
  bridgeLog: string;
  serverLog: string;
  /** `<home>/bin/huabu-claude-bridge`, written by the installer. */
  shimPath: string;
}

/** Claude Code's own directories (read-only for the bridge). */
export interface ClaudePaths {
  claudeDir: string;
  sessionsDir: string;
  projectsDir: string;
}
