// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  buildOpeningPrompt,
  buildResumeArgs,
  buildStartArgs,
  inspectHint,
  isChatThread,
  isJobId,
  parseRfsUrl,
  sessionEnv,
  sessionName,
} from '../src/claude/spawn.js';

describe('parseRfsUrl', () => {
  it('reads the origin and the Space with or without a Workspace scope', () => {
    expect(parseRfsUrl('http://127.0.0.1:3001/api/rfs/w/ws%201/c%2F1')).toEqual(
      { origin: 'http://127.0.0.1:3001', canvasId: 'c/1' },
    );
    expect(parseRfsUrl('https://huabu.test/api/rfs/canvas-1')).toEqual({
      origin: 'https://huabu.test',
      canvasId: 'canvas-1',
    });
  });

  it('rejects anything else', () => {
    for (const value of [
      null,
      '',
      'not a url',
      'file:///api/rfs/c1',
      'http://127.0.0.1:3001/api/other/c1',
      'http://127.0.0.1:3001/api/rfs',
      'http://127.0.0.1:3001/api/rfs/w/ws-1',
      'http://127.0.0.1:3001/api/rfs/%E0%A4%A',
    ]) {
      expect(parseRfsUrl(value)).toBeNull();
    }
  });
});

describe('session start arguments', () => {
  it('carries a permission mode only when the bridge settings name a known one', () => {
    expect(
      buildStartArgs({
        name: 'n',
        prompt: 'p',
        permissionMode: 'bypassPermissions',
      }),
    ).toEqual([
      '--bg',
      '-n',
      'n',
      '--permission-mode',
      'bypassPermissions',
      'p',
    ]);
    for (const permissionMode of [null, undefined, '--resume' as never]) {
      expect(
        buildStartArgs({ name: 'n', prompt: 'p', permissionMode }),
      ).toEqual(['--bg', '-n', 'n', 'p']);
    }
  });

  it('carries no permission mode by default, and resume never carries one', () => {
    expect(buildStartArgs({ name: 'n', prompt: 'p' })).toEqual([
      '--bg',
      '-n',
      'n',
      'p',
    ]);
    expect(buildResumeArgs('abc')).toEqual(['--bg', '--resume', 'abc']);
  });

  it('cuts the session name to the first 24 characters of the thread id', () => {
    const uuid = '0195c1f2-aaaa-bbbb-cccc-0123456789ab';
    expect(sessionName(uuid)).toBe('Huabu node 0195c1f2-aaaa-bbbb-cccc-');
    expect(sessionName('short')).toBe('Huabu node short');
  });

  it('points the session at the skill file and names the thread', () => {
    const prompt = buildOpeningPrompt({
      threadId: 't-1',
      shimPath: '/home/bin/huabu-claude-bridge',
      skillFile: '/repo/SKILL.md',
    });
    expect(prompt.startsWith('You are')).toBe(true);
    expect(prompt).toContain('Read /repo/SKILL.md now');
    expect(prompt).toContain('/home/bin/huabu-claude-bridge rfs --thread t-1');
    expect(prompt).toContain('exec --thread t-1 --');
    expect(prompt).toContain('permission prompt');
  });
});

describe('guards', () => {
  it('strips Huabu credentials and the calling session identity', () => {
    expect(
      sessionEnv({
        PATH: '/bin',
        HUABU_RFS_TOKEN: 'a',
        HUABU_RFS_URL: 'b',
        HUABU_THREAD_ID: 'c',
        AGENTLET_TOKEN: 'd',
        CLAUDE_CODE_SESSION_ID: 'e',
        HUABU_BRIDGE_CLAUDE: '/opt/claude',
      }),
    ).toEqual({ PATH: '/bin', HUABU_BRIDGE_CLAUDE: '/opt/claude' });
  });

  it('accepts only the 8 hex chars the CLI prints as a job id', () => {
    expect(isJobId('0a1b2c3d')).toBe(true);
    for (const value of [
      '',
      '0a1b2c3',
      '0a1b2c3d4',
      '0A1B2C3D',
      '--force!',
      'cli-gone',
    ]) {
      expect(isJobId(value)).toBe(false);
    }
  });

  it('says how to open a started session, without an id that is not a job id', () => {
    const hint = inspectHint('0a1b2c3d-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(hint).toContain('`claude attach 0a1b2c3d`');
    expect(hint).toContain('`claude agents`');
    expect(hint).toContain('not in the Claude desktop app');
    const vague = inspectHint('--force-anything');
    expect(vague).toContain('`claude agents`');
    expect(vague).not.toContain('claude attach');
    expect(vague).not.toContain('--force');
  });

  it('treats job and probe threads as not a chat', () => {
    expect(isChatThread('0195c1f2-thread')).toBe(true);
    expect(isChatThread('acp-job-0195c1f2')).toBe(false);
    expect(isChatThread('capability-probe-0195c1f2')).toBe(false);
    expect(isChatThread('../x')).toBe(false);
  });
});
