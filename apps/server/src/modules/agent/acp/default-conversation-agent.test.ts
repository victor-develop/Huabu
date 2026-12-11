// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { resolveDefaultConversationProfileId } from './default-conversation-agent.js';

const selectable = [
  { id: 'p-copilot', alias: 'GitHub Copilot' },
  { id: 'p-claude', alias: 'Claude Desktop session' },
  { id: 'p-dup-1', alias: 'Twin' },
  { id: 'p-dup-2', alias: 'twin' },
];

describe('resolveDefaultConversationProfileId', () => {
  it('returns null when nothing is configured', () => {
    expect(resolveDefaultConversationProfileId(undefined, selectable)).toBe(
      null,
    );
    expect(resolveDefaultConversationProfileId('   ', selectable)).toBe(null);
  });

  it('matches a Profile id exactly', () => {
    expect(resolveDefaultConversationProfileId('p-claude', selectable)).toBe(
      'p-claude',
    );
  });

  it('matches an alias regardless of case and surrounding spaces', () => {
    expect(
      resolveDefaultConversationProfileId(
        '  claude desktop SESSION ',
        selectable,
      ),
    ).toBe('p-claude');
  });

  it('prefers an id over an alias with the same text', () => {
    expect(
      resolveDefaultConversationProfileId('p-claude', [
        { id: 'other', alias: 'p-claude' },
        ...selectable,
      ]),
    ).toBe('p-claude');
  });

  it('resolves to nothing when the alias is ambiguous or unknown', () => {
    expect(resolveDefaultConversationProfileId('twin', selectable)).toBe(null);
    expect(resolveDefaultConversationProfileId('Gemini', selectable)).toBe(
      null,
    );
  });
});
