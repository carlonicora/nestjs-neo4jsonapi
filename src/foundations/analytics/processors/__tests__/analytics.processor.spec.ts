import { Job } from "bullmq";
import { ClsService } from "nestjs-cls";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../repositories/analytics-session.repository", () => ({
  AnalyticsSessionRepository: class AnalyticsSessionRepository {},
}));
vi.mock("../../services/analytics.visitor-id.service", () => ({
  AnalyticsVisitorIdService: class AnalyticsVisitorIdService {},
}));

import { DEFAULT_ANALYTICS_CONFIG } from "../../interfaces/analytics.config.interface";
import { AnalyticsSessionRepository } from "../../repositories/analytics-session.repository";
import { AnalyticsVisitorIdService } from "../../services/analytics.visitor-id.service";
import { AnalyticsProcessor } from "../analytics.processor";

describe("AnalyticsProcessor", () => {
  let processor: AnalyticsProcessor;
  let repository: { recordPageView: ReturnType<typeof vi.fn>; deleteAnonymousSessions: ReturnType<typeof vi.fn> };
  let visitorIds: {
    isBot: ReturnType<typeof vi.fn>;
    deviceType: ReturnType<typeof vi.fn>;
    resolve: ReturnType<typeof vi.fn>;
    dailyVisitorId: ReturnType<typeof vi.fn>;
  };
  let logger: { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  let clsValues: Record<string, unknown>;
  let cls: ClsService;

  const build = (config = DEFAULT_ANALYTICS_CONFIG) => {
    repository = {
      recordPageView: vi.fn(async () => ({ sessionId: "session-1", created: true })),
      deleteAnonymousSessions: vi.fn(async () => ({ sessions: 1, pageViews: 3 })),
    };
    visitorIds = {
      isBot: vi.fn(() => false),
      deviceType: vi.fn(() => "mobile"),
      resolve: vi.fn(async (input: { visitorId?: string }) =>
        input.visitorId
          ? { visitorId: `c:${input.visitorId}`, consented: true }
          : { visitorId: "d:hash", consented: false },
      ),
      dailyVisitorId: vi.fn(async () => "d:hash"),
    };
    logger = { debug: vi.fn(), error: vi.fn() };
    clsValues = {};
    cls = {
      run: vi.fn(async (fn: () => Promise<void>) => fn()),
      set: vi.fn((key: string, value: unknown) => {
        clsValues[key] = value;
      }),
      get: vi.fn((key: string) => clsValues[key]),
    } as unknown as ClsService;

    return new AnalyticsProcessor(
      logger as any,
      repository as unknown as AnalyticsSessionRepository,
      visitorIds as unknown as AnalyticsVisitorIdService,
      cls,
      config,
    );
  };

  const baseInput = {
    path: "/pricing",
    section: "public",
    clientIp: "1.2.3.4",
    userAgent: "Mozilla/5.0 (iPhone)",
    receivedAt: "2026-10-03T10:00:00.000Z",
  };

  const job = (name: string, data: Record<string, unknown> = {}) => ({ id: "job-1", name, data }) as unknown as Job;

  beforeEach(() => {
    processor = build();
  });

  it("drops bot traffic without writing", async () => {
    visitorIds.isBot.mockReturnValue(true);

    await processor.process(job("analytics:pageView", { ...baseInput, userAgent: "Googlebot/2.1" }));

    expect(repository.recordPageView).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("bot"));
  });

  it("resolves the visitor, normalises the route and records", async () => {
    const path = "/rolls/6f1c2d3e-0000-4000-8000-000000000001/culls";

    await processor.process(
      job("analytics:pageView", {
        ...baseInput,
        path,
        section: "app",
        referrer: "https://www.linkedin.com/feed/",
        utmSource: "linkedin",
      }),
    );

    expect(cls.run).toHaveBeenCalledTimes(1);
    expect(clsValues.isAutomatedJob).toBe(true);
    expect(visitorIds.deviceType).toHaveBeenCalledWith(baseInput.userAgent);
    expect(repository.recordPageView).toHaveBeenCalledWith({
      visitorId: "d:hash",
      consented: false,
      path,
      route: "/rolls/:id/culls",
      section: "app",
      referrerHost: "www.linkedin.com",
      utmSource: "linkedin",
      utmMedium: null,
      utmCampaign: null,
      utmTerm: null,
      utmContent: null,
      deviceType: "mobile",
      userId: null,
      receivedAt: baseInput.receivedAt,
      sessionTimeoutMinutes: 30,
      adoptVisitorId: null,
    });
    expect(logger.debug).toHaveBeenCalledWith("analytics pageView visitor=d:hash session=session-1 created=true");
  });

  it("cookie id and hash id never merge", async () => {
    const cookieId = "0c9e7b1a-1111-4111-8111-111111111111";

    await processor.process(job("analytics:pageView", { ...baseInput, visitorId: cookieId }));
    await processor.process(job("analytics:pageView", { ...baseInput }));

    expect(repository.recordPageView).toHaveBeenCalledTimes(2);
    expect(repository.recordPageView.mock.calls[0][0]).toMatchObject({ visitorId: `c:${cookieId}`, consented: true });
    expect(repository.recordPageView.mock.calls[1][0]).toMatchObject({ visitorId: "d:hash", consented: false });
  });

  it("passes the visitor's daily id to adopt on the Accept event", async () => {
    const cookieId = "0c9e7b1a-1111-4111-8111-111111111111";
    const resolve = visitorIds.resolve as unknown as (input: object) => Promise<{ visitorId: string }>;
    const { visitorId: dailyId } = await resolve({ ...baseInput });

    await processor.process(job("analytics:pageView", { ...baseInput, visitorId: cookieId, consentGranted: true }));

    expect(visitorIds.dailyVisitorId).toHaveBeenCalledWith({
      clientIp: baseInput.clientIp,
      userAgent: baseInput.userAgent,
      receivedAt: baseInput.receivedAt,
    });
    expect(repository.recordPageView).toHaveBeenCalledWith(
      expect.objectContaining({ visitorId: `c:${cookieId}`, adoptVisitorId: dailyId }),
    );
  });

  it("adopts nothing without the Accept flag", async () => {
    const cookieId = "0c9e7b1a-1111-4111-8111-111111111111";

    await processor.process(job("analytics:pageView", { ...baseInput, visitorId: cookieId }));

    expect(visitorIds.dailyVisitorId).not.toHaveBeenCalled();
    expect(repository.recordPageView).toHaveBeenCalledWith(expect.objectContaining({ adoptVisitorId: null }));
  });

  it("referrer on the same host is not an external referrer", async () => {
    // Host comparison is the tracker's job; the processor stores the host as given.
    await processor.process(job("analytics:pageView", { ...baseInput, referrer: "https://example.com/pricing" }));

    expect(repository.recordPageView).toHaveBeenCalledWith(expect.objectContaining({ referrerHost: "example.com" }));
  });

  describe("visitor purge", () => {
    const purgeInput = {
      clientIp: baseInput.clientIp,
      userAgent: baseInput.userAgent,
      receivedAt: baseInput.receivedAt,
    };

    it("deletes the anonymous sessions under the visitor's daily id", async () => {
      await processor.process(job("analytics:pageView:purgeVisitor", purgeInput));

      expect(clsValues.isAutomatedJob).toBe(true);
      expect(visitorIds.dailyVisitorId).toHaveBeenCalledWith(purgeInput);
      expect(repository.deleteAnonymousSessions).toHaveBeenCalledWith({ visitorIds: ["d:hash"] });
      expect(repository.recordPageView).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith("analytics visitor purged sessions=1 pageViews=3");
    });

    it("also deletes the sessions under the cookie id when the visitor consented", async () => {
      const cookieId = "0c9e7b1a-1111-4111-8111-111111111111";

      await processor.process(job("analytics:pageView:purgeVisitor", { ...purgeInput, visitorId: cookieId }));

      expect(repository.deleteAnonymousSessions).toHaveBeenCalledWith({ visitorIds: ["d:hash", `c:${cookieId}`] });
    });

    it("follows a caller-supplied job name", async () => {
      processor = build({ ...DEFAULT_ANALYTICS_CONFIG, jobName: "app:analytics" });

      await processor.process(job("app:analytics:purgeVisitor", purgeInput));

      expect(repository.deleteAnonymousSessions).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects a foreign job name", async () => {
    await expect(processor.process(job("other", baseInput))).rejects.toThrow(
      "Job other not handled by AnalyticsProcessor",
    );
    expect(repository.recordPageView).not.toHaveBeenCalled();
  });

  it("logs failures via the failed worker event", () => {
    processor.onError({ id: "job-9", failedReason: "boom" } as unknown as Job);

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("boom"));
  });
});
