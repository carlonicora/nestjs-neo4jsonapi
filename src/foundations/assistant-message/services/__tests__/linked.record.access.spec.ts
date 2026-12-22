import { describe, expect, it, vi } from "vitest";
import { filterUnreadableRecordsInDocument } from "../linked.record.access";

const ref = (type: string, id: string) => ({ type, id });

/** Services by type, each letting the reader read only the ids listed. */
const services = (readable: Record<string, string[]>) => {
  const findReadableIds = vi.fn();
  const get = vi.fn((type: string) =>
    readable[type]
      ? {
          findReadableIds: findReadableIds.mockImplementation(async ({ ids }: { ids: string[] }) =>
            ids.filter((id) => Object.values(readable).flat().includes(id)),
          ),
        }
      : undefined,
  );
  return { registry: { get } as any, findReadableIds };
};

const message = (id: string, references: ReturnType<typeof ref>[]) => ({
  type: "assistant-messages",
  id,
  attributes: { content: "kept" },
  relationships: { references: { data: references }, assistant: { data: ref("assistants", "a-1") } },
});

const record = (type: string, id: string, relationships?: any) => ({
  type,
  id,
  attributes: { name: `${id} name` },
  ...(relationships ? { relationships } : {}),
});

describe("filterUnreadableRecordsInDocument", () => {
  it("drops a cited record the reader cannot read, with what only it linked to", async () => {
    const { registry } = services({ tasks: ["t-open"] });
    const document: any = {
      data: [message("m-1", [ref("tasks", "t-open"), ref("tasks", "t-lost")])],
      included: [
        record("assistants", "a-1"),
        record("tasks", "t-open", { assignee: { data: ref("users", "u-1") } }),
        record("tasks", "t-lost", { assignee: { data: ref("users", "u-2") } }),
        record("users", "u-1"),
        record("users", "u-2"),
      ],
    };

    await filterUnreadableRecordsInDocument(document, registry);

    expect(document.data[0].relationships.references.data).toEqual([ref("tasks", "t-open")]);
    expect(document.data[0].attributes.content).toBe("kept");
    expect(document.included.map((r: any) => r.id)).toEqual(["a-1", "t-open", "u-1"]);
    expect(JSON.stringify(document)).not.toContain("t-lost");
  });

  it("drops the record a thread is bound to, in data and in included", async () => {
    const { registry } = services({ tasks: ["none"] });
    const thread = (id: string) => ({
      type: "assistants",
      id,
      attributes: { title: "T" },
      relationships: { content: { data: ref("tasks", "t-lost") } },
    });
    const single: any = { data: thread("a-1"), included: [record("tasks", "t-lost")] };
    await filterUnreadableRecordsInDocument(single, registry);
    expect(single.data.relationships).toEqual({});
    expect(single.included).toEqual([]);

    const nested: any = { data: message("m-1", []), included: [thread("a-1"), record("tasks", "t-lost")] };
    await filterUnreadableRecordsInDocument(nested, registry);
    expect(nested.included.map((r: any) => r.id)).toEqual(["a-1"]);
  });

  it("asks each type once and leaves a type with no service as it is", async () => {
    const { registry, findReadableIds } = services({ tasks: ["t-1", "t-2"] });
    const document: any = {
      data: [
        message("m-1", [ref("tasks", "t-1"), ref("chunks", "c-1")]),
        message("m-2", [ref("tasks", "t-1"), ref("tasks", "t-2")]),
      ],
      included: [record("tasks", "t-1"), record("tasks", "t-2"), record("chunks", "c-1"), record("assistants", "a-1")],
    };
    const before = structuredClone(document);

    await filterUnreadableRecordsInDocument(document, registry);

    expect(document).toEqual(before);
    expect(findReadableIds).toHaveBeenCalledTimes(1);
    expect(findReadableIds).toHaveBeenCalledWith({ ids: ["t-1", "t-2"] });
  });
});
