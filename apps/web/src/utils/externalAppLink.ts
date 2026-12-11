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
  allowedSchemes = Array.isArray(schemes)
    ? schemes.filter((scheme) => typeof scheme === 'string')
    : [];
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

// Long enough for the person to answer the browser's "open this application?" prompt.
const LAUNCH_FRAME_LIFETIME_MS = 60_000;

/**
 * Hands the link to the operating system from a throwaway frame. Navigating
 * the page itself would run its unload handlers, and a browser without a
 * handler for the scheme would replace the page with an error.
 */
export function openExternalAppLink(href: string | null | undefined): boolean {
  const externalHref = parseExternalAppHref(href);
  // The desktop shell owns navigation and only forwards HTTP(S).
  if (!externalHref || isElectron()) return false;
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = externalHref;
  document.body.appendChild(frame);
  window.setTimeout(() => frame.remove(), LAUNCH_FRAME_LIFETIME_MS);
  return true;
}
