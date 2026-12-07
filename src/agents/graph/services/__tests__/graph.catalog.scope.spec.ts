import { describe, expect, it } from "vitest";
import { GraphCatalogService } from "../graph.catalog.service";

const campaign = {
  model: { type: "campaigns", nodeName: "campaign", labelName: "Campaign" },
  description: "A campaign.",
  moduleId: "m-campaign",
  fields: { name: { type: "string", description: "Name." } },
  relationships: {},
  chat: { scope: "self", textSearchFields: ["name"] },
};

const recording = {
  model: { type: "recordings", nodeName: "recording", labelName: "Recording" },
  description: "A recording.",
  moduleId: "m-recording",
  fields: { status: { type: "string", description: "Status." } },
  relationships: {
    campaign: {
      model: { type: "campaigns", nodeName: "campaign", labelName: "Campaign" },
      direction: "out",
      relationship: "PART_OF",
      cardinality: "one",
    },
  },
  chat: { scope: "campaign" },
};

const transcript = {
  model: { type: "transcripts", nodeName: "transcript", labelName: "Transcript" },
  description: "A transcript.",
  moduleId: "m-transcript",
  fields: { text: { type: "string", description: "Text." } },
  relationships: {
    recording: {
      model: { type: "recordings", nodeName: "recording", labelName: "Recording" },
      direction: "out",
      relationship: "FROM_RECORDING",
      cardinality: "one",
    },
  },
  chat: { scope: "recording" },
};

const source = (entries: any[]) => ({ loadAll: () => entries });
const modules = ["m-campaign", "m-recording", "m-transcript"];

// GraphCatalogService builds on onApplicationBootstrap, not in the
// constructor (graph.catalog.service.ts:52-56), so buildCatalog() is called
// explicitly here — and is also what must throw on a bad chain.
const build = (entries: any[]) => {
  const catalog = new GraphCatalogService(source(entries) as any);
  catalog.buildCatalog();
  return catalog;
};

describe("GraphCatalogService scope compilation", () => {
  it("compiles a two-hop chain to the scope root", () => {
    const catalog = build([campaign, recording, transcript]);
    const detail = catalog.getEntityDetail("transcripts", modules)!;

    expect(detail.scope).toEqual({
      rootType: "campaigns",
      rootLabel: "Campaign",
      path: [
        {
          key: "recording",
          dtoKey: "recording",
          cypherLabel: "FROM_RECORDING",
          cypherDirection: "out",
          targetLabel: "Recording",
          targetType: "recordings",
        },
        {
          key: "campaign",
          dtoKey: "campaign",
          cypherLabel: "PART_OF",
          cypherDirection: "out",
          targetLabel: "Campaign",
          targetType: "campaigns",
        },
      ],
    });
  });

  it("compiles the root itself to an empty path", () => {
    const catalog = build([campaign]);
    expect(catalog.getEntityDetail("campaigns", ["m-campaign"])!.scope).toEqual({
      rootType: "campaigns",
      rootLabel: "Campaign",
      path: [],
    });
  });

  it("leaves scope undefined when a descriptor declares no chat.scope", () => {
    const unscoped = { ...recording, chat: {} };
    const catalog = build([campaign, unscoped]);
    expect(catalog.getEntityDetail("recordings", modules)!.scope).toBeUndefined();
  });

  it("throws when a chain never reaches a self root", () => {
    // recording's own chat.scope points at campaigns, which is absent here.
    const orphan = { ...campaign, chat: {} };
    expect(() => build([orphan, recording])).toThrow(/never reaches a scope root/i);
  });

  it("throws when a chain revisits a type", () => {
    const looping = {
      ...campaign,
      chat: { scope: "recording" },
      relationships: {
        recording: {
          model: { type: "recordings", nodeName: "recording", labelName: "Recording" },
          direction: "in",
          relationship: "PART_OF",
          cardinality: "many",
        },
      },
    };
    expect(() => build([looping, recording])).toThrow(/cycle/i);
  });

  it("throws when a writable type is more than one hop from its root", () => {
    const writableTranscript = { ...transcript, chat: { scope: "recording", writable: true } };
    expect(() => build([campaign, recording, writableTranscript])).toThrow(/writable/i);
  });

  describe("inline scope hops", () => {
    const campaignMeta = { type: "campaigns", nodeName: "campaign", labelName: "Campaign" };
    const npc = {
      model: { type: "npcs", nodeName: "npc", labelName: "Npc" },
      description: "An NPC.",
      moduleId: "m-npc",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: { scope: { model: campaignMeta, direction: "out", relationship: "PART_OF|IN" } },
    };
    const npcModules = [...modules, "m-npc"];

    it("compiles an inline hop", () => {
      const catalog = build([campaign, npc]);
      const scope = catalog.getEntityDetail("npcs", npcModules)!.scope!;

      expect(scope.path[0]).toEqual({
        key: "",
        dtoKey: "",
        cypherLabel: "PART_OF|IN",
        cypherDirection: "out",
        targetLabel: "Campaign",
        targetType: "campaigns",
        inline: true,
      });
      expect(scope.rootType).toBe("campaigns");
    });

    it("an inline hop adds no catalog relationship", () => {
      const catalog = build([campaign, npc]);
      const relationships = catalog.getEntityDetail("npcs", npcModules)!.relationships;
      expect(relationships.find((r) => r.targetType === "campaigns")).toBeUndefined();
      expect(relationships).toEqual([]);
    });

    it("rejects an inline hop to an uncatalogued type", () => {
      expect(() => build([npc])).toThrow(/never reaches a scope root/);
    });

    it("rejects writable on an inline-scoped type", () => {
      const writableNpc = { ...npc, chat: { ...npc.chat, writable: true } };
      expect(() => build([campaign, writableNpc])).toThrow(/writable/i);
    });
  });

  describe("scopeShared", () => {
    const law = {
      model: { type: "laws", nodeName: "law", labelName: "Law" },
      description: "A law.",
      moduleId: "m-law",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: { scopeShared: true },
    };

    it("rejects scopeShared together with scope", () => {
      const scopedShared = { ...recording, chat: { scope: "campaign", scopeShared: true } };
      expect(() => build([campaign, scopedShared])).toThrow(/scopeShared/);
    });

    it("rejects scopeShared on a writable type", () => {
      const writableShared = { ...law, chat: { scopeShared: true, writable: true } };
      expect(() => build([writableShared])).toThrow(/scopeShared/);
    });

    it("mirrors scopeShared on the catalog entity", () => {
      const catalog = build([law]);
      const entity = catalog.getEntityDetail("laws", ["m-law"])!;
      expect(entity.scopeShared).toBe(true);
      expect(entity.scope).toBeUndefined();
    });
  });

  describe("scopeByService", () => {
    const note = {
      model: { type: "notes", nodeName: "note", labelName: "Note" },
      description: "A note kept outside the app database.",
      moduleId: "m-note",
      fields: { text: { type: "string", description: "Text." } },
      relationships: {},
      chat: { scopeByService: { rootType: "campaigns" } },
    };

    it("compiles scopeByService", () => {
      const catalog = build([campaign, note]);
      const entity = catalog.getEntityDetail("notes", ["m-note"])!;
      // rootLabel is required by CatalogScope; it is the root's label.
      expect(entity.scope).toEqual({ rootType: "campaigns", rootLabel: "Campaign", path: [], viaService: true });
    });

    it("rejects scopeByService together with scope", () => {
      const both = { ...recording, chat: { scope: "campaign", scopeByService: { rootType: "campaigns" } } };
      expect(() => build([campaign, both])).toThrow(/scopeByService/);
    });

    it("rejects scopeByService together with scopeShared", () => {
      const both = { ...note, chat: { scopeShared: true, scopeByService: { rootType: "campaigns" } } };
      expect(() => build([campaign, both])).toThrow(/scopeByService/);
    });

    it("rejects scopeByService to a non-root type", () => {
      const toRecording = { ...note, chat: { scopeByService: { rootType: "recordings" } } };
      expect(() => build([campaign, recording, toRecording])).toThrow(/never reaches a scope root/);
    });
  });

  describe("several scope paths", () => {
    const campaignMeta = { type: "campaigns", nodeName: "campaign", labelName: "Campaign" };
    const membershipMeta = { type: "memberships", nodeName: "membership", labelName: "Membership" };
    const membership = {
      model: membershipMeta,
      description: "A membership.",
      moduleId: "m-membership",
      fields: { kind: { type: "string", description: "Kind." } },
      relationships: {
        campaign: { model: campaignMeta, direction: "out", relationship: "MEMBER_OF", cardinality: "one" },
      },
      chat: { scope: "campaign" },
    };
    const contact = {
      model: { type: "contacts", nodeName: "contact", labelName: "Contact" },
      description: "A contact.",
      moduleId: "m-contact",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: {
        scope: [
          { model: campaignMeta, direction: "out", relationship: "PARTY_TO" },
          { model: membershipMeta, direction: "in", relationship: "MEMBER_CONTACT" },
        ],
      },
    };
    const card = {
      model: { type: "cards", nodeName: "card", labelName: "Card" },
      description: "A card.",
      moduleId: "m-card",
      fields: { code: { type: "string", description: "Code." } },
      relationships: {
        contact: {
          model: { type: "contacts", nodeName: "contact", labelName: "Contact" },
          direction: "out",
          relationship: "CARD_OF",
          cardinality: "one",
        },
      },
      chat: { scope: "contact" },
    };
    const multiModules = ["m-campaign", "m-membership", "m-contact", "m-card"];
    const partyTo = {
      key: "",
      dtoKey: "",
      cypherLabel: "PARTY_TO",
      cypherDirection: "out",
      targetLabel: "Campaign",
      targetType: "campaigns",
      inline: true,
    };
    const memberContact = {
      key: "",
      dtoKey: "",
      cypherLabel: "MEMBER_CONTACT",
      cypherDirection: "in",
      targetLabel: "Membership",
      targetType: "memberships",
      inline: true,
    };
    const memberOf = {
      key: "campaign",
      dtoKey: "campaign",
      cypherLabel: "MEMBER_OF",
      cypherDirection: "out",
      targetLabel: "Campaign",
      targetType: "campaigns",
    };
    const cardOf = {
      key: "contact",
      dtoKey: "contact",
      cypherLabel: "CARD_OF",
      cypherDirection: "out",
      targetLabel: "Contact",
      targetType: "contacts",
    };
    const docOf = {
      key: "",
      dtoKey: "",
      cypherLabel: "DOC_OF",
      cypherDirection: "out",
      targetLabel: "Contact",
      targetType: "contacts",
      inline: true,
    };
    const docWith = (onlyThrough: string) => ({
      model: { type: "docs", nodeName: "doc", labelName: "Doc" },
      description: "A doc.",
      moduleId: "m-doc",
      fields: { title: { type: "string", description: "Title." } },
      relationships: {},
      chat: { scope: { model: contact.model, direction: "out", relationship: "DOC_OF", onlyThrough } },
    });

    it("compiles the first declared path as path and the others as alternativePaths, one of them two hops through another model", () => {
      const catalog = build([campaign, membership, contact]);
      expect(catalog.getEntityDetail("contacts", multiModules)!.scope).toEqual({
        rootType: "campaigns",
        rootLabel: "Campaign",
        path: [partyTo],
        alternativePaths: [[memberContact, memberOf]],
      });
    });

    it("expands a chain through a type that declares several paths", () => {
      const catalog = build([campaign, membership, contact, card]);
      expect(catalog.getEntityDetail("cards", multiModules)!.scope).toEqual({
        rootType: "campaigns",
        rootLabel: "Campaign",
        path: [cardOf, partyTo],
        alternativePaths: [[cardOf, memberContact, memberOf]],
      });
    });

    it("a one-element array compiles exactly like the single declaration", () => {
      const single = build([campaign, recording]).getEntityDetail("recordings", modules)!.scope;
      const listed = build([campaign, { ...recording, chat: { scope: ["campaign"] } }]).getEntityDetail(
        "recordings",
        modules,
      )!.scope;
      expect(listed).toEqual(single);
      expect(listed!.alternativePaths).toBeUndefined();
      expect(Object.keys(listed!)).not.toContain("alternativePaths");
    });

    it('a one-element ["self"] list is a root like "self"', () => {
      const listedRoot = { ...campaign, chat: { scope: ["self"] } };
      const catalog = build([listedRoot, recording]);
      expect(catalog.getEntityDetail("campaigns", modules)!.scope).toEqual({
        path: [],
        rootType: "campaigns",
        rootLabel: "Campaign",
      });
      expect(catalog.getEntityDetail("recordings", modules)!.scope!.rootType).toBe("campaigns");
    });

    it("rejects paths that end at different roots", () => {
      const worldMeta = { type: "worlds", nodeName: "world", labelName: "World" };
      const world = {
        model: worldMeta,
        description: "A world.",
        moduleId: "m-world",
        fields: { name: { type: "string", description: "Name." } },
        relationships: {},
        chat: { scope: "self" },
      };
      const thatContact = {
        ...contact,
        chat: {
          scope: [
            { model: campaignMeta, direction: "out", relationship: "PARTY_TO" },
            { model: worldMeta, direction: "out", relationship: "IN_WORLD" },
          ],
        },
      };
      expect(() => build([campaign, world, thatContact])).toThrow(/different roots/);
    });

    it("onlyThrough keeps one of the target's paths", () => {
      const docModules = [...multiModules, "m-doc"];
      const throughParty = build([campaign, membership, contact, docWith("PARTY_TO")]).getEntityDetail(
        "docs",
        docModules,
      )!.scope;
      expect(throughParty).toEqual({
        rootType: "campaigns",
        rootLabel: "Campaign",
        path: [docOf, partyTo],
      });

      const throughMembership = build([campaign, membership, contact, docWith("MEMBER_CONTACT")]).getEntityDetail(
        "docs",
        docModules,
      )!.scope;
      expect(throughMembership).toEqual({
        rootType: "campaigns",
        rootLabel: "Campaign",
        path: [docOf, memberContact, memberOf],
      });

      expect(() => build([campaign, membership, contact, docWith("NOPE")])).toThrow(/onlyThrough "NOPE" matches none/);
    });

    it("rejects onlyThrough on a hop whose target is the root", () => {
      const pinned = {
        ...docWith("PARTY_TO"),
        chat: { scope: { model: campaignMeta, direction: "out", relationship: "DOC_IN", onlyThrough: "PARTY_TO" } },
      };
      expect(() => build([campaign, pinned])).toThrow(/onlyThrough "PARTY_TO" matches none/);
    });

    it("rejects self inside a list", () => {
      const selfListed = {
        ...contact,
        chat: { scope: ["self", { model: campaignMeta, direction: "out", relationship: "PARTY_TO" }] },
      };
      expect(() => build([campaign, selfListed])).toThrow(/"self" cannot be one of several scope paths/);
    });

    it("rejects an empty list", () => {
      const empty = { ...contact, chat: { scope: [] } };
      expect(() => build([campaign, empty])).toThrow(/empty chat.scope list/);
    });

    it("throws when one of the paths never reaches a root", () => {
      expect(() => build([campaign, contact])).toThrow(/never reaches a scope root/);
    });

    it("rejects writable on a type with several scope paths", () => {
      const writableContact = { ...contact, chat: { ...contact.chat, writable: true } };
      expect(() => build([campaign, membership, writableContact])).toThrow(/several scope paths/);
    });
  });
});
