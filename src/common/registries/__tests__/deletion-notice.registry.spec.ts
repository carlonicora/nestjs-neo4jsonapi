import { afterEach, describe, expect, it, vi } from "vitest";
import { deletionNoticeRegistry } from "../deletion-notice.registry";

describe("deletionNoticeRegistry", () => {
  afterEach(() => deletionNoticeRegistry.clear());

  it("does nothing when nobody registered", async () => {
    expect(deletionNoticeRegistry.hasUserDeletion()).toBe(false);
    await expect(deletionNoticeRegistry.notifyUserDeletion({ userId: "u-1" })).resolves.toBeUndefined();
    await expect(deletionNoticeRegistry.notifyCompanyDeletion({ companyId: "c-1" })).resolves.toBeUndefined();
  });

  it("awaits each function before the next, in registration order", async () => {
    const order: string[] = [];
    deletionNoticeRegistry.beforeCompanyDeletion("first", async () => {
      order.push("first:start");
      await new Promise((resolve) => setImmediate(resolve));
      order.push("first:end");
    });
    deletionNoticeRegistry.beforeCompanyDeletion("second", async () => void order.push("second"));
    await deletionNoticeRegistry.notifyCompanyDeletion({ companyId: "c-1" });
    expect(order).toEqual(["first:start", "first:end", "second"]);
  });

  it("lets a throw through and does not call the functions after it", async () => {
    const after = vi.fn(async () => undefined);
    deletionNoticeRegistry.beforeUserDeletion("refuses", async () => {
      throw new Error("still busy");
    });
    deletionNoticeRegistry.beforeUserDeletion("after", after);
    await expect(deletionNoticeRegistry.notifyUserDeletion({ userId: "u-1" })).rejects.toThrow("still busy");
    expect(after).not.toHaveBeenCalled();
  });

  it("registering a name again replaces its function", async () => {
    const old = vi.fn(async () => undefined);
    const current = vi.fn(async () => undefined);
    deletionNoticeRegistry.beforeUserDeletion("package", old);
    deletionNoticeRegistry.beforeUserDeletion("package", current);
    await deletionNoticeRegistry.notifyUserDeletion({ userId: "u-1" });
    expect(old).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledExactlyOnceWith({ userId: "u-1" });
  });

  it("keeps user and company functions apart", async () => {
    const company = vi.fn(async () => undefined);
    deletionNoticeRegistry.beforeCompanyDeletion("package", company);
    expect(deletionNoticeRegistry.hasUserDeletion()).toBe(false);
    await deletionNoticeRegistry.notifyUserDeletion({ userId: "u-1" });
    expect(company).not.toHaveBeenCalled();
  });
});
