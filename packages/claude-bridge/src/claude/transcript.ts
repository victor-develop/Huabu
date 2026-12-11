// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { open, stat } from 'node:fs/promises';

import type { AcpStopReason, ToolKind, TranscriptEvent } from '../types.js';

/** Raised when no anchor line shows up within `anchorTimeoutMs`. */
export class AnchorTimeoutError extends Error {
  readonly code = 'anchor_timeout' as const;
}

/** Raised when the turn does not finish within `turnTimeoutMs`. */
export class TurnTimeoutError extends Error {
  readonly code = 'turn_timeout' as const;
}

const READ_CHUNK_BYTES = 1024 * 1024;
/** Upper bound of bytes read by one `poll()`; the rest waits for the next. */
const MAX_POLL_BYTES = 8 * 1024 * 1024;
const RAW_INPUT_STRING_LIMIT = 2000;
const RAW_INPUT_ARRAY_LIMIT = 50;
const RAW_INPUT_DEPTH_LIMIT = 6;
const TOOL_RESULT_LIMIT = 4000;
const TITLE_LIMIT = 100;
const DEFAULT_POLL_MS = 300;
/**
 * A line with a terminal stop reason is only a candidate end: a Stop hook can
 * send the session back to work (an `isMeta` user line follows, then more
 * assistant lines), and a thinking line that precedes the final text carries
 * the same stop reason. The end is confirmed by a `stop_hook_summary` line or
 * by this much silence.
 */
const DEFAULT_END_SETTLE_MS = 10_000;
/**
 * A candidate end followed by a meta `user` line or a tool result usually
 * means the session is back at work (Stop hook feedback), but not always: the
 * candidate is kept and given this many settle periods for an assistant line
 * to show up before it is confirmed after all.
 */
const RESUME_SETTLE_FACTOR = 6;
/** How often `isBusy` is asked once the anchor timeout has passed. */
const BUSY_CHECK_INTERVAL_MS = 5000;
const NON_TERMINAL_STOP_REASONS = new Set(['tool_use', 'pause_turn']);
const INTERRUPT_PREFIX = '[Request interrupted by user';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Current byte size of the transcript (0 when it does not exist yet). */
export async function transcriptSize(transcriptPath: string): Promise<number> {
  try {
    return (await stat(transcriptPath)).size;
  } catch {
    return 0;
  }
}

/**
 * Incremental reader: keeps a byte offset, returns only complete
 * newline-terminated lines parsed as JSON (unparsable lines are skipped) and
 * tolerates the file being absent or truncated.
 */
export class TranscriptTailer {
  private readOffset: number;
  private carry: Buffer = Buffer.alloc(0);

  constructor(
    private readonly transcriptPath: string,
    startOffset = 0,
  ) {
    this.readOffset = Math.max(0, startOffset);
  }

  /** Byte offset of the next unread complete line. */
  get offset(): number {
    return this.readOffset - this.carry.length;
  }

  /** Bytes consumed so far, including a trailing partial line. */
  get bytesRead(): number {
    return this.readOffset;
  }

  /** Reads lines appended since the last call. */
  async poll(): Promise<unknown[]> {
    let handle;
    try {
      handle = await open(this.transcriptPath, 'r');
    } catch {
      return [];
    }
    try {
      const { size } = await handle.stat();
      if (size < this.readOffset) {
        // Truncated or replaced: old content must not be replayed as new.
        this.readOffset = size;
        this.carry = Buffer.alloc(0);
      }
      const chunks: Buffer[] = [this.carry];
      let budget = MAX_POLL_BYTES;
      while (this.readOffset < size && budget > 0) {
        const length = Math.min(
          READ_CHUNK_BYTES,
          size - this.readOffset,
          budget,
        );
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await handle.read(
          chunk,
          0,
          length,
          this.readOffset,
        );
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        this.readOffset += bytesRead;
        budget -= bytesRead;
      }
      const data = Buffer.concat(chunks);
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        this.carry = data;
        return [];
      }
      this.carry = Buffer.from(data.subarray(lastNewline + 1));
      const lines: unknown[] = [];
      for (const raw of data
        .subarray(0, lastNewline)
        .toString('utf8')
        .split('\n')) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          lines.push(JSON.parse(trimmed));
        } catch {
          continue;
        }
      }
      return lines;
    } catch {
      return [];
    } finally {
      await handle.close();
    }
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (isObject(block) && typeof block.text === 'string')
      parts.push(block.text);
  }
  return parts.join('\n');
}

function isPeerOrigin(origin: unknown): origin is Json {
  return isObject(origin) && origin.kind === 'peer';
}

/**
 * True for the line that carries this turn's relayed note: a non-sidechain
 * `user` line with `origin.kind === "peer"`, or an `attachment` line with
 * `attachment.type === "queued_command"` and
 * `attachment.origin.kind === "peer"`, whose text contains
 * `[Huabu turn <turnId>]`. Returns how it arrived, or null.
 */
export function matchAnchor(
  line: unknown,
  turnId: string,
): 'user' | 'queued_command' | null {
  if (!isObject(line) || line.isSidechain === true) return null;
  const marker = `[Huabu turn ${turnId}]`;
  if (line.type === 'user' && isPeerOrigin(line.origin)) {
    const message = isObject(line.message) ? line.message : {};
    const body = typeof line.origin.body === 'string' ? line.origin.body : '';
    return contentText(message.content).includes(marker) ||
      body.includes(marker)
      ? 'user'
      : null;
  }
  if (line.type === 'attachment' && isObject(line.attachment)) {
    const attachment = line.attachment;
    if (attachment.type !== 'queued_command') return null;
    if (!isPeerOrigin(attachment.origin)) return null;
    const body =
      typeof attachment.origin.body === 'string' ? attachment.origin.body : '';
    return body.includes(marker) ||
      contentText(attachment.prompt).includes(marker)
      ? 'queued_command'
      : null;
  }
  return null;
}

/**
 * True for the `queue-operation` / `enqueue` line the session writes when it
 * accepts this turn's note while busy: the note is delivered and waits for the
 * running turn to absorb it.
 */
export function matchQueued(line: unknown, turnId: string): boolean {
  if (!isObject(line) || line.type !== 'queue-operation') return false;
  if (line.operation !== 'enqueue') return false;
  return (
    typeof line.content === 'string' &&
    line.content.includes(`[Huabu turn ${turnId}]`)
  );
}

/** True when the turn's note shows up in the transcript after `startOffset`. */
export async function transcriptHasTurn(
  transcriptPath: string,
  startOffset: number,
  turnId: string,
): Promise<boolean> {
  const tailer = new TranscriptTailer(transcriptPath, startOffset);
  for (;;) {
    const before = tailer.bytesRead;
    const lines = await tailer.poll();
    if (
      lines.some(
        (line) => matchAnchor(line, turnId) || matchQueued(line, turnId),
      )
    ) {
      return true;
    }
    // A line longer than one poll budget stays in the carry without
    // completing a line, so progress is measured in bytes read.
    if (tailer.bytesRead === before) return false;
  }
}

/** Bounds a tool input so one huge argument is not forwarded verbatim. */
export function clipRawInput(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return truncate(value, RAW_INPUT_STRING_LIMIT);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= RAW_INPUT_DEPTH_LIMIT) return '…';
  if (Array.isArray(value)) {
    return value
      .slice(0, RAW_INPUT_ARRAY_LIMIT)
      .map((item) => clipRawInput(item, depth + 1));
  }
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = clipRawInput(item, depth + 1);
  }
  return out;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function terminalStopReason(message: Json): string | null {
  const reason = message.stop_reason;
  if (typeof reason !== 'string' || reason.length === 0) return null;
  return NON_TERMINAL_STOP_REASONS.has(reason) ? null : reason;
}

function mapAssistant(line: Json): TranscriptEvent[] {
  if (!isObject(line.message)) return [];
  const message = line.message;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const events: TranscriptEvent[] = [];
  let onlyThinking = blocks.length > 0;
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      if (typeof block.thinking === 'string' && block.thinking.trim()) {
        events.push({ type: 'thought', text: block.thinking });
      }
      continue;
    }
    onlyThinking = false;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) {
        events.push({ type: 'text', text: block.text });
      }
    } else if (block.type === 'tool_use' && typeof block.id === 'string') {
      const toolName = typeof block.name === 'string' ? block.name : 'tool';
      events.push({
        type: 'tool_call',
        toolCallId: block.id,
        toolName,
        title: toolTitle(toolName, block.input),
        kind: toolKind(toolName),
        rawInput: clipRawInput(block.input ?? {}),
      });
    }
  }
  const stopReason = terminalStopReason(message);
  // Every block line of one message repeats the message's stop reason, so a
  // thinking line must not close the turn: the final text line follows it.
  if (stopReason && !onlyThinking) {
    events.push({ type: 'turn_end', stopReason });
  }
  return events;
}

function mapUser(line: Json): TranscriptEvent[] {
  if (!isObject(line.message)) return [];
  const content = line.message.content;
  if (!Array.isArray(content)) return [];
  const events: TranscriptEvent[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      events.push({
        type: 'tool_result',
        toolCallId: block.tool_use_id,
        status: block.is_error === true ? 'failed' : 'completed',
        text: truncate(contentText(block.content), TOOL_RESULT_LIMIT),
      });
    } else if (
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.startsWith(INTERRUPT_PREFIX)
    ) {
      events.push({ type: 'turn_end', stopReason: 'interrupted' });
    }
  }
  return events;
}

/**
 * Maps one post-anchor transcript line to events. Sidechain lines and unknown
 * shapes yield `[]`. An assistant line yields its content block as `text` /
 * `thought` / `tool_call`, followed by `turn_end` when `message.stop_reason`
 * is terminal and the block is not a thinking block. A `user` line yields one
 * `tool_result` per tool_result block (and `turn_end` for a user interrupt).
 * A `stop_hook_summary` system line also yields `turn_end`.
 */
export function mapTranscriptLine(line: unknown): TranscriptEvent[] {
  if (!isObject(line) || line.isSidechain === true) return [];
  if (line.type === 'assistant') return mapAssistant(line);
  if (line.type === 'user') return mapUser(line);
  if (
    line.type === 'system' &&
    line.subtype === 'stop_hook_summary' &&
    line.preventedContinuation !== true
  ) {
    return [{ type: 'turn_end', stopReason: 'end_turn' }];
  }
  return [];
}

function endsWithThinkingOnly(line: unknown): boolean {
  if (!isObject(line) || line.isSidechain === true) return false;
  if (line.type !== 'assistant' || !isObject(line.message)) return false;
  const blocks = line.message.content;
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  return (
    terminalStopReason(line.message) !== null &&
    blocks.every(
      (block) =>
        isObject(block) &&
        (block.type === 'thinking' || block.type === 'redacted_thinking'),
    )
  );
}

function firstLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return (
    value
      .split('\n')
      .find((part) => part.trim().length > 0)
      ?.trim() ?? ''
  );
}

function field(input: unknown, ...names: string[]): string {
  if (!isObject(input)) return '';
  for (const name of names) {
    const text = firstLine(input[name]);
    if (text) return text;
  }
  return '';
}

/** Short human title from the tool name and its main input. */
export function toolTitle(toolName: string, input: unknown): string {
  let label = toolName;
  let detail = '';
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) {
    label = `${mcp[1]}: ${mcp[2]}`;
  } else {
    switch (toolName) {
      case 'Bash':
        label = 'Run';
        detail = field(input, 'command', 'description');
        break;
      case 'Read':
      case 'Edit':
      case 'MultiEdit':
      case 'Write':
      case 'NotebookEdit':
        detail = field(input, 'file_path', 'notebook_path', 'path');
        break;
      case 'Grep':
      case 'Glob':
        detail = field(input, 'pattern', 'query');
        break;
      case 'WebFetch':
        label = 'Fetch';
        detail = field(input, 'url');
        break;
      case 'WebSearch':
      case 'ToolSearch':
        detail = field(input, 'query');
        break;
      case 'Task':
      case 'Agent':
        detail = field(input, 'description', 'subagent_type');
        break;
      case 'Skill':
        detail = field(input, 'skill');
        break;
      default:
        detail = field(input, 'description', 'title');
    }
  }
  return truncate(detail ? `${label} ${detail}` : label, TITLE_LIMIT);
}

export function toolKind(toolName: string): ToolKind {
  switch (toolName) {
    case 'Read':
    case 'NotebookRead':
      return 'read';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return 'edit';
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return 'execute';
    case 'Grep':
    case 'Glob':
    case 'WebSearch':
    case 'ToolSearch':
      return 'search';
    case 'WebFetch':
      return 'fetch';
    default:
      return 'other';
  }
}

/** Transcript `stop_reason` to the ACP stop reason of `session/prompt`. */
export function toAcpStopReason(stopReason: string): AcpStopReason {
  switch (stopReason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'interrupted':
    case 'cancelled':
      return 'cancelled';
    default:
      return 'end_turn';
  }
}

export interface FollowTurnOptions {
  transcriptPath: string;
  /** Transcript byte size recorded before the relay was sent. */
  startOffset: number;
  turnId: string;
  anchorTimeoutMs: number;
  turnTimeoutMs: number;
  /** Silence that confirms a candidate end of turn, default 10000. */
  endSettleMs?: number;
  /**
   * Asked once the anchor timeout has passed: while it resolves true the
   * session is busy with another turn and the note may still be picked up.
   */
  isBusy?: () => Promise<boolean>;
  /** Poll interval, default 300. */
  pollMs?: number;
  /** Aborting ends the generator without an error. */
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isHookFeedback(line: Json): boolean {
  return (
    line.type === 'user' && line.isMeta === true && !isPeerOrigin(line.origin)
  );
}

function hasToolResult(line: Json): boolean {
  if (line.type !== 'user' || !isObject(line.message)) return false;
  const content = line.message.content;
  return (
    Array.isArray(content) &&
    content.some((block) => isObject(block) && block.type === 'tool_result')
  );
}

/**
 * Tails the transcript from `startOffset`: yields `queued` when the session
 * accepted the note while busy, `anchor` once the anchor line appears (throws
 * `AnchorTimeoutError` otherwise, unless the note is queued or the session is
 * busy), then every mapped event, and returns right after yielding
 * `turn_end`. A terminal assistant line is a candidate end: it is confirmed by
 * a `stop_hook_summary` line, by the next turn starting, or by `endSettleMs`
 * of silence, and withdrawn when an assistant line shows the session kept
 * working. Stop hook feedback (a meta `user` line) or a tool result after the
 * candidate only extends the wait to six settle periods. Throws
 * `TurnTimeoutError` when `turnTimeoutMs` elapses first.
 */
export async function* followTurn(
  options: FollowTurnOptions,
): AsyncGenerator<TranscriptEvent, void, void> {
  const { signal, turnId } = options;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const endSettleMs = options.endSettleMs ?? DEFAULT_END_SETTLE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => abortableSleep(ms, signal));
  const tailer = new TranscriptTailer(
    options.transcriptPath,
    options.startOffset,
  );
  const startedAt = now();
  let anchored = false;
  let queued = false;
  let busy = false;
  let busyCheckedAt: number | null = null;
  let pendingEnd: { at: number; stopReason: string; settleMs: number } | null =
    null;

  while (!signal?.aborted) {
    const lines = await tailer.poll();
    for (const line of lines) {
      if (!anchored) {
        const via = matchAnchor(line, turnId);
        if (via) {
          anchored = true;
          yield { type: 'anchor', via };
        } else if (!queued && matchQueued(line, turnId)) {
          queued = true;
          yield { type: 'queued' };
        }
        continue;
      }
      if (!isObject(line) || line.isSidechain === true) continue;
      if (pendingEnd && (line.type === 'assistant' || line.type === 'user')) {
        if (line.type === 'assistant') {
          // The session kept working: the candidate end is withdrawn.
          pendingEnd = null;
        } else if (isHookFeedback(line) || hasToolResult(line)) {
          // Probably back at work, but only an assistant line proves it; a
          // meta line with nothing after it must not hold the turn open.
          pendingEnd = {
            at: now(),
            stopReason: pendingEnd.stopReason,
            settleMs: endSettleMs * RESUME_SETTLE_FACTOR,
          };
        } else {
          // A new human or peer turn starts: the bridged one is over.
          yield { type: 'turn_end', stopReason: pendingEnd.stopReason };
          return;
        }
      }
      if (endsWithThinkingOnly(line)) {
        pendingEnd = {
          at: now(),
          stopReason: terminalStopReason(line.message as Json) ?? 'end_turn',
          settleMs: endSettleMs,
        };
      }
      for (const event of mapTranscriptLine(line)) {
        if (event.type !== 'turn_end') {
          yield event;
          continue;
        }
        if (line.type === 'assistant') {
          pendingEnd = {
            at: now(),
            stopReason: event.stopReason,
            settleMs: endSettleMs,
          };
          continue;
        }
        yield line.type === 'system' && pendingEnd
          ? { type: 'turn_end', stopReason: pendingEnd.stopReason }
          : event;
        return;
      }
    }
    if (signal?.aborted) return;
    const elapsed = now() - startedAt;
    if (pendingEnd && now() - pendingEnd.at >= pendingEnd.settleMs) {
      yield { type: 'turn_end', stopReason: pendingEnd.stopReason };
      return;
    }
    if (!anchored && !queued && elapsed >= options.anchorTimeoutMs) {
      if (
        options.isBusy &&
        (busyCheckedAt === null ||
          now() - busyCheckedAt >= BUSY_CHECK_INTERVAL_MS)
      ) {
        busyCheckedAt = now();
        busy = await options.isBusy().catch(() => false);
      }
      if (!busy) {
        throw new AnchorTimeoutError(
          `No "[Huabu turn ${turnId}]" message reached the session transcript within ${Math.round(options.anchorTimeoutMs / 1000)}s`,
        );
      }
    }
    if (elapsed >= options.turnTimeoutMs) {
      throw new TurnTimeoutError(
        anchored
          ? `The Claude session did not finish the turn within ${Math.round(options.turnTimeoutMs / 1000)}s`
          : `The Claude session did not pick the message up within ${Math.round(options.turnTimeoutMs / 1000)}s`,
      );
    }
    await sleep(pollMs);
  }
}
