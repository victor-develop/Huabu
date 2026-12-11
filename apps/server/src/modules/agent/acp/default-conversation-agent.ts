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
 * its alias) to a Profile a new conversation may use right now. An alias that
 * several visible Profiles share resolves to nothing even while only one of
 * them is selectable, so the default never moves between Agents as devices
 * come and go; an id is the way to name one of them.
 */
export function resolveDefaultConversationProfileId(
  configured: string | undefined,
  visible: readonly Candidate[],
  isSelectable: (profileId: string) => boolean,
): string | null {
  const wanted = configured?.trim();
  if (!wanted) return null;
  const lowered = wanted.toLowerCase();
  const byId = visible.find((profile) => profile.id === wanted);
  const byAlias = visible.filter(
    (profile) => profile.alias.trim().toLowerCase() === lowered,
  );
  const match = byId ?? (byAlias.length === 1 ? byAlias[0] : undefined);
  return match && isSelectable(match.id) ? match.id : null;
}
