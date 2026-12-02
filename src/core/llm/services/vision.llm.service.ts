import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { OutputParserException } from "@langchain/core/output_parsers";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ZodType } from "zod";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { ModelService } from "../../llm/services/model.service";
import { ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import { AiServedBy, MOCK_SERVED_BY, servedByOf } from "../interfaces/ai-served-by.interface";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { AiAttemptOutcome, runAiChain } from "./ai-chain-runner";
import { capDetail } from "./ai-failure";
import { convertZodToJsonSchema, sanitizeSchemaForGemini } from "../utils/schema.utils";
import { StructuredOutputResponse, isValidRaw } from "../common/llm-raw-response";
import { mockFromZodSchema } from "../utils/mock-from-zod";
import { ResponseLanguageService } from "../../../foundations/user/services/response-language.service";
import { buildResponseLanguageInstruction } from "../utils/response-language-instruction";

/**
 * Error thrown when vision model's content moderation blocks an image analysis request.
 * This typically happens when the image content triggers safety filters.
 */
export class ContentModerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentModerationError";
  }
}

/**
 * Parameters for Vision LLM service calls
 */
interface VisionCallParams<T> {
  image: string;
  systemPrompt: string;
  outputSchema: ZodType<T>;
  temperature?: number;
  skipResponseLanguage?: boolean; // Optional: true = never append the response-language line. Default: false.
}

/** Token usage returned with every vision answer; `servedBy` names the link that answered. */
type VisionTokenUsage = { input: number; output: number; servedBy?: AiServedBy };

/** Thrown inside one attempt when the provider answered but its content cannot be used. */
class UnusableVisionOutputError extends Error {}

@Injectable()
export class VisionLLMService {
  private readonly MAX_ATTEMPTS = 5;
  private readonly RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
  private readonly CALL_TIMEOUT_MS = 120000; // 120 second timeout for vision calls
  private readonly logger = new Logger(VisionLLMService.name);

  constructor(
    private readonly modelService: ModelService,
    private readonly config: ConfigService<BaseConfigInterface>,
    // Optional: resolves the language the model must write in. Absent means no
    // line is ever appended.
    @Optional() private readonly responseLanguage?: ResponseLanguageService,
  ) {}

  /**
   * Appends the response-language line to the system prompt (separated by a
   * blank line) when the resolved language is not English. Returns the prompt
   * unchanged otherwise.
   */
  private async withResponseLanguage(systemPrompt: string, skip?: boolean): Promise<string> {
    if (skip === true || !this.responseLanguage) return systemPrompt;
    const language = await this.responseLanguage.resolve();
    if (!language) return systemPrompt;
    const line = buildResponseLanguageInstruction(language);
    if (!line) return systemPrompt;
    return systemPrompt + "\n\n" + line;
  }

  /**
   * Checks if the serving link's model is a Gemini model.
   * Gemini models require schema sanitization (removal of $schema, $defs, etc.)
   */
  private isGeminiVisionModel(link: ResolvedAiCandidate): boolean {
    const modelLower = link.model.toLowerCase();
    return modelLower.startsWith("gemini") || modelLower.includes("/gemini");
  }

  /**
   * Checks if the serving link is an Azure OpenAI connection.
   * Azure benefits from pre-converted JSON Schema to avoid Zod-to-OpenAI conversion issues.
   */
  private isAzureVisionModel(link: ResolvedAiCandidate): boolean {
    return link.provider === "azure";
  }

  /**
   * Checks if the serving link's model is a GPT-5 model.
   * GPT-5 models use OpenAI's Responses API and reject legacy parameters
   * like temperature != 1.
   */
  private isGPT5VisionModel(link: ResolvedAiCandidate): boolean {
    return link.model.toLowerCase().includes("gpt-5");
  }

  /**
   * True when the provider error means the image was blocked by its safety
   * filters. The exact `reading 'message'` TypeError is what LangChain throws
   * when a moderated response has no message.
   */
  private isModerationError(message: string): boolean {
    return (
      message.includes("SAFETY") ||
      message.includes("content policy") ||
      message.includes("HARM_CATEGORY") ||
      message.includes("blocked by") ||
      message.includes("Cannot read properties of undefined (reading 'message')")
    );
  }

  /** True when the structured call failed while parsing the provider's answer. */
  private isParsingError(error: unknown, message: string): boolean {
    return error instanceof OutputParserException || message.includes("Cannot read properties of undefined");
  }

  private moderationError(message: string): ContentModerationError {
    return new ContentModerationError(
      `Image may have been blocked by content moderation. Original error: ${message}. ` +
        `This typically happens when the vision model's safety filters reject the image content.`,
    );
  }

  /**
   * Extracts JSON from raw model text (markdown code block or bare object) and
   * validates it against the output schema. Any failure is unusable output.
   */
  private parseRawContent<T>(rawContent: string, outputSchema: ZodType<T>): T {
    try {
      const jsonMatch = rawContent.match(/```json\n?([\s\S]*?)\n?```/) || rawContent.match(/\{[\s\S]*\}/);
      const jsonStr = jsonMatch ? jsonMatch[1] || jsonMatch[0] : rawContent;
      return outputSchema.parse(JSON.parse(jsonStr)) as T;
    } catch (error) {
      throw new UnusableVisionOutputError(
        `Vision output could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Builds the structured-output vision model for the serving link. The
   * provider-shaped schema handling (Gemini sanitization, pre-converted JSON
   * Schema for Azure/GPT-5, raw Zod elsewhere) follows that link.
   */
  private buildStructuredVisionModel<T>(params: VisionCallParams<T>, link: ResolvedAiCandidate) {
    const baseModel = this.buildBaseModel(params, link);

    if (this.isGeminiVisionModel(link)) {
      const jsonSchema = convertZodToJsonSchema(params.outputSchema);
      const sanitizedSchema = sanitizeSchemaForGemini(jsonSchema);
      return baseModel.withStructuredOutput(sanitizedSchema, { includeRaw: true });
    }
    if (this.isAzureVisionModel(link) || this.isGPT5VisionModel(link)) {
      // Azure/GPT-5: use pre-converted JSON Schema to avoid Zod-to-OpenAI conversion issues
      const jsonSchema = convertZodToJsonSchema(params.outputSchema);
      return baseModel.withStructuredOutput(jsonSchema, { includeRaw: true });
    }
    return baseModel.withStructuredOutput(params.outputSchema, { includeRaw: true });
  }

  private buildBaseModel<T>(params: VisionCallParams<T>, link: ResolvedAiCandidate) {
    const temperature = this.isGPT5VisionModel(link) ? 1 : (params.temperature ?? 0.1);
    return this.modelService.buildChatModelForCandidate(link, {
      temperature,
      purpose: "vision",
      timeoutMs: this.CALL_TIMEOUT_MS,
    });
  }

  /**
   * Fallback call without structured output, on the same link and signal as the
   * structured call. Returns the provider's real token usage.
   */
  private async callWithoutStructuredOutput<T>(
    params: VisionCallParams<T>,
    message: HumanMessage,
    link: ResolvedAiCandidate,
    signal: AbortSignal,
  ): Promise<{ parsed: T; tokenUsage: VisionTokenUsage }> {
    let response: AIMessageChunk;
    try {
      response = await this.buildBaseModel(params, link).invoke([message], { signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.isModerationError(message)) throw this.moderationError(message);
      throw error;
    }
    const rawContent = typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    const parsed = this.parseRawContent(rawContent, params.outputSchema);
    const usage = response.usage_metadata as { input_tokens?: number; output_tokens?: number } | undefined;
    return {
      parsed,
      tokenUsage: {
        input: usage?.input_tokens ?? 0,
        output: usage?.output_tokens ?? 0,
        servedBy: servedByOf(link),
      },
    };
  }

  /**
   * One attempt on one link: the structured call, its no-structured-output
   * fallback, and the manual parse of a null `parsed`. Moderation is fatal;
   * unusable output is a retryable failure that never cools the link; any other
   * error is rethrown for the runner to classify.
   */
  private async attempt<T>(
    params: VisionCallParams<T>,
    message: HumanMessage,
    link: ResolvedAiCandidate,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<T & { tokenUsage: VisionTokenUsage }>> {
    try {
      let response: StructuredOutputResponse<T>;
      try {
        const structuredLlm = this.buildStructuredVisionModel(params, link);
        response = (await structuredLlm.invoke([message], { signal })) as unknown as StructuredOutputResponse<T>;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (this.isModerationError(errorMessage)) return { kind: "fatal", error: this.moderationError(errorMessage) };
        if (!this.isParsingError(error, errorMessage)) throw error;
        const { parsed, tokenUsage } = await this.callWithoutStructuredOutput(params, message, link, signal);
        return { kind: "success", value: { ...parsed, tokenUsage } };
      }

      const raw = isValidRaw(response.raw) ? response.raw : undefined;
      const tokenUsage: VisionTokenUsage = {
        input: raw?.usage_metadata?.input_tokens ?? 0,
        output: raw?.usage_metadata?.output_tokens ?? 0,
        servedBy: servedByOf(link),
      };

      if (!response.parsed) {
        const rawContent = raw?.content || "";
        if (!rawContent)
          throw new UnusableVisionOutputError("Structured output parsing failed and no raw content available");
        const parsed = this.parseRawContent(rawContent, params.outputSchema);
        return { kind: "success", value: { ...parsed, tokenUsage } };
      }

      return { kind: "success", value: { ...(response.parsed as T), tokenUsage } };
    } catch (error) {
      if (error instanceof ContentModerationError) return { kind: "fatal", error };
      if (error instanceof UnusableVisionOutputError)
        return { kind: "failure", failureClass: "retryable", noCooldown: true, detail: error.message };
      throw error;
    }
  }

  /**
   * Calls the LLM with an image for vision analysis using structured output.
   *
   * Walks the `vision` connection chain through the shared runner: up to 5
   * attempts, 1/2/4/8 s between same-link retries, a timed-out link is never
   * cooled down. Each attempt builds a model for exactly the serving link, so
   * provider-specific schema handling follows that link. A structured-output
   * parsing failure falls back to a plain call on the same link.
   *
   * @template T - The expected output type (inferred from outputSchema)
   * @param params - Call parameters
   * @param params.image - Image URL or data URL; sent unchanged (the provider fetches URLs)
   * @param params.systemPrompt - System prompt for the vision analysis
   * @param params.outputSchema - Zod schema defining expected LLM response structure
   * @param params.temperature - Optional temperature override (default: 0.1)
   * @returns Promise resolving to parsed output + token usage metadata (with the serving link in `servedBy`)
   * @throws {ContentModerationError} When the provider's safety filters blocked the image
   * @throws {Error} "Vision LLM service error: …" when no link is usable or every attempt failed
   */
  async call<T>(params: VisionCallParams<T>): Promise<T & { tokenUsage: VisionTokenUsage }> {
    if (this.config.get<ConfigAiInterface>("ai")?.mock) {
      return {
        ...mockFromZodSchema(params.outputSchema),
        tokenUsage: { input: 0, output: 0, servedBy: MOCK_SERVED_BY },
      };
    }

    const systemPrompt = await this.withResponseLanguage(params.systemPrompt, params.skipResponseLanguage);
    if (systemPrompt !== params.systemPrompt) params = { ...params, systemPrompt };
    const message = new HumanMessage({
      content: [
        {
          type: "text",
          text: params.systemPrompt,
        },
        {
          type: "image_url",
          image_url: {
            url: params.image,
            detail: "high",
          },
        },
      ],
    });

    try {
      const { value } = await runAiChain<T & { tokenUsage: VisionTokenUsage }>(
        this.modelService,
        {
          type: "vision",
          usable: (c) => !!c.provider && !!c.model,
          label: "Vision LLM",
          timeoutMs: this.CALL_TIMEOUT_MS,
          maxAttempts: this.MAX_ATTEMPTS,
          retryDelaysMs: this.RETRY_DELAYS_MS,
          coolOnTimeout: false,
          attempt: (link, { signal }) => this.attempt(params, message, link, signal),
        },
        this.logger,
      );
      return value;
    } catch (error) {
      if (error instanceof AiCallError)
        throw Object.assign(new Error(`Vision LLM service error: ${capDetail(error.details.detail)}`), {
          cause: error,
        });
      if (error instanceof AiConfigurationError) throw new Error(`Vision LLM service error: ${error.message}`);
      throw error;
    }
  }
}
