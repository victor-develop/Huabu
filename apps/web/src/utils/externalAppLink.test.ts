// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkspaceStore } from '@/store/workspaceStore';

import {
  externalAppLinkCandidate,
  openExternalAppLink,
  parseExternalAppHref,
} from './externalAppLink';

const CLAUDE =
  'claude://claude.ai/epitaxy/local_036be4a4-e2bf-42a8-8cbd-814da4890692';

function allow(externalLinkSchemes: string[] | undefined): void {
  useWorkspaceStore.setState({
    capabilities: {
      canChangeWorkspace: true,
      nativePicker: false,
      ...(externalLinkSchemes ? { externalLinkSchemes } : {}),
    },
  });
}

const initialCapabilities = useWorkspaceStore.getState().capabilities;
beforeEach(() => allow(['claude', 'slack']));
afterEach(() => {
  vi.unstubAllGlobals();
  useWorkspaceStore.setState({ capabilities: initialCapabilities });
});

describe('links to other applications', () => {
  it('accepts only the schemes the Server allows', () => {
    expect(parseExternalAppHref(CLAUDE)).toBe(CLAUDE);
    expect(parseExternalAppHref('slack://open')).toBe('slack://open');
    expect(parseExternalAppHref('vscode://file/tmp/a')).toBeNull();
    expect(parseExternalAppHref('javascript:alert(1)')).toBeNull();
  });

  it('allows nothing on an older Server or before capabilities load', () => {
    allow(undefined);
    expect(parseExternalAppHref(CLAUDE)).toBeNull();
    useWorkspaceStore.setState({ capabilities: null });
    expect(parseExternalAppHref(CLAUDE)).toBeNull();
  });

  it('marks a candidate by shape alone and leaves the allowed list to open time', () => {
    expect(externalAppLinkCandidate('vscode://file/tmp/a')).toBe(
      'vscode://file/tmp/a',
    );
    expect(externalAppLinkCandidate('javascript:alert(1)')).toBeNull();
    expect(externalAppLinkCandidate('https://example.com')).toBeNull();
    expect(externalAppLinkCandidate('#node-1')).toBeNull();
  });

  it('never follows a script scheme even if the Server lists it', () => {
    allow(['javascript', 'data', 'claude']);
    expect(parseExternalAppHref('javascript:alert(1)')).toBeNull();
    expect(parseExternalAppHref('data:text/html,hi')).toBeNull();
  });

  it('opens an allowed link in place and nothing else', () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    expect(openExternalAppLink('javascript:alert(1)')).toBe(false);
    expect(openExternalAppLink('https://example.com')).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(openExternalAppLink(CLAUDE)).toBe(true);
    expect(assign).toHaveBeenCalledExactlyOnceWith(CLAUDE);
  });
});
