import { describe, expect, it } from "vitest";
import { loggableStorageError, redactStorageUrl, storageRef } from "../storage-log";

const KEY = "companies/c-1/invoices/i-1/Rossi contract.pdf";

describe("storageRef", () => {
  it("is stable, differs per key and does not contain the key", () => {
    expect(storageRef(KEY)).toMatch(/^ref:[0-9a-f]{12}$/);
    expect(storageRef(KEY)).toBe(storageRef(KEY));
    expect(storageRef(KEY)).not.toBe(storageRef(`${KEY}x`));
    expect(storageRef(storageRef(KEY))).toBe(storageRef(KEY));
  });
});

describe("redactStorageUrl", () => {
  it.each(["key", "key[]", "key[0]", "%6Bey", "s3Key", "filePath"])("replaces the key in ?%s=", (name) => {
    const text = redactStorageUrl(`/s3/sign?${name}=${encodeURIComponent(KEY)}&isPublic=false`);
    expect(text).toBe(`/s3/sign?${name}=${storageRef(KEY)}&isPublic=false`);
  });

  it("gives an address and the storage service the same reference for one key", () => {
    expect(redactStorageUrl(`/s3?key=${KEY.replace(/ /g, "+")}`)).toBe(`/s3?key=${storageRef(KEY)}`);
  });

  it("replaces the token of an object link, with a prefix or a host before it", () => {
    for (const before of ["", "/api", "https://api.example.test"]) {
      const text = redactStorageUrl(`${before}/s3/objects/eyJvIjoiZ2V0In0.c2ln?download=1`);
      expect(text).toBe(`${before}/s3/objects/${storageRef("eyJvIjoiZ2V0In0.c2ln")}?download=1`);
    }
  });

  it("hides file names and signatures, and a parameter that is itself a signed link", () => {
    expect(redactStorageUrl("/s3/sign?filename=Rossi.pdf")).toBe("/s3/sign?filename=[hidden]");
    expect(redactStorageUrl("https://b.test/o?X-Amz-Credential=a&X-Amz-Signature=b&sig=c")).toBe(
      "https://b.test/o?X-Amz-Credential=[hidden]&X-Amz-Signature=[hidden]&sig=[hidden]",
    );
    const link = "https://api.test/s3/objects/abc.def";
    expect(redactStorageUrl(`/import?url=${encodeURIComponent(link)}`)).toBe(`/import?url=${storageRef(link)}`);
  });

  it.each(["/orders?page[size]=25&search=key", "/orders/1", "", "/s3?key=", "/x?a=%E0%A4%A"])(
    "leaves %s unchanged",
    (url) => expect(redactStorageUrl(url)).toBe(url),
  );
});

describe("loggableStorageError", () => {
  it("keeps the name, code, status and frames, and drops the message and the properties", () => {
    const error = Object.assign(new Error(`blob ${KEY} at https://acc.test/${KEY}?sig=abc`), {
      name: "RestError",
      code: "BlobNotFound",
      statusCode: 404,
      Key: KEY,
      request: { url: KEY },
    });
    const result = loggableStorageError(error);

    expect(result.name).toBe("RestError");
    expect(result.message).toBe("RestError (code BlobNotFound, status 404)");
    expect(result.stack).toContain("storage-log.spec.ts");
    expect(`${result.stack} ${JSON.stringify(result)}`).not.toMatch(/companies|sig=/);
  });

  it("reads the status of an S3 error and accepts a value that is no error", () => {
    expect(loggableStorageError({ name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }).message).toBe(
      "NoSuchKey (status 404)",
    );
    expect(loggableStorageError(undefined).message).toBe("UnknownError");
  });
});
