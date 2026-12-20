import { describe, expect, it, vi } from "vitest";
import { ExternalSourceUnavailableError } from "../../../../common/interfaces/external.entity.source.interface";
import { AssistantMentionExtractor } from "../assistant-mention.extractor";

const doc = [
  {
    type: "paragraph",
    content: [
      { type: "text", text: "compare ", styles: {} },
      { type: "mention", props: { id: "a", entityType: "articles", alias: "One" } },
      { type: "text", text: " and ", styles: {} },
      { type: "mention", props: { id: "b", entityType: "tags", alias: "Two" } },
    ],
  },
  { type: "paragraph", content: [{ type: "mention", props: { id: "a", entityType: "articles", alias: "One" } }] },
];

const ctx = { companyId: "c", userId: "u", userModuleIds: ["m"], scopeId: "proj-1", scopeType: "projects" };

describe("AssistantMentionExtractor.extract", () => {
  it("collects every mention once, in document order", () => {
    const extractor = new AssistantMentionExtractor({} as any, {} as any, {} as any);
    expect(extractor.extract(doc)).toEqual([
      { type: "articles", id: "a", alias: "One" },
      { type: "tags", id: "b", alias: "Two" },
    ]);
  });

  it("returns an empty list for a malformed document instead of throwing", () => {
    const extractor = new AssistantMentionExtractor({} as any, {} as any, {} as any);
    expect(extractor.extract(null as any)).toEqual([]);
    expect(extractor.extract([{ type: "paragraph" }] as any)).toEqual([]);
  });
});

describe("AssistantMentionExtractor.validate", () => {
  it("drops types absent from the catalog, ids outside the scope, and vanished records", async () => {
    const catalog = { getEntityDetail: (type: string) => (type === "articles" ? { type: "articles" } : null) };
    const guard = { isInScope: vi.fn(async ({ id }: any) => id !== "outside") };
    const registry = { get: () => ({ findRecordById: async ({ id }: any) => (id === "gone" ? null : { id }) }) };

    const extractor = new AssistantMentionExtractor(catalog as any, guard as any, registry as any);
    const validated = await extractor.validate({
      mentions: [
        { type: "articles", id: "keep", alias: "Keep" },
        { type: "articles", id: "outside", alias: "Other project" },
        { type: "articles", id: "gone", alias: "Deleted" },
        { type: "unicorns", id: "x", alias: "Not catalogued" },
      ],
      ctx: ctx as any,
    });

    expect(validated).toEqual([{ type: "articles", id: "keep", alias: "Keep" }]);
  });

  it("drops a mention its external source cannot confirm, without throwing", async () => {
    const catalog = { getEntityDetail: () => ({ type: "massime" }) };
    const guard = { isInScope: vi.fn(async () => true) };
    const registry = {
      get: () => ({
        findRecordById: async ({ id }: any) => {
          if (id === "down") throw new ExternalSourceUnavailableError({ message: "down", code: "corpus_unavailable" });
          return { id };
        },
      }),
    };

    const extractor = new AssistantMentionExtractor(catalog as any, guard as any, registry as any);
    const validated = await extractor.validate({
      mentions: [
        { type: "massime", id: "keep", alias: "Keep" },
        { type: "massime", id: "down", alias: "Unconfirmed" },
      ],
      ctx: ctx as any,
    });

    expect(validated).toEqual([{ type: "massime", id: "keep", alias: "Keep" }]);
  });
});
