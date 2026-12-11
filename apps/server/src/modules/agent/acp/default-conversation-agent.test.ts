// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { resolveDefaultConversationProfileId } from './default-conversation-agent.js';

const visible = [
  { id: 'p-copilot', alias: 'GitHub Copilot' },
  { id: 'p-claude', alias: 'Claude Desktop session' },
  { id: 'p-dup-1', alias: 'Twin' },
  { id: 'p-dup-2', alias: 'twin' },
];

const all = () => true;

describe('resolveDefaultConversationProfileId', () => {
  it('returns null when nothing is configured', () => {
    expect(resolveDefaultConversationProfileId(undefined, visible, all)).toBe(
      null,
    );
    expect(resolveDefaultConversationProfileId('   ', visible, all)).toBe(null);
  });

  it('matches a Profile id exactly', () => {
    expect(resolveDefaultConversationProfileId('p-claude', visible, all)).toBe(
      'p-claude',
    );
  });

  it('matches an alias regardless of case and surrounding spaces', () => {
    expect(
      resolveDefaultConversationProfileId(
        '  claude desktop SESSION ',
        visible,
        all,
      ),
    ).toBe('p-claude');
  });

  it('prefers an id over an alias with the same text', () => {
    expect(
      resolveDefaultConversationProfileId(
        'p-claude',
        [{ id: 'other', alias: 'p-claude' }, ...visible],
        all,
      ),
    ).toBe('p-claude');
  });

  it('resolves to nothing when the alias is ambiguous or unknown', () => {
    expect(resolveDefaultConversationProfileId('twin', visible, all)).toBe(
      null,
    );
    expect(resolveDefaultConversationProfileId('Gemini', visible, all)).toBe(
      null,
    );
  });

  it('resolves to nothing while the named Profile is not selectable', () => {
    const offline = (id: string) => id !== 'p-claude';
    expect(
      resolveDefaultConversationProfileId('p-claude', visible, offline),
    ).toBe(null);
    expect(
      resolveDefaultConversationProfileId(
        'Claude Desktop session',
        visible,
        offline,
      ),
    ).toBe(null);
  });

  it('keeps a shared alias ambiguous while only one twin is selectable', () => {
    expect(
      resolveDefaultConversationProfileId(
        'twin',
        visible,
        (id) => id === 'p-dup-1',
      ),
    ).toBe(null);
  });
});
