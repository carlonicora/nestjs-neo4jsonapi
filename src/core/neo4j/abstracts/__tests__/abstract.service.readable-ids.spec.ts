import { describe, expect, it, vi } from "vitest";
import { AbstractService } from "../abstract.service";

class PlainService extends AbstractService<any> {
  protected readonly descriptor = { model: {}, relationships: {} } as any;
}

class ExternalService extends PlainService {
  resolveByText = vi.fn(async () => []);
}

describe("AbstractService.findReadableIds", () => {
  const repository = { findReadableIds: vi.fn(async () => ["a"]) };
  const build = (type: typeof PlainService) => new type({} as any, repository as any, {} as any, {} as any);

  it("asks the repository", async () => {
    await expect(build(PlainService).findReadableIds({ ids: ["a", "b"] })).resolves.toEqual(["a"]);
  });

  it("answers every id for a service whose records live outside the app database", async () => {
    repository.findReadableIds.mockClear();
    await expect(build(ExternalService).findReadableIds({ ids: ["a", "b"] })).resolves.toEqual(["a", "b"]);
    expect(repository.findReadableIds).not.toHaveBeenCalled();
  });
});
