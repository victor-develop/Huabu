// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  matchExternalLinkHref,
  parseExternalLinkSchemes,
} from './external-link.js';

const CLAUDE =
  'claude://claude.ai/epitaxy/local_036be4a4-e2bf-42a8-8cbd-814da4890692';
const SLACK = 'slack://channel?team=T0000&id=C0000';

describe('parseExternalLinkSchemes', () => {
  it('falls back to the defaults only when nothing is configured', () => {
    expect(parseExternalLinkSchemes(undefined)).toEqual(['claude', 'slack']);
    expect(parseExternalLinkSchemes('')).toEqual([]);
    expect(parseExternalLinkSchemes('  ')).toEqual([]);
  });

  it('normalizes separators, case, trailing colons and duplicates', () => {
    expect(
      parseExternalLinkSchemes(' Claude, slack://  vscode: claude\tobsidian'),
    ).toEqual(['claude', 'slack', 'vscode', 'obsidian']);
  });

  it('drops malformed and never-configurable schemes', () => {
    expect(
      parseExternalLinkSchemes(
        'javascript,data,vbscript,file,blob,about,http,https,ws,chrome,intent,ms-msdt,search-ms,web+x,1abc,a b,sla/ck,*,zoommtg',
      ),
    ).toEqual(['a', 'b', 'zoommtg']);
  });
});

describe('matchExternalLinkHref', () => {
  const allowed = ['claude', 'slack'];

  it('accepts links of an allowed scheme verbatim', () => {
    expect(matchExternalLinkHref(CLAUDE, allowed)).toBe(CLAUDE);
    expect(matchExternalLinkHref(SLACK, allowed)).toBe(SLACK);
    expect(matchExternalLinkHref('SLACK://open', allowed)).toBe('SLACK://open');
  });

  it.each([
    null,
    undefined,
    42,
    '',
    'slack',
    '/relative',
    '#fragment',
    ` ${SLACK}`,
    `${SLACK}\n`,
    'sla\tck://open',
    'slack\u200b://open',
    'java\tscript:alert(1)',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/hosts',
    'https://example.com',
    'vscode://file/tmp/a',
    `slack://${'a'.repeat(2048)}`,
  ])('rejects anything else: %s', (raw) => {
    expect(matchExternalLinkHref(raw, allowed)).toBeNull();
  });

  it('never admits a forbidden scheme, whatever the allowed list says', () => {
    const hostile = ['javascript', 'data', 'file', 'https', 'slack'];
    expect(matchExternalLinkHref('javascript:alert(1)', hostile)).toBeNull();
    expect(matchExternalLinkHref('data:text/html,hi', hostile)).toBeNull();
    expect(matchExternalLinkHref('file:///etc/hosts', hostile)).toBeNull();
    expect(matchExternalLinkHref('https://example.com', hostile)).toBeNull();
    expect(matchExternalLinkHref(SLACK, hostile)).toBe(SLACK);
  });

  it('allows nothing when the list is empty', () => {
    expect(matchExternalLinkHref(CLAUDE, [])).toBeNull();
  });
});
