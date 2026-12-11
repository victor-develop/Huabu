// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createInterface } from 'node:readline';

import { buildTurnNote, relayWithWake } from '../claude/relay.js';
import {
  findTranscriptPath,
  resolveLiveSession,
  resolveRelayPermissionMode,
} from '../claude/sessions.js';
import {
  AnchorTimeoutError,
  followTurn,
  toAcpStopReason,
  transcriptHasTurn,
  transcriptSize,
  TurnTimeoutError,
} from '../claude/transcript.js';
import { readBridgeEnv } from '../env.js';
import { createLogger } from '../log.js';
import {
  bridgePaths,
  ensureBridgeDirs,
  isValidSessionId,
  isValidThreadId,
} from '../paths.js';
import {
  newTurnId,
  pruneTurnFiles,
  readThread,
  writeTurnText,
} from '../registry.js';

import type { RelayDeps } from '../claude/relay.js';
import type { SessionDeps } from '../claude/sessions.js';
import type {
  AcpStopReason,
  BridgeEnv,
  BridgePaths,
  LiveSession,
  Logger,
  TranscriptEvent,
} from '../types.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

export interface AcpServerOptions {
  /** Defaults to `process.stdin`. */
  input?: NodeJS.ReadableStream;
  /** Defaults to `process.stdout`. Only newline-delimited JSON-RPC is written. */
  output?: NodeJS.WritableStream;
  /** Defaults to `readBridgeEnv()`. */
  env?: BridgeEnv;
  /** Defaults to `bridgePaths(env.home)`. */
  paths?: BridgePaths;
  /** Defaults to a logger on stderr + `logs/bridge.log`. */
  logger?: Logger;
  sessionDeps?: SessionDeps;
  relayDeps?: RelayDeps;
  /** Transcript poll interval override (tests). */
  pollMs?: number;
  /** Overrides `env.endSettleMs` (tests). */
  endSettleMs?: number;
}

const PROTOCOL_VERSION = 1;
const AGENT_NAME = 'huabu-claude-bridge';
const AGENT_VERSION = '0.1.0';
const SESSION_PREFIX = 'claude:';

const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
/**
 * Application error. Deliberately not -32601 / -32602 / -32002: the Huabu
 * daemon reads those from `session/resume` as "start a new session and replay
 * the whole history into the next prompt".
 */
const RPC_BRIDGE_ERROR = -32000;

const PROBE_SESSION_ID = 'claude:unbound';
const NOT_ATTACHED_MESSAGE =
  'This thread is not attached to a Claude session. Run /huabu claude inside the Claude session.';
/** Present in the reachback preamble Huabu prepends to a thread's first prompt. */
const PREAMBLE_MARKER = 'HUABU_RFS';
/**
 * First words of the block Huabu prepends when it believes the agent lost its
 * session and replays the stored turns. The live Claude session already has
 * its own context, so that block is never forwarded.
 */
const HISTORY_REPLAY_PREFIX =
  'The following JSON Lines are the durable conversation turns';
const TURN_FILE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;
type RpcId = string | number;

interface Target {
  hostSessionId: string | null;
  cliSessionId: string;
  /** Thread of the binding; null for the `HUABU_CLAUDE_SESSION` fallback. */
  threadId: string | null;
}

/**
 * `claude:<host|cli id>:<threadId>`. The thread is part of the id because the
 * Huabu gateway and Agentlet key agent connections by ACP session id: two
 * threads attached to one Claude session must not share it.
 */
function sessionIdOf(target: Target): string {
  const base = `${SESSION_PREFIX}${target.hostSessionId ?? target.cliSessionId}`;
  return target.threadId ? `${base}:${target.threadId}` : base;
}

interface ActivePrompt {
  turnId: string;
  abort: AbortController;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || typeof value === 'number';
}

function uriOf(value: Json): string {
  return typeof value.uri === 'string' ? value.uri : '';
}

/** Flattens ACP prompt content blocks into the plain text relayed to Claude. */
export function flattenPrompt(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const block of prompt) {
    if (!isObject(block)) continue;
    switch (block.type) {
      case 'text':
        if (
          typeof block.text === 'string' &&
          !block.text.startsWith(HISTORY_REPLAY_PREFIX)
        ) {
          parts.push(block.text);
        }
        break;
      case 'resource_link': {
        const uri = uriOf(block);
        const name = typeof block.name === 'string' ? block.name : '';
        if (uri) parts.push(name && name !== uri ? `${name}: ${uri}` : uri);
        break;
      }
      case 'resource': {
        const resource = isObject(block.resource) ? block.resource : {};
        const uri = uriOf(resource);
        if (typeof resource.text === 'string') {
          parts.push(
            uri ? `[Attached ${uri}]\n${resource.text}` : resource.text,
          );
        } else if (uri) {
          parts.push(`[Attached ${uri}: binary content was not forwarded]`);
        }
        break;
      }
      case 'image':
        parts.push('[An image was attached; images are not forwarded.]');
        break;
      case 'audio':
        parts.push('[An audio clip was attached; audio is not forwarded.]');
        break;
      default:
        break;
    }
  }
  return parts.join('\n\n');
}

function textUpdate(
  kind: 'agent_message_chunk' | 'agent_thought_chunk',
  text: string,
): SessionUpdate {
  return { sessionUpdate: kind, content: { type: 'text', text } };
}

/**
 * Serves the ACP agent over stdio (`huabu-claude-bridge acp`): `initialize`,
 * `session/new|load|resume` (bind via registry, id
 * `claude:<host|cli id>:<threadId>`, no history replay), `session/prompt` (relay + transcript tail) and
 * `session/cancel`. Resolves when the input stream ends.
 */
export async function runAcpServer(
  options: AcpServerOptions = {},
): Promise<void> {
  const env = options.env ?? readBridgeEnv();
  const paths = options.paths ?? bridgePaths(env.home);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const logger =
    options.logger ??
    createLogger({
      file: paths.bridgeLog,
      stderr: true,
      level: env.logLevel,
      scope: 'acp',
    });
  const sessionDeps = options.sessionDeps ?? {};
  const relayDeps = options.relayDeps ?? {};

  const active = new Map<string, ActivePrompt>();
  const pending = new Set<Promise<void>>();
  let outputBroken = false;

  output.on('error', () => {
    outputBroken = true;
  });

  function send(message: Json): void {
    if (outputBroken) return;
    try {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    } catch {
      outputBroken = true;
    }
  }

  function respond(id: RpcId, result: unknown): void {
    send({ id, result });
  }

  function fail(id: RpcId | null, code: number, message: string): void {
    send({ id, error: { code, message } });
  }

  function notify(sessionId: string, update: SessionUpdate): void {
    send({ method: 'session/update', params: { sessionId, update } });
  }

  // Huabu probes a Profile's capabilities by spawning it outside any thread
  // and calling `session/new`; that must succeed. Prompts still need a binding.
  const isProbe = !env.threadId && !env.claudeSession;

  async function resolveTarget(): Promise<Target> {
    if (env.threadId) {
      if (!isValidThreadId(env.threadId)) {
        throw new RpcError(RPC_BRIDGE_ERROR, 'HUABU_THREAD_ID is not valid.');
      }
      const binding = await readThread(env.threadId, paths);
      if (binding) {
        return {
          hostSessionId: binding.hostSessionId,
          cliSessionId: binding.cliSessionId,
          threadId: binding.threadId,
        };
      }
    }
    const fallback = env.claudeSession;
    if (fallback && isValidSessionId(fallback)) {
      if (fallback.startsWith('local_')) {
        const live = await resolveLiveSession(fallback, sessionDeps);
        return {
          hostSessionId: fallback,
          cliSessionId: live?.cliSessionId ?? fallback,
          threadId: null,
        };
      }
      return { hostSessionId: null, cliSessionId: fallback, threadId: null };
    }
    throw new RpcError(RPC_BRIDGE_ERROR, NOT_ATTACHED_MESSAGE);
  }

  async function resolveLive(target: Target): Promise<LiveSession | null> {
    if (target.hostSessionId) {
      const byHost = await resolveLiveSession(
        target.hostSessionId,
        sessionDeps,
      );
      if (byHost) return byHost;
    }
    return resolveLiveSession(target.cliSessionId, sessionDeps);
  }

  function emitEvent(
    sessionId: string,
    event: TranscriptEvent,
    state: { sentText: boolean; sentThought: boolean },
  ): void {
    switch (event.type) {
      case 'text':
        // Transcript lines are whole blocks, so separate consecutive ones.
        notify(
          sessionId,
          textUpdate(
            'agent_message_chunk',
            state.sentText ? `\n\n${event.text}` : event.text,
          ),
        );
        state.sentText = true;
        break;
      case 'thought':
        notify(
          sessionId,
          textUpdate(
            'agent_thought_chunk',
            state.sentThought ? `\n\n${event.text}` : event.text,
          ),
        );
        state.sentThought = true;
        break;
      case 'tool_call':
        notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: event.toolCallId,
          title: event.title,
          kind: event.kind,
          status: 'in_progress',
          rawInput: event.rawInput,
        });
        break;
      case 'tool_result':
        notify(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: event.toolCallId,
          status: event.status,
          content: event.text
            ? [{ type: 'content', content: { type: 'text', text: event.text } }]
            : [],
        });
        break;
      default:
        break;
    }
  }

  async function runPrompt(
    sessionId: string,
    params: Json,
    prompt: ActivePrompt,
  ): Promise<{ stopReason: AcpStopReason }> {
    const { turnId, abort } = prompt;
    const text = flattenPrompt(params.prompt);
    if (!text.trim()) {
      throw new RpcError(
        RPC_INVALID_PARAMS,
        'The prompt has no text to relay.',
      );
    }
    const target = await resolveTarget();
    await ensureBridgeDirs(paths);
    const turnFile = await writeTurnText(turnId, text, paths);
    void pruneTurnFiles(TURN_FILE_MAX_AGE_MS, paths).catch(() => undefined);

    const before = await resolveLive(target);
    const permissionMode = await resolveRelayPermissionMode(
      env,
      await findTranscriptPath(
        before?.cliSessionId ?? target.cliSessionId,
        sessionDeps,
      ),
    );

    // Pid, socket, CLI session id and transcript all change when Desktop
    // restarts the process, so they are looked up right before each attempt.
    // The start offset is taken once per transcript file: a retry must still
    // see a first note that landed after all.
    let transcriptPath: string | null = null;
    let startOffset = 0;
    const relay = await relayWithWake(
      {
        message: buildTurnNote({
          turnId,
          turnFilePath: turnFile,
          text,
          shimPath: paths.shimPath,
          firstPrompt: text.includes(PREAMBLE_MARKER),
        }),
        hostSessionId: target.hostSessionId,
        resolve: async () => {
          const live = await resolveLive(target);
          if (!live) return null;
          const path = await findTranscriptPath(live.cliSessionId, sessionDeps);
          if (path !== transcriptPath) {
            transcriptPath = path;
            startOffset = path ? await transcriptSize(path) : 0;
          }
          return live;
        },
        permissionMode,
        claudeBin: env.claudeBin,
        model: env.relayModel,
        timeoutMs: env.relayTimeoutMs,
        cwd: paths.workspaceDir,
        wakeWaitMs: env.wakeWaitMs,
        wake: env.wake,
        signal: abort.signal,
        confirmDelivered: async () =>
          transcriptPath !== null &&
          transcriptHasTurn(transcriptPath, startOffset, turnId),
      },
      relayDeps,
    );
    logger.info('relay finished', {
      turnId,
      delivered: relay.delivered,
      woke: relay.woke,
      durationMs: relay.durationMs,
      permissionMode,
      detail: relay.detail,
    });
    if (abort.signal.aborted) {
      return cancelled(
        sessionId,
        false,
        relay.delivered
          ? undefined
          : '_Cancelled while the message was being delivered. If it still reached the Claude session, the session will act on it; check Claude Desktop._',
      );
    }
    if (!relay.delivered || !relay.session) {
      throw new RpcError(
        RPC_BRIDGE_ERROR,
        relay.session
          ? relay.ambiguous
            ? `Delivery to the Claude session could not be confirmed (${relay.detail}). Check Claude Desktop before sending the message again; it may still arrive.`
            : `Could not deliver the message to the Claude session: ${relay.detail}`
          : 'The attached Claude session is not running. Open it in Claude Desktop, then send the message again.',
      );
    }
    if (!transcriptPath) {
      // A session that has not written anything yet has no transcript file.
      transcriptPath = await findTranscriptPath(
        relay.session.cliSessionId,
        sessionDeps,
      );
    }
    if (!transcriptPath) {
      throw new RpcError(
        RPC_BRIDGE_ERROR,
        'The message was delivered, but the transcript of the Claude session was not found, so its reply cannot be shown here.',
      );
    }

    const state = { sentText: false, sentThought: false };
    let anchored = false;
    try {
      for await (const event of followTurn({
        transcriptPath,
        startOffset,
        turnId,
        anchorTimeoutMs: env.anchorTimeoutMs,
        turnTimeoutMs: env.turnTimeoutMs,
        endSettleMs: options.endSettleMs ?? env.endSettleMs,
        isBusy: async () => (await resolveLive(target))?.status === 'busy',
        pollMs: options.pollMs,
        signal: abort.signal,
      })) {
        if (event.type === 'anchor') {
          anchored = true;
          logger.info('turn anchored', { turnId, via: event.via });
          continue;
        }
        if (event.type === 'queued') {
          logger.info('note accepted into the session queue', { turnId });
          continue;
        }
        if (event.type === 'turn_end') {
          logger.info('turn finished', {
            turnId,
            stopReason: event.stopReason,
          });
          if (event.stopReason === 'interrupted') {
            notify(
              sessionId,
              textUpdate(
                'agent_message_chunk',
                `${state.sentText ? '\n\n' : ''}_The turn was interrupted in Claude Desktop._`,
              ),
            );
          }
          return { stopReason: toAcpStopReason(event.stopReason) };
        }
        emitEvent(sessionId, event, state);
      }
    } catch (error) {
      if (error instanceof AnchorTimeoutError) {
        throw new RpcError(
          RPC_BRIDGE_ERROR,
          `The message was sent, but the Claude session did not pick it up within ${Math.round(env.anchorTimeoutMs / 1000)}s and is not busy with another turn. ` +
            `It is most likely held for approval in Claude Desktop because the relay permission mode (${permissionMode}) does not match the session's mode. ` +
            'Approve it there, or set HUABU_BRIDGE_PERMISSION_MODE to the mode of the session.',
        );
      }
      if (error instanceof TurnTimeoutError) {
        notify(
          sessionId,
          textUpdate(
            'agent_message_chunk',
            anchored
              ? `${state.sentText ? '\n\n' : ''}_Stopped waiting after ${Math.round(env.turnTimeoutMs / 1000)}s. The Claude session may still be working; check Claude Desktop._`
              : `_Stopped waiting after ${Math.round(env.turnTimeoutMs / 1000)}s. The message is delivered, but the Claude session is still busy with another turn and has not picked it up; check Claude Desktop._`,
          ),
        );
        return { stopReason: 'end_turn' };
      }
      throw error;
    }
    return cancelled(sessionId, state.sentText);
  }

  function cancelled(
    sessionId: string,
    sentText = false,
    note = '_Stopped following this turn. The Claude Desktop session cannot be interrupted from here and may still be working._',
  ): { stopReason: AcpStopReason } {
    notify(
      sessionId,
      textUpdate('agent_message_chunk', `${sentText ? '\n\n' : ''}${note}`),
    );
    return { stopReason: 'cancelled' };
  }

  function startPrompt(id: RpcId, params: Json): void {
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) {
      fail(id, RPC_INVALID_PARAMS, 'session/prompt requires a sessionId.');
      return;
    }
    if (active.has(sessionId)) {
      fail(
        id,
        RPC_BRIDGE_ERROR,
        'A prompt is already running for this session. Wait for it to finish or cancel it.',
      );
      return;
    }
    const prompt: ActivePrompt = {
      turnId: newTurnId(),
      abort: new AbortController(),
    };
    active.set(sessionId, prompt);
    const task = runPrompt(sessionId, params, prompt)
      .then((result) => {
        // Cleared first: the client may send the next prompt on this response.
        active.delete(sessionId);
        respond(id, result);
      })
      .catch((error: unknown) => {
        active.delete(sessionId);
        const message =
          error instanceof Error ? error.message : 'Unexpected bridge error';
        logger.error('prompt failed', {
          turnId: prompt.turnId,
          error: message,
        });
        fail(
          id,
          error instanceof RpcError ? error.code : RPC_BRIDGE_ERROR,
          message,
        );
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  }

  async function handleRequest(
    id: RpcId,
    method: string,
    params: Json,
  ): Promise<void> {
    switch (method) {
      case 'initialize':
        respond(id, {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {} },
            promptCapabilities: {
              image: false,
              audio: false,
              embeddedContext: false,
            },
          },
          agentInfo: {
            name: AGENT_NAME,
            title: 'Claude Desktop session',
            version: AGENT_VERSION,
          },
          authMethods: [],
        });
        return;
      case 'authenticate':
        respond(id, {});
        return;
      case 'session/new': {
        if (isProbe) {
          logger.info('capability probe session', { method });
          respond(id, { sessionId: PROBE_SESSION_ID });
          return;
        }
        const sessionId = sessionIdOf(await resolveTarget());
        logger.info('session bound', { method, sessionId });
        respond(id, { sessionId });
        return;
      }
      case 'session/load':
      case 'session/resume': {
        if (isProbe) {
          respond(id, {});
          return;
        }
        // Rebinding is idempotent and never replays history: the target is
        // looked up again from the registry on every prompt.
        logger.info('session bound', {
          method,
          sessionId: sessionIdOf(await resolveTarget()),
        });
        respond(id, {});
        return;
      }
      case 'session/prompt':
        startPrompt(id, params);
        return;
      default:
        fail(id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  function handleNotification(method: string, params: Json): void {
    if (method !== 'session/cancel') return;
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : '';
    const prompt = active.get(sessionId);
    if (prompt) {
      logger.info('turn cancelled', { turnId: prompt.turnId });
      prompt.abort.abort();
    }
  }

  async function handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      fail(null, RPC_PARSE_ERROR, 'Parse error');
      return;
    }
    if (!isObject(message)) {
      fail(null, RPC_INVALID_REQUEST, 'Invalid request');
      return;
    }
    const { id, method } = message;
    // Responses to requests the bridge never sends are ignored.
    if (typeof method !== 'string') return;
    const params = isObject(message.params) ? message.params : {};
    if (!isRpcId(id)) {
      handleNotification(method, params);
      return;
    }
    try {
      await handleRequest(id, method, params);
    } catch (error) {
      const text =
        error instanceof Error ? error.message : 'Unexpected bridge error';
      logger.error('request failed', { method, error: text });
      fail(id, error instanceof RpcError ? error.code : RPC_BRIDGE_ERROR, text);
    }
  }

  logger.info('acp server started', {
    hasThread: Boolean(env.threadId),
    hasSessionOverride: Boolean(env.claudeSession),
  });

  const reader = createInterface({ input, crlfDelay: Infinity });
  let chain: Promise<void> = Promise.resolve();
  await new Promise<void>((resolve) => {
    reader.on('line', (line) => {
      chain = chain.then(() => handleLine(line)).catch(() => undefined);
    });
    reader.once('close', resolve);
  });
  await chain;
  for (const prompt of active.values()) prompt.abort.abort();
  await Promise.allSettled([...pending]);
  logger.info('acp server stopped');
}
