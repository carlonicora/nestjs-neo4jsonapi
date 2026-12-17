import { DataModelInterface } from "../../../common/interfaces/datamodel.interface";
import { companyMeta } from "../../company/entities/company.meta";
import { userMeta } from "../../user/entities/user.meta";
import { OAuthClient } from "./oauth.client.entity";
import { mapOAuthClient } from "./oauth.client.map";
import { oauthClientMeta } from "./oauth.client.meta";

export const OAuthClientModel: DataModelInterface<OAuthClient> = {
  ...oauthClientMeta,
  entity: undefined as unknown as OAuthClient,
  mapper: mapOAuthClient,
  serialiser: undefined as any, // Will be added in serializer task
  // The repository returns the owner as `oauthclient_owner` (OWNS_CLIENT) and the company as
  // `oauthclient_company`; the management controller checks `client.owner.id` against the caller.
  singleChildrenRelationships: [
    { nodeName: userMeta.nodeName, relationshipName: "owner" },
    { nodeName: companyMeta.nodeName, relationshipName: "company" },
  ],
};
