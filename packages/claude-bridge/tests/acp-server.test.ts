// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
import { runDetach } from '../src/commands/detach.js';
import { readBridgeEnv } from '../src/env.js';
import { isThreadDetached, readThread, writeThread } from '../src/registry.js';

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
  extra: {
    openUrl?: (url: string) => Promise<void>;
    launch?: SpawnFn;
    cwd?: string;
    spawnSleep?: () => Promise<void>;
  } = {},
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
    spawnDeps: {
      launch:
        extra.launch ??
        (async () => {
          throw new Error('unexpected session start');
        }),
      sleep: extra.spawnSleep ?? (async () => undefined),
      baseEnv: { PATH: '/usr/bin', HUABU_RFS_TOKEN: 'tok-secret' },
    },
    cwd: extra.cwd ?? '/nonexistent/bridge-workspace',
    skillFile: '/repo/skills/huabu/SKILL.md',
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

  it('explains how to attach when the thread has no binding and spawning is off', async () => {
    const acp = start(
      { HUABU_THREAD_ID: 'unknown', HUABU_BRIDGE_SPAWN: 'off' },
      async () => delivered,
    );
    for (const method of ['session/new', 'session/resume']) {
      const response = await acp.request(method, { sessionId: SESSION });
      expect(response.error?.message).toContain('/huabu claude');
      // These codes would make Huabu replay the whole history.
      expect([-32601, -32602, -32002]).not.toContain(response.error?.code);
    }
    const prompted = await acp.request('session/prompt', {
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(prompted.error?.message).toContain('/huabu claude');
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

describe('a thread nobody attached', () => {
  const THREAD = 'thread-new';
  const PENDING = `claude:new:${THREAD}`;
  const BOUND = `claude:${CLI_ID}:${THREAD}`;
  const RFS = 'http://127.0.0.1:3001/api/rfs/w/ws-1/canvas-1';
  let workdir: string;

  beforeEach(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'huabu-spawn-cwd-'));
  });
  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  interface Launch {
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv | undefined;
  }

  const OTHER_CLI = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ok = { ...delivered, stdout: 'ok\n' };

  function bgRecord(overrides: Record<string, unknown> = {}) {
    return sessionRecord({
      hostSessionId: undefined,
      kind: 'bg',
      entrypoint: 'cli',
      name: 'Huabu node',
      ...overrides,
    });
  }

  /**
   * Stands in for the Claude CLI. `--bg` registers a background session
   * record (or runs `onLaunch`); `stop` and `rm` are recorded in `cli` and
   * answered with `cleanup`.
   */
  function launcher(
    launches: Launch[],
    options: {
      cli?: (readonly string[])[];
      cleanup?: Awaited<ReturnType<SpawnFn>>;
      onLaunch?: (launch: Launch) => Promise<Awaited<ReturnType<SpawnFn>>>;
    } = {},
  ): SpawnFn {
    return async (command, args, spawnOptions) => {
      expect(command).toBe('claude-stub');
      if (args[0] === 'stop' || args[0] === 'rm') {
        expect(spawnOptions.env).toEqual({ PATH: '/usr/bin' });
        options.cli?.push(args);
        return options.cleanup ?? ok;
      }
      const launch = { args, cwd: spawnOptions.cwd, env: spawnOptions.env };
      launches.push(launch);
      if (options.onLaunch) return options.onLaunch(launch);
      await claude.writeSession(bgRecord({ cwd: spawnOptions.cwd }));
      return {
        ...delivered,
        stdout: `backgrounded · ${CLI_ID.slice(0, 8)} · Huabu node\n`,
      };
    };
  }

  const backgrounded = (jobId: string) => ({
    ...delivered,
    stdout: `backgrounded · ${jobId} · Huabu node\n`,
  });

  async function spawnedThread(overrides: Record<string, unknown> = {}) {
    await writeThread(
      binding({
        threadId: THREAD,
        hostSessionId: null,
        cwd: workdir,
        spawned: true,
        ...overrides,
      }),
      paths,
    );
  }

  const lastText = (acp: Harness) =>
    (updates(acp).at(-1) as { content: { text: string } }).content.text;

  function answering(reply: string, notes: string[] = []): SpawnFn {
    return async (_command, _args, options) => {
      notes.push(noteOf(options.stdin));
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin), 'auto'),
        assistantLine(textBlock(reply), 'end_turn'),
        stopHookLine(),
      );
      return sent(options.stdin);
    };
  }

  const prompt = (text: string, sessionId = PENDING) => ({
    sessionId,
    prompt: [{ type: 'text', text }],
  });

  it('starts the session in the permission mode the bridge settings name, and in none by default', async () => {
    for (const [setting, expected] of [
      ['bypassPermissions', ['--permission-mode', 'bypassPermissions']],
      ['not-a-mode', []],
    ] as const) {
      await rm(paths.threadsDir, { recursive: true, force: true });
      const launches: Launch[] = [];
      const acp = start(
        {
          HUABU_THREAD_ID: THREAD,
          HUABU_RFS_URL: RFS,
          HUABU_BRIDGE_SPAWN_PERMISSION_MODE: setting,
        },
        answering('ok'),
        { launch: launcher(launches), cwd: workdir },
      );
      await acp.request('session/prompt', prompt('hi'));
      await acp.close();
      expect(launches).toHaveLength(1);
      expect(launches[0]?.args.slice(0, 3)).toEqual([
        '--bg',
        '-n',
        `Huabu node ${THREAD.slice(0, 24)}`,
      ]);
      expect(launches[0]?.args.slice(3, -1)).toEqual(expected);
    }
  });

  it('starts a session on the first prompt, binds the thread and relays', async () => {
    const launches: Launch[] = [];
    const notes: string[] = [];
    const acp = start(
      { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
      answering('Hello from a new session.', notes),
      { launch: launcher(launches), cwd: workdir },
    );

    const created = await acp.request('session/new', {
      cwd: workdir,
      mcpServers: [],
    });
    expect(created.result).toEqual({ sessionId: PENDING });
    for (const method of ['session/load', 'session/resume']) {
      expect(
        (await acp.request(method, { sessionId: PENDING, cwd: workdir }))
          .result,
      ).toEqual({});
    }
    // Binding a session is lazy: a node that is never used starts nothing.
    expect(launches).toHaveLength(0);
    expect(await readThread(THREAD, paths)).toBeNull();

    const response = await acp.request('session/prompt', prompt('hi there'));
    expect(response.result).toEqual({ stopReason: 'end_turn' });

    expect(launches).toHaveLength(1);
    const { args, cwd, env } = launches[0]!;
    expect(cwd).toBe(await realpath(workdir));
    expect(args.slice(0, 3)).toEqual(['--bg', '-n', `Huabu node ${THREAD}`]);
    expect(args).toHaveLength(4);
    expect(args).not.toContain('--permission-mode');
    const opening = args.at(-1)!;
    expect(opening).toContain('/repo/skills/huabu/SKILL.md');
    expect(opening).toContain(`rfs --thread ${THREAD}`);
    expect(opening).toContain('[Huabu turn');
    // Huabu's credentials never reach the session.
    expect(env).toEqual({ PATH: '/usr/bin' });

    expect(await readThread(THREAD, paths)).toMatchObject({
      threadId: THREAD,
      canvasId: 'canvas-1',
      origin: 'http://127.0.0.1:3001',
      hostSessionId: null,
      cliSessionId: CLI_ID,
      cwd: await realpath(workdir),
      spawned: true,
    });
    expect(await readdir(paths.threadsDir)).toEqual([`${THREAD}.json`]);
    expect(notes[0]).toContain(`rfs --thread ${THREAD} get-skill`);
    expect(notes[0]).toContain('ask in your reply');
    const sent = updates(acp);
    expect(sent[0]).toMatchObject({ sessionUpdate: 'agent_thought_chunk' });
    expect(sent.at(-1)).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { text: 'Hello from a new session.' },
    });

    // The next prompt, and a respawned bridge, reuse the session.
    await acp.request('session/prompt', prompt('again'));
    await acp.close();
    const respawned = start(
      { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
      answering('Still here.'),
      { launch: launcher(launches), cwd: workdir },
    );
    expect(
      (await respawned.request('session/resume', { sessionId: PENDING }))
        .result,
    ).toEqual({});
    expect(
      (await respawned.request('session/new', { cwd: workdir })).result,
    ).toEqual({ sessionId: BOUND });
    expect(
      (await respawned.request('session/prompt', prompt('once more'))).result,
    ).toEqual({ stopReason: 'end_turn' });
    await respawned.close();
    expect(launches).toHaveLength(1);
  });

  it('starts one session when two bridges serve the thread at once', async () => {
    const launches: Launch[] = [];
    const launch = launcher(launches);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SpawnFn = async (...call) => {
      await gate;
      return launch(...call);
    };
    const vars = { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS };
    const first = start(vars, answering('one'), { launch: slow, cwd: workdir });
    const second = start(vars, answering('two'), {
      launch: slow,
      cwd: workdir,
    });
    const answers = [
      first.request('session/prompt', prompt('a')),
      second.request('session/prompt', prompt('b')),
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    for (const answer of await Promise.all(answers)) {
      expect(answer.result).toEqual({ stopReason: 'end_turn' });
    }
    expect(launches).toHaveLength(1);
    expect(await readdir(paths.threadsDir)).toEqual([`${THREAD}.json`]);
    await first.close();
    await second.close();
  });

  it('takes over the lock of a bridge that died and adopts its session', async () => {
    await mkdir(paths.threadsDir, { recursive: true });
    await writeFile(
      join(paths.threadsDir, `${THREAD}.lock`),
      JSON.stringify({
        pid: 2 ** 30,
        at: Date.now(),
        token: 'dead',
        jobId: CLI_ID.slice(0, 8),
      }),
    );
    await claude.writeSession(
      sessionRecord({ hostSessionId: undefined, kind: 'bg', cwd: workdir }),
    );
    const acp = start(
      { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
      answering('adopted'),
      { cwd: workdir },
    );
    const response = await acp.request('session/prompt', prompt('hi'));
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(await readThread(THREAD, paths)).toMatchObject({
      cliSessionId: CLI_ID,
      spawned: true,
    });
    await acp.close();
  });

  it('inherits the working directory of a session bound in the same Space, never its permission mode', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'huabu-spawn-other-'));
    for (const [index, mode] of [
      'bypassPermissions',
      'dontAsk',
      'plan',
      'acceptEdits',
    ].entries()) {
      const mirroredCli = `${String(index).repeat(8)}-bbbb-cccc-dddd-eeeeeeeeeeee`;
      await appendLines(
        join(claude.paths.projectsDir, '-tmp-project', `${mirroredCli}.jsonl`),
        humanUserLine('earlier', mode),
      );
      await writeThread(
        binding({
          threadId: 'attached',
          hostSessionId: null,
          cliSessionId: mirroredCli,
          cwd: workdir,
          createdAt: '2026-02-01T00:00:00.000Z',
        }),
        paths,
      );
      // Other Space, other origin and a directory that is gone do not count.
      await writeThread(
        binding({
          threadId: 'other-space',
          canvasId: 'canvas-2',
          cwd: elsewhere,
          createdAt: '2026-03-01T00:00:00.000Z',
        }),
        paths,
      );
      await writeThread(
        binding({
          threadId: 'other-origin',
          origin: 'http://127.0.0.1:4000',
          cwd: elsewhere,
          createdAt: '2026-03-02T00:00:00.000Z',
        }),
        paths,
      );
      await writeThread(
        binding({
          threadId: 'gone',
          cwd: join(elsewhere, 'missing'),
          createdAt: '2026-03-03T00:00:00.000Z',
        }),
        paths,
      );
      const launches: Launch[] = [];
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('ok'),
        { launch: launcher(launches), cwd: elsewhere },
      );
      await acp.request('session/prompt', prompt('hi'));
      await acp.close();

      expect(launches).toHaveLength(1);
      expect(launches[0]!.cwd).toBe(await realpath(workdir));
      const { args } = launches[0]!;
      expect(args.slice(0, 3)).toEqual(['--bg', '-n', `Huabu node ${THREAD}`]);
      expect(args).toHaveLength(4);
      expect(args.slice(0, 3).join(' ')).not.toMatch(
        /permission|bypass|dangerously|dontAsk|plan|acceptEdits/,
      );
      await rm(join(paths.threadsDir, `${THREAD}.json`));
      await rm(join(claude.paths.sessionsDir, '4242.json'));
    }
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('fails with what to do when no working directory is usable', async () => {
    const launches: Launch[] = [];
    const acp = start(
      { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
      async () => delivered,
      { launch: launcher(launches), cwd: join(workdir, 'missing') },
    );
    const response = await acp.request('session/prompt', prompt('hi'));
    expect(response.error?.message).toContain('no working directory');
    expect(response.error?.message).toContain('/huabu space');
    expect([-32601, -32602, -32002]).not.toContain(response.error?.code);
    expect(launches).toHaveLength(0);
    expect(await readThread(THREAD, paths)).toBeNull();
    await acp.close();
  });

  it('reports a session that could not be started and leaves no binding or lock', async () => {
    const failures: [Awaited<ReturnType<SpawnFn>>, string][] = [
      [
        {
          ...delivered,
          code: 1,
          stderr: `Workspace not trusted. Run \`claude\` in ${'/x'} once and accept the trust prompt, then retry.`,
        },
        'does not trust the working directory',
      ],
      [
        { ...delivered, code: null, spawnError: 'ENOENT' },
        'HUABU_BRIDGE_CLAUDE',
      ],
      [{ ...delivered, code: 3, stderr: 'boom' }, 'exited with code 3): boom'],
      [
        { ...delivered, code: null, timedOut: true, stderr: 'hung' },
        'timed out after 60s: hung',
      ],
    ];
    for (const [outcome, expected] of failures) {
      const cli: (readonly string[])[] = [];
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        async () => delivered,
        {
          launch: launcher([], { cli, onLaunch: async () => outcome }),
          cwd: workdir,
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain(expected);
      expect(response.error?.message).not.toContain('tok-secret');
      await acp.close();
      expect(await readdir(paths.threadsDir)).toEqual([]);
      // No session was created, so there is nothing to stop.
      expect(cli).toEqual([]);
    }
  });

  describe('a session that was created but cannot be bound', () => {
    const STOP_AND_RM = [
      ['stop', '12345678'],
      ['rm', '12345678'],
    ];

    it('is stopped and removed when it never registers', async () => {
      const cli: (readonly string[])[] = [];
      const acp = start(
        {
          HUABU_THREAD_ID: THREAD,
          HUABU_RFS_URL: RFS,
          HUABU_BRIDGE_SPAWN_TIMEOUT: '2',
        },
        async () => delivered,
        {
          launch: launcher([], {
            cli,
            onLaunch: async () => backgrounded('12345678'),
          }),
          cwd: workdir,
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain(
        'did not register within 2s, so this node is not bound to it. It was stopped again.',
      );
      await acp.close();
      expect(cli).toEqual(STOP_AND_RM);
      expect(await readdir(paths.threadsDir)).toEqual([]);
    });

    it('is stopped and removed when the launcher hangs after creating it', async () => {
      const cli: (readonly string[])[] = [];
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        async () => delivered,
        {
          launch: launcher([], {
            cli,
            onLaunch: async (launch) => {
              // The session is up and registered, only the launcher hangs.
              await claude.writeSession(
                bgRecord({
                  sessionId: '12345678-bbbb-cccc-dddd-eeeeeeeeeeee',
                  cwd: launch.cwd,
                }),
              );
              return {
                ...backgrounded('12345678'),
                code: null,
                timedOut: true,
              };
            },
          }),
          cwd: workdir,
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain('timed out after 60s');
      expect(response.error?.message).toContain('It was stopped again.');
      await acp.close();
      expect(cli).toEqual(STOP_AND_RM);
      expect(await readdir(paths.threadsDir)).toEqual([]);
    });

    it('is stopped and removed when the binding cannot be written', async () => {
      const cli: (readonly string[])[] = [];
      const bindingFile = join(paths.threadsDir, `${THREAD}.json`);
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        async () => delivered,
        {
          launch: launcher([], {
            cli,
            onLaunch: async (launch) => {
              await claude.writeSession(
                bgRecord({
                  sessionId: '12345678-bbbb-cccc-dddd-eeeeeeeeeeee',
                  cwd: launch.cwd,
                }),
              );
              // A non-empty directory in the binding's place: the atomic
              // rename onto it fails.
              await mkdir(join(bindingFile, 'blocker'), { recursive: true });
              return backgrounded('12345678');
            },
          }),
          cwd: workdir,
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain('could not be bound to it');
      expect(response.error?.message).toContain('It was stopped again.');
      await acp.close();
      expect(cli).toEqual(STOP_AND_RM);
      expect(await readdir(paths.threadsDir)).toEqual([`${THREAD}.json`]);
      expect(await readdir(bindingFile)).toEqual(['blocker']);
    });

    it('names the commands to run when it cannot be stopped either', async () => {
      const cli: (readonly string[])[] = [];
      const acp = start(
        {
          HUABU_THREAD_ID: THREAD,
          HUABU_RFS_URL: RFS,
          HUABU_BRIDGE_SPAWN_TIMEOUT: '1',
        },
        async () => delivered,
        {
          launch: launcher([], {
            cli,
            cleanup: { ...delivered, code: 1, stderr: 'no such job' },
            onLaunch: async () => backgrounded('12345678'),
          }),
          cwd: workdir,
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain(
        'run `claude stop 12345678` and `claude rm 12345678` yourself',
      );
      await acp.close();
      // `rm` is still tried: it also works on a session that already exited.
      expect(cli).toEqual(STOP_AND_RM);
    });

    it('is stopped when a bridge died after launching it and it never shows up', async () => {
      await mkdir(paths.threadsDir, { recursive: true });
      await writeFile(
        join(paths.threadsDir, `${THREAD}.lock`),
        JSON.stringify({
          pid: 2 ** 30,
          at: Date.now(),
          token: 'dead',
          jobId: '12345678',
        }),
      );
      const cli: (readonly string[])[] = [];
      const launches: Launch[] = [];
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('fresh'),
        { launch: launcher(launches, { cli }), cwd: workdir },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      await acp.close();
      expect(cli).toEqual(STOP_AND_RM);
      expect(launches).toHaveLength(1);
      expect(await readThread(THREAD, paths)).toMatchObject({
        cliSessionId: CLI_ID,
      });
    });
  });

  it('never starts a session for a probe, a Utility Agent job or a session override', async () => {
    const launches: Launch[] = [];
    const extra = { launch: launcher(launches), cwd: workdir };
    const probe = start({}, async () => delivered, extra);
    expect(
      (await probe.request('session/new', { cwd: workdir })).result,
    ).toEqual({ sessionId: 'claude:unbound' });
    expect(
      (await probe.request('session/prompt', prompt('hi', 'claude:unbound')))
        .error?.message,
    ).toContain('/huabu claude');
    await probe.close();

    for (const threadId of ['acp-job-1234', 'capability-probe-1234']) {
      const job = start(
        { HUABU_THREAD_ID: threadId, HUABU_RFS_URL: RFS },
        async () => delivered,
        extra,
      );
      expect(
        (await job.request('session/prompt', prompt('title this'))).error
          ?.message,
      ).toContain('not attached');
      await job.close();
    }
    expect(launches).toHaveLength(0);
  });

  it('waits for the opening turn of a started session before relaying', async () => {
    const recordFile = join(claude.paths.sessionsDir, '4242.json');
    const READY_AFTER = 4;
    let sleeps = 0;
    const statusAtRelay: unknown[] = [];
    const relay: SpawnFn = async (command, args, options) => {
      const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
        status: string;
      };
      statusAtRelay.push(record.status, sleeps);
      return answering('after the opening turn')(command, args, options);
    };
    const acp = start({ HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS }, relay, {
      launch: launcher([], {
        onLaunch: async (launch) => {
          // Registered, but still busy with the opening prompt.
          await claude.writeSession(
            bgRecord({ cwd: launch.cwd, status: 'busy' }),
          );
          return backgrounded(CLI_ID.slice(0, 8));
        },
      }),
      cwd: workdir,
      spawnSleep: async () => {
        sleeps += 1;
        if (sleeps === READY_AFTER) {
          await claude.writeSession(bgRecord({ cwd: workdir }));
        }
      },
    });
    const response = await acp.request('session/prompt', prompt('hi'));
    expect(response.result).toEqual({ stopReason: 'end_turn' });
    expect(statusAtRelay).toEqual(['idle', READY_AFTER]);
    await acp.close();
  });

  describe('the per-thread start lock', () => {
    const lockFile = () => join(paths.threadsDir, `${THREAD}.lock`);

    async function startsDespite(lock: string, mtime?: Date) {
      await mkdir(paths.threadsDir, { recursive: true });
      await writeFile(lockFile(), lock);
      if (mtime) await utimes(lockFile(), mtime, mtime);
      const launches: Launch[] = [];
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('took over'),
        { launch: launcher(launches), cwd: workdir },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      await acp.close();
      return { response, launches };
    }

    it('is taken over by age even though its holder is alive', async () => {
      const { response, launches } = await startsDespite(
        JSON.stringify({
          pid: process.pid,
          at: Date.now() - 24 * 60 * 60 * 1000,
          token: 'old',
        }),
      );
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(launches).toHaveLength(1);
      expect(await readdir(paths.threadsDir)).toEqual([`${THREAD}.json`]);
    });

    it('is taken over by file age when its content is not a lock', async () => {
      const { response, launches } = await startsDespite(
        '{"pid": 12',
        new Date(Date.now() - 24 * 60 * 60 * 1000),
      );
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(launches).toHaveLength(1);
    });

    it('is waited for, then reported, while a live bridge holds a fresh one', async () => {
      const held = JSON.stringify({
        pid: process.pid,
        at: Date.now(),
        token: 'busy',
      });
      await mkdir(paths.threadsDir, { recursive: true });
      await writeFile(lockFile(), held);
      const launches: Launch[] = [];
      let sleeps = 0;
      const acp = start(
        {
          HUABU_THREAD_ID: THREAD,
          HUABU_RFS_URL: RFS,
          HUABU_BRIDGE_SPAWN_TIMEOUT: '2',
        },
        async () => delivered,
        {
          launch: launcher(launches),
          cwd: workdir,
          spawnSleep: async () => {
            sleeps += 1;
          },
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(response.error?.message).toContain(
        'Another bridge process is still starting a Claude session',
      );
      await acp.close();
      // 2s to register plus the 60s launch budget, polled every 500ms.
      expect(sleeps).toBe(125);
      expect(launches).toHaveLength(0);
      expect(await readFile(lockFile(), 'utf8')).toBe(held);
      expect(await readThread(THREAD, paths)).toBeNull();
    });
  });

  describe('a thread that was detached', () => {
    it('is refused instead of getting a new session', async () => {
      await writeThread(binding({ threadId: THREAD }), paths);
      const silentIo = { stdout: () => undefined, stderr: () => undefined };
      expect(
        await runDetach(
          { thread: THREAD },
          { env: readBridgeEnv({}), paths, ...silentIo },
        ),
      ).toBe(0);
      expect(await readThread(THREAD, paths)).toBeNull();

      const launches: Launch[] = [];
      const extra = { launch: launcher(launches), cwd: workdir };
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('never'),
        extra,
      );
      for (const response of [
        await acp.request('session/new', { cwd: workdir }),
        await acp.request('session/resume', { sessionId: PENDING }),
        await acp.request('session/prompt', prompt('hi')),
      ]) {
        expect(response.error?.message).toContain('it was detached');
        expect(response.error?.message).toContain('/huabu claude');
        expect([-32601, -32602, -32002]).not.toContain(response.error?.code);
      }
      await acp.close();
      expect(launches).toHaveLength(0);
      expect(await readThread(THREAD, paths)).toBeNull();

      // No command does this today, but a binding written for the thread
      // clears the mark.
      await bindThread();
      await writeThread(binding({ threadId: THREAD }), paths);
      expect(await isThreadDetached(THREAD, paths)).toBe(false);
      const attached = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('attached again'),
        extra,
      );
      expect(
        (await attached.request('session/prompt', prompt('hi'))).result,
      ).toEqual({ stopReason: 'end_turn' });
      await attached.close();
      expect(launches).toHaveLength(0);
    });

    it('still gets no session when detach runs while the bridge waits to start one', async () => {
      const lockFile = join(paths.threadsDir, `${THREAD}.lock`);
      await mkdir(paths.threadsDir, { recursive: true });
      await writeFile(
        lockFile,
        JSON.stringify({ pid: process.pid, at: Date.now(), token: 'busy' }),
      );
      const launches: Launch[] = [];
      let detached = false;
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('never'),
        {
          launch: launcher(launches),
          cwd: workdir,
          // The thread was unbound when the prompt arrived. While the bridge
          // waits for the lock, a session is attached and detached again.
          spawnSleep: async () => {
            if (detached) return;
            detached = true;
            await writeThread(binding({ threadId: THREAD }), paths);
            await runDetach(
              { thread: THREAD },
              {
                env: readBridgeEnv({}),
                paths,
                stdout: () => undefined,
                stderr: () => undefined,
              },
            );
            await rm(lockFile);
          },
        },
      );
      const response = await acp.request('session/prompt', prompt('hi'));
      expect(detached).toBe(true);
      expect(response.error?.message).toContain('it was detached');
      await acp.close();
      expect(launches).toHaveLength(0);
      expect(await readThread(THREAD, paths)).toBeNull();
    });
  });

  describe('a started session whose process is gone', () => {
    it('is resumed after repeated checks that it is really gone', async () => {
      await spawnedThread();
      const order: string[] = [];
      const launches: Launch[] = [];
      const launch = launcher(launches);
      const acp = start({ HUABU_THREAD_ID: THREAD }, answering('back'), {
        launch: async (...call) => {
          order.push('launch');
          return launch(...call);
        },
        cwd: workdir,
        spawnSleep: async () => {
          order.push('sleep');
        },
      });
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(launches.map((item) => item.args)).toEqual([
        ['--bg', '--resume', CLI_ID],
      ]);
      expect(order.slice(0, 4)).toEqual(['sleep', 'sleep', 'sleep', 'launch']);
      expect(updates(acp)[0]).toMatchObject({
        sessionUpdate: 'agent_thought_chunk',
        content: {
          text: expect.stringContaining('Resuming the Claude session'),
        },
      });
      await acp.close();

      // An attached session that is not running is never started by the bridge.
      await writeThread(binding({ threadId: 'attached' }), paths);
      await rm(join(claude.paths.sessionsDir, '4242.json'));
      const attached = start(
        { HUABU_THREAD_ID: 'attached', HUABU_BRIDGE_WAKE: 'off' },
        async () => delivered,
        { launch: launcher(launches), cwd: workdir },
      );
      expect(
        (await attached.request('session/prompt', prompt('hi'))).error?.message,
      ).toContain('not running');
      await attached.close();
      expect(launches).toHaveLength(1);
    });

    it('is not resumed when one read missed a session that is running', async () => {
      await spawnedThread();
      const launches: Launch[] = [];
      let sleeps = 0;
      const acp = start({ HUABU_THREAD_ID: THREAD }, answering('still me'), {
        launch: launcher(launches),
        cwd: workdir,
        spawnSleep: async () => {
          sleeps += 1;
          // The record is readable again on the last check.
          if (sleeps === 3) await claude.writeSession(bgRecord());
        },
      });
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(launches).toHaveLength(0);
      expect(
        updates(acp).some((update) =>
          JSON.stringify(update).includes('Resuming'),
        ),
      ).toBe(false);
      await acp.close();
    });

    it('is not resumed with HUABU_BRIDGE_SPAWN=off', async () => {
      await spawnedThread();
      const launches: Launch[] = [];
      let relays = 0;
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_BRIDGE_SPAWN: 'off' },
        async () => {
          relays += 1;
          return delivered;
        },
        { launch: launcher(launches), cwd: workdir },
      );
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.error?.message).toContain('HUABU_BRIDGE_SPAWN is off');
      expect(response.error?.message).toContain(
        `claude --bg --resume ${CLI_ID}`,
      );
      expect(response.error?.message).not.toContain('Claude Desktop');
      await acp.close();
      expect(launches).toHaveLength(0);
      expect(relays).toBe(0);
      expect(await readThread(THREAD, paths)).toMatchObject({ spawned: true });

      // A running one is still served: nothing has to be started for it.
      await claude.writeSession(bgRecord());
      const live = start(
        { HUABU_THREAD_ID: THREAD, HUABU_BRIDGE_SPAWN: 'off' },
        answering('running'),
        { launch: launcher(launches), cwd: workdir },
      );
      expect(
        (await live.request('session/prompt', prompt('hi', BOUND))).result,
      ).toEqual({ stopReason: 'end_turn' });
      await live.close();
      expect(launches).toHaveLength(0);
    });

    it('follows the session when the CLI resumes it under another id', async () => {
      await spawnedThread();
      const otherTranscript = join(
        claude.paths.projectsDir,
        '-tmp-project',
        `${OTHER_CLI}.jsonl`,
      );
      await writeFile(otherTranscript, '');
      const cli: (readonly string[])[] = [];
      const relay: SpawnFn = async (_command, _args, options) => {
        expect(options.stdin).toContain('/tmp/cc-socks/4343.sock');
        await appendLines(
          otherTranscript,
          peerUserLine(noteOf(options.stdin), 'auto'),
          assistantLine(textBlock('resumed elsewhere'), 'end_turn'),
          stopHookLine(),
        );
        return sent(options.stdin);
      };
      const acp = start({ HUABU_THREAD_ID: THREAD }, relay, {
        launch: launcher([], {
          cli,
          onLaunch: async () => {
            await claude.writeSession(
              bgRecord({
                pid: 4343,
                sessionId: OTHER_CLI,
                messagingSocketPath: '/tmp/cc-socks/4343.sock',
              }),
            );
            return backgrounded(OTHER_CLI.slice(0, 8));
          },
        }),
        cwd: workdir,
      });
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(lastText(acp)).toBe('resumed elsewhere');
      await acp.close();
      expect(await readThread(THREAD, paths)).toMatchObject({
        cliSessionId: OTHER_CLI,
        spawned: true,
      });
      // The new session is the bound one now: it must not be stopped.
      expect(cli).toEqual([]);
    });

    it('drops the copy when the bound session turns out to be running', async () => {
      await spawnedThread();
      const cli: (readonly string[])[] = [];
      const acp = start({ HUABU_THREAD_ID: THREAD }, answering('original'), {
        launch: launcher([], {
          cli,
          onLaunch: async () => {
            // The CLI found the session running and started a copy of it.
            await claude.writeSession(bgRecord());
            await claude.writeSession(
              bgRecord({
                pid: 4343,
                sessionId: OTHER_CLI,
                messagingSocketPath: '/tmp/cc-socks/4343.sock',
              }),
            );
            return backgrounded(OTHER_CLI.slice(0, 8));
          },
        }),
        cwd: workdir,
      });
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(lastText(acp)).toBe('original');
      await acp.close();
      expect(cli).toEqual([
        ['stop', 'bbbbbbbb'],
        ['rm', 'bbbbbbbb'],
      ]);
      expect(await readThread(THREAD, paths)).toMatchObject({
        cliSessionId: CLI_ID,
      });
    });
  });

  describe('session/cancel while the session is being started or resumed', () => {
    function gated(launch: SpawnFn) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const running = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const slow: SpawnFn = async (...call) => {
        entered();
        await gate;
        return launch(...call);
      };
      return { slow, release, running };
    }

    const cancel = (acp: Harness, sessionId: string) =>
      acp.send({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId },
      });

    it('ends the prompt at once, relays nothing and still binds the started session', async () => {
      const launches: Launch[] = [];
      const cli: (readonly string[])[] = [];
      const { slow, release, running } = gated(launcher(launches, { cli }));
      let relays = 0;
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        async () => {
          relays += 1;
          return delivered;
        },
        { launch: slow, cwd: workdir },
      );
      const pending = acp.request('session/prompt', prompt('hi'));
      await running;
      cancel(acp, PENDING);
      // Answered while the launcher is still running.
      expect((await pending).result).toEqual({ stopReason: 'cancelled' });
      expect(lastText(acp)).toContain('nothing reached the Claude session');
      expect(await readThread(THREAD, paths)).toBeNull();

      release();
      await acp.close();
      expect(relays).toBe(0);
      expect(cli).toEqual([]);
      expect(await readThread(THREAD, paths)).toMatchObject({
        cliSessionId: CLI_ID,
        spawned: true,
      });
      expect(await readdir(paths.threadsDir)).toEqual([`${THREAD}.json`]);

      // The next message goes to that session instead of starting another.
      const next = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        answering('bound'),
        { launch: launcher(launches), cwd: workdir },
      );
      expect(
        (await next.request('session/prompt', prompt('again'))).result,
      ).toEqual({ stopReason: 'end_turn' });
      await next.close();
      expect(launches).toHaveLength(1);
    });

    it('ends the prompt at once while a session is being resumed', async () => {
      await spawnedThread();
      const launches: Launch[] = [];
      const { slow, release, running } = gated(launcher(launches));
      let relays = 0;
      const acp = start(
        { HUABU_THREAD_ID: THREAD },
        async () => {
          relays += 1;
          return delivered;
        },
        { launch: slow, cwd: workdir },
      );
      const pending = acp.request('session/prompt', prompt('hi', BOUND));
      await running;
      cancel(acp, BOUND);
      expect((await pending).result).toEqual({ stopReason: 'cancelled' });
      release();
      await acp.close();
      expect(relays).toBe(0);
      expect(launches.map((item) => item.args)).toEqual([
        ['--bg', '--resume', CLI_ID],
      ]);
      expect(await readThread(THREAD, paths)).toMatchObject({
        cliSessionId: CLI_ID,
      });
    });

    it('starts nothing when the cancel arrives while another bridge holds the lock', async () => {
      await mkdir(paths.threadsDir, { recursive: true });
      await writeFile(
        join(paths.threadsDir, `${THREAD}.lock`),
        JSON.stringify({ pid: process.pid, at: Date.now(), token: 'busy' }),
      );
      const launches: Launch[] = [];
      let waiting!: () => void;
      const blocked = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_RFS_URL: RFS },
        async () => delivered,
        {
          launch: launcher(launches),
          cwd: workdir,
          spawnSleep: async () => {
            waiting();
            await new Promise((resolve) => setTimeout(resolve, 5));
          },
        },
      );
      const pending = acp.request('session/prompt', prompt('hi'));
      await blocked;
      cancel(acp, PENDING);
      expect((await pending).result).toEqual({ stopReason: 'cancelled' });
      await rm(join(paths.threadsDir, `${THREAD}.lock`));
      await acp.close();
      expect(launches).toHaveLength(0);
      expect(await readThread(THREAD, paths)).toBeNull();
    });
  });

  describe('what the chat box says about a started session', () => {
    const ATTACH = `claude attach ${CLI_ID.slice(0, 8)}`;

    async function runningSpawnedThread() {
      await spawnedThread();
      await claude.writeSession(bgRecord());
    }

    const working: SpawnFn = async (_command, _args, options) => {
      await appendLines(
        claude.transcriptPath,
        peerUserLine(noteOf(options.stdin)),
        assistantLine(textBlock('working on it'), 'tool_use'),
      );
      return sent(options.stdin);
    };

    it('points at claude attach, not the desktop app, when the turn times out', async () => {
      await runningSpawnedThread();
      const acp = start(
        { HUABU_THREAD_ID: THREAD, HUABU_BRIDGE_TURN_TIMEOUT: '0.1' },
        working,
      );
      const response = await acp.request('session/prompt', prompt('hi', BOUND));
      expect(response.result).toEqual({ stopReason: 'end_turn' });
      expect(lastText(acp)).toContain('Stopped waiting');
      expect(lastText(acp)).toContain(ATTACH);
      expect(lastText(acp)).toContain('claude agents');
      expect(lastText(acp)).not.toContain('Claude Desktop');
      await acp.close();
    });

    it('points at claude attach when following the turn is cancelled', async () => {
      await runningSpawnedThread();
      const acp = start({ HUABU_THREAD_ID: THREAD }, working);
      const pending = acp.request('session/prompt', prompt('hi', BOUND));
      await acp.waitFor(
        (message) =>
          message.params?.update.sessionUpdate === 'agent_message_chunk',
      );
      acp.send({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: BOUND },
      });
      expect((await pending).result).toEqual({ stopReason: 'cancelled' });
      expect(lastText(acp)).toContain('cannot be interrupted');
      expect(lastText(acp)).toContain(ATTACH);
      expect(lastText(acp)).not.toContain('Claude Desktop');
      await acp.close();
    });

    it('points at claude attach when the message is held or its delivery is unknown', async () => {
      await runningSpawnedThread();
      const held = start(
        { HUABU_THREAD_ID: THREAD, HUABU_BRIDGE_ANCHOR_TIMEOUT: '0.05' },
        async (_command, _args, options) => sent(options.stdin),
      );
      const heldMessage = (
        await held.request('session/prompt', prompt('hi', BOUND))
      ).error?.message;
      expect(heldMessage).toContain('held for approval');
      expect(heldMessage).toContain(ATTACH);
      expect(heldMessage).not.toContain('Claude Desktop');
      await held.close();

      const unknown = start(
        { HUABU_THREAD_ID: THREAD, HUABU_BRIDGE_WAKE: 'off' },
        async () => ({ ...delivered, code: null, timedOut: true }),
      );
      const unknownMessage = (
        await unknown.request('session/prompt', prompt('hi', BOUND))
      ).error?.message;
      expect(unknownMessage).toContain('could not be confirmed');
      expect(unknownMessage).toContain(ATTACH);
      expect(unknownMessage).not.toContain('Claude Desktop');
      await unknown.close();
    });
  });
});
