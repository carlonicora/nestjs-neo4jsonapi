import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbstractRepository } from "../../../../core/neo4j/abstracts/abstract.repository";
import { RBAC_SAFE_OVERRIDE_METADATA } from "../../../rbac/access/rbac-access.constants";
import { AssistantRepository } from "../assistant.repository";

describe("AssistantRepository.delete", () => {
  afterEach(() => vi.restoreAllMocks());

  const build = (companyId: string | undefined) =>
    new AssistantRepository(
      {} as any,
      {} as any,
      { get: (key: string) => (key === "companyId" ? companyId : undefined) } as any,
    );

  it("deletes through the generic delete, removing the messages first in the same transaction", async () => {
    const superDelete = vi.spyOn(AbstractRepository.prototype, "delete").mockResolvedValue(undefined);

    await build("c-1").delete({ id: "a-1" });

    expect(superDelete).toHaveBeenCalledTimes(1);
    const [params] = superDelete.mock.calls[0];
    expect(params.id).toBe("a-1");
    expect(params.companionStatements).toHaveLength(1);
    const [cleanup] = params.companionStatements!;
    expect(cleanup.query).toContain("-[:BELONGS_TO]->(:Company {id: $companyId})");
    expect(cleanup.query).toContain("-[:HAS_MESSAGE]->(m:AssistantMessage)");
    expect(cleanup.query).toContain("DETACH DELETE m");
    expect(cleanup.params).toEqual({ id: "a-1", companyId: "c-1" });
  });

  it("keeps the caller's companion statements after the message cleanup", async () => {
    const superDelete = vi.spyOn(AbstractRepository.prototype, "delete").mockResolvedValue(undefined);
    const extra = { query: "RETURN 1", params: {} };

    await build("c-1").delete({ id: "a-1", companionStatements: [extra] });

    expect(superDelete.mock.calls[0][0].companionStatements?.[1]).toBe(extra);
  });

  it("scopes the cleanup to no company when the context has none, so it deletes nothing", async () => {
    const superDelete = vi.spyOn(AbstractRepository.prototype, "delete").mockResolvedValue(undefined);

    await build(undefined).delete({ id: "a-1" });

    expect(superDelete.mock.calls[0][0].companionStatements?.[0].params).toEqual({ id: "a-1", companyId: null });
  });

  it("is marked as a safe override, so the boot audit accepts it", () => {
    expect(Reflect.getMetadata(RBAC_SAFE_OVERRIDE_METADATA, AssistantRepository.prototype.delete)).toBe(true);
  });
});
