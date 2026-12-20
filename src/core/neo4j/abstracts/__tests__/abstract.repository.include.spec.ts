import { describe, it, expect, beforeEach, vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";
import { Neo4jService } from "../../services/neo4j.service";
import { SecurityService } from "../../../security/services/security.service";
import { EntityDescriptor, RelationshipDef } from "../../../../common/interfaces/entity.schema.interface";
import { DataModelInterface } from "../../../../common/interfaces/datamodel.interface";
import { modelRegistry } from "../../../../common/registries/registry";
import { ClsService } from "nestjs-cls";

interface ArticleE {
  id: string;
}
type ArticleRels = { remarks: RelationshipDef };

const remarkModel = (): DataModelInterface<any> => ({
  type: "remarks",
  endpoint: "remarks",
  nodeName: "remark",
  labelName: "Remark",
  entity: undefined as any,
  mapper: vi.fn(),
  singleChildrenRelationships: [
    {
      nodeName: "author",
      relationshipName: "author",
      direction: "out",
      relationship: "AUTHORED_BY",
      cardinality: "one",
      required: false,
    },
    {
      nodeName: "user",
      relationshipName: "user",
      direction: "out",
      relationship: "AUTHORED_BY",
      cardinality: "one",
      required: false,
    },
  ],
  childrenRelationships: [],
});
const authorModel = (): DataModelInterface<any> => ({
  type: "authors",
  endpoint: "authors",
  nodeName: "author",
  labelName: "Author",
  entity: undefined as any,
  mapper: vi.fn(),
  singleChildrenRelationships: [
    {
      nodeName: "chapter",
      relationshipName: "chapter",
      direction: "out",
      relationship: "BELONGS_TO_CHAPTER",
      cardinality: "one",
      required: false,
    },
  ],
  childrenRelationships: [],
});
const chapterModel = (): DataModelInterface<any> => ({
  type: "chapters",
  endpoint: "chapters",
  nodeName: "chapter",
  labelName: "Chapter",
  entity: undefined as any,
  mapper: vi.fn(),
  singleChildrenRelationships: [],
  childrenRelationships: [],
});
const userModel = (): DataModelInterface<any> => ({
  type: "users",
  endpoint: "users",
  nodeName: "user",
  labelName: "User",
  entity: undefined as any,
  mapper: vi.fn(),
  singleChildrenRelationships: [],
  childrenRelationships: [],
});

const articleDescriptor = (include?: string[]): EntityDescriptor<ArticleE, ArticleRels> => ({
  model: {
    type: "articles",
    endpoint: "articles",
    nodeName: "article",
    labelName: "Article",
    entity: undefined as any,
    mapper: vi.fn(),
  },
  isCompanyScoped: false,
  relationships: {
    remarks: {
      model: { type: "remarks", endpoint: "remarks", nodeName: "remark", labelName: "Remark" },
      direction: "in",
      relationship: "PART_OF",
      cardinality: "many",
      required: false,
      include,
    },
  },
  relationshipKeys: { remarks: "remarks" },
  fieldNames: [],
  stringFields: [],
  requiredFields: [],
  fieldDefaults: {},
  fields: {},
  computed: {},
  virtualFields: {},
  injectServices: [],
  constraints: [{ property: "id", type: "UNIQUE" }],
  indexes: [],
  fulltextIndexName: "",
  defaultOrderBy: "updatedAt DESC",
});

class ArticleRepo extends AbstractRepository<ArticleE, ArticleRels> {
  protected readonly descriptor: EntityDescriptor<ArticleE, ArticleRels>;
  constructor(include?: string[]) {
    super({} as Neo4jService, {} as SecurityService, {} as ClsService);
    this.descriptor = articleDescriptor(include);
  }
  public exposedBuildReturnStatement(): string {
    return this.buildReturnStatement();
  }
}

beforeEach(() => {
  for (const m of [remarkModel(), authorModel(), chapterModel(), userModel()]) modelRegistry.register(m);
});

describe("buildReturnStatement — nested include", () => {
  it("emits a nested OPTIONAL MATCH and column for a single include segment", () => {
    const cypher = new ArticleRepo(["author"]).exposedBuildReturnStatement();
    expect(cypher).toContain("OPTIONAL MATCH (article_remarks)-[:AUTHORED_BY]->(article_remarks_author:Author)");
    expect(cypher).toMatch(/RETURN[^]*article_remarks_author/);
  });

  it("emits each segment of a multi-level path with correct labels", () => {
    const cypher = new ArticleRepo(["author.chapter"]).exposedBuildReturnStatement();
    expect(cypher).toContain("OPTIONAL MATCH (article_remarks)-[:AUTHORED_BY]->(article_remarks_author:Author)");
    expect(cypher).toContain(
      "OPTIONAL MATCH (article_remarks_author)-[:BELONGS_TO_CHAPTER]->(article_remarks_author_chapter:Chapter)",
    );
    expect(cypher).toMatch(/RETURN[^]*article_remarks_author_chapter/);
  });

  it("deduplicates a shared path prefix without dropping the deeper segment", () => {
    const cypher = new ArticleRepo(["author.chapter", "author"]).exposedBuildReturnStatement();
    const occurrences =
      cypher.split("OPTIONAL MATCH (article_remarks)-[:AUTHORED_BY]->(article_remarks_author:Author)").length - 1;
    expect(occurrences).toBe(1);
    expect(cypher).toContain(
      "OPTIONAL MATCH (article_remarks_author)-[:BELONGS_TO_CHAPTER]->(article_remarks_author_chapter:Chapter)",
    );
  });

  it("throws when an include segment cannot be resolved", () => {
    expect(() => new ArticleRepo(["nonexistent"]).exposedBuildReturnStatement()).toThrow(
      /relationship "nonexistent" not found/,
    );
  });

  it("is byte-identical to the no-include output when include is absent (regression)", () => {
    const withUndefined = new ArticleRepo(undefined).exposedBuildReturnStatement();
    const withEmpty = new ArticleRepo([]).exposedBuildReturnStatement();
    expect(withUndefined).toBe(withEmpty);
    expect(withUndefined).not.toContain("article_remarks_author");
  });
});
