// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { appendFile, writeFile } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendLines,
  assistantLine,
  fakeClaudeDir,
  humanUserLine,
  jsonl,
  peerUserLine,
  queuedCommandLine,
  stopHookLine,
  textBlock,
  thinkingBlock,
  toolResultLine,
  toolUseBlock,
  enqueueLine,
  stopHookFeedbackLine,
} from './fixtures.js';
import {
  AnchorTimeoutError,
  clipRawInput,
  followTurn,
  mapTranscriptLine,
  matchAnchor,
  matchQueued,
  toAcpStopReason,
  toolKind,
  toolTitle,
  TranscriptTailer,
  transcriptHasTurn,
  transcriptSize,
  TurnTimeoutError,
} from '../src/claude/transcript.js';

import type { FakeClaude } from './fixtures.js';
import type { FollowTurnOptions } from '../src/claude/transcript.js';
import type { TranscriptEvent } from '../src/types.js';

const TURN = '0a1b2c3d';
const NOTE = `[Huabu turn ${TURN}] The user sent you a message.`;

let claude: FakeClaude;
let file: string;

beforeEach(async () => {
  claude = await fakeClaudeDir();
  file = claude.transcriptPath;
});
afterEach(async () => {
  await claude.cleanup();
});

describe('TranscriptTailer', () => {
  it('returns only complete lines and resumes a partial trailing line', async () => {
    const first = JSON.stringify(humanUserLine('one'));
    const second = JSON.stringify(humanUserLine('two — ünïcödé'));
    await writeFile(file, `${first}\n${second.slice(0, 20)}`);
    const tailer = new TranscriptTailer(file);

    expect(await tailer.poll()).toHaveLength(1);
    expect(tailer.offset).toBe(Buffer.byteLength(first) + 1);
    expect(await tailer.poll()).toEqual([]);

    await appendFile(file, `${second.slice(20)}\n`);
    expect(await tailer.poll()).toEqual([JSON.parse(second)]);
    expect(tailer.offset).toBe(await transcriptSize(file));
  });

  it('starts at the given offset and skips unparsable lines', async () => {
    await writeFile(file, jsonl(humanUserLine('old')));
    const tailer = new TranscriptTailer(file, await transcriptSize(file));
    await appendFile(file, `not json\n\n${jsonl(humanUserLine('new'))}`);
    const lines = (await tailer.poll()) as { message: { content: string } }[];
    expect(lines.map((line) => line.message.content)).toEqual(['new']);
  });

  it('tolerates a missing file and a truncated file', async () => {
    const missing = new TranscriptTailer(`${file}.missing`);
    expect(await missing.poll()).toEqual([]);
    expect(await transcriptSize(`${file}.missing`)).toBe(0);

    await writeFile(file, jsonl(humanUserLine('a'), humanUserLine('b')));
    const tailer = new TranscriptTailer(file);
    expect(await tailer.poll()).toHaveLength(2);
    // A shrunken file is never replayed from the start as new output.
    await writeFile(file, jsonl(humanUserLine('c')));
    expect(await tailer.poll()).toEqual([]);
    await appendLines(file, humanUserLine('d'));
    expect(await tailer.poll()).toHaveLength(1);
  });
});

describe('matchAnchor', () => {
  it('matches a peer user line and a queued peer command for this turn', () => {
    expect(matchAnchor(peerUserLine(NOTE), TURN)).toBe('user');
    expect(matchAnchor(queuedCommandLine(NOTE), TURN)).toBe('queued_command');
  });

  it('ignores other turns, human lines, sidechains and other attachments', () => {
    expect(matchAnchor(peerUserLine(NOTE), 'ffffffff')).toBeNull();
    expect(matchAnchor(humanUserLine(NOTE), TURN)).toBeNull();
    expect(
      matchAnchor({ ...peerUserLine(NOTE), isSidechain: true }, TURN),
    ).toBeNull();
    const other = queuedCommandLine(NOTE);
    (other.attachment as { type: string }).type = 'file';
    expect(matchAnchor(other, TURN)).toBeNull();
    const human = queuedCommandLine(NOTE);
    (human.attachment as { origin: unknown }).origin = { kind: 'human' };
    expect(matchAnchor(human, TURN)).toBeNull();
    expect(matchAnchor(null, TURN)).toBeNull();
    expect(matchAnchor('text', TURN)).toBeNull();
  });
});

describe('delivery evidence and input clipping', () => {
  it('recognises the enqueue line and finds the turn after an offset', async () => {
    expect(matchQueued(enqueueLine(NOTE), TURN)).toBe(true);
    expect(matchQueued(enqueueLine(NOTE), 'ffffffff')).toBe(false);
    expect(matchQueued(peerUserLine(NOTE), TURN)).toBe(false);

    await writeFile(file, jsonl(peerUserLine(NOTE)));
    const size = await transcriptSize(file);
    expect(await transcriptHasTurn(file, 0, TURN)).toBe(true);
    expect(await transcriptHasTurn(file, size, TURN)).toBe(false);
    await appendLines(file, enqueueLine(NOTE));
    expect(await transcriptHasTurn(file, size, TURN)).toBe(true);
    expect(await transcriptHasTurn(`${file}.missing`, 0, TURN)).toBe(false);
  });

  it('finds the turn behind a line longer than one poll budget', async () => {
    const huge = toolResultLine('toolu_big', 'x'.repeat(9 * 1024 * 1024));
    await writeFile(file, jsonl(huge, peerUserLine(NOTE)));
    expect(await transcriptHasTurn(file, 0, TURN)).toBe(true);
    await writeFile(file, jsonl(huge));
    expect(await transcriptHasTurn(file, 0, TURN)).toBe(false);
  });

  it('bounds long strings, long arrays and deep nesting', () => {
    const clipped = clipRawInput({
      file_path: '/x',
      content: 'a'.repeat(5000),
      edits: Array.from({ length: 80 }, (_, index) => ({ index })),
    }) as { file_path: string; content: string; edits: unknown[] };
    expect(clipped.file_path).toBe('/x');
    expect(clipped.content.length).toBe(2001);
    expect(clipped.edits).toHaveLength(50);
    const event = mapTranscriptLine(
      assistantLine(
        toolUseBlock('toolu_big', 'Write', { content: 'b'.repeat(9000) }),
        'tool_use',
      ),
    )[0] as { rawInput: { content: string } };
    expect(event.rawInput.content.length).toBe(2001);
  });
});

describe('mapTranscriptLine', () => {
  it('maps text, thinking and tool_use blocks', () => {
    expect(
      mapTranscriptLine(assistantLine(textBlock('hi'), 'tool_use')),
    ).toEqual([{ type: 'text', text: 'hi' }]);
    expect(
      mapTranscriptLine(assistantLine(thinkingBlock('hmm'), 'tool_use')),
    ).toEqual([{ type: 'thought', text: 'hmm' }]);
    expect(
      mapTranscriptLine(
        assistantLine(
          toolUseBlock('toolu_1', 'Bash', { command: 'ls -la\necho done' }),
          'tool_use',
        ),
      ),
    ).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'toolu_1',
        toolName: 'Bash',
        title: 'Run ls -la',
        kind: 'execute',
        rawInput: { command: 'ls -la\necho done' },
      },
    ]);
  });

  it('ends the turn on a terminal stop reason, but not on a thinking line', () => {
    expect(
      mapTranscriptLine(assistantLine(textBlock('bye'), 'end_turn')),
    ).toEqual([
      { type: 'text', text: 'bye' },
      { type: 'turn_end', stopReason: 'end_turn' },
    ]);
    expect(
      mapTranscriptLine(assistantLine(thinkingBlock('almost'), 'end_turn')),
    ).toEqual([{ type: 'thought', text: 'almost' }]);
    expect(mapTranscriptLine(assistantLine(textBlock('x'), null))).toEqual([
      { type: 'text', text: 'x' },
    ]);
    expect(
      mapTranscriptLine(assistantLine(textBlock('cut'), 'max_tokens')),
    ).toEqual([
      { type: 'text', text: 'cut' },
      { type: 'turn_end', stopReason: 'max_tokens' },
    ]);
    expect(mapTranscriptLine(stopHookLine())).toEqual([
      { type: 'turn_end', stopReason: 'end_turn' },
    ]);
  });

  it('maps tool results, truncating long output and flagging errors', () => {
    expect(mapTranscriptLine(toolResultLine('toolu_1', 'done'))).toEqual([
      {
        type: 'tool_result',
        toolCallId: 'toolu_1',
        status: 'completed',
        text: 'done',
      },
    ]);
    const [failed] = mapTranscriptLine(
      toolResultLine(
        'toolu_2',
        [{ type: 'text', text: 'y'.repeat(5000) }],
        true,
      ),
    );
    expect(failed).toMatchObject({ type: 'tool_result', status: 'failed' });
    expect((failed as { text: string }).text.length).toBe(4001);
  });

  it('ignores sidechain lines and unrelated shapes', () => {
    expect(
      mapTranscriptLine(
        assistantLine(textBlock('sub'), 'end_turn', { isSidechain: true }),
      ),
    ).toEqual([]);
    expect(
      mapTranscriptLine({ ...toolResultLine('t', 'x'), isSidechain: true }),
    ).toEqual([]);
    expect(mapTranscriptLine(humanUserLine('typed in Desktop'))).toEqual([]);
    expect(mapTranscriptLine({ type: 'queue-operation' })).toEqual([]);
    expect(mapTranscriptLine(42)).toEqual([]);
  });

  it('treats a user interrupt as the end of the turn', () => {
    const line = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user]' }],
      },
    };
    expect(mapTranscriptLine(line)).toEqual([
      { type: 'turn_end', stopReason: 'interrupted' },
    ]);
    expect(toAcpStopReason('interrupted')).toBe('cancelled');
  });
});

describe('tool titles, kinds and stop reasons', () => {
  it('derives short titles', () => {
    expect(toolTitle('Read', { file_path: '/a/b.ts' })).toBe('Read /a/b.ts');
    expect(toolTitle('Grep', { pattern: 'foo' })).toBe('Grep foo');
    expect(toolTitle('WebFetch', { url: 'https://example.com' })).toBe(
      'Fetch https://example.com',
    );
    expect(toolTitle('mcp__slack__send', {})).toBe('slack: send');
    expect(toolTitle('Mystery', null)).toBe('Mystery');
    expect(toolTitle('Bash', { command: 'x'.repeat(300) }).length).toBe(101);
  });

  it('maps tool kinds', () => {
    expect(toolKind('Read')).toBe('read');
    expect(toolKind('Write')).toBe('edit');
    expect(toolKind('Bash')).toBe('execute');
    expect(toolKind('Glob')).toBe('search');
    expect(toolKind('WebFetch')).toBe('fetch');
    expect(toolKind('mcp__x__y')).toBe('other');
  });

  it('maps stop reasons', () => {
    expect(toAcpStopReason('end_turn')).toBe('end_turn');
    expect(toAcpStopReason('stop_sequence')).toBe('end_turn');
    expect(toAcpStopReason('max_tokens')).toBe('max_tokens');
    expect(toAcpStopReason('refusal')).toBe('refusal');
  });
});

describe('followTurn', () => {
  /** Virtual clock; `script[n]` runs during the n-th sleep. */
  function harness(script: (() => Promise<void>)[] = []) {
    let time = 0;
    let sleeps = 0;
    const options = (
      overrides: Partial<FollowTurnOptions> = {},
    ): FollowTurnOptions => ({
      transcriptPath: file,
      startOffset: 0,
      turnId: TURN,
      anchorTimeoutMs: 90_000,
      turnTimeoutMs: 600_000,
      pollMs: 1000,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        await script[sleeps++]?.();
      },
      ...overrides,
    });
    return { options };
  }

  async function collect(options: FollowTurnOptions) {
    const events: TranscriptEvent[] = [];
    for await (const event of followTurn(options)) events.push(event);
    return events;
  }

  it('skips everything before the anchor and streams until end_turn', async () => {
    await writeFile(file, jsonl(humanUserLine('before the relay')));
    const startOffset = await transcriptSize(file);
    const { options } = harness([
      () =>
        appendLines(
          file,
          assistantLine(textBlock('tail of an older turn'), 'end_turn'),
          peerUserLine(NOTE),
          assistantLine(thinkingBlock('plan'), 'tool_use'),
        ),
      () =>
        appendLines(
          file,
          assistantLine(
            toolUseBlock('toolu_1', 'Read', { file_path: '/x' }),
            'tool_use',
          ),
          assistantLine(textBlock('subagent'), 'end_turn', {
            isSidechain: true,
          }),
          toolResultLine('toolu_1', 'contents'),
          assistantLine(thinkingBlock('wrap up'), 'end_turn'),
          assistantLine(textBlock('All done.'), 'end_turn'),
          stopHookLine(),
          assistantLine(textBlock('next turn'), 'end_turn'),
        ),
    ]);

    const events = await collect(options({ startOffset }));
    expect(events.map((event) => event.type)).toEqual([
      'anchor',
      'thought',
      'tool_call',
      'tool_result',
      'thought',
      'text',
      'turn_end',
    ]);
    expect(events[0]).toEqual({ type: 'anchor', via: 'user' });
    expect(events[5]).toEqual({ type: 'text', text: 'All done.' });
  });

  it('anchors on a queued command absorbed mid-turn', async () => {
    await writeFile(
      file,
      jsonl(
        assistantLine(toolUseBlock('toolu_0', 'Bash', {}), 'tool_use'),
        queuedCommandLine(NOTE),
        toolResultLine('toolu_0', 'ok'),
        assistantLine(textBlock('Answering both.'), 'end_turn'),
      ),
    );
    const events = await collect(harness().options());
    expect(events).toEqual([
      { type: 'anchor', via: 'queued_command' },
      {
        type: 'tool_result',
        toolCallId: 'toolu_0',
        status: 'completed',
        text: 'ok',
      },
      { type: 'text', text: 'Answering both.' },
      { type: 'turn_end', stopReason: 'end_turn' },
    ]);
  });

  it('ends a turn whose last message is thinking only', async () => {
    await writeFile(
      file,
      jsonl(peerUserLine(NOTE), assistantLine(thinkingBlock('…'), 'end_turn')),
    );
    const viaSettle = await collect(harness().options());
    expect(viaSettle.at(-1)).toEqual({
      type: 'turn_end',
      stopReason: 'end_turn',
    });

    await appendLines(file, stopHookLine());
    const viaHook = await collect(harness().options());
    expect(viaHook.map((event) => event.type)).toEqual([
      'anchor',
      'thought',
      'turn_end',
    ]);
  });

  it('keeps following when a Stop hook sends the session back to work', async () => {
    await writeFile(
      file,
      jsonl(
        peerUserLine(NOTE),
        assistantLine(textBlock('Half done.'), 'end_turn'),
        stopHookFeedbackLine(),
        assistantLine(toolUseBlock('toolu_9', 'Bash', {}), 'tool_use'),
        toolResultLine('toolu_9', 'ok'),
        assistantLine(textBlock('Really done.'), 'end_turn'),
        stopHookLine(),
      ),
    );
    const events = await collect(harness().options());
    expect(events.map((event) => event.type)).toEqual([
      'anchor',
      'text',
      'tool_call',
      'tool_result',
      'text',
      'turn_end',
    ]);
  });

  it('withdraws a candidate end when feedback arrives during the settle window', async () => {
    await writeFile(
      file,
      jsonl(peerUserLine(NOTE), assistantLine(textBlock('Half.'), 'end_turn')),
    );
    const { options } = harness([
      async () => undefined,
      () =>
        appendLines(
          file,
          stopHookFeedbackLine(),
          assistantLine(textBlock('Full.'), 'max_tokens'),
        ),
    ]);
    const events = await collect(options({ endSettleMs: 5000 }));
    expect(events).toEqual([
      { type: 'anchor', via: 'user' },
      { type: 'text', text: 'Half.' },
      { type: 'text', text: 'Full.' },
      { type: 'turn_end', stopReason: 'max_tokens' },
    ]);
  });

  it('ends the turn when a meta line follows the last answer and nothing else does', async () => {
    await writeFile(
      file,
      jsonl(peerUserLine(NOTE), assistantLine(textBlock('Done.'), 'end_turn')),
    );
    let time = 0;
    let sleeps = 0;
    const events = await collect({
      ...harness().options({ endSettleMs: 3000 }),
      now: () => time,
      sleep: async (ms) => {
        time += ms;
        // One poll into the settle window a meta line shows up, then silence.
        if (sleeps++ === 0) await appendLines(file, stopHookFeedbackLine());
      },
    });
    expect(events).toEqual([
      { type: 'anchor', via: 'user' },
      { type: 'text', text: 'Done.' },
      { type: 'turn_end', stopReason: 'end_turn' },
    ]);
    // Six settle periods after the meta line, far from the turn timeout.
    expect(time).toBe(1000 + 6 * 3000);
  });

  it('confirms the end after silence or when the next turn starts', async () => {
    await writeFile(
      file,
      jsonl(peerUserLine(NOTE), assistantLine(textBlock('Done.'), 'end_turn')),
    );
    let time = 0;
    const settled = await collect({
      ...harness().options({ endSettleMs: 3000 }),
      now: () => time,
      sleep: async (ms) => void (time += ms),
    });
    expect(settled.at(-1)).toEqual({
      type: 'turn_end',
      stopReason: 'end_turn',
    });
    expect(time).toBe(3000);

    await appendLines(
      file,
      humanUserLine('typed in the app'),
      assistantLine(textBlock('belongs to the next turn'), 'end_turn'),
    );
    const next = await collect(harness().options());
    expect(next.map((event) => event.type)).toEqual([
      'anchor',
      'text',
      'turn_end',
    ]);
  });

  it('waits past the anchor timeout while the note is queued or the session is busy', async () => {
    await writeFile(file, jsonl(enqueueLine(NOTE)));
    const late = [
      ...Array.from({ length: 9 }, () => async () => undefined),
      () =>
        appendLines(
          file,
          queuedCommandLine(NOTE),
          assistantLine(textBlock('Got it.'), 'end_turn'),
          stopHookLine(),
        ),
    ];
    const queued = await collect(
      harness(late).options({ anchorTimeoutMs: 5000 }),
    );
    expect(queued.map((event) => event.type)).toEqual([
      'queued',
      'anchor',
      'text',
      'turn_end',
    ]);

    await writeFile(file, '');
    let busyChecks = 0;
    await expect(
      collect(
        harness().options({
          anchorTimeoutMs: 5000,
          isBusy: async () => ++busyChecks < 3,
        }),
      ),
    ).rejects.toBeInstanceOf(AnchorTimeoutError);
    expect(busyChecks).toBe(3);
  });

  it('throws AnchorTimeoutError when the note never shows up', async () => {
    await writeFile(file, jsonl(peerUserLine('[Huabu turn ffffffff] other')));
    await expect(
      collect(harness().options({ anchorTimeoutMs: 5000 })),
    ).rejects.toBeInstanceOf(AnchorTimeoutError);
  });

  it('throws TurnTimeoutError when the turn never ends', async () => {
    await writeFile(
      file,
      jsonl(
        peerUserLine(NOTE),
        assistantLine(textBlock('working'), 'tool_use'),
      ),
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const event of followTurn(
          harness().options({ turnTimeoutMs: 8000 }),
        ))
          seen.push(event.type);
      })(),
    ).rejects.toBeInstanceOf(TurnTimeoutError);
    expect(seen).toEqual(['anchor', 'text']);
  });

  it('stops quietly when aborted', async () => {
    await writeFile(file, jsonl(peerUserLine(NOTE)));
    const abort = new AbortController();
    const { options } = harness([async () => abort.abort()]);
    const events = await collect(options({ signal: abort.signal }));
    expect(events).toEqual([{ type: 'anchor', via: 'user' }]);
  });
});
