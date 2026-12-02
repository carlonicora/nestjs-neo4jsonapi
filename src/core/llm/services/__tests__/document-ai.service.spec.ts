import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import { z } from "zod";
import type { TokenUsageRecorderInterface } from "../../../../common/tokens";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { TokenUsageService } from "../../../../foundations/tokenusage/services/tokenusage.service";
import { AiCallError } from "../../errors/ai-call.error";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import { MOCK_SERVED_BY } from "../../interfaces/ai-served-by.interface";
import { convertZodToJsonSchema } from "../../utils/schema.utils";
import { DocumentAiService } from "../document-ai.service";
import type { ModelService } from "../model.service";

const outputSchema = z.object({
  documentType: z.string().nullable(),
  fields: z.object({ name: z.string() }),
  confidence: z.number(),
});

/** One link of the "documentAi" chain. Defaults to a usable admin link. */
const makeLink = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate =>
  ({
    source: "db",
    connectionId: "c1",
    connectionType: "documentAi",
    provider: "azure",
    apiKey: "admin-key",
    model: "mistral-document-ai",
    url: "https://admin.services.ai.azure.com",
    ...overrides,
  }) as ResolvedAiCandidate;

const envLink = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate =>
  makeLink({
    source: "env",
    connectionId: "env:documentAi",
    apiKey: "env-key",
    url: "https://env.services.ai.azure.com/",
    apiVersion: "2024-05-01-preview",
    ...overrides,
  });

const annotationBody = (pages = 1) => ({
  document_annotation: JSON.stringify({ documentType: "passport", fields: { name: "Ada" }, confidence: 77 }),
  pages: Array.from({ length: pages }, (_, i) => ({ markdown: `page ${i + 1}` })),
});

const okResponse = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as unknown as Response;

const errorResponse = (status: number, text = `status ${status}`) =>
  ({
    ok: false,
    status,
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(text),
  }) as unknown as Response;

/** A fetch that never answers until its AbortSignal fires. */
const hangingFetch = (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });

/** Runs a call to completion under fake timers. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const wrapped = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return wrapped;
}

describe("DocumentAiService", () => {
  let modelService: Mocked<ModelService>;
  let tokenUsageService: Mocked<TokenUsageService>;
  let config: Mocked<ConfigService<BaseConfigInterface>>;
  let fetchMock: Mock;
  let chain: ResolvedAiCandidate[];
  let aiMock: boolean;
  let warnSpy: Mock;
  let service: DocumentAiService;

  const params = { imageDataUrl: "data:image/png;base64,AAAA", outputSchema };

  beforeEach(() => {
    vi.useFakeTimers();
    chain = [makeLink()];
    aiMock = false;

    modelService = {
      getCandidatesForType: vi.fn((_type: string, usable?: (c: ResolvedAiCandidate) => boolean) =>
        usable ? chain.filter(usable) : chain,
      ),
      notifyCandidateFailure: vi.fn(),
    } as unknown as Mocked<ModelService>;

    tokenUsageService = {
      recordTokenUsage: vi.fn().mockResolvedValue(undefined),
    } as unknown as Mocked<TokenUsageService>;
    config = {
      get: vi.fn((key: string) => (key === "ai" ? { mock: aiMock } : undefined)),
    } as unknown as Mocked<ConfigService<BaseConfigInterface>>;

    fetchMock = vi.fn().mockResolvedValue(okResponse(annotationBody()));
    vi.stubGlobal("fetch", fetchMock);

    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined) as unknown as Mock;

    service = new DocumentAiService(config, modelService, tokenUsageService);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("chain", () => {
    it("walks the documentAi chain and sends the request to the admin link's URL with its key", async () => {
      const result = await service.extract(params);

      expect(modelService.getCandidatesForType).toHaveBeenCalledWith("documentAi", expect.any(Function));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://admin.services.ai.azure.com/providers/mistral/azure/ocr");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer admin-key");
      expect(JSON.parse(init.body as string).model).toBe("mistral-document-ai");
      expect(result).toEqual({
        documentType: "passport",
        fields: { name: "Ada" },
        confidence: 77,
        tokenUsage: { input: 0, output: 0 },
        ocrText: "page 1",
        pages: 1,
        servedBy: { connectionId: "c1", provider: "azure", model: "mistral-document-ai" },
      });
    });

    it(".env only: same URL, headers and body as today", async () => {
      chain = [envLink()];

      await service.extract(params);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://env.services.ai.azure.com/providers/mistral/azure/ocr?api-version=2024-05-01-preview");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer env-key" });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(init.body as string)).toEqual({
        model: "mistral-document-ai",
        document: { type: "image_url", image_url: "data:image/png;base64,AAAA" },
        document_annotation_format: {
          type: "json_schema",
          json_schema: {
            name: "id_document_extraction",
            schema: JSON.parse(JSON.stringify(convertZodToJsonSchema(outputSchema))),
            strict: false,
          },
        },
      });
    });

    it("keeps a full OCR URL as it is", async () => {
      chain = [makeLink({ url: "https://x.test/providers/mistral/azure/ocr" })];

      await service.extract(params);

      expect(fetchMock.mock.calls[0][0]).toBe("https://x.test/providers/mistral/azure/ocr");
    });

    it("skips a link with an empty url", async () => {
      chain = [makeLink({ url: "" }), envLink()];

      await service.extract(params);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toContain("https://env.services.ai.azure.com");
    });

    it("no link with a url: Document AI is not configured, no network call", async () => {
      chain = [makeLink({ url: "" })];

      await expect(service.extract(params)).rejects.toThrow(new Error("Document AI is not configured"));
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("failures", () => {
    it("2xx without document_annotation, then a good answer on the same link: result, 2 attempts, no cooldown", async () => {
      fetchMock
        .mockResolvedValueOnce(okResponse({ pages: [{ markdown: "x" }] }))
        .mockResolvedValueOnce(okResponse(annotationBody()));

      const { value, error } = await settle(service.extract(params));

      expect(error).toBeUndefined();
      expect(value?.fields).toEqual({ name: "Ada" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("accepts the camelCase documentAnnotation key", async () => {
      const body = annotationBody();
      fetchMock.mockResolvedValueOnce(okResponse({ documentAnnotation: body.document_annotation, pages: body.pages }));

      const result = await service.extract(params);

      expect(result.documentType).toBe("passport");
    });

    it("an unparseable annotation on every attempt: prefix + detail, no status, no cooldown", async () => {
      fetchMock.mockResolvedValue(okResponse({ document_annotation: "{not json", pages: [] }));

      const { error } = await settle(service.extract(params));

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /^Document AI OCR failed: Document AI returned an unparseable document_annotation: /,
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("503 then 200 on one link: result, 2 attempts", async () => {
      fetchMock.mockResolvedValueOnce(errorResponse(503)).mockResolvedValueOnce(okResponse(annotationBody()));

      const { value, error } = await settle(service.extract(params));

      expect(error).toBeUndefined();
      expect(value?.documentType).toBe("passport");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("all attempts failed with 500: message Document AI OCR failed: 500 <detail>, AiCallError as cause", async () => {
      fetchMock.mockResolvedValue(errorResponse(500, "upstream exploded"));

      const { error } = await settle(service.extract(params));

      expect((error as Error).message).toBe("Document AI OCR failed: 500 upstream exploded");
      expect((error as Error).cause).toBeInstanceOf(AiCallError);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("caps a long detail at 500 characters", async () => {
      fetchMock.mockResolvedValue(errorResponse(500, "x".repeat(2000)));

      const { error } = await settle(service.extract(params));

      const message = (error as Error).message;
      expect(message.startsWith("Document AI OCR failed: 500 ")).toBe(true);
      expect(message.length).toBeLessThanOrEqual("Document AI OCR failed: 500 ".length + 500);
      expect(((error as Error).cause as AiCallError).details.detail).toHaveLength(2000);
    });

    it("the last attempt timed out: message is prefix + detail, no status", async () => {
      fetchMock.mockImplementation(hangingFetch);

      const { error } = await settle(service.extract(params));

      expect((error as Error).message).toMatch(/^Document AI OCR failed: timed out/);
    });
  });

  describe("usage", () => {
    const attributed = { ...params, relationshipId: "doc-1", relationshipType: "Document" };

    it("3 pages, costPerPage 0.01, relationship given: one record, costOverride 0.03, applyMinimum false, type document_ai", async () => {
      chain = [makeLink({ costPerPage: 0.01 })];
      fetchMock.mockResolvedValue(okResponse(annotationBody(3)));

      const result = await service.extract(attributed);

      expect(tokenUsageService.recordTokenUsage).toHaveBeenCalledTimes(1);
      const record = tokenUsageService.recordTokenUsage.mock.calls[0][0];
      expect(record).toMatchObject({
        type: "document_ai",
        relationshipId: "doc-1",
        relationshipType: "Document",
        model: "mistral-document-ai",
        provider: "azure",
        applyMinimum: false,
      });
      expect(record.costOverride).toBeCloseTo(0.03, 10);
      expect(result.servedBy).toEqual({
        connectionId: "c1",
        provider: "azure",
        model: "mistral-document-ai",
        costPerPage: 0.01,
      });
    });

    it("uses the caller's tokenUsageType", async () => {
      chain = [makeLink({ costPerPage: 0.01 })];

      await service.extract({ ...attributed, tokenUsageType: "id_scan" });

      expect(tokenUsageService.recordTokenUsage.mock.calls[0][0].type).toBe("id_scan");
    });

    it("writes through TOKEN_USAGE_RECORDER when bound", async () => {
      const recorder: Mocked<TokenUsageRecorderInterface> = { recordTokenUsage: vi.fn().mockResolvedValue(undefined) };
      service = new DocumentAiService(config, modelService, tokenUsageService, recorder);
      chain = [makeLink({ costPerPage: 0.01 })];

      await service.extract(attributed);

      expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });

    it("no relationship: nothing recorded", async () => {
      chain = [makeLink({ costPerPage: 0.01 })];

      await service.extract(params);

      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("only one relationship field: warning, nothing recorded", async () => {
      chain = [makeLink({ costPerPage: 0.01 })];

      const result = await service.extract({ ...params, relationshipId: "doc-1" });

      expect(result.documentType).toBe("passport");
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("costPerPage 0: nothing recorded", async () => {
      chain = [makeLink({ costPerPage: 0 })];

      await service.extract(attributed);

      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });

    it("recorder throws: warning logged, result returned", async () => {
      chain = [makeLink({ costPerPage: 0.01 })];
      tokenUsageService.recordTokenUsage.mockRejectedValue(new Error("db down"));

      const result = await service.extract(attributed);

      expect(result.documentType).toBe("passport");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("db down"));
    });
  });

  describe("MOCK_AI", () => {
    it("with relationship fields: mock result, no fetch, no record, no warning", async () => {
      aiMock = true;
      chain = [makeLink({ costPerPage: 0.01 })];

      const result = await service.extract({ ...params, relationshipId: "doc-1", relationshipType: "Document" });

      expect(result).toEqual({
        documentType: null,
        fields: { name: "mock" },
        confidence: 90,
        tokenUsage: { input: 0, output: 0 },
        ocrText: "",
        pages: 0,
        servedBy: MOCK_SERVED_BY,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("only one relationship field: still no warning", async () => {
      aiMock = true;

      await service.extract({ ...params, relationshipType: "Document" });

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});
