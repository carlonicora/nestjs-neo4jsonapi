import { describe, expect, it } from "vitest";
import { collectMentions, linkPlainNames, mapMentions, parsePendingId, pendingIdOf, runHashOf } from "../mention-links";

const mention = (id: string, entityType = "items", alias = "Lantern") => ({
  type: "mention",
  props: { id, entityType, alias },
});

describe("mapMentions", () => {
  it("replaces a mention inside paragraph content", () => {
    const doc = [{ type: "paragraph", content: [{ type: "text", text: "see ", styles: {} }, mention("a")] }];
    const out = mapMentions(doc, (p) => ({ ...p, id: "b" })) as any[];
    expect(out[0].content[1].props).toEqual({ id: "b", entityType: "items", alias: "Lantern" });
  });

  it("replaces a mention inside a nested child block", () => {
    const doc = [{ type: "paragraph", content: [], children: [{ type: "paragraph", content: [mention("a")] }] }];
    const out = mapMentions(doc, (p) => ({ ...p, id: "b" })) as any[];
    expect(out[0].children[0].content[0].props.id).toBe("b");
  });

  it("replaces a mention inside a table cell (bare array and tableCell)", () => {
    const doc = [
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: [[mention("a")], { type: "tableCell", content: [mention("a")] }] }],
        },
      },
    ];
    const out = mapMentions(doc, (p) => ({ ...p, id: "b" })) as any[];
    expect(out[0].content.rows[0].cells[0][0].props.id).toBe("b");
    expect(out[0].content.rows[0].cells[1].content[0].props.id).toBe("b");
  });

  it("turns a {text} replacement into a plain text node", () => {
    const doc = [{ type: "paragraph", content: [mention("a")] }];
    const out = mapMentions(doc, () => ({ text: "Lantern" })) as any[];
    expect(out[0].content[0]).toEqual({ type: "text", text: "Lantern", styles: {} });
  });

  it("never mutates the input", () => {
    const doc = [
      { type: "paragraph", content: [mention("a")], children: [{ type: "paragraph", content: [mention("a")] }] },
    ];
    const before = JSON.stringify(doc);
    mapMentions(doc, () => ({ text: "x" }));
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("keeps the original nodes when fn returns the same props", () => {
    const block = { type: "paragraph", content: [mention("a")] };
    const doc = [block];
    const out = mapMentions(doc, (p) => p);
    expect(out).not.toBe(doc);
    expect(out[0]).toBe(block);
  });
});

describe("collectMentions", () => {
  it("collects mentions from content, children and tables", () => {
    const doc = [
      { type: "paragraph", content: [mention("a")], children: [{ type: "paragraph", content: [mention("b")] }] },
      { type: "table", content: { type: "tableContent", rows: [{ cells: [[mention("c")]] }] } },
    ];
    expect(collectMentions(doc).map((m) => m.id)).toEqual(["a", "b", "c"]);
  });
});

describe("pending ids", () => {
  it("parses a bare pending id", () => {
    expect(parsePendingId("new:lantern")).toEqual({ key: "lantern" });
  });

  it("parses a hashed pending id", () => {
    expect(parsePendingId("new:1a2b3c4d:lantern")).toEqual({ runHash: "1a2b3c4d", key: "lantern" });
  });

  it("returns null for a real id", () => {
    expect(parsePendingId("abc")).toBeNull();
  });

  it("builds the stored id", () => {
    expect(pendingIdOf("1a2b3c4d", "lantern")).toBe("new:1a2b3c4d:lantern");
  });

  it("runHashOf is 8 lowercase hex chars and stable", () => {
    const hash = runHashOf("a:b");
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(runHashOf("a:b")).toBe(hash);
  });
});

describe("linkPlainNames", () => {
  const para = (...content: unknown[]) => [{ type: "paragraph", content }];
  const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: value, styles });
  const draco = { id: "d1", entityType: "articles", name: "Draco" };

  it("links the first whole-word occurrence and keeps the text around it", () => {
    const out = linkPlainNames(para(text("She thinks Draco is evil. Draco knows.", { bold: true })), [draco]) as any[];
    expect(out[0].content).toEqual([
      { type: "text", text: "She thinks ", styles: { bold: true } },
      { type: "mention", props: { id: "d1", entityType: "articles", alias: "Draco" } },
      { type: "text", text: " is evil. Draco knows.", styles: { bold: true } },
    ]);
  });

  it("never matches inside another word, nor with other spelling", () => {
    const doc = para(text("Draconic draco DracoX"));
    expect(linkPlainNames(doc, [draco])).toBe(doc);
  });

  it("leaves a target the document already mentions", () => {
    const doc = para(mention("d1", "articles", "the heir"), text(" and Draco"));
    expect(linkPlainNames(doc, [draco])).toBe(doc);
  });

  it("prefers the longer name when one contains another", () => {
    const full = { id: "d2", entityType: "articles", name: "Draco Malfoy" };
    const out = linkPlainNames(para(text("Ask Draco Malfoy.")), [draco, full]) as any[];
    expect(out[0].content[1].props.id).toBe("d2");
    expect(out[0].content[2].text).toBe(".");
  });

  it("skips code-styled text and walks children and tables", () => {
    const doc = [
      { type: "paragraph", content: [text("Draco", { code: true })] },
      {
        type: "table",
        content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [text("Draco")] }] }] },
      },
    ];
    const out = linkPlainNames(doc, [draco]) as any[];
    expect(out[0]).toBe(doc[0]);
    expect(out[1].content.rows[0].cells[0].content[0].type).toBe("mention");
  });

  it("links each target once, in document order, across blocks", () => {
    const hermione = { id: "h1", entityType: "articles", name: "Hermione" };
    const doc = [
      ...para(text("Draco and Hermione.")),
      { type: "paragraph", content: [], children: para(text("Hermione again")) },
    ];
    const out = linkPlainNames(doc, [draco, hermione]) as any[];
    expect(collectMentions(out).map((p) => p.id)).toEqual(["d1", "h1"]);
  });
});
