import { ResolvedAiCandidate } from "./ai-candidate.interface";

/** The link that produced a returned AI answer, with its rates (`env:<type>` for an `.env` link). */
export interface AiServedBy {
  connectionId: string;
  provider: string;
  model: string;
  inputCostPer1MTokens?: number;
  outputCostPer1MTokens?: number;
  cachedInputCostPer1MTokens?: number;
  costPerPage?: number;
}

/** `servedBy` of every answer returned under MOCK_AI. */
export const MOCK_SERVED_BY: AiServedBy = { connectionId: "mock", provider: "mock", model: "mock" };

/** The `servedBy` of a resolved link; rates are included only when the link sets them. */
export function servedByOf(link: ResolvedAiCandidate): AiServedBy {
  return {
    connectionId: link.connectionId,
    provider: link.provider,
    model: link.model,
    ...(link.inputCostPer1MTokens !== undefined ? { inputCostPer1MTokens: link.inputCostPer1MTokens } : {}),
    ...(link.outputCostPer1MTokens !== undefined ? { outputCostPer1MTokens: link.outputCostPer1MTokens } : {}),
    ...(link.cachedInputCostPer1MTokens !== undefined
      ? { cachedInputCostPer1MTokens: link.cachedInputCostPer1MTokens }
      : {}),
    ...(link.costPerPage !== undefined ? { costPerPage: link.costPerPage } : {}),
  };
}
