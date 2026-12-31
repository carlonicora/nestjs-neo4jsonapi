import { EntityDescriptor } from "../../../common/interfaces/entity.schema.interface";
import type { RbacRecordAction } from "../../../foundations/rbac/access/rbac-access.constants";
import { rbacExempt, rbacMarker } from "../../../foundations/rbac/access/rbac-access.constants";
import type { SecurityService } from "../../security/services/security.service";

/**
 * The default MATCH of a descriptor's label: the node, its company / tenancy predicate and the
 * record path rule (spec §5.5), then a `WITH` carrying the node alias and `aliases`.
 *
 * - company-scoped: `WHERE ($companyId IS NULL OR EXISTS { … BELONGS_TO … company }) AND <rule>`;
 * - tenancy "self" / `{ via }`: `WHERE ($companyId IS NULL OR <predicate>) AND <rule>`;
 * - any other unscoped entity: `WHERE <rule>`.
 *
 * The rule is `SecurityService.recordAccess({ label, alias, action })`; with `existenceCheck` it
 * is `/*rbac:<label> existence*\/ true` (the record-exists probe behind a 403), with `skipRule`
 * `/*rbac:exempt <reason>*\/ true`. The company / tenancy match is emitted in every case.
 *
 * Used by `AbstractRepository.buildDefaultMatch` (its own descriptor) and by
 * `AbstractRepository.assertLinkable` (the owning descriptor of another label), so no company
 * match is written by hand.
 */
export function buildDescriptorMatch(params: {
  descriptor: EntityDescriptor<any, any>;
  alias?: string;
  searchField?: string;
  action?: RbacRecordAction;
  /** The label is not the route's own: a rule `false` filters to nothing (see `SecurityService.recordAccess`). */
  related?: boolean;
  existenceCheck?: boolean;
  aliases: string[];
  /** The name the query has bound the Company node to, when it is not `company` (a subquery inside a RETURN). */
  companyAlias?: string;
  securityService: SecurityService;
  skipRule?: { reason: string };
}): string {
  const { descriptor } = params;
  const { labelName } = descriptor.model;
  const alias = params.alias ?? descriptor.model.nodeName;
  const { isCompanyScoped, tenancy } = descriptor;
  const company = params.companyAlias ?? "company";
  const search = params.searchField ? ` {${params.searchField}: $searchValue}` : ``;

  const rule = params.skipRule
    ? `${rbacExempt(params.skipRule.reason)} true`
    : params.existenceCheck
      ? `${rbacMarker(labelName, "existence")} true`
      : params.securityService.recordAccess({
          label: labelName,
          alias,
          action: params.action ?? "read",
          ...(params.related ? { related: true } : {}),
        });

  // Unscoped entities whose rows still belong to one company: the company predicate is
  // derived from the descriptor's `tenancy` rule. `$companyId IS NULL` keeps automated jobs
  // (no CLS company) working exactly like the company-scoped branch below.
  if (!isCompanyScoped && (tenancy === "self" || (tenancy && typeof tenancy === "object"))) {
    let predicate: string;
    if (tenancy === "self") {
      predicate = `${alias}.id = $companyId`;
    } else {
      const rel = descriptor.relationships[tenancy.via];
      if (!rel) {
        throw new Error(
          `${descriptor.model.type}: tenancy.via "${tenancy.via}" is not a relationship on this descriptor.`,
        );
      }
      // A hop that ends at the Company node itself (the `tenancy: "self"` type) is matched
      // directly against the company alias bound by initQuery: a Company has no BELONGS_TO.
      const targetsCompany = rel.model.labelName === "Company";
      const target = targetsCompany ? `(${company})` : `(:${rel.model.labelName})`;
      const hop = rel.direction === "out" ? `-[:${rel.relationship}]->${target}` : `<-[:${rel.relationship}]-${target}`;
      predicate = `EXISTS {
          MATCH (${alias})${hop}${targetsCompany ? "" : `-[:BELONGS_TO]->(${company})`}
        }`;
    }
    const carried = [alias, ...params.aliases];
    return `
        MATCH (${alias}:${labelName}${search})
        WHERE ($companyId IS NULL
        OR ${predicate})
        AND ${rule}
        WITH ${Array.from(new Set(carried)).join(", ")}
      `;
  }

  // Generic entities - no company filtering
  if (!isCompanyScoped) {
    return `
        MATCH (${alias}:${labelName}${search})
        WHERE ${rule}
        WITH ${alias}
      `;
  }

  // Company-scoped entities - standard filtering
  return `
      MATCH (${alias}:${labelName}${search})
      WHERE ($companyId IS NULL
      OR EXISTS {
        MATCH (${alias})-[:BELONGS_TO]-(${company})
      })
      AND ${rule}
      WITH ${[alias, ...params.aliases].join(", ")}
    `;
}
