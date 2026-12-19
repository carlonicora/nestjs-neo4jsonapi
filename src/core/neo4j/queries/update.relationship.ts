export const updateRelationshipQuery = (params: {
  node: string;
  relationshipName: string;
  relationshipToNode: boolean;
  label: string;
  param: string;
  values: string[];
  relationshipProperties?: { [key: string]: any }[] | ((id: string) => { [key: string]: any });
  queryParams?: any;
  /**
   * Opt-in: only link target nodes that BELONG_TO the company in `$companyId`
   * (set by `Neo4jService.initQuery()`). For writes whose target ids come from
   * request input, so an id of another firm's node never gets an edge. Pair it
   * with `Neo4jService.validateRelatedNodes()` to refuse the request instead of
   * silently skipping the foreign id.
   *
   * The linking runs inside a unit `CALL {}` subquery, so ids filtered out here
   * never reduce the outer row count: clauses appended after this fragment
   * (further relationships, SETs) still run once for `node`, even when every id
   * was filtered out.
   */
  companyScoped?: boolean;
  /**
   * Edge keys guarded by a module (`restrictedTo`). Each is written as
   * `CASE WHEN '<k>' IN keys(map[id]) THEN map[id].k ELSE rel.k END`: an item that does not
   * carry the key keeps the stored value, an explicit `null` clears it. Applies to the
   * resolver form of `relationshipProperties` only.
   */
  restrictedKeys?: string[];
}): string => {
  // COLLISION FIX: Use alias when node and param names collide
  const paramAlias = params.node.toLowerCase() === params.param.toLowerCase() ? `${params.param}_ids` : params.param;

  // SYNC queryParams: When there's a collision, copy values to the aliased key
  if (params.queryParams && params.node.toLowerCase() === params.param.toLowerCase()) {
    if (params.queryParams[params.param] !== undefined) {
      params.queryParams[paramAlias] = params.queryParams[params.param];
    }
  }

  let relationshipProps = "";
  const propertiesMapParam = `${paramAlias}PropertiesMap`;

  if (params.relationshipProperties) {
    // Check if it's a resolver function
    if (typeof params.relationshipProperties === "function") {
      // Store the function with proper type
      const resolver = params.relationshipProperties as (id: string) => { [key: string]: any };

      // Build a map by calling the resolver for each ID
      const propertiesMap: { [id: string]: { [key: string]: any } } = {};

      if (params.values && params.values.length > 0) {
        params.values.forEach((id) => {
          propertiesMap[id] = resolver(id);
        });
      }

      // Add the map to queryParams if provided
      if (params.queryParams) {
        params.queryParams[propertiesMapParam] = propertiesMap;
      }

      // Build SET clause that accesses the map: the union of the keys of every item, so a
      // key only a later item carries is still written.
      const keys = [...new Set(Object.values(propertiesMap).flatMap((props) => Object.keys(props ?? {})))];
      const restricted = new Set(params.restrictedKeys ?? []);
      relationshipProps = keys
        .map((key) =>
          restricted.has(key)
            ? `rel.${key} = CASE WHEN '${key}' IN keys($${propertiesMapParam}[id]) THEN $${propertiesMapParam}[id].${key} ELSE rel.${key} END`
            : `rel.${key} = $${propertiesMapParam}[id].${key}`,
        )
        .join(", ");
    } else {
      // Original behavior for static array
      relationshipProps = params.relationshipProperties
        .flatMap((propObj) =>
          Object.entries(propObj).map(
            ([key, value]) => `rel.${key} = ${typeof value === "string" ? "'" + value + "'" : value}`,
          ),
        )
        .join(", ");
    }
  }

  const relPattern = `${params.relationshipToNode ? "-" : "<-"}[rel:${params.relationshipName}]${params.relationshipToNode ? "->" : "-"}`;
  const setClause = relationshipProps
    ? `SET ${relationshipProps}, rel.updatedAt = datetime()`
    : `SET rel.updatedAt = datetime()`;

  let linkClause = ``;
  if (params.values && params.values.length > 0) {
    linkClause = params.companyScoped
      ? `
        WITH ${params.node}
        CALL {
          WITH ${params.node}
          UNWIND $${paramAlias} AS id
          MATCH (new:${params.label} {id: id})
          WHERE EXISTS { (new)-[:BELONGS_TO]->(:Company {id: $companyId}) }
          MERGE (${params.node})${relPattern}(new)
          ${setClause}
        }
        `
      : `
        WITH ${params.node}, $${paramAlias} AS ${paramAlias}
        UNWIND ${paramAlias} AS id
        MATCH (new:${params.label} {id: id})
        MERGE (${params.node})${relPattern}(new)
        ${setClause}
        `;
  }

  return `
    WITH ${params.node}
    OPTIONAL MATCH (${params.node})${relPattern}(existing:${params.label})
    WHERE NOT existing.id IN $${paramAlias}
    DELETE rel

    ${linkClause}
    `;
};
