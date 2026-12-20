import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClsService } from "nestjs-cls";
import { AbstractRepository } from "../abstract.repository";
import { Neo4jService } from "../../services/neo4j.service";
import { SecurityService } from "../../../security/services/security.service";
import { EntityDescriptor, RelationshipDef } from "../../../../common/interfaces/entity.schema.interface";
import { DataModelInterface, RelationshipInfo } from "../../../../common/interfaces/datamodel.interface";
import { modelRegistry } from "../../../../common/registries/registry";

/** Fixtures of the `readAs` specs: a host descriptor relating to a few generic models. */

const meta = (nodeName: string, labelName: string) => ({
  type: `${nodeName}s`,
  endpoint: `${nodeName}s`,
  nodeName,
  labelName,
});

const registeredModel = (
  nodeName: string,
  labelName: string,
  rels: { single?: RelationshipInfo[]; many?: RelationshipInfo[] } = {},
): DataModelInterface<any> => ({
  ...meta(nodeName, labelName),
  entity: undefined as any,
  mapper: vi.fn(),
  singleChildrenRelationships: rels.single ?? [],
  childrenRelationships: rels.many ?? [],
});

/** comment -[:WRITTEN_BY]-> writer (one), comment -[:WRITTEN_BY]-> user (one), comment <-[:WATCHES]- user (many); writer -> team (one). */
const includeModels = (): DataModelInterface<any>[] => [
  registeredModel("comment", "Comment", {
    single: [
      {
        nodeName: "writer",
        type: "writers",
        relationshipName: "writer",
        direction: "out",
        relationship: "WRITTEN_BY",
        cardinality: "one",
      },
      {
        nodeName: "user",
        type: "users",
        relationshipName: "user",
        direction: "out",
        relationship: "WRITTEN_BY",
        cardinality: "one",
      },
    ],
    many: [
      {
        nodeName: "user",
        type: "users",
        relationshipName: "watchers",
        direction: "in",
        relationship: "WATCHES",
        cardinality: "many",
      },
    ],
  }),
  registeredModel("writer", "Writer", {
    single: [
      {
        nodeName: "team",
        type: "teams",
        relationshipName: "team",
        direction: "out",
        relationship: "BELONGS_TO_TEAM",
        cardinality: "one",
      },
    ],
  }),
  registeredModel("team", "Team"),
  registeredModel("user", "User"),
];

const rel = (
  def: Partial<RelationshipDef> & Pick<RelationshipDef, "model" | "relationship" | "cardinality">,
): RelationshipDef => ({
  direction: "out",
  ...def,
});

const hostDescriptor = (
  relationships: Record<string, RelationshipDef>,
  isCompanyScoped = true,
): EntityDescriptor<any, any> =>
  ({
    model: { ...meta("host", "Host"), entity: undefined as any, mapper: vi.fn() },
    isCompanyScoped,
    relationships,
    relationshipKeys: {},
    fieldNames: [],
    stringFields: [],
    requiredFields: [],
    fieldDefaults: {},
    fields: {},
    computed: {},
    virtualFields: {},
    injectServices: [],
    constraints: [],
    indexes: [],
    fulltextIndexName: "",
    defaultOrderBy: "updatedAt DESC",
  }) as unknown as EntityDescriptor<any, any>;

class HostRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: EntityDescriptor<any, any>;
  constructor(descriptor: EntityDescriptor<any, any>) {
    super({} as Neo4jService, {} as SecurityService, {} as ClsService);
    this.descriptor = descriptor;
  }
  returnStatement(): string {
    return this.buildReturnStatement();
  }
}

const returnStatement = (descriptor: EntityDescriptor<any, any>): string => new HostRepo(descriptor).returnStatement();

const polymorphicPlaceholder = meta("content", "Content");

/**
 * Every default-path shape: to-one required / optional with edge fields, to-many, to-many with
 * edge fields (WITH + UNWIND), multi-label polymorphic, discriminator polymorphic with target,
 * externalSource (to-one, to-many, to-many with edge fields) and nested includes.
 */
const defaultRelationships = (): Record<string, RelationshipDef> => ({
  author: rel({ model: meta("user", "User"), relationship: "AUTHORED_BY", cardinality: "one" }),
  editor: rel({
    model: meta("user", "User"),
    relationship: "EDITED_BY",
    cardinality: "one",
    required: false,
    fields: [{ name: "since", type: "datetime" }],
  }),
  tags: rel({ model: meta("tag", "Tag"), relationship: "TAGGED_WITH", cardinality: "many" }),
  topics: rel({
    model: meta("topic", "Topic"),
    relationship: "ABOUT",
    cardinality: "many",
    fields: [
      { name: "relevance", type: "number" },
      { name: "note", type: "string" },
    ],
  }),
  references: rel({
    model: polymorphicPlaceholder,
    relationship: "REFERENCES",
    cardinality: "many",
    polymorphic: { candidates: [], discriminator: () => polymorphicPlaceholder } as any,
  }),
  taxonomy: rel({
    model: meta("taxonomy", "Taxonomy"),
    relationship: "REQUIRES",
    cardinality: "many",
    polymorphic: {
      candidates: [],
      discriminator: () => meta("taxonomy", "Taxonomy"),
      discriminatorRelationship: "SPECIALISES",
      discriminatorDirection: "in",
      includeDiscriminatorTarget: true,
    } as any,
  }),
  source: rel({
    model: meta("doc", "Doc"),
    relationship: "CITES",
    cardinality: "one",
    required: false,
    externalSource: true,
  }),
  sources: rel({ model: meta("doc", "Doc"), relationship: "QUOTES", cardinality: "many", externalSource: true }),
  ranked: rel({
    model: meta("doc", "Doc"),
    relationship: "RANKS",
    cardinality: "many",
    externalSource: true,
    fields: [{ name: "rank", type: "number" }],
  }),
  comments: rel({
    model: meta("comment", "Comment"),
    direction: "in",
    relationship: "PART_OF",
    cardinality: "many",
    include: ["writer.team", "user", "watchers"],
  }),
});

beforeEach(() => {
  for (const m of includeModels()) modelRegistry.register(m);
});

const withReadAs = (relationships: Record<string, RelationshipDef>, readAs: "rows" | "list", names: string[]) =>
  Object.fromEntries(
    Object.entries(relationships).map(([name, r]) => [name, names.includes(name) ? { ...r, readAs } : r]),
  ) as Record<string, RelationshipDef>;

describe("buildReturnStatement — default read (no readAs)", () => {
  it("emits the row shape for every kind of relationship", () => {
    expect(returnStatement(hostDescriptor(defaultRelationships()))).toBe(
      [
        "/*rbac:linked*/",
        "MATCH (host:Host)-[:BELONGS_TO]->(host_company:Company)",
        "MATCH (host)-[:AUTHORED_BY]->(host_author:User)",
        "OPTIONAL MATCH (host)-[host_editor_relationship:EDITED_BY]->(host_editor:User)",
        "OPTIONAL MATCH (host)-[:TAGGED_WITH]->(host_tags:Tag)",
        "OPTIONAL MATCH (host)-[host_topics_relationship:ABOUT]->(host_topics:Topic)",
        "OPTIONAL MATCH (host)-[:REFERENCES]->(host_references)",
        "WHERE host_references IS NULL OR any(l IN labels(host_references) WHERE l IN $polyLabels_references)",
        "OPTIONAL MATCH (host)-[:REQUIRES]->(host_taxonomy:Taxonomy)",
        "OPTIONAL MATCH (host_taxonomy)<-[:SPECIALISES]-(host_taxonomy_discTarget:Taxonomy)",
        "OPTIONAL MATCH (host)-[:CITES]->(host_source:Doc)",
        "OPTIONAL MATCH (host)-[:QUOTES]->(host_sources:Doc)",
        "OPTIONAL MATCH (host)-[host_ranked_relationship:RANKS]->(host_ranked:Doc)",
        "OPTIONAL MATCH (host)<-[:PART_OF]-(host_comments:Comment)",
        "OPTIONAL MATCH (host_comments)-[:WRITTEN_BY]->(host_comments_writer:Writer)",
        "OPTIONAL MATCH (host_comments_writer)-[:BELONGS_TO_TEAM]->(host_comments_writer_team:Team)",
        "OPTIONAL MATCH (host_comments)-[:WRITTEN_BY]->(host_comments_user:User)",
        "OPTIONAL MATCH (host_comments)<-[:WATCHES]-(host_comments_watchers:User)",
        "WITH host, host_company, host_author, host_editor, host_editor_relationship.since AS host_editor_relationship_since, host_tags, host_references, EXISTS((host_taxonomy)<-[:SPECIALISES]-()) AS host_taxonomy_hasParent, host_taxonomy_discTarget, host_taxonomy, CASE WHEN host_source IS NULL THEN NULL ELSE { labels: labels(host_source), properties: { id: host_source.id } } END AS host_source, CASE WHEN host_sources IS NULL THEN NULL ELSE { labels: labels(host_sources), properties: { id: host_sources.id } } END AS host_sources, host_comments, host_comments_writer, host_comments_writer_team, host_comments_user, host_comments_watchers, COLLECT(DISTINCT host_topics) AS host_topicss, COLLECT(CASE WHEN host_topics IS NOT NULL THEN { nodeId: host_topics.id, edgeProps: {relevance: host_topics_relationship.relevance, note: host_topics_relationship.note} } END) AS host_topics_edgePropsCollection, COLLECT(DISTINCT CASE WHEN host_ranked IS NULL THEN NULL ELSE { labels: labels(host_ranked), properties: { id: host_ranked.id } } END) AS host_rankeds, COLLECT(CASE WHEN host_ranked IS NOT NULL THEN { nodeId: host_ranked.id, edgeProps: {rank: host_ranked_relationship.rank} } END) AS host_ranked_edgePropsCollection",
        "UNWIND CASE WHEN size(host_topicss) > 0 THEN host_topicss ELSE [null] END AS host_topics",
        "UNWIND CASE WHEN size(host_rankeds) > 0 THEN host_rankeds ELSE [null] END AS host_ranked",
        "RETURN host, host_company, host_author, host_editor, host_editor_relationship_since, host_tags, host_references, host_taxonomy_hasParent, host_taxonomy_discTarget, host_taxonomy, host_source, host_sources, host_comments, host_comments_writer, host_comments_writer_team, host_comments_user, host_comments_watchers, host_topics, host_ranked, host_topics_edgePropsCollection, host_ranked_edgePropsCollection",
      ].join("\n"),
    );
  });

  it('is the same text with readAs: "rows" declared on every relationship', () => {
    const relationships = defaultRelationships();
    expect(returnStatement(hostDescriptor(withReadAs(relationships, "rows", Object.keys(relationships))))).toBe(
      returnStatement(hostDescriptor(relationships)),
    );
  });

  it('ignores readAs: "list" on a to-one relationship (defineEntity refuses it)', () => {
    const relationships = defaultRelationships();
    expect(returnStatement(hostDescriptor(withReadAs(relationships, "list", ["author", "editor", "source"])))).toBe(
      returnStatement(hostDescriptor(relationships)),
    );
  });
});

const COMMENTS = "(host)<-[:PART_OF]-(host_comments:Comment)";
const COMMENTS_WITH_EDGE = "(host)<-[host_comments_relationship:PART_OF]-(host_comments:Comment)";
const WRITER = "head([(host_comments)-[:WRITTEN_BY]->(host_comments_writer:Writer) | host_comments_writer])";
const WRITER_WITH_TEAM =
  "head([(host_comments)-[:WRITTEN_BY]->(host_comments_writer:Writer) | { node: host_comments_writer, team: head([(host_comments_writer)-[:BELONGS_TO_TEAM]->(host_comments_writer_team:Team) | host_comments_writer_team]) }])";
const USER = "head([(host_comments)-[:WRITTEN_BY]->(host_comments_user:User) | host_comments_user])";
const WATCHERS = "[(host_comments)<-[:WATCHES]-(host_comments_watchers:User) | host_comments_watchers]";

const listedComments = (include?: string[], fields?: RelationshipDef["fields"]) =>
  hostDescriptor(
    {
      comments: rel({
        model: meta("comment", "Comment"),
        direction: "in",
        relationship: "PART_OF",
        cardinality: "many",
        readAs: "list",
        ...(include ? { include } : {}),
        ...(fields ? { fields } : {}),
      }),
    },
    false,
  );

describe('buildReturnStatement — readAs: "list"', () => {
  it("returns the related nodes as one list column, with no MATCH, WITH or UNWIND", () => {
    const cypher = returnStatement(listedComments());
    expect(cypher).toBe(`/*rbac:linked*/\n` + `RETURN host, [${COMMENTS} | host_comments] AS host_comments`);
  });

  it("nests includes in each item: a to-one segment as head([...]), a to-many one as a list, shared prefixes once", () => {
    const cypher = returnStatement(listedComments(["writer.team", "writer", "user", "watchers"]));
    expect(cypher).toBe(
      `/*rbac:linked*/\n` +
        `RETURN host, [${COMMENTS} | { node: host_comments, writer: ${WRITER_WITH_TEAM}, user: ${USER}, watchers: ${WATCHERS} }] AS host_comments`,
    );
    expect(cypher).not.toMatch(/\b(MATCH|WITH|UNWIND|COLLECT)\b/);
  });

  it("puts a single include segment in the item map", () => {
    expect(returnStatement(listedComments(["writer"]))).toBe(
      `/*rbac:linked*/\n` + `RETURN host, [${COMMENTS} | { node: host_comments, writer: ${WRITER} }] AS host_comments`,
    );
  });

  it("keeps edge fields in their own complete column beside the includes", () => {
    const cypher = returnStatement(listedComments(["writer.team"], [{ name: "position", type: "number" }]));
    expect(cypher).toBe(
      `/*rbac:linked*/\n` +
        `RETURN host, [${COMMENTS_WITH_EDGE} | { node: host_comments, writer: ${WRITER_WITH_TEAM} }] AS host_comments, ` +
        `[${COMMENTS_WITH_EDGE} | { nodeId: host_comments.id, edgeProps: {position: host_comments_relationship.position} }] AS host_comments_edgePropsCollection`,
    );
  });

  it.each(["node", "hasParent", "discTarget", "writer.node"])(
    "throws when an include segment uses a reserved item-map key (%s)",
    (path) => {
      expect(() => returnStatement(listedComments([path]))).toThrow(/is reserved/);
    },
  );

  it("throws when an include segment cannot be resolved", () => {
    expect(() => returnStatement(listedComments(["nonexistent"]))).toThrow(/relationship "nonexistent" not found/);
  });

  it("resolves each include segment by JSON:API type before nodeName", () => {
    // A projection sharing the nodeName "writer", registered last, declares no team relationship.
    modelRegistry.register(registeredModel("writer", "Writer"));
    const owner = includeModels()[1];
    modelRegistry.register({ ...owner, type: "writers" });
    modelRegistry.register({ ...registeredModel("writer", "Writer"), type: "portal-writers" });
    expect(returnStatement(listedComments(["writer.team"]))).toContain(`writer: ${WRITER_WITH_TEAM}`);
  });

  it("multi-label polymorphic: drops the target label and filters the list by the candidate labels", () => {
    const relationships = defaultRelationships();
    const cypher = returnStatement(
      hostDescriptor({ references: { ...relationships.references, readAs: "list" } }, false),
    );
    expect(cypher).toBe(
      `/*rbac:linked*/\n` +
        "RETURN host, [(host)-[:REFERENCES]->(host_references) WHERE any(l IN labels(host_references) WHERE l IN $polyLabels_references) | host_references] AS host_references",
    );
  });

  it("discriminator polymorphic: hasParent and discTarget inside each item, beside the edge-props column", () => {
    const relationships = defaultRelationships();
    const taxonomy = {
      ...relationships.taxonomy,
      readAs: "list" as const,
      fields: [{ name: "level", type: "number" as const }],
    };
    const pattern = "(host)-[host_taxonomy_relationship:REQUIRES]->(host_taxonomy:Taxonomy)";
    expect(returnStatement(hostDescriptor({ taxonomy }, false))).toBe(
      `/*rbac:linked*/\n` +
        `RETURN host, [${pattern} | { node: host_taxonomy, hasParent: EXISTS((host_taxonomy)<-[:SPECIALISES]-()), ` +
        "discTarget: head([(host_taxonomy)<-[:SPECIALISES]-(host_taxonomy_discTarget:Taxonomy) | host_taxonomy_discTarget]) }] AS host_taxonomy, " +
        `[${pattern} | { nodeId: host_taxonomy.id, edgeProps: {level: host_taxonomy_relationship.level} }] AS host_taxonomy_edgePropsCollection`,
    );
  });

  it("externalSource: id-only node maps, edge props still keyed by id", () => {
    const relationships = defaultRelationships();
    const pattern = "(host)-[host_ranked_relationship:RANKS]->(host_ranked:Doc)";
    expect(returnStatement(hostDescriptor({ ranked: { ...relationships.ranked, readAs: "list" } }, false))).toBe(
      `/*rbac:linked*/\n` +
        `RETURN host, [${pattern} | CASE WHEN host_ranked IS NULL THEN NULL ELSE { labels: labels(host_ranked), properties: { id: host_ranked.id } } END] AS host_ranked, ` +
        `[${pattern} | { nodeId: host_ranked.id, edgeProps: {rank: host_ranked_relationship.rank} }] AS host_ranked_edgePropsCollection`,
    );
  });
});

describe('buildReturnStatement — default and readAs: "list" relationships in one descriptor', () => {
  const tagsList = "[(host)-[:TAGGED_WITH]->(host_tags:Tag) | host_tags] AS host_tags";

  it("keeps the default text of the other relationships and appends the list columns after the WITH / UNWIND", () => {
    const relationships = defaultRelationships();
    const { tags, ...others } = relationships;
    const cypher = returnStatement(hostDescriptor({ ...others, tags: { ...tags, readAs: "list" } }));
    const defaultText = returnStatement(hostDescriptor(others));

    expect(defaultText).toContain("\nWITH ");
    expect(cypher).toBe(`${defaultText}, ${tagsList}`);
    expect(cypher).not.toContain("OPTIONAL MATCH (host)-[:TAGGED_WITH]");
  });

  it("appends the list columns to a RETURN without WITH", () => {
    const { author, tags } = defaultRelationships();
    const defaultText = returnStatement(hostDescriptor({ author }));
    expect(defaultText).not.toContain("WITH ");
    expect(returnStatement(hostDescriptor({ author, tags: { ...tags, readAs: "list" } }))).toBe(
      `${defaultText}, ${tagsList}`,
    );
  });

  it("keeps the declaration order of the list columns, each after every default column", () => {
    const { author, tags, topics } = defaultRelationships();
    const cypher = returnStatement(
      hostDescriptor({ tags: { ...tags, readAs: "list" }, author, topics: { ...topics, readAs: "list" } }),
    );
    expect(cypher).toBe(
      `${returnStatement(hostDescriptor({ author }))}, ${tagsList}, ` +
        "[(host)-[host_topics_relationship:ABOUT]->(host_topics:Topic) | host_topics] AS host_topics, " +
        "[(host)-[host_topics_relationship:ABOUT]->(host_topics:Topic) | { nodeId: host_topics.id, edgeProps: {relevance: host_topics_relationship.relevance, note: host_topics_relationship.note} }] AS host_topics_edgePropsCollection",
    );
  });
});
