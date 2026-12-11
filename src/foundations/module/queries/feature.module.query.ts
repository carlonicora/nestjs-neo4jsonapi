/**
 * Cypher expression that merges a list of permission values (the module default
 * plus one value per role) into the effective value. Rule (spec §5.2): any `true`
 * → `true`; else, if the strings hold at least one alternative, the union of
 * alternatives (split on `|`, trimmed, empties dropped, deduped, sorted, joined
 * with `|`); else the first value (`false` when none).
 *
 * The TypeScript twin is `mergePermissionValues` in
 * `foundations/rbac/dsl/merge-permission-values.ts`; keep both in step.
 *
 * `valuesVar` is interpolated into the Cypher text: it MUST be a fixed list alias
 * written in code (e.g. "readValues"), never request input.
 */
export function effectivePermissionCypher(valuesVar: string): string {
  const alternatives = `[a IN apoc.coll.flatten([s IN [x IN ${valuesVar} WHERE apoc.meta.cypher.type(x) = 'STRING'] | [t IN split(s, '|') | trim(t)]]) WHERE a <> '']`;
  return `CASE
      WHEN any(x IN ${valuesVar} WHERE x = true) THEN true
      WHEN size(${alternatives}) > 0 THEN apoc.text.join(apoc.coll.sort(apoc.coll.toSet(${alternatives})), '|')
      ELSE coalesce(head(${valuesVar}), false)
    END`;
}

// Permission resolution logic - reusable for both regular users and administrators.
// Merges the module default with every role's value per action through
// `effectivePermissionCypher` (any true wins; else the union of every path
// alternative; else the first value).
// Expects: m (module), perm (HAS_PERMISSIONS relationship, can be null)
export const modulePermissionResolutionQuery = `
    WITH m,
        coalesce(apoc.convert.fromJsonList(m.permissions), []) AS defaultPermissions,
        collect(perm) AS perms
    WITH m, defaultPermissions,
        apoc.coll.flatten([p IN perms | coalesce(apoc.convert.fromJsonList(p.permissions), [])]) AS rolePerms
    WITH m,
        head([x IN defaultPermissions WHERE x.type = 'create' | x.value]) AS defaultCreate,
        head([x IN defaultPermissions WHERE x.type = 'read'   | x.value]) AS defaultRead,
        head([x IN defaultPermissions WHERE x.type = 'update' | x.value]) AS defaultUpdate,
        head([x IN defaultPermissions WHERE x.type = 'delete' | x.value]) AS defaultDelete,
        rolePerms
    WITH m,
        [defaultCreate] + [x IN rolePerms WHERE x.type = 'create' | x.value] AS createValues,
        [defaultRead]   + [x IN rolePerms WHERE x.type = 'read'   | x.value] AS readValues,
        [defaultUpdate] + [x IN rolePerms WHERE x.type = 'update' | x.value] AS updateValues,
        [defaultDelete] + [x IN rolePerms WHERE x.type = 'delete' | x.value] AS deleteValues
    WITH m,
        ${effectivePermissionCypher("createValues")} AS effectiveCreate,
        ${effectivePermissionCypher("readValues")} AS effectiveRead,
        ${effectivePermissionCypher("updateValues")} AS effectiveUpdate,
        ${effectivePermissionCypher("deleteValues")} AS effectiveDelete
    WITH m, apoc.convert.toJson([
            { type: "create", value: effectiveCreate },
            { type: "read",   value: effectiveRead },
            { type: "update", value: effectiveUpdate },
            { type: "delete", value: effectiveDelete }
        ]) AS newPermissions
    CALL apoc.create.vNode(
    labels(m),
    apoc.map.merge(properties(m), { permissions: newPermissions })
    ) YIELD node AS module

    RETURN module
`;

// For regular users: modules via Company → Features → Modules
// The role read is the membershipRoleMatch expansion bound to the `company` alias the
// caller already binds (this file exports plain strings, so the helper cannot be used
// verbatim — see foundations/membership/queries/membership.query.ts).
export const featureModuleQuery = `
    OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(fm_ms:Membership)
    WHERE (fm_ms)-[:IN_COMPANY]->(company) OR NOT (fm_ms)-[:IN_COMPANY]->(:Company)
    OPTIONAL MATCH (fm_ms)-[:HAS_ROLE]->(role:Role)
    OPTIONAL MATCH (feature:Feature)
      WHERE exists((company)-[:HAS_FEATURE]->(feature))
         OR feature.isCore = true
    MATCH (m:Module)-[:IN_FEATURE]->(feature)
    OPTIONAL MATCH (role)-[perm:HAS_PERMISSIONS]->(m)
    ${modulePermissionResolutionQuery}
`;

// For Administrator users: modules via the PLATFORM membership (no IN_COMPANY edge)
// → Role → HAS_PERMISSIONS → Module
export const adminModuleQuery = `
    MATCH (user:User {id: $searchValue})-[:HAS_MEMBERSHIP]->(am_ms:Membership)
    WHERE NOT (am_ms)-[:IN_COMPANY]->(:Company)
    MATCH (am_ms)-[:HAS_ROLE]->(role:Role)
    MATCH (role)-[perm:HAS_PERMISSIONS]->(m:Module)
    ${modulePermissionResolutionQuery}
`;
