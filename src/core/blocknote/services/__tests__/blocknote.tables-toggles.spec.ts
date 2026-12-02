import { describe, expect, it } from "vitest";
import { BlockNoteService } from "../blocknote.service";

const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: "text", text: value, styles });

const toggle = {
  type: "toggleListItem",
  props: {},
  content: [text("Parent")],
  children: [{ type: "toggleListItem", props: {}, content: [text("Nested")], children: [] }],
};

// Cell inline content for a 2x2 table: a styled header cell and a link in the body.
const cellContents = [
  [[text("Name", { bold: true })], [text("Site")]],
  [[text("Acme")], [{ type: "link", href: "https://acme.test", content: [text("acme")] }]],
];

const tableOf = (rows: any[][][], shape: "tableCell" | "array") => ({
  type: "table",
  props: {},
  content: {
    type: "tableContent",
    rows: rows.map((cells) => ({
      cells: cells.map((content) => (shape === "array" ? content : { type: "tableCell", content, props: {} })),
    })),
  },
  children: [],
});

describe("BlockNoteService – toggle list items", () => {
  const service = new BlockNoteService();

  it("renders a toggle item and its nested child in plain text like a bullet item", () => {
    expect(service.convertToPlainText({ nodes: [toggle] })).toBe("• Parent\n  • Nested\n");
  });

  it("renders a toggle item and its nested child in markdown like a bullet item", () => {
    expect(service.convertToMarkdown({ nodes: [toggle] })).toBe("- Parent\n  - Nested\n");
  });
});

describe.each(["tableCell", "array"] as const)("BlockNoteService – tables (%s cells)", (shape) => {
  const service = new BlockNoteService();

  it("renders a 2x2 table in plain text, one line per row", () => {
    expect(service.convertToPlainText({ nodes: [tableOf(cellContents, shape)] })).toBe("Name | Site\nAcme | acme\n\n");
  });

  it("renders a 2x2 table in markdown as a GitHub-flavoured table", () => {
    expect(service.convertToMarkdown({ nodes: [tableOf(cellContents, shape)] })).toBe(
      "| **Name** | Site |\n| --- | --- |\n| Acme | [acme](https://acme.test) |\n\n",
    );
  });

  it("renders a one-row table as a header and separator with no body", () => {
    const table = tableOf([cellContents[0]], shape);
    expect(service.convertToMarkdown({ nodes: [table] })).toBe("| **Name** | Site |\n| --- | --- |\n\n");
    expect(service.convertToPlainText({ nodes: [table] })).toBe("Name | Site\n\n");
  });
});

describe("BlockNoteService – convertToPlainText content tolerance", () => {
  const service = new BlockNoteService();

  it("accepts BlockNote shorthand where a block's content is a plain string", () => {
    const nodes = [{ type: "paragraph", content: "Giulia stole one of the masks." }];
    expect(service.convertToPlainText({ nodes })).toBe("Giulia stole one of the masks.\n\n");
  });
});
