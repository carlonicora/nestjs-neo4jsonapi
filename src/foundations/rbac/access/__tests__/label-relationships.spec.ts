import { describe, expect, it } from "vitest";
import { LabelEdge, mergeLabelEdges } from "../label-relationships";

function edge(
  fieldName: string,
  targetLabels: string[],
  relationship: string,
  direction: "in" | "out" = "out",
): LabelEdge {
  return { fieldName, relationship, direction, targetLabels };
}

describe("mergeLabelEdges", () => {
  it("keeps one name with the same edge from two sources, with both sources", () => {
    const result = mergeLabelEdges("Exam", [
      { source: "b.js#B", edges: [edge("student", ["User"], "TAKEN_BY")] },
      { source: "a.js#A", edges: [edge("student", ["User"], "TAKEN_BY")] },
    ]);

    expect(result.clashes).toEqual([]);
    expect([...result.edges.keys()]).toEqual(["student"]);
    expect(result.edges.get("student")).toEqual({
      ...edge("student", ["User"], "TAKEN_BY"),
      sources: ["b.js#B", "a.js#A"],
    });
  });

  it("reports one name with different directions as one clash line and leaves the name out", () => {
    const result = mergeLabelEdges("Exam", [
      { source: "b.js#B", edges: [edge("student", ["User"], "TAKEN_BY", "in"), edge("subject", ["Subject"], "FOR")] },
      { source: "a.js#A", edges: [edge("student", ["User"], "TAKEN_BY", "out")] },
    ]);

    expect(result.clashes).toEqual([
      "  Exam.student -> User via TAKEN_BY (in) (b.js#B) vs User via TAKEN_BY (out) (a.js#A)",
    ]);
    expect([...result.edges.keys()]).toEqual(["subject"]);
  });

  it("sorts the sources of each side of a clash", () => {
    const result = mergeLabelEdges("Exam", [
      { source: "c.js#C", edges: [edge("owner", ["User"], "OWNS")] },
      { source: "a.js#A", edges: [edge("owner", ["User"], "OWNS")] },
      { source: "b.js#B", edges: [edge("owner", ["PortalUser"], "OWNS")] },
    ]);

    expect(result.clashes).toEqual([
      "  Exam.owner -> PortalUser via OWNS (out) (b.js#B) vs User via OWNS (out) (a.js#A, c.js#C)",
    ]);
  });

  it("treats a name with two target labels as a clash", () => {
    const result = mergeLabelEdges("Exam", [{ source: "a.js#A", edges: [edge("owner", ["Person", "User"], "OWNS")] }]);

    expect(result.clashes).toHaveLength(1);
    expect(result.clashes[0]).toContain("Exam.owner");
    expect(result.edges.has("owner")).toBe(false);
  });

  it("keeps both names of one edge declared under two names", () => {
    const result = mergeLabelEdges("Exam", [
      { source: "a.js#A", edges: [edge("users", ["User"], "WORKS_ON")] },
      { source: "b.js#B", edges: [edge("user", ["User"], "WORKS_ON")] },
    ]);

    expect(result.clashes).toEqual([]);
    expect([...result.edges.keys()]).toEqual(["users", "user"]);
  });
});
