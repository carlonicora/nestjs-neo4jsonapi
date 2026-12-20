import { DescribeEntityTool, describeCatalogEntity } from "../describe-entity.tool";
import { renderCompactDescriptions } from "../../services/compact-description";

describe("DescribeEntityTool", () => {
  const catalog = {
    getEntityDetail: (type: string, mods: string[]) => {
      if (type !== "accounts" || !mods.includes("11111111-1111-1111-1111-111111111111")) return null;
      return {
        type: "accounts",
        moduleId: "11111111-1111-1111-1111-111111111111",
        description: "A customer or supplier.",
        fields: [{ name: "name", type: "string", description: "Display name.", filterable: true, sortable: true }],
        relationships: [
          {
            name: "orders",
            targetType: "orders",
            cardinality: "many",
            description: "Orders placed.",
            cypherDirection: "out",
            cypherLabel: "PLACED",
            isReverse: false,
            sourceType: "accounts",
          },
        ],
        nodeName: "account",
        labelName: "Account",
      };
    },
  } as any;

  const factory: any = {
    resolveEntity: (t: string, c: any) =>
      catalog.getEntityDetail(t, c.userModuleIds) ?? { error: `Entity type "${t}" is not available.` },
    resolveService: () => undefined,
    capture: async (_r: any, fn: any, rec: any[]) => {
      const v = await fn();
      rec.push({});
      return v;
    },
  };
  const tool = new DescribeEntityTool(factory);

  it("renderMap lists every readable type and relationship, sorted, with no fields", () => {
    const entities: Record<string, any> = {
      orders: {
        type: "orders",
        description: "An order.",
        fields: [{ name: "total", type: "number", description: "Total.", filterable: true, sortable: true }],
        relationships: [
          { name: "lines", targetType: "order-lines", cardinality: "many", description: "Its lines." },
          { name: "account", targetType: "accounts", cardinality: "one", description: "Who placed it." },
        ],
        bridge: { materialiseTo: ["account"] },
      },
      accounts: {
        type: "accounts",
        description: "A customer or supplier.",
        fields: [{ name: "name", type: "string", description: "Display name.", filterable: true, sortable: true }],
        relationships: [{ name: "related", targetType: "*", cardinality: "many", description: "Linked records." }],
      },
    };
    const mapFactory: any = {
      accessibleTypes: () => ["orders", "missing", "accounts"],
      resolveEntity: (t: string) => entities[t] ?? { error: "not available" },
      resolveService: () => undefined,
    };
    const ctx = { companyId: "c", userId: "u", userModuleIds: ["m"] };
    const out = new DescribeEntityTool(mapFactory).renderMap(ctx);

    expect(out.types).toEqual(["accounts", "orders"]);
    expect(out.text).toBe(
      [
        "Types:",
        "- accounts: A customer or supplier.",
        "- orders: An order. (bridge, materialiseTo: account)",
        "",
        "Relationships (type.relationship -> target type):",
        "- accounts.related -> * (many)",
        "- orders.account -> accounts (one)",
        "- orders.lines -> order-lines (many)",
      ].join("\n"),
    );
    expect(out.approxTokens).toBe(Math.ceil(out.text.length / 4));
    expect(out.text).not.toContain("Display name");
    expect(new DescribeEntityTool(mapFactory).renderMap(ctx).text).toBe(out.text);
  });

  it("renderMap is empty when the user can read no type", () => {
    const none: any = {
      accessibleTypes: () => [],
      resolveEntity: () => ({ error: "x" }),
      resolveService: () => undefined,
    };
    expect(new DescribeEntityTool(none).renderMap({ companyId: "c", userId: "u", userModuleIds: [] })).toEqual({
      text: "",
      types: [],
      approxTokens: 0,
    });
  });

  it("buildDescription returns entity detail stripped of internal cypher fields", async () => {
    const out = tool.buildDescription("accounts", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });
    expect(out).toEqual({
      type: "accounts",
      description: "A customer or supplier.",
      fields: [
        {
          name: "name",
          type: "string",
          description: "Display name.",
          filterable: true,
          sortable: true,
          operators: ["eq", "ne", "in", "like", "isNull", "isNotNull"],
        },
      ],
      relationships: [{ name: "orders", targetType: "orders", cardinality: "many", description: "Orders placed." }],
    });
  });

  it("returns the compact schema", async () => {
    const ctx = { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] };
    const recorder: any[] = [];
    const out: any = await tool.invoke({ type: "accounts" }, ctx, recorder);
    const description = tool.buildDescription("accounts", ctx);
    if ("error" in description) throw new Error(description.error);
    expect(out).toEqual({ type: "accounts", schema: renderCompactDescriptions([description], { standalone: true }) });
    expect(out.schema).toContain("## accounts");
    expect(out.schema).toContain("- name (string) [filter O1]: Display name.");
    expect(out.schema).toContain("- orders -> orders (many): Orders placed.");
    // The call is still recorded: the read tools' describe-first gate depends on it.
    expect(recorder).toHaveLength(1);
  });

  it("invoke returns the error object for an unknown type", async () => {
    const out = await tool.invoke(
      { type: "widgets" },
      { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] },
      [],
    );
    expect(out).toEqual({ error: 'Entity type "widgets" is not available.' });
  });

  it("invokeForMcp returns the structured description and the schema text", async () => {
    const ctx = { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] };
    const recorder: any[] = [];
    const out: any = await tool.invokeForMcp({ type: "accounts" }, ctx, recorder);
    const viaInvoke: any = await tool.invoke({ type: "accounts" }, ctx, []);
    expect(out.type).toBe("accounts");
    expect(out.fields[0].operators).toEqual(["eq", "ne", "in", "like", "isNull", "isNotNull"]);
    expect(out.relationships[0].cardinality).toBe("many");
    expect(out.schema).toBe(viaInvoke.schema);
    expect(out).toEqual({ ...tool.buildDescription("accounts", ctx), schema: viaInvoke.schema });
    // Recorded like invoke: the describe-first gate depends on it.
    expect(recorder).toHaveLength(1);
  });

  it("invokeForMcp returns the error object for an unknown type", async () => {
    const out = await tool.invokeForMcp(
      { type: "widgets" },
      { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] },
      [],
    );
    expect(out).toEqual({ error: 'Entity type "widgets" is not available.' });
  });

  it("invoke still returns {type, schema} only", async () => {
    const ctx = { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] };
    const out: any = await tool.invoke({ type: "accounts" }, ctx, []);
    expect(Object.keys(out).sort()).toEqual(["schema", "type"]);
  });

  describe("filter operators", () => {
    const fields = [
      { name: "name", type: "string", description: "Name.", filterable: true, sortable: true },
      { name: "decisionDate", type: "date", description: "Decision date.", filterable: true, sortable: true },
      { name: "notes", type: "string", description: "Notes.", filterable: false, sortable: false },
    ];
    const describeWith = async (svc: unknown) => {
      const opsFactory: any = {
        resolveEntity: () => ({
          type: "judgements",
          moduleId: "m",
          description: "A judgement.",
          fields,
          relationships: [],
          nodeName: "judgement",
          labelName: "Judgement",
        }),
        resolveService: () => svc,
        capture: factory.capture,
      };
      const out: any = new DescribeEntityTool(opsFactory).buildDescription("judgements", {
        companyId: "c",
        userId: "u",
        userModuleIds: ["m"],
      });
      return Object.fromEntries(out.fields.map((f: any) => [f.name, f.operators]));
    };

    it("lists operators per field type", async () => {
      const ops = await describeWith(undefined);
      expect(ops.name).toEqual(["eq", "ne", "in", "like", "isNull", "isNotNull"]);
      expect(ops.decisionDate).toEqual(["eq", "ne", "gt", "gte", "lt", "lte", "isNull", "isNotNull"]);
      expect(ops.notes).toEqual([]);
    });

    it("uses the service's filterCapabilities when present", async () => {
      const ops = await describeWith({
        filterCapabilities: () => [
          { field: "name", operators: ["eq", "like"] },
          { field: "decisionDate", operators: ["gte", "lte"] },
        ],
      });
      expect(ops.name).toEqual(["eq", "like"]);
      expect(ops.decisionDate).toEqual(["gte", "lte"]);
      expect(ops.notes).toEqual([]);
    });

    it("describe_entity prints capability values and filterable:false for a field with no operators", async () => {
      const opsFactory: any = {
        resolveEntity: () => ({
          type: "judgements",
          moduleId: "m",
          description: "A judgement.",
          fields: [
            { name: "source", type: "string", description: "Source.", filterable: true, sortable: true },
            { name: "year", type: "string", description: "Year.", filterable: true, sortable: true },
            { name: "decisionDate", type: "date", description: "Decision date.", filterable: true, sortable: true },
          ],
          relationships: [],
          nodeName: "judgement",
          labelName: "Judgement",
        }),
        resolveService: () => ({
          filterCapabilities: () => [
            { field: "source", operators: ["eq"], values: ["SNCASS", "EURLEX"] },
            // Capabilities win over the type table: a string field may take range operators.
            { field: "year", operators: ["eq", "gt", "gte", "lt", "lte"] },
            { field: "decisionDate", operators: [] },
          ],
        }),
        capture: factory.capture,
      };
      const out: any = new DescribeEntityTool(opsFactory).buildDescription("judgements", {
        companyId: "c",
        userId: "u",
        userModuleIds: ["m"],
      });
      const byName = Object.fromEntries(out.fields.map((f: any) => [f.name, f]));
      expect(byName.source).toMatchObject({ filterable: true, operators: ["eq"], values: ["SNCASS", "EURLEX"] });
      expect(byName.year).toMatchObject({ filterable: true, operators: ["eq", "gt", "gte", "lt", "lte"] });
      expect(byName.year).not.toHaveProperty("values");
      expect(byName.decisionDate).toMatchObject({ filterable: false, operators: [] });
    });

    it("lists no operator for a filterable field the service does not support", async () => {
      const ops = await describeWith({ filterCapabilities: () => [{ field: "name", operators: ["eq"] }] });
      expect(ops.name).toEqual(["eq"]);
      expect(ops.decisionDate).toEqual([]);
    });
  });

  it("returns error object for unknown type without throwing", async () => {
    const out = tool.buildDescription("widgets", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });
    expect(out).toEqual({ error: 'Entity type "widgets" is not available.' });
  });

  it("propagates a retry suggestion verbatim from the factory error object", async () => {
    const suggestionFactory: any = {
      resolveEntity: (_t: string, _c: any) => ({
        error: 'Entity type "bom" is not available. Retry this call now with type "boms".',
        suggestion: "boms",
      }),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const t = new DescribeEntityTool(suggestionFactory);
    const out: any = t.buildDescription("bom", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });
    expect(out.error).toMatch(/Retry this call now with type "boms"\./);
    expect(out.suggestion).toBe("boms");
  });

  it("returns error object for type outside user modules", async () => {
    const out = tool.buildDescription("accounts", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["22222222-2222-2222-2222-222222222222"],
    });
    expect((out as any).error).toMatch(/not available/);
  });

  it("marks every field with stage when the entity declares chat.list", async () => {
    const listCatalog = {
      getEntityDetail: (_type: string, _mods: string[]) => ({
        type: "articles",
        moduleId: "11111111-1111-1111-1111-111111111111",
        description: "A published article.",
        fields: [
          { name: "name", type: "string", description: "Display name.", filterable: true, sortable: true },
          { name: "notes", type: "string", description: "Internal notes.", filterable: false, sortable: false },
        ],
        relationships: [],
        nodeName: "article",
        labelName: "Article",
        list: ["name"],
      }),
    } as any;

    const listFactory: any = {
      resolveEntity: (t: string, c: any) =>
        listCatalog.getEntityDetail(t, c.userModuleIds) ?? { error: `Entity type "${t}" is not available.` },
      resolveService: () => undefined,
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };

    const listTool = new DescribeEntityTool(listFactory);
    const out: any = listTool.buildDescription("articles", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });

    const name = out.fields.find((f: any) => f.name === "name");
    const notes = out.fields.find((f: any) => f.name === "notes");
    expect(name.stage).toBe("list");
    expect(notes.stage).toBe("detail");
  });

  it("emits no stage key for an entity without chat.list", async () => {
    const out: any = tool.buildDescription("accounts", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });

    for (const field of out.fields) {
      expect(field).not.toHaveProperty("stage");
    }
  });

  describe("writable flags", () => {
    // The model fills whatever describe_entity shows it, so a writable entity has
    // to say which fields and relationships it may actually set — otherwise the
    // refusal only lands after the user approved the action.
    const article = (writableOverrides: Record<string, unknown>) => ({
      type: "articles",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A published article.",
      fields: [
        { name: "name", type: "string", description: "Name.", filterable: true, sortable: true },
        { name: "tldr", type: "string", description: "Generated one-liner.", filterable: false, sortable: false },
      ],
      relationships: [
        {
          name: "project",
          sourceType: "articles",
          targetType: "projects",
          cardinality: "one",
          description: "Scope.",
          cypherDirection: "out",
          cypherLabel: "PART_OF",
          isReverse: false,
        },
        {
          name: "issues",
          sourceType: "articles",
          targetType: "issues",
          cardinality: "many",
          description: "Issues this article appears in.",
          cypherDirection: "out",
          cypherLabel: "APPEARS_IN",
          isReverse: false,
        },
        {
          name: "tags",
          sourceType: "articles",
          targetType: "tags",
          cardinality: "many",
          description: "Tags carried by this article.",
          cypherDirection: "in",
          cypherLabel: "CARRIED_BY",
          isReverse: true,
          inverseKey: "carrier",
        },
        {
          name: "related",
          sourceType: "articles",
          targetType: "*",
          cardinality: "many",
          description: "Records linked to this one.",
          cypherDirection: "out",
          cypherLabel: "RELATES_TO",
          isReverse: false,
          polymorphic: true,
        },
      ],
      nodeName: "article",
      labelName: "Article",
      scope: {
        rootType: "projects",
        rootLabel: "Project",
        path: [
          {
            key: "project",
            cypherLabel: "PART_OF",
            cypherDirection: "out",
            targetLabel: "Project",
            targetType: "projects",
          },
        ],
      },
      writable: true,
      ...writableOverrides,
    });

    const describeArticle = async (writableOverrides: Record<string, unknown>) => {
      const writableFactory: any = {
        resolveEntity: () => article(writableOverrides),
        resolveService: () => undefined,
        capture: async (_r: any, fn: any, rec: any[]) => {
          const v = await fn();
          rec.push({});
          return v;
        },
      };
      return new DescribeEntityTool(writableFactory).buildDescription("articles", {
        companyId: "c",
        userId: "u",
        userModuleIds: ["11111111-1111-1111-1111-111111111111"],
      }) as any;
    };

    const flags = (entries: any[]) =>
      Object.fromEntries(entries.map((entry: any) => [entry.name, entry.writable])) as Record<string, unknown>;

    it("marks every described field writable for the legacy chat.writable: true", async () => {
      const out = await describeArticle({});
      expect(flags(out.fields)).toEqual({ name: true, tldr: true });
    });

    it("marks only the listed fields writable for the allow-list form", async () => {
      const out = await describeArticle({ writableFields: ["name"], writableRelationships: [] });
      expect(flags(out.fields)).toEqual({ name: true, tldr: false });
    });

    it("never marks the scope, reverse or polymorphic relationships writable", async () => {
      const out = await describeArticle({});
      expect(flags(out.relationships)).toEqual({ project: false, issues: true, tags: false, related: false });
    });

    it("marks only the listed relationships writable for the allow-list form", async () => {
      const out = await describeArticle({ writableFields: ["name"], writableRelationships: [] });
      expect(flags(out.relationships)).toEqual({ project: false, issues: false, tags: false, related: false });
    });

    it("omits the flag entirely for a read-only entity", async () => {
      const out: any = tool.buildDescription("accounts", {
        companyId: "c",
        userId: "u",
        userModuleIds: ["11111111-1111-1111-1111-111111111111"],
      });
      for (const field of out.fields) expect(field).not.toHaveProperty("writable");
      for (const relationship of out.relationships) expect(relationship).not.toHaveProperty("writable");
    });

    /** Two extra forward relationships: a to-one `location` and a `highlight` carrying an edge field. */
    const extraRelationships = [
      {
        name: "location",
        sourceType: "articles",
        targetType: "locations",
        cardinality: "one",
        description: "Where this article is filed.",
        cypherDirection: "out",
        cypherLabel: "AT",
        isReverse: false,
      },
      {
        name: "highlight",
        sourceType: "articles",
        targetType: "issues",
        cardinality: "many",
        description: "Issues this article is highlighted in.",
        cypherDirection: "out",
        cypherLabel: "HIGHLIGHTED_IN",
        isReverse: false,
        edgeFields: [{ name: "highlightDescription", type: "string", required: true }],
      },
    ];

    const withRelationships = (overrides: Record<string, unknown>, relatedExtra: Record<string, unknown> = {}) => {
      const base: any = article(overrides);
      return {
        ...base,
        relationships: [
          ...base.relationships.map((r: any) => (r.name === "related" ? { ...r, ...relatedExtra } : r)),
          ...extraRelationships,
        ],
      };
    };

    it("marks a links-only type, single links, edge fields and a create-only related", () => {
      const out: any = describeCatalogEntity(
        withRelationships(
          {
            linksOnly: true,
            writableFields: [],
            writableRelationships: ["issues", "location", "highlight"],
            singleRelationships: ["issues"],
          },
          { createOnly: true },
        ) as any,
        undefined,
      );
      const byName = Object.fromEntries(out.relationships.map((r: any) => [r.name, r]));
      expect(out.linksOnly).toBe(true);
      expect(byName.issues.single).toBe(true);
      expect(byName.location.single).toBe(true);
      expect(byName.highlight).not.toHaveProperty("single");
      expect(byName.highlight.edgeFields).toEqual([{ name: "highlightDescription", type: "string", required: true }]);
      expect(byName.project).not.toHaveProperty("single");
      expect(byName.related).toMatchObject({ writable: true, createOnly: true });

      // A non-writable type still offers the create-only related, and nothing else.
      const readOnly: any = describeCatalogEntity(
        withRelationships({ writable: undefined }, { createOnly: true }) as any,
        undefined,
      );
      const readOnlyByName = Object.fromEntries(readOnly.relationships.map((r: any) => [r.name, r]));
      expect(readOnlyByName.related).toMatchObject({ writable: true, createOnly: true });
      expect(readOnlyByName.issues).not.toHaveProperty("writable");
      expect(readOnlyByName.highlight).not.toHaveProperty("edgeFields");
      expect(readOnly).not.toHaveProperty("linksOnly");
    });

    it("describe output is unchanged for a catalog with no new options", () => {
      const out = describeCatalogEntity(
        withRelationships({ writableFields: ["name"], writableRelationships: ["location"] }) as any,
        undefined,
      );
      const stringOps = ["eq", "ne", "in", "like", "isNull", "isNotNull"];
      expect(out).toStrictEqual({
        type: "articles",
        description: "A published article.",
        fields: [
          {
            name: "name",
            type: "string",
            description: "Name.",
            filterable: true,
            sortable: true,
            operators: stringOps,
            writable: true,
          },
          {
            name: "tldr",
            type: "string",
            description: "Generated one-liner.",
            filterable: false,
            sortable: false,
            operators: [],
            writable: false,
          },
        ],
        relationships: [
          { name: "project", targetType: "projects", cardinality: "one", description: "Scope.", writable: false },
          {
            name: "issues",
            targetType: "issues",
            cardinality: "many",
            description: "Issues this article appears in.",
            writable: false,
          },
          {
            name: "tags",
            targetType: "tags",
            cardinality: "many",
            description: "Tags carried by this article.",
            writable: false,
          },
          {
            name: "related",
            targetType: "*",
            cardinality: "many",
            description: "Records linked to this one.",
            writable: false,
          },
          {
            name: "location",
            targetType: "locations",
            cardinality: "one",
            description: "Where this article is filed.",
            writable: true,
          },
          {
            name: "highlight",
            targetType: "issues",
            cardinality: "many",
            description: "Issues this article is highlighted in.",
            writable: false,
          },
        ],
      });
    });
  });

  it("includes bridge in the response when the entity is a bridge", async () => {
    const bridgeCatalog = {
      getEntityDetail: (_type: string, _mods: string[]) => ({
        type: "bom-entries",
        moduleId: "11111111-1111-1111-1111-111111111111",
        description: "Junction record.",
        fields: [{ name: "position", type: "number", description: "Row order.", filterable: true, sortable: true }],
        relationships: [
          {
            name: "item",
            targetType: "items",
            cardinality: "one",
            description: "Item this entry refers to.",
            cypherDirection: "out",
            cypherLabel: "FOR_ITEM",
            isReverse: false,
            sourceType: "bom-entries",
          },
        ],
        nodeName: "bomEntry",
        labelName: "BomEntry",
        bridge: { materialiseTo: ["item"] },
      }),
    } as any;

    const bridgeFactory: any = {
      resolveEntity: (t: string, c: any) =>
        bridgeCatalog.getEntityDetail(t, c.userModuleIds) ?? { error: `Entity type "${t}" is not available.` },
      resolveService: () => undefined,
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };

    const bridgeTool = new DescribeEntityTool(bridgeFactory);
    const out = bridgeTool.buildDescription("bom-entries", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });

    expect((out as any).bridge).toEqual({ materialiseTo: ["item"] });
    expect((out as any).type).toBe("bom-entries");
  });

  it("lists detail fields marked as read_entity only", async () => {
    const detailFactory: any = {
      resolveEntity: (t: string, c: any) => {
        const base = catalog.getEntityDetail(t, c.userModuleIds);
        return base
          ? {
              ...base,
              detailFields: [{ name: "body", type: "string", description: "b", filterable: false, sortable: false }],
            }
          : { error: "nope" };
      },
      capture: factory.capture,
      resolveService: () => undefined,
    };
    const t = new DescribeEntityTool(detailFactory);
    const out: any = t.buildDescription("accounts", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });
    expect(out.detailFields).toEqual([{ name: "body", type: "string", description: "b", availableOn: "read_entity" }]);
    expect(out.fields).toEqual([
      {
        name: "name",
        type: "string",
        description: "Display name.",
        filterable: true,
        sortable: true,
        operators: ["eq", "ne", "in", "like", "isNull", "isNotNull"],
      },
    ]);
  });
});

/**
 * A richtext field is rendered to markdown on read and converted back on write,
 * so describe_entity has to say the field's wire format is markdown — otherwise
 * the model has no way to know the two directions match.
 */
describe("DescribeEntityTool — richtext fields", () => {
  const richtextCatalog = {
    getEntityDetail: () => ({
      type: "articles",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "An article.",
      fields: [
        { name: "name", type: "string", description: "Display name.", filterable: true, sortable: true },
        {
          name: "description",
          type: "string",
          description: "Notes.",
          filterable: false,
          sortable: false,
          kind: { type: "richtext" },
        },
        {
          name: "fee",
          type: "number",
          description: "Fee.",
          filterable: true,
          sortable: true,
          kind: { type: "money", minorUnits: 2 },
        },
      ],
      relationships: [],
      nodeName: "article",
      labelName: "Article",
    }),
  } as any;

  const factory: any = {
    resolveEntity: (t: string, c: any) => richtextCatalog.getEntityDetail(t, c.userModuleIds),
    resolveService: () => undefined,
    capture: async (_r: any, fn: any, rec: any[]) => {
      const v = await fn();
      rec.push({});
      return v;
    },
  };

  it('marks a richtext field format: "markdown" and leaves every other kind alone', async () => {
    const out: any = new DescribeEntityTool(factory).buildDescription("articles", {
      companyId: "c",
      userId: "u",
      userModuleIds: ["11111111-1111-1111-1111-111111111111"],
    });
    const byName = new Map(out.fields.map((field: any) => [field.name, field]));

    expect(byName.get("description")).toEqual({
      name: "description",
      type: "string",
      description: "Notes.",
      filterable: false,
      sortable: false,
      operators: [],
      kind: { type: "richtext" },
      format: "markdown",
    });
    expect(byName.get("fee")).not.toHaveProperty("format");
    expect(byName.get("name")).not.toHaveProperty("format");
  });
});
