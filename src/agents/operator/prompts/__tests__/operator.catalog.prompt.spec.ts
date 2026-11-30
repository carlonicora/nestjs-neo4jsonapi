import { describe, expect, it } from "vitest";
import {
  OPERATOR_CATALOG_FRAMING,
  OPERATOR_MAP_FRAMING,
  renderOperatorCatalogPrompt,
  renderOperatorMapPrompt,
} from "../operator.catalog.prompt";

describe("operator catalog prompt", () => {
  it("contains no backticks (template-literal safety)", () => {
    expect(OPERATOR_CATALOG_FRAMING.includes("\x60")).toBe(false);
  });

  it("contains no dynamic placeholders and no curly brace", () => {
    expect(OPERATOR_CATALOG_FRAMING).not.toMatch(/\$\{/);
    expect(OPERATOR_CATALOG_FRAMING).not.toMatch(/[{}]/);
  });

  it("says the listed types need no describe_entity call", () => {
    expect(OPERATOR_CATALOG_FRAMING).toContain("without calling describe_entity first");
    expect(OPERATOR_CATALOG_FRAMING).toContain("only for a type that is not listed below");
  });

  it("renders the framing, a blank line, then the catalog text as given", () => {
    expect(renderOperatorCatalogPrompt("  ## things\nfields: name  \n")).toBe(
      OPERATOR_CATALOG_FRAMING + "\n\n## things\nfields: name",
    );
  });

  it("keeps the map framing free of backticks, placeholders and curly braces", () => {
    expect(OPERATOR_MAP_FRAMING.includes("\x60")).toBe(false);
    expect(OPERATOR_MAP_FRAMING).not.toMatch(/[{}]/);
    expect(OPERATOR_MAP_FRAMING).toContain("the first result for a type comes with that type's full description");
    expect(OPERATOR_MAP_FRAMING).toContain("name them all in one describe_entity call");
  });

  it("renders the map framing, a blank line, then the map text as given", () => {
    expect(renderOperatorMapPrompt(" Types:\n- things: a thing\n")).toBe(
      OPERATOR_MAP_FRAMING + "\n\nTypes:\n- things: a thing",
    );
  });
});
