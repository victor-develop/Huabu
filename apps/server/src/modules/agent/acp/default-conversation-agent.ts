// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export const DEFAULT_CONVERSATION_AGENT_ENV =
  'HUABU_DEFAULT_CONVERSATION_AGENT';

interface Candidate {
  id: string;
  alias: string;
}

/**
 * Resolves the operator's `HUABU_DEFAULT_CONVERSATION_AGENT` (a Profile id or
 * its alias) against the Profiles a new conversation may use right now. An
 * alias shared by several Profiles is ambiguous and resolves to nothing, so a
 * typo or a rename never silently picks a different Agent.
 */
export function resolveDefaultConversationProfileId(
  configured: string | undefined,
  selectable: readonly Candidate[],
): string | null {
  const wanted = configured?.trim();
  if (!wanted) return null;
  const byId = selectable.find((profile) => profile.id === wanted);
  if (byId) return byId.id;
  const lowered = wanted.toLowerCase();
  const byAlias = selectable.filter(
    (profile) => profile.alias.trim().toLowerCase() === lowered,
  );
  return byAlias.length === 1 ? byAlias[0].id : null;
}
