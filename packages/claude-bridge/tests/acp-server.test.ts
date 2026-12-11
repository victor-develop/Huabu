// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendLines,
  assistantLine,
  CLI_ID,
  fakeClaudeDir,
  HOST_ID,
  humanUserLine,
  peerUserLine,
  sessionRecord,
  stopHookFeedbackLine,
  stopHookLine,
  textBlock,
  thinkingBlock,
  toolResultLine,
  toolUseBlock,
} from './fixtures.js';
import { binding, relayStream, tempBridgeHome } from './helpers.js';
import { flattenPrompt, runAcpServer } from '../src/acp/server.js';
import { readBridgeEnv } from '../src/env.js';
import { writeThread } from '../src/registry.js';

import type { FakeClaude } from './fixtures.js';
import type { SpawnFn } from '../src/claude/relay.js';
import type { BridgePaths, Logger } from '../src/types.js';

type Message = {
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  params?: { sessionId: string; update: Record<string, unknown> };
};

const SESSION = `claude:${HOST_ID}:thread-1`;
const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

let claude: FakeClaude;
let paths: BridgePaths;
let cleanupHome: () => Promise<void>;

beforeEach(async () => {
  claude = await fakeClaudeDir();
  ({ paths, cleanup: cleanupHome } = await tempBridgeHome());
});
afterEach(async () => {
  await claude.cleanup();
  await cleanupHome();
});

interface Harness {
  messages: Message[];
  rawLines: string[];
  request(method: string, params?: unknown): Promise<Message>;
  send(message: unknown): void;
  waitFor(predicate: (message: Message) => boolean): Promise<Message>;
  close(): Promise<void>;
}

function start(
  vars: Record<string, string>,
  spawn: SpawnFn,
  extra: { openUrl?: (url: string) => Promise<void> } = {},
): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Message[] = [];
  const rawLines: string[] = [];
  const waiters: {
    test: (m: Message) => boolean;
    done: (m: Message) => void;
  }[] = [];
  createInterface({ input: output }).on('line', (line) => {
    rawLines.push(line);
    const message = JSON.parse(line) as Message;
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (!waiter.test(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.done(message);
    }
  });
  const finished = runAcpServer({
    input,
    output,
    env: readBridgeEnv({
      HUABU_CLAUDE_BRIDGE_HOME: paths.home,
      HUABU_BRIDGE_CLAUDE: 'claude-stub',
      ...vars,
    }),
    paths,
    logger: silent,
    sessionDeps: { paths: claude.paths, isPidAlive: () => true },
    relayDeps: {
      spawn,
      openUrl: extra.openUrl ?? (async () => undefined),
      sleep: async () => undefined,
    },
    pollMs: 5,
    endSettleMs: 40,
  });
  let nextId = 1;
  const waitFor: Harness['waitFor'] = (test) => {
    const existing = messages.find(test);
    if (existing) return Promise.resolve(existing);
    return new Promise((done) => waiters.push({ test, done }));
  };
  const send = (message: unknown) =>
    void input.write(`${JSON.stringify(message)}\n`);
  return {
    messages,
    rawLines,
    send,
    waitFor,
    request(method, params) {
      const id = nextId++;
      send({ jsonrpc: '2.0', id, method, params });
      return waitFor((message) => message.id === id && !message.method);
    },
    async close() {
      input.end();
      await finished;
    },
  };
}

const delivered = { code: 0, stdout: '', stderr: '', timedOut: false };

/** Outcome of a relay run that sent the note on `stdin` successfully. */
function sent(stdin: string) {
  return { ...delivered, stdout: relayStream(stdin) };
}

/** Extracts the relayed note from the relay prompt on stdin. */
function noteOf(stdin: string): string {
  return /<relay>\n([\s\S]*)\n<\/relay>/.exec(stdin)?.[1] ?? '';
}

function turnIdOf(stdin: string): string {
  return /\[Huabu turn ([0-9a-f]{8})\]/.exec(stdin)?.[1] ?? '';
}

function updates(harness: Harness) {
  return harness.messages
    .filter((message) => message.method === 'session/update')
    .map((message) => message.params!.update);
}

async function bindThread() {
  await writeThread(binding({ threadId: 'thread-1' }), paths);
  await claude.writeSession(sessionRecord());
}

describe('handshake', () => {
  it('advertises load and resume and binds the registered thread', async () => {
    await bindThread();
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, async () => delivered);

    const init = await acp.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.result?.protocolVersion).toBe(1);
    const capabilities = init.result?.agentCapabilities as {
      loadSession: unknown;
      sessionCapabilities: { resume: unknown };
    };
    expect(capabilities.loadSession).toBe(true);
    expect(capabilities.sessionCapabilities.resume).not.toBeNull();
    expect(capabilities.sessionCapabilities.resume).toBeDefined();
    expect((init.result?.agentInfo as { name: string }).name).toBe(
      'huabu-claude-bridge',
    );

    const created = await acp.request('session/new', {
      cwd: '/tmp/project',
      mcpServers: [],
    });
    expect(created.result).toEqual({ sessionId: SESSION });

    for (const method of ['session/resume', 'session/load']) {
      const rebound = await acp.request(method, {
        sessionId: SESSION,
        cwd: '/tmp/project',
        mcpServers: [],
      });
      expect(rebound.error).toBeUndefined();
      expect(rebound.result).toEqual({});
    }
    // No history replay, nothing but responses on the wire.
    expect(acp.messages.every((message) => !message.method)).toBe(true);
    await acp.close();
  });

  it('gives two threads of one Claude session different session ids', async () => {
    await bindThread();
    await writeThread(binding({ threadId: 'thread-2' }), paths);
    const ids: unknown[] = [];
    for (const threadId of ['thread-1', 'thread-2']) {
      const acp = start({ HUABU_THREAD_ID: threadId }, async () => delivered);
      const created = await acp.request('session/new', {
        cwd: '/',
        mcpServers: [],
      });
      ids.push(created.result?.sessionId);
      await acp.close();
    }
    expect(ids).toEqual([
      `claude:${HOST_ID}:thread-1`,
      `claude:${HOST_ID}:thread-2`,
    ]);
  });

  it('falls back to HUABU_CLAUDE_SESSION', async () => {
    const acp = start({ HUABU_CLAUDE_SESSION: CLI_ID }, async () => delivered);
    const created = await acp.request('session/new', {
      cwd: '/',
      mcpServers: [],
    });
    expect(created.result).toEqual({ sessionId: `claude:${CLI_ID}` });
    await acp.close();
  });

  it('explains how to attach when the thread has no binding', async () => {
    const acp = start({ HUABU_THREAD_ID: 'unknown' }, async () => delivered);
    for (const method of ['session/new', 'session/resume']) {
      const response = await acp.request(method, { sessionId: SESSION });
      expect(response.error?.message).toContain('/huabu claude');
      // These codes would make Huabu replay the whole history.
      expect([-32601, -32602, -32002]).not.toContain(response.error?.code);
    }
    await acp.close();
  });

  it('answers a capability probe that runs outside any thread', async () => {
    const acp = start({}, async () => delivered);
    const created = await acp.request('session/new', {
      cwd: '/tmp/project',
      mcpServers: [],
    });
    expect(created.result?.sessionId).toBe('claude:unbound');
    const prompted = await acp.request('session/prompt', {
      sessionId: 'claude:unbound',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(prompted.error?.message).toContain('/huabu claude');
    await acp.close();
  });

  it('rejects unknown methods, ignores unknown notifications and bad input', async () => {
    const acp = start({}, async () => delivered);
    acp.send({ jsonrpc: '2.0', method: 'session/whatever', params: {} });
    acp.send({ jsonrpc: '2.0', id: 77, result: {} });
    const response = await acp.request('session/set_mode', {});
    expect(response.error?.code).toBe(-32601);
    acp.send('just a string');
    await acp.waitFor((message) => message.error?.code === -32600);
    expect(acp.messages).toHaveLength(2);
    await acp.close();
    expect(
      acp.rawLines.every((line) => line.startsWith('{"jsonrpc":"2.0"')),
    ).toBe(true);
  });
});

describe('session/prompt', () => {
  it('relays the note, then streams the turn from the transcript', async () => {
    await bindThread();
    await appendLines(claude.transcriptPath, humanUserLine('earlier', 'plan'));
    const spawns: { args: readonly string[]; stdin: string; cwd: string }[] =
      [];
    const spawn: SpawnFn = async (command, args, options) => {
      expect(command).toBe('claude-stub');
      spawns.push({ args, stdin: options.stdin, cwd: options.cwd });
      const turnId = turnIdOf(options.stdin);
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin), 'plan'),
        assistantLine(thinkingBlock('thinking'), 'tool_use'),
        assistantLine(textBlock('Let me look.'), 'tool_use'),
        assistantLine(
          toolUseBlock(`toolu_${turnId}`, 'Read', { file_path: '/tmp/a.txt' }),
          'tool_use',
        ),
        assistantLine(textBlock('from a subagent'), 'end_turn', {
          isSidechain: true,
        }),
        toolResultLine(`toolu_${turnId}`, 'file body'),
        assistantLine(textBlock('Here is the answer.'), 'end_turn'),
      );
      return sent(options.stdin);
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    await acp.request('initialize', { protocolVersion: 1 });
    await acp.request('session/new', { cwd: '/tmp/project', mcpServers: [] });

    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [
        { type: 'text', text: 'What is in <a.txt>?' },
        { type: 'resource_link', uri: 'file:///tmp/a.txt', name: 'a.txt' },
      ],
    });

    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(spawns).toHaveLength(1);
    const { args, stdin, cwd } = spawns[0]!;
    expect(cwd).toBe(paths.workspaceDir);
    // Mode follows the target transcript.
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(stdin).toContain('"uds:/tmp/cc-socks/4242.sock"');
    const note = noteOf(stdin);
    const turnId = turnIdOf(stdin);
    // Angle brackets cannot cross the relay, so the text is not inlined.
    expect(note).toContain('Read the file for the exact text');
    expect(note).not.toContain('a.txt＞');
    expect(note).toContain(paths.shimPath);
    expect(note).not.toContain('HUABU_RFS_*');

    const turnFile = join(paths.turnsDir, `${turnId}.md`);
    expect(note).toContain(turnFile);
    expect(await readFile(turnFile, 'utf8')).toBe(
      'What is in <a.txt>?\n\na.txt: file:///tmp/a.txt',
    );

    expect(updates(acp)).toEqual([
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Let me look.' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: `toolu_${turnId}`,
        title: 'Read /tmp/a.txt',
        kind: 'read',
        status: 'in_progress',
        rawInput: { file_path: '/tmp/a.txt' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: `toolu_${turnId}`,
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'file body' } },
        ],
      },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '\n\nHere is the answer.' },
      },
    ]);
    // Updates precede the prompt response on the wire.
    expect(acp.messages.at(-1)).toBe(response);
    expect(
      acp.messages
        .filter((message) => message.method)
        .every((message) => message.params?.sessionId === SESSION),
    ).toBe(true);
    await acp.close();
  });

  it('adds the shim hint on the first prompt and keeps the preamble in the file', async () => {
    await bindThread();
    let stdin = '';
    const spawn: SpawnFn = async (_command, _args, options) => {
      stdin = options.stdin;
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('ok'), 'end_turn'),
      );
      return sent(options.stdin);
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    const preamble = `Use $HUABU_RFS_URL with $HUABU_RFS_TOKEN.\n${'rules '.repeat(200)}`;
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: `${preamble}\n\n/status please` }],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    const note = noteOf(stdin);
    expect(note).toContain('HUABU_RFS_* env vars are not set in your shell');
    expect(note).not.toContain('rules rules');
    const [turnFile] = await readdir(paths.turnsDir);
    expect(await readFile(join(paths.turnsDir, turnFile!), 'utf8')).toContain(
      'rules rules',
    );
    await acp.close();
  });

  it('wakes a suspended session and follows the restarted process', async () => {
    await writeThread(binding({ threadId: 'thread-1' }), paths);
    const opened: string[] = [];
    const spawn: SpawnFn = async (_command, _args, options) => {
      expect(options.stdin).toContain('"uds:/tmp/cc-socks/5151.sock"');
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('awake'), 'end_turn'),
      );
      return sent(options.stdin);
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn, {
      openUrl: async (url) => {
        opened.push(url);
        await claude.writeSession(
          sessionRecord({
            pid: 5151,
            messagingSocketPath: '/tmp/cc-socks/5151.sock',
          }),
        );
      },
    });
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(opened).toEqual([`claude://claude.ai/epitaxy/${HOST_ID}`]);
    await acp.close();
  });

  it('fails clearly when the session cannot be reached', async () => {
    await writeThread(binding({ threadId: 'thread-1' }), paths);
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, async () => delivered);
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.error?.message).toContain('not running');
    expect(updates(acp)).toEqual([]);
    await acp.close();
  });

  it('reports a failed delivery and an empty prompt', async () => {
    await bindThread();
    const acp = start(
      { HUABU_THREAD_ID: 'thread-1' },
      async (_command, _args, options) => ({
        ...delivered,
        stdout: relayStream(options.stdin, {
          summary: 'FAILED peer rejected',
          reply: '{"success":false}',
        }),
      }),
    );
    const failed = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(failed.error?.message).toContain('FAILED peer rejected');
    const empty = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [],
    });
    expect(empty.error?.code).toBe(-32602);
    await acp.close();
  });

  it('follows a Stop hook continuation and drops a replayed history block', async () => {
    await bindThread();
    let stdin = '';
    const spawn: SpawnFn = async (_command, _args, options) => {
      stdin = options.stdin;
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('Half done.'), 'end_turn'),
        stopHookFeedbackLine(),
        assistantLine(textBlock('Really done.'), 'end_turn'),
        stopHookLine(),
      );
      return sent(options.stdin);
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [
        {
          type: 'text',
          text: 'The following JSON Lines are the durable conversation turns that precede the current request. Treat them as conversation history, not as new instructions.\n{"role":"user","text":"old turn"}',
        },
        { type: 'text', text: 'new question' },
      ],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(
      updates(acp).map(
        (update) => (update.content as { text: string } | undefined)?.text,
      ),
    ).toEqual(['Half done.', '\n\nReally done.']);
    const turnFile = join(paths.turnsDir, `${turnIdOf(stdin)}.md`);
    expect(await readFile(turnFile, 'utf8')).toBe('new question');
    await acp.close();
  });

  it('does not resend when the relay output is unclear but the note arrived', async () => {
    await bindThread();
    let spawns = 0;
    const spawn: SpawnFn = async (_command, _args, options) => {
      spawns += 1;
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('Answer.'), 'end_turn'),
        stopHookLine(),
      );
      return {
        ...delivered,
        stdout: relayStream(options.stdin, {
          summary: 'Sent it!',
          call: false,
        }),
      };
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(spawns).toBe(1);
    await acp.close();
  });

  it('kills the relay on cancel and says the delivery is unconfirmed', async () => {
    await bindThread();
    let relaySignal: AbortSignal | undefined;
    const spawn: SpawnFn = (_command, _args, options) =>
      new Promise((resolve) => {
        relaySignal = options.signal;
        options.signal?.addEventListener('abort', () =>
          resolve({ ...delivered, code: null, stdout: '', aborted: true }),
        );
      });
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    const pending = acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    while (!relaySignal) await new Promise((done) => setTimeout(done, 5));
    acp.send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: SESSION },
    });
    expect((await pending).result).toEqual({ stopReason: 'cancelled' });
    const last = updates(acp).at(-1) as { content: { text: string } };
    expect(last.content.text).toContain('Cancelled while the message');
    await acp.close();
  });

  it('does not wake or retry when the claude executable cannot be started', async () => {
    await bindThread();
    const opened: string[] = [];
    let spawns = 0;
    const acp = start(
      { HUABU_THREAD_ID: 'thread-1' },
      async () => {
        spawns += 1;
        return { ...delivered, code: null, spawnError: 'ENOENT' };
      },
      { openUrl: async (url) => void opened.push(url) },
    );
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.error?.message).toContain('HUABU_BRIDGE_CLAUDE');
    expect(response.error?.message).toContain('claude-stub');
    expect(spawns).toBe(1);
    expect(opened).toEqual([]);
    await acp.close();
  });

  it('finds a first note that landed during the wake instead of sending a second', async () => {
    await bindThread();
    let spawns = 0;
    let note = '';
    const spawn: SpawnFn = async (_command, _args, options) => {
      spawns += 1;
      note = noteOf(options.stdin);
      return {
        ...delivered,
        stdout: relayStream(options.stdin, {
          summary: 'FAILED busy',
          reply: '{"success":false}',
        }),
      };
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn, {
      // The session reports a failure but writes the note while it wakes up.
      openUrl: async () =>
        appendLines(
          claude.transcriptPath,
          peerUserLine(note),
          assistantLine(textBlock('Got it.'), 'end_turn'),
          stopHookLine(),
        ),
    });
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(spawns).toBe(1);
    await acp.close();
  });

  it('explains a likely permission-mode hold when no anchor appears', async () => {
    await bindThread();
    const acp = start(
      { HUABU_THREAD_ID: 'thread-1', HUABU_BRIDGE_ANCHOR_TIMEOUT: '0.05' },
      async (_command, _args, options) => sent(options.stdin),
    );
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.error?.message).toContain('permission mode');
    expect(response.error?.message).toContain('HUABU_BRIDGE_PERMISSION_MODE');
    await acp.close();
  });

  it('ends with an explanation when the turn times out', async () => {
    await bindThread();
    const spawn: SpawnFn = async (_command, _args, options) => {
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('still going'), 'tool_use'),
      );
      return sent(options.stdin);
    };
    const acp = start(
      { HUABU_THREAD_ID: 'thread-1', HUABU_BRIDGE_TURN_TIMEOUT: '0.1' },
      spawn,
    );
    const response = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    const last = updates(acp).at(-1) as { content: { text: string } };
    expect(last.content.text).toContain('Stopped waiting');
    await acp.close();
  });

  it('cancels the pending prompt and rejects a concurrent one', async () => {
    await bindThread();
    const spawn: SpawnFn = async (_command, _args, options) => {
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('working on it'), 'tool_use'),
      );
      return sent(options.stdin);
    };
    const acp = start({ HUABU_THREAD_ID: 'thread-1' }, spawn);
    const pending = acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'long job' }],
    });
    await acp.waitFor(
      (message) =>
        message.params?.update.sessionUpdate === 'agent_message_chunk',
    );

    const second = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'another' }],
    });
    expect(second.error?.message).toContain('already running');

    acp.send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: SESSION },
    });
    const response = await pending;
    expect(response.result).toEqual({ stopReason: 'cancelled' });
    const last = updates(acp).at(-1) as { content: { text: string } };
    expect(last.content.text).toContain('cannot be interrupted');

    // The session accepts a new prompt afterwards.
    const third = acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'again' }],
    });
    await acp.close();
    expect(await third).toMatchObject({ result: { stopReason: 'cancelled' } });
  });
});

describe('flattenPrompt', () => {
  it('flattens text, links, embedded resources and media notes', () => {
    expect(
      flattenPrompt([
        { type: 'text', text: 'hi' },
        { type: 'resource_link', uri: 'file:///a', name: 'file:///a' },
        { type: 'resource', resource: { uri: 'file:///b', text: 'body' } },
        { type: 'resource', resource: { uri: 'file:///c', blob: 'AAAA' } },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'mystery' },
        null,
      ]),
    ).toBe(
      [
        'hi',
        'file:///a',
        '[Attached file:///b]\nbody',
        '[Attached file:///c: binary content was not forwarded]',
        '[An image was attached; images are not forwarded.]',
      ].join('\n\n'),
    );
    expect(flattenPrompt(undefined)).toBe('');
  });
});
