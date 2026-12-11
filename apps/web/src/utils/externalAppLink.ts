// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { matchExternalLinkHref } from '@huabu/shared';

import { isElectron } from '@/hooks/useElectron';
import { useWorkspaceStore } from '@/store/workspaceStore';

/**
 * Carries a validated link to another application on an anchor whose real
 * `href` the editor has emptied, so it can only be followed through
 * {@link openExternalAppLink} and never by native navigation.
 */
export const EXTERNAL_APP_LINK_ATTRIBUTE = 'data-external-app-link';

/** `href` when the Server allows its scheme (`claude:`, `slack:`, …). */
export function parseExternalAppHref(
  href: string | null | undefined,
): string | null {
  const schemes =
    useWorkspaceStore.getState().capabilities?.externalLinkSchemes;
  return schemes?.length ? matchExternalLinkHref(href, schemes) : null;
}

/** Hands the link to the operating system; the page itself stays. */
export function openExternalAppLink(href: string | null | undefined): boolean {
  const externalHref = parseExternalAppHref(href);
  // The desktop shell owns navigation and only forwards HTTP(S).
  if (!externalHref || isElectron()) return false;
  window.location.assign(externalHref);
  return true;
}
