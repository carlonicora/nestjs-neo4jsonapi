import { describe, it, expect } from "vitest";
import { OAuthClientSerialiser } from "../oauth.client.serialiser";

const client: any = {
  id: "c1",
  clientId: "client-1",
  name: "App",
  description: null,
  redirectUris: [],
  allowedScopes: [],
  allowedGrantTypes: [],
  isConfidential: true,
  isActive: true,
  accessTokenLifetime: 3600,
  refreshTokenLifetime: 604800,
};

describe("OAuthClientSerialiser: the one-time secret", () => {
  it("puts the secret in the document meta, as the management controller and the web client do", () => {
    const document: any = new OAuthClientSerialiser().serialiseOne(client, { clientSecret: "s3cret" });

    expect(document.meta).toEqual({ clientSecret: "s3cret" });
    expect(document.data.attributes).not.toHaveProperty("clientSecret");
  });

  it("has no meta without a secret", () => {
    const document: any = new OAuthClientSerialiser().serialiseOne(client);

    expect(document).not.toHaveProperty("meta");
  });
});
