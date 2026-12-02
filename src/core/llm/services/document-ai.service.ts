import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ZodType } from "zod";
import { ConfigService } from "@nestjs/config";
import { TOKEN_USAGE_RECORDER, TokenUsageRecorderInterface } from "../../../common/tokens";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { TokenUsageType } from "../../../foundations/tokenusage/enums/tokenusage.type";
import { TokenUsageService } from "../../../foundations/tokenusage/services/tokenusage.service";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import { AiServedBy, MOCK_SERVED_BY, servedByOf } from "../interfaces/ai-served-by.interface";
import { mockFromZodSchema } from "../utils/mock-from-zod";
import { convertZodToJsonSchema } from "../utils/schema.utils";
import { AiAttemptOutcome, runAiChain } from "./ai-chain-runner";
import { capDetail, classifyStatus } from "./ai-failure";
import { ModelService } from "./model.service";

export interface DocumentAiExtractResult {
  documentType: string | null;
  fields: Record<string, any>;
  confidence: number;
  tokenUsage: { input: number; output: number };
  ocrText: string;
  /**
   * Number of pages the OCR provider actually processed. OCR is billed PER PAGE, not
   * per token, so this is the only usable cost signal for this call: pages multiplied
   * by the serving link's `costPerPage`.
   */
  pages: number;
  /** The link that produced this answer (`env:documentAi` for the `.env` link; `MOCK_SERVED_BY` under MOCK_AI). */
  servedBy?: AiServedBy;
}

/**
 * Calls Mistral Document AI (OCR) on Azure AI Foundry.
 *
 * NOTE: this does NOT use the @mistralai/mistralai SDK — that SDK hardcodes Mistral's cloud
 * route (`<serverURL>/v1/ocr`) and cannot target the Azure Foundry route
 * (`<endpoint>/providers/mistral/azure/ocr`). We POST directly with Bearer auth instead.
 * The wire format is snake_case (image_url, document_annotation_format → json_schema.schema,
 * response document_annotation), built from the caller's Zod schema via convertZodToJsonSchema.
 *
 * The call walks the `documentAi` connection chain (admin connections first, the
 * DOCUMENT_AI_* `.env` block last) through the shared runner: every setting (url, apiKey,
 * model, apiVersion, costPerPage) comes from the serving link. A link with no url is skipped.
 *
 * `documentType` is returned as the raw extracted string; callers cast it to their own
 * domain enum (the service stays domain-agnostic).
 */
@Injectable()
export class DocumentAiService {
  private readonly logger = new Logger(DocumentAiService.name);
  private readonly CALL_TIMEOUT_MS = 120000;

  constructor(
    private readonly config: ConfigService<BaseConfigInterface>,
    private readonly modelService: ModelService,
    // Both usage dependencies are @Optional() — same shape as AudioLLMService — so
    // consumers that never mount the tokenusage module (and apps that bind no
    // TOKEN_USAGE_RECORDER) keep booting and simply record nothing.
    @Optional() private readonly tokenUsageService?: TokenUsageService,
    @Optional() @Inject(TOKEN_USAGE_RECORDER) private readonly tokenUsageRecorder?: TokenUsageRecorderInterface,
  ) {}

  /**
   * Reads one document image and extracts the fields of `outputSchema`.
   *
   * Usage is recorded only when BOTH `relationshipId` and `relationshipType` are given:
   * cost = pages × the serving link's `costPerPage` (nothing is recorded when that is 0),
   * type `tokenUsageType` (default `document_ai`). Callers that record the pages
   * themselves must NOT pass the relationship fields, or the pages are counted twice.
   *
   * @throws Error("Document AI is not configured") when no documentAi link has a url
   * @throws Error("Document AI OCR failed: …") when every attempt failed (the `AiCallError` is its `cause`)
   */
  async extract(params: {
    imageDataUrl: string;
    outputSchema: ZodType<any>;
    relationshipId?: string;
    relationshipType?: string;
    tokenUsageType?: string;
  }): Promise<DocumentAiExtractResult> {
    if (this.config.get<ConfigAiInterface>("ai")?.mock) {
      const mocked = mockFromZodSchema(params.outputSchema) as { fields?: Record<string, any> } | undefined;
      return {
        documentType: null,
        fields: mocked?.fields ?? {},
        confidence: 90,
        tokenUsage: { input: 0, output: 0 },
        ocrText: "",
        pages: 0,
        servedBy: MOCK_SERVED_BY,
      };
    }

    let served: { value: Omit<DocumentAiExtractResult, "servedBy">; link: ResolvedAiCandidate };
    try {
      served = await runAiChain(
        this.modelService,
        {
          type: "documentAi",
          usable: (link) => !!link.url,
          label: "Document AI",
          timeoutMs: this.CALL_TIMEOUT_MS,
          attempt: (link, { signal }) => this.attempt(link, params, signal),
        },
        this.logger,
      );
    } catch (error) {
      if (error instanceof AiConfigurationError) throw new Error("Document AI is not configured");
      if (error instanceof AiCallError) {
        const { status, detail } = error.details;
        const message =
          status !== undefined
            ? `Document AI OCR failed: ${status} ${capDetail(detail)}`
            : `Document AI OCR failed: ${capDetail(detail)}`;
        // Assigned rather than passed as `new Error(msg, { cause })`: this package
        // targets ES2021, whose Error takes one argument (same as LLMService).
        const wrapped = new Error(message);
        (wrapped as Error & { cause?: unknown }).cause = error;
        throw wrapped;
      }
      throw error;
    }

    await this.recordUsage(params, served.link, served.value.pages);
    return { ...served.value, servedBy: servedByOf(served.link) };
  }

  private async attempt(
    link: ResolvedAiCandidate,
    params: { imageDataUrl: string; outputSchema: ZodType<any> },
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<Omit<DocumentAiExtractResult, "servedBy">>> {
    // Accept either the resource base host or the full OCR URL as the link's url.
    const raw = (link.url || "").replace(/\/+$/, "");
    const path = raw.endsWith("/ocr") ? raw : `${raw}/providers/mistral/azure/ocr`;
    const endpoint = link.apiVersion ? `${path}?api-version=${link.apiVersion}` : path;

    const body = {
      model: link.model,
      document: { type: "image_url", image_url: params.imageDataUrl },
      document_annotation_format: {
        type: "json_schema",
        json_schema: {
          name: "id_document_extraction",
          schema: convertZodToJsonSchema(params.outputSchema),
          strict: false,
        },
      },
    };

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${link.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return { kind: "failure", failureClass: classifyStatus(response.status), status: response.status, detail: text };
    }

    const json: any = await response.json();
    const annotation = json?.document_annotation ?? json?.documentAnnotation;
    if (!annotation || typeof annotation !== "string") {
      return {
        kind: "failure",
        failureClass: "retryable",
        noCooldown: true,
        detail: "Document AI returned no document_annotation",
      };
    }
    let parsed: { documentType?: string | null; fields?: Record<string, unknown>; confidence?: unknown } | null;
    try {
      parsed = JSON.parse(annotation);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        kind: "failure",
        failureClass: "retryable",
        noCooldown: true,
        detail: `Document AI returned an unparseable document_annotation: ${message}`,
      };
    }

    const ocrText = Array.isArray(json?.pages)
      ? json.pages
          .map((p: any) => p?.markdown ?? "")
          .join("\n\n")
          .trim()
      : "";

    return {
      kind: "success",
      value: {
        documentType: (parsed?.documentType ?? null) as string | null,
        fields: parsed?.fields ?? {},
        confidence: typeof parsed?.confidence === "number" ? parsed.confidence : 90,
        tokenUsage: { input: 0, output: 0 }, // OCR is billed per page, not tokens
        ocrText,
        pages: json?.pages?.length ?? 0,
      },
    };
  }

  /**
   * Records the pages read when the caller attributed the call. Never throws. Priced at
   * the serving link's `costPerPage`; never floored at the per-record minimum.
   */
  private async recordUsage(
    params: { relationshipId?: string; relationshipType?: string; tokenUsageType?: string },
    link: ResolvedAiCandidate,
    pages: number,
  ): Promise<void> {
    const { relationshipId, relationshipType } = params;
    if (!relationshipId && !relationshipType) return;
    if (!relationshipId || !relationshipType) {
      this.logger.warn("Document AI: relationshipId and relationshipType must be given together — usage not recorded");
      return;
    }
    const cost = pages * (link.costPerPage ?? 0);
    if (!(cost > 0)) return;

    const recorder = this.tokenUsageRecorder ?? this.tokenUsageService;
    if (!recorder) return;
    try {
      await recorder.recordTokenUsage({
        tokens: { input: 0, output: 0 },
        type: params.tokenUsageType ?? TokenUsageType.DocumentAi,
        relationshipId,
        relationshipType,
        model: link.model,
        provider: link.provider,
        applyMinimum: false,
        costOverride: cost,
      });
    } catch (error) {
      this.logger.warn(`Document AI: TokenUsage persistence failed — continuing: ${String(error)}`);
    }
  }
}
