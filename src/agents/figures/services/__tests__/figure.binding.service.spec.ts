import { describe, expect, it, vi } from "vitest";
import { FigureBindingService } from "../figure.binding.service";

function serviceWith(records: Record<string, unknown>) {
  const findRecordById = vi.fn(async ({ id }: { id: string }) => records[id] ?? null);
  const registry: any = { get: vi.fn((type: string) => (type === "projects" ? { findRecordById } : undefined)) };
  return { binding: new FigureBindingService(registry), registry, findRecordById };
}

describe("FigureBindingService.resolve", () => {
  it("reads the bound record through the registry service and names it by name, else code, else id", async () => {
    const { binding, registry, findRecordById } = serviceWith({
      p1: { id: "p1", name: "Project One", code: "P-1" },
      p2: { id: "p2", name: "", code: "P-2" },
      p3: { id: "p3" },
    });
    await expect(binding.resolve({ contentType: "projects", contentId: "p1" })).resolves.toEqual({
      type: "projects",
      id: "p1",
      name: "Project One",
    });
    expect(registry.get).toHaveBeenCalledWith("projects");
    expect(findRecordById).toHaveBeenCalledWith({ id: "p1" });
    await expect(binding.resolve({ contentType: "projects", contentId: "p2" })).resolves.toEqual({
      type: "projects",
      id: "p2",
      name: "P-2",
    });
    await expect(binding.resolve({ contentType: "projects", contentId: "p3" })).resolves.toEqual({
      type: "projects",
      id: "p3",
      name: "p3",
    });
  });

  it("returns 'unreadable' when findRecordById returns null", async () => {
    const { binding } = serviceWith({});
    await expect(binding.resolve({ contentType: "projects", contentId: "gone" })).resolves.toBe("unreadable");
  });

  it("returns 'unreadable' for a bound type with no service", async () => {
    const { binding } = serviceWith({});
    await expect(binding.resolve({ contentType: "notes", contentId: "n1" })).resolves.toBe("unreadable");
  });

  it("returns null without content", async () => {
    const { binding, registry } = serviceWith({});
    await expect(binding.resolve({})).resolves.toBeNull();
    await expect(binding.resolve({ contentType: "projects" })).resolves.toBeNull();
    await expect(binding.resolve({ contentId: "p1" })).resolves.toBeNull();
    expect(registry.get).not.toHaveBeenCalled();
  });
});
