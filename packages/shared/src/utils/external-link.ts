// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Used when the operator configures nothing. */
export const DEFAULT_EXTERNAL_LINK_SCHEMES: readonly string[] = [
  'claude',
  'slack',
];

const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;
const MAX_HREF_LENGTH = 2048;

/**
 * Never configurable: schemes that run script or read local or
 * browser-internal content in the page's own context, the web schemes that
 * have a navigation boundary of their own, and operating-system handlers
 * known to act on hostile input.
 */
const FORBIDDEN_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'vbscript',
  'data',
  'blob',
  'file',
  'filesystem',
  'about',
  'view-source',
  'jar',
  'resource',
  'chrome',
  'chrome-extension',
  'moz-extension',
  'devtools',
  'http',
  'https',
  'ws',
  'wss',
  'intent',
  'search',
  'search-ms',
  'ms-msdt',
  'ms-officecmd',
  'ms-appinstaller',
]);

export function isConfigurableExternalLinkScheme(scheme: string): boolean {
  return (
    SCHEME.test(scheme) &&
    !FORBIDDEN_SCHEMES.has(scheme) &&
    !scheme.startsWith('web+')
  );
}

/**
 * Reads the operator's comma- or space-separated scheme list. `undefined`
 * means not configured, which yields the defaults; an empty value allows none.
 * Entries that are malformed or never configurable are dropped.
 */
export function parseExternalLinkSchemes(
  configured: string | undefined,
): string[] {
  if (configured === undefined) return [...DEFAULT_EXTERNAL_LINK_SCHEMES];
  const schemes = configured
    .split(/[\s,]+/)
    .map((entry) => entry.toLowerCase().replace(/:(\/\/)?$/, ''))
    .filter(isConfigurableExternalLinkScheme);
  return [...new Set(schemes)];
}

/** Browsers skip these while reading a scheme, which lets one hide another. */
function hasIgnoredCharacter(href: string): boolean {
  for (const char of href) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code <= 0x20 ||
      (code >= 0x7f && code <= 0xa0) ||
      (code >= 0x200b && code <= 0x200d) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff
    )
      return true;
  }
  return false;
}

/**
 * The scheme of `href` when it could be a link to another application: well
 * formed, free of characters that disguise a scheme, and not a scheme that is
 * never configurable. Whether it is allowed is a separate question.
 */
export function externalLinkSchemeOf(href: unknown): string | null {
  if (typeof href !== 'string' || href.length > MAX_HREF_LENGTH) return null;
  if (hasIgnoredCharacter(href)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase();
  return scheme && isConfigurableExternalLinkScheme(scheme) ? scheme : null;
}

/**
 * Returns `href` unchanged when it is a link to another application through
 * one of the allowed schemes, otherwise `null`. A forbidden scheme is refused
 * whatever the allowed list says, so that list need not be trusted.
 */
export function matchExternalLinkHref(
  href: unknown,
  allowedSchemes: readonly string[],
): string | null {
  const scheme = externalLinkSchemeOf(href);
  return scheme && allowedSchemes.includes(scheme) ? (href as string) : null;
}
