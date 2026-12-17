import { describe, it, expect, beforeEach } from "vitest";
import { EntityFactory } from "../../../../core/neo4j/factories/entity.factory";
import { TokenResolverService } from "../../../../core/neo4j/services/token-resolver.service";
import { modelRegistry } from "../../../../common/registries/registry";
import { CompanyDescriptor } from "../../../company/entities/company";
import { UserDescriptor } from "../../../user/entities/user";
import { OAuthClientModel } from "../oauth.client.model";

function makeRecord(cols: Record<string, unknown>): any {
  return { keys: Object.keys(cols), has: (k: string) => k in cols, get: (k: string) => cols[k] };
}

const node = (labels: string[], properties: Record<string, any>) => ({ labels, properties });

/**
 * OAuthRepository.findClientByClientId returns the owner as `oauthclient_owner`, and the
 * management controller refuses every read, edit, delete and secret rotation unless
 * `client.owner.id` is the caller. The model must therefore fill `owner` from that column.
 */
describe("OAuthClientModel: the owner column", () => {
  let factory: EntityFactory;

  beforeEach(() => {
    (modelRegistry as any).models = new Map();
    (modelRegistry as any).labelNameIndex = new Map();
    (modelRegistry as any).typeIndex = new Map();
    modelRegistry.register(UserDescriptor.model);
    modelRegistry.register(CompanyDescriptor.model);
    modelRegistry.register(OAuthClientModel);
    factory = new EntityFactory(new TokenResolverService());
  });

  it("fills client.owner and client.company from oauthclient_owner and oauthclient_company", () => {
    const record = makeRecord({
      oauthclient: node(["OAuthClient"], { id: "c1", clientId: "client-1", name: "App" }),
      oauthclient_owner: node(["User"], { id: "u-owner", email: "owner@example.test", name: "Owner" }),
      oauthclient_company: node(["Company"], { id: "co-1", name: "Company" }),
    });

    const [client]: any[] = factory.createGraphList({ model: OAuthClientModel, records: [record] });

    expect(client.owner?.id).toBe("u-owner");
    expect(client.company?.id).toBe("co-1");
  });
});
