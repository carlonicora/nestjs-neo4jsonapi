import { of } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { TracingInterceptor } from "../tracing.interceptor";

describe("TracingInterceptor", () => {
  it("puts no storage key and no signed link in a span", () => {
    const tracing: any = {
      isTracingEnabled: () => true,
      startHttpSpan: vi.fn(() => ({})),
      addSpanAttributes: vi.fn(),
      addSpanAttribute: vi.fn(),
      setSpanSuccess: vi.fn(),
      addSpanEvent: vi.fn(),
      endSpan: vi.fn(),
    };
    const interceptor = new TracingInterceptor(tracing);

    for (const url of ["/s3/sign?key=companies%2Fc-1%2Fa.pdf", "/s3/objects/secret-token.sig"]) {
      const context: any = {
        switchToHttp: () => ({
          getRequest: () => ({ method: "GET", url, ip: "127.0.0.1", headers: {} }),
          getResponse: () => ({ statusCode: 200 }),
        }),
      };
      interceptor.intercept(context, { handle: () => of({}) }).subscribe();
    }

    const written = JSON.stringify([tracing.startHttpSpan.mock.calls, tracing.addSpanAttributes.mock.calls]);
    expect(written).toContain("/s3/sign?key=ref:");
    expect(written).toContain("/s3/objects/ref:");
    expect(written).not.toMatch(/companies|secret-token/);
  });
});
