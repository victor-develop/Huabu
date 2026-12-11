// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  assistantLine,
  CLI_ID,
  fakeClaudeDir,
  HOST_ID,
  humanUserLine,
  jsonl,
  peerUserLine,
  sessionRecord,
  textBlock,
  toolResultLine,
} from './fixtures.js';
import {
  currentSessionFromEnv,
  findTranscriptPath,
  listLiveSessions,
  readLastPermissionMode,
  resolveLiveSession,
  resolveRelayPermissionMode,
  toCliPermissionMode,
} from '../src/claude/sessions.js';
import { readBridgeEnv } from '../src/env.js';

import type { FakeClaude } from './fixtures.js';
import type { SessionDeps } from '../src/claude/sessions.js';

let claude: FakeClaude;
let deps: SessionDeps;

beforeEach(async () => {
  claude = await fakeClaudeDir();
  deps = { paths: claude.paths, isPidAlive: (pid) => pid !== 9999 };
});
afterEach(async () => {
  await claude.cleanup();
});

describe('listLiveSessions', () => {
  it('returns live sessions and skips dead, malformed and unsafe entries', async () => {
    await claude.writeSession(sessionRecord());
    await claude.writeSession(sessionRecord({ pid: 9999 }));
    await claude.writeSession(
      sessionRecord({ pid: 4300, messagingSocketPath: '/tmp/a"; rm -rf' }),
    );
    await claude.writeSession(
      sessionRecord({ pid: 4301, messagingSocketPath: '/tmp/../etc/x.sock' }),
    );
    await claude.writeSession(sessionRecord({ pid: 4302, sessionId: '../x' }));
    await writeFile(join(claude.paths.sessionsDir, '4303.json'), '{broken');
    await writeFile(join(claude.paths.sessionsDir, '4304.abc.key'), 'secret');

    expect(await listLiveSessions(deps)).toEqual([
      {
        pid: 4242,
        cliSessionId: CLI_ID,
        hostSessionId: HOST_ID,
        socketPath: '/tmp/cc-socks/4242.sock',
        cwd: '/tmp/project',
        name: 'Session',
        status: 'idle',
        entrypoint: 'claude-desktop',
        kind: 'interactive',
      },
    ]);
  });

  it('returns nothing when the sessions directory is missing', async () => {
    await claude.cleanup();
    expect(await listLiveSessions(deps)).toEqual([]);
  });

  it('keeps plain CLI sessions without a host id', async () => {
    await claude.writeSession(
      sessionRecord({ hostSessionId: undefined, status: 'weird' }),
    );
    const [session] = await listLiveSessions(deps);
    expect(session?.hostSessionId).toBeNull();
    expect(session?.status).toBe('unknown');
  });
});

describe('resolveLiveSession', () => {
  it('matches by host id or CLI id and rejects invalid ids', async () => {
    await claude.writeSession(sessionRecord());
    expect((await resolveLiveSession(HOST_ID, deps))?.pid).toBe(4242);
    expect((await resolveLiveSession(CLI_ID, deps))?.pid).toBe(4242);
    expect(await resolveLiveSession('local_other', deps)).toBeNull();
    expect(await resolveLiveSession('../../etc', deps)).toBeNull();
  });

  it('prefers the most recently updated record of a session', async () => {
    await claude.writeSession(
      sessionRecord({ pid: 1000, updatedAt: 1_700_000_000_000 }),
    );
    await claude.writeSession(
      sessionRecord({
        pid: 999,
        messagingSocketPath: '/tmp/cc-socks/999.sock',
        updatedAt: 1_800_000_000_000,
      }),
    );
    expect((await resolveLiveSession(HOST_ID, deps))?.pid).toBe(999);
  });

  it('identifies the current session from the environment', async () => {
    await claude.writeSession(sessionRecord());
    const env = readBridgeEnv({ CLAUDE_CODE_SESSION_ID: CLI_ID });
    expect((await currentSessionFromEnv(env, deps))?.hostSessionId).toBe(
      HOST_ID,
    );
    expect(await currentSessionFromEnv(readBridgeEnv({}), deps)).toBeNull();
  });
});

describe('findTranscriptPath', () => {
  it('finds the transcript by file name across project dirs', async () => {
    expect(await findTranscriptPath(CLI_ID, deps)).toBe(claude.transcriptPath);
    expect(await findTranscriptPath('missing-id', deps)).toBeNull();
    expect(await findTranscriptPath('../secrets', deps)).toBeNull();
  });
});

describe('permission mode', () => {
  it('reads the last non-sidechain user permission mode', async () => {
    await writeFile(
      claude.transcriptPath,
      jsonl(
        humanUserLine('first', 'default'),
        assistantLine(textBlock('ok'), 'end_turn'),
        peerUserLine('note', 'acceptEdits'),
        { ...humanUserLine('side', 'plan'), isSidechain: true },
        toolResultLine('toolu_1', 'done'),
      ) + '{"type":"user","permissionMode":"pl',
    );
    expect(await readLastPermissionMode(claude.transcriptPath)).toBe(
      'acceptEdits',
    );
  });

  it('scans back across chunk boundaries of a large transcript', async () => {
    const filler = assistantLine(textBlock('x'.repeat(2000)), 'tool_use');
    await writeFile(
      claude.transcriptPath,
      jsonl(humanUserLine('first', 'plan'), ...Array(400).fill(filler)),
    );
    expect(await readLastPermissionMode(claude.transcriptPath)).toBe('plan');
  });

  it('returns null for a missing or mode-less transcript', async () => {
    expect(await readLastPermissionMode('/nonexistent/file.jsonl')).toBeNull();
    expect(await readLastPermissionMode(claude.transcriptPath)).toBeNull();
  });

  it('maps transcript modes to CLI choices', () => {
    expect(toCliPermissionMode('bypassPermissions')).toBe('bypassPermissions');
    expect(toCliPermissionMode('default')).toBe('manual');
    expect(toCliPermissionMode('acceptEdits')).toBe('acceptEdits');
    expect(toCliPermissionMode('something-new')).toBeNull();
    expect(toCliPermissionMode(null)).toBeNull();
  });

  it('prefers the env override, then the transcript, then auto', async () => {
    await writeFile(claude.transcriptPath, jsonl(humanUserLine('hi', 'plan')));
    const override = readBridgeEnv({ HUABU_BRIDGE_PERMISSION_MODE: 'dontAsk' });
    const plain = readBridgeEnv({});
    expect(
      await resolveRelayPermissionMode(override, claude.transcriptPath),
    ).toBe('dontAsk');
    expect(await resolveRelayPermissionMode(plain, claude.transcriptPath)).toBe(
      'plan',
    );
    expect(await resolveRelayPermissionMode(plain, null)).toBe('auto');
  });
});
