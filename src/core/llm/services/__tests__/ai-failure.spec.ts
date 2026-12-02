import { describe, expect, it } from "vitest";
import { capDetail, classifyError, classifyStatus, isTransientNetworkError } from "../ai-failure";

describe("ai-failure", () => {
  describe("classifyStatus", () => {
    it.each([408, 429, 500, 599])("%i is retryable", (status) => {
      expect(classifyStatus(status)).toBe("retryable");
    });

    it.each([401, 402, 403, 404])("%i is broken", (status) => {
      expect(classifyStatus(status)).toBe("broken");
    });

    it.each([400, 409, 422])("%i is rejected", (status) => {
      expect(classifyStatus(status)).toBe("rejected");
    });
  });

  describe("classifyError", () => {
    it("reads status from cause", () => {
      expect(classifyError({ cause: { status: 503 } })).toBe("retryable");
    });

    it("reads status from response", () => {
      expect(classifyError({ response: { status: 401 } })).toBe("broken");
    });

    it("lets the status win over a transient message", () => {
      expect(classifyError({ status: 400, message: "overloaded" })).toBe("rejected");
    });

    it("reads statusCode", () => {
      expect(classifyError({ statusCode: 429 })).toBe("retryable");
    });

    it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE"])(
      "%s is retryable via code and cause.code",
      (code) => {
        expect(classifyError(Object.assign(new Error("failed"), { code }))).toBe("retryable");
        expect(classifyError(Object.assign(new TypeError("fetch failed"), { cause: { code } }))).toBe("retryable");
        expect(classifyError(Object.assign(new Error("x"), { cause: { code } }))).toBe("retryable");
      },
    );

    it("socket hang up is retryable", () => {
      expect(classifyError(new Error("socket hang up"))).toBe("retryable");
    });

    it.each([
      "fetch failed",
      "Network Error",
      "ECONNABORTED while reading",
      "Request failed with status code 429",
      "Rate limit reached for requests",
      "RESOURCE EXHAUSTED: quota",
      "Too Many Requests",
      "upstream answered 500",
      "upstream answered 502",
      "upstream answered 503",
      "upstream answered 504",
      "upstream answered 529",
      "Internal Server Error",
      "Bad Gateway",
      "Service Unavailable",
      "Gateway Timeout",
      "The model is overloaded",
    ])("every message isTransientNetworkError matches is retryable: %s", (message) => {
      expect(isTransientNetworkError(new Error(message))).toBe(true);
      expect(classifyError(new Error(message))).toBe("retryable");
      expect(classifyError(Object.assign(new Error("wrapped"), { cause: new Error(message) }))).toBe("retryable");
    });

    it("a status on the cause marks it transient and is classified by that status", () => {
      expect(classifyError({ cause: { status: 529 } })).toBe("retryable");
      expect(classifyError({ cause: { status: 429 } })).toBe("retryable");
    });

    it("context length 512 is not a 5xx", () => {
      expect(classifyError(new Error("context length 512 exceeded"))).toBe("rejected");
    });

    it("a token count is not a 429", () => {
      expect(classifyError(new Error("used 1429 tokens"))).toBe("rejected");
    });

    it("anything else is rejected", () => {
      expect(classifyError(new Error("boom"))).toBe("rejected");
      expect(classifyError(undefined)).toBe("rejected");
      expect(classifyError("boom")).toBe("rejected");
    });
  });

  describe("capDetail", () => {
    it("detail is capped and URLs lose their query", () => {
      const url = "https://s3.example/x.png?X-Amz-Signature=abc";
      const detail = `${"a".repeat(100)} ${url} ${"b".repeat(1900)}`;
      expect(detail.length).toBeGreaterThanOrEqual(2000);

      const capped = capDetail(detail);

      expect(capped.length).toBeLessThanOrEqual(500);
      expect(capped).toContain("https://s3.example/x.png");
      expect(capped).not.toContain("X-Amz-Signature");
    });

    it("keeps a short detail unchanged", () => {
      expect(capDetail("bad request")).toBe("bad request");
    });
  });
});
