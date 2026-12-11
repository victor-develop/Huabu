// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { externalLinkSchemeOf, matchExternalLinkHref } from '@huabu/shared';

import { isElectron } from '@/hooks/useElectron';

/**
 * Carries a link to another application on an anchor whose real `href` the
 * editor has emptied, so it can only be followed through
 * {@link openExternalAppLink} and never by native navigation.
 */
export const EXTERNAL_APP_LINK_ATTRIBUTE = 'data-external-app-link';

let allowedSchemes: readonly string[] = [];

/** The Server's list; the Workspace store keeps it current. */
export function setExternalLinkSchemes(schemes: readonly string[]): void {
  allowedSchemes = schemes;
}

/**
 * `href` when it may be marked as a link to another application. The allowed
 * list is not consulted here: a document can render before, or outlive, the
 * list it was rendered under, so the list is checked when the link is opened.
 */
export function externalAppLinkCandidate(href: unknown): string | null {
  return externalLinkSchemeOf(href) ? (href as string) : null;
}

/** `href` when the Server allows its scheme right now (`claude:`, `slack:`, …). */
export function parseExternalAppHref(
  href: string | null | undefined,
): string | null {
  return matchExternalLinkHref(href, allowedSchemes);
}

/** Hands the link to the operating system; the page itself stays. */
export function openExternalAppLink(href: string | null | undefined): boolean {
  const externalHref = parseExternalAppHref(href);
  // The desktop shell owns navigation and only forwards HTTP(S).
  if (!externalHref || isElectron()) return false;
  window.location.assign(externalHref);
  return true;
}
