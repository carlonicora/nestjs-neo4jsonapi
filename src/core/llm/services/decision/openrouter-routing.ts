/**
 * OpenRouter provider routing for a decision call. Only a link with a non-empty region pins
 * the provider order. allow_fallbacks is the link's own setting (default true) on its first
 * attempt, and true on a retry of the same link.
 */
export function decisionRoutingBlock(
  link: { region?: string; allowFallbacks?: boolean },
  isSameLinkRetry: boolean,
): { provider: { order: string[]; allow_fallbacks: boolean } } | undefined {
  const region = link.region?.trim();
  if (!region) return undefined;
  return {
    provider: {
      order: [region],
      allow_fallbacks: isSameLinkRetry ? true : (link.allowFallbacks ?? true),
    },
  };
}
