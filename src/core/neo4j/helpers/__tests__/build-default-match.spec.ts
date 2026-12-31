import { describe, expect, it } from "vitest";
import type { EntityDescriptor } from "../../../../common/interfaces/entity.schema.interface";
import type { SecurityService } from "../../../security/services/security.service";
import { buildDescriptorMatch } from "../build-default-match";

const securityService = { recordAccess: () => "true" } as unknown as SecurityService;

const descriptorOf = (tenancy: Partial<EntityDescriptor<any, any>>) =>
  ({
    model: { type: "books", nodeName: "book", labelName: "Book" },
    relationships: {
      publisher: { model: { labelName: "Publisher" }, direction: "out", relationship: "PUBLISHED_BY" },
      owner: { model: { labelName: "Company" }, direction: "out", relationship: "OWNED_BY" },
    },
    ...tenancy,
  }) as unknown as EntityDescriptor<any, any>;

const matchOf = (tenancy: Partial<EntityDescriptor<any, any>>, companyAlias?: string) =>
  buildDescriptorMatch({ descriptor: descriptorOf(tenancy), aliases: [], securityService, companyAlias });

describe("buildDescriptorMatch companyAlias", () => {
  it.each([
    ["company-scoped", { isCompanyScoped: true }, "(book)-[:BELONGS_TO]-(tenant)"],
    [
      "scoped via a related record",
      { isCompanyScoped: false, tenancy: { via: "publisher" } },
      "-[:BELONGS_TO]->(tenant)",
    ],
    ["scoped via the company itself", { isCompanyScoped: false, tenancy: { via: "owner" } }, "-[:OWNED_BY]->(tenant)"],
  ])("puts the bound name in a %s match", (_name, tenancy, expected) => {
    const query = matchOf(tenancy as Partial<EntityDescriptor<any, any>>, "tenant");

    expect(query).toContain(expected);
    expect(query).not.toContain("(company)");
  });

  it("names the company `company` when no name is given", () => {
    expect(matchOf({ isCompanyScoped: true })).toContain("(book)-[:BELONGS_TO]-(company)");
  });
});
