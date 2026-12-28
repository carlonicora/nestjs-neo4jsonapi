import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import { deletionNoticeRegistry } from "../../../../common/registries/deletion-notice.registry";
import { CompanyProcessor } from "../company.processor";

describe("CompanyProcessor", () => {
  afterEach(() => deletionNoticeRegistry.clear());

  const build = () => {
    const companyRepository = { delete: vi.fn(async () => undefined) };
    const cls = { run: vi.fn(async (fn: () => Promise<void>) => fn()), set: vi.fn() };
    const securityService = { runAsSystem: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    const processor = new CompanyProcessor(
      companyRepository as any,
      {} as any,
      cls as any,
      { debug: vi.fn(), error: vi.fn() } as any,
      {} as any,
      securityService as any,
    );
    return { processor, companyRepository, cls, securityService };
  };

  const job = (name: string) => ({ name, data: { companyId: "c-1", userId: "u-1" } }) as unknown as Job;

  it("sets the job's company and user in CLS, then deletes the company as system", async () => {
    const { processor, companyRepository, cls, securityService } = build();
    securityService.runAsSystem.mockImplementation(async (fn: () => Promise<unknown>) => {
      expect(companyRepository.delete).not.toHaveBeenCalled();
      const result = await fn();
      expect(companyRepository.delete).toHaveBeenCalledWith({ id: "c-1" });
      return result;
    });

    await processor.process(job("deleteCompany"));

    expect(cls.set).toHaveBeenCalledWith("companyId", "c-1");
    expect(cls.set).toHaveBeenCalledWith("userId", "u-1");
    expect(cls.set).toHaveBeenCalledTimes(2);
    expect(securityService.runAsSystem).toHaveBeenCalledTimes(1);
    expect(companyRepository.delete).toHaveBeenCalledTimes(1);
  });

  it("gives the notice as system, with the job's company in CLS, before the delete", async () => {
    const { processor, companyRepository, cls, securityService } = build();
    const notice = vi.fn(async () => {
      expect(cls.set).toHaveBeenCalledWith("companyId", "c-1");
      expect(securityService.runAsSystem).toHaveBeenCalledTimes(1);
      expect(companyRepository.delete).not.toHaveBeenCalled();
    });
    deletionNoticeRegistry.beforeCompanyDeletion("package", notice);

    await processor.process(job("deleteCompany"));

    expect(notice).toHaveBeenCalledExactlyOnceWith({ companyId: "c-1" });
    expect(companyRepository.delete).toHaveBeenCalledTimes(1);
  });

  it("a refusal fails the job and deletes nothing", async () => {
    const { processor, companyRepository } = build();
    deletionNoticeRegistry.beforeCompanyDeletion("package", async () => {
      throw new Error("still busy");
    });

    await expect(processor.process(job("deleteCompany"))).rejects.toThrow("still busy");

    expect(companyRepository.delete).not.toHaveBeenCalled();
  });

  it("ignores any other job name", async () => {
    const { processor, companyRepository, cls, securityService } = build();

    await processor.process(job("somethingElse"));

    expect(cls.run).not.toHaveBeenCalled();
    expect(securityService.runAsSystem).not.toHaveBeenCalled();
    expect(companyRepository.delete).not.toHaveBeenCalled();
  });
});
