import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { FiguresModule } from "../../figures/figures.module";
import { GraphModule } from "../graph.module";

describe("GraphModule", () => {
  it("imports FiguresModule, so CountRecordsTool resolves FigureRegistry when an app boots with agents: false", () => {
    const imports = Reflect.getMetadata("imports", GraphModule) as unknown[];
    expect(imports).toContain(FiguresModule);
  });

  it("FiguresModule imports nothing, so importing it from GraphModule creates no cycle", () => {
    expect(Reflect.getMetadata("imports", FiguresModule) ?? []).toEqual([]);
  });
});
