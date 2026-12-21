import { describe, it, expect } from "vitest";
import {
  GRAPH_NODE_SYSTEM_PROMPT_BASE,
  GRAPH_NODE_SYSTEM_PROMPT_UPFRONT_BASE,
  renderGraphNodeSystemPrompt,
  describeDomainLayer,
} from "../graph.node.system.prompt";

describe("renderGraphNodeSystemPrompt", () => {
  it("injects the graph map in place of {GRAPH_MAP}", () => {
    const out = renderGraphNodeSystemPrompt("## Entities (crm)\n- accounts");
    expect(out).toContain("## Entities (crm)");
    expect(out).not.toContain("{GRAPH_MAP}");
  });

  it("falls back to a refusal notice when graph map is empty", () => {
    const out = renderGraphNodeSystemPrompt("");
    expect(out).toMatch(/No accessible data/i);
  });

  it("has the four required top-level sections", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toContain("# Role");
    expect(out).toContain("## Your data");
    expect(out).toContain("## Tools");
    expect(out).toContain("## Output");
  });

  it("frames answering as graph traversal in the Role section", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/by traversing this graph/i);
    expect(out).toMatch(/following at least one edge/i);
  });

  it("forbids invention in plain terms", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/do not invent/i);
  });

  it("documents all five tools with their entry names", () => {
    const out = renderGraphNodeSystemPrompt("any");
    for (const name of ["resolve_entity", "describe_entity", "search_entities", "read_entity", "traverse"]) {
      expect(out).toContain(name);
    }
  });

  it("describes the matchMode values returned by resolve_entity", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const resolveBlock = out.substring(out.indexOf("resolve_entity"));
    for (const mode of ["exact", "substring", "fuzzy", "semantic", "none"]) {
      expect(resolveBlock).toContain(mode);
    }
  });

  it("forbids picking items[0] when resolve_entity returns a disambiguation", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const resolveBlock = out.substring(out.indexOf("resolve_entity"));
    expect(resolveBlock).toContain("disambiguation");
    expect(resolveBlock).toMatch(/disambiguation field[^\n]*Do NOT pick items\[0\]/);
    expect(resolveBlock).toMatch(/overrides the literal-match rule/);
    expect(resolveBlock).toMatch(/court, sezione or type, or call search_entities with those filters/);
  });

  it("instructs recovery on tool error instead of apology", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/recover within the same turn/i);
    expect(out).toMatch(/do not apologise/i);
  });

  it("documents the three output fields and drops the legacy ones", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const outputBlock = out.substring(out.indexOf("## Output"));
    // The three current fields are listed as field bullets.
    expect(outputBlock).toContain("- answer — ");
    expect(outputBlock).toContain("- entities — ");
    expect(outputBlock).toContain("- stop — ");
    // Legacy fields removed by the unified-assistant migration must not reappear.
    expect(out).not.toMatch(/suggestedQuestions/);
    expect(out).not.toMatch(/needsClarification/);
  });

  it("contains no leftover taxonomy or rule identifiers from the previous version", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).not.toContain("## How to answer");
    expect(out).not.toContain("Stage 1");
    expect(out).not.toContain("## Question types");
    expect(out).not.toContain("## Answer shape");
    expect(out).not.toContain("## Suggested questions");
    expect(out).not.toContain("## Tool discipline");
    for (const id of [
      "T1.",
      "T2.",
      "T3.",
      "T4.",
      "T5.",
      "T6.",
      "A1.",
      "A2.",
      "A3.",
      "A4.",
      "A5.",
      "A6.",
      "S1.",
      "S2.",
      "S3.",
      "S4.",
      "S5.",
    ]) {
      expect(out).not.toContain(id);
    }
  });

  it("uses no shouting capitalisations", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).not.toMatch(/\bMUST\b/);
    expect(out).not.toMatch(/\bNEVER\b/);
    expect(out).not.toMatch(/\bMANDATORY\b/);
    expect(out).not.toMatch(/\bCRITICAL\b/);
    expect(out).not.toMatch(/\bFORBIDDEN\b/);
  });

  it("entities contract forbids including discarded search/traverse results", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/contributes to the meaning of/i);
    expect(out).toMatch(/do not include[^.]*entities you retrieved, inspected, and discarded/i);
    expect(out).toMatch(/be strict/i);
  });

  it("entities contract asks only for type, id and reason (fields come from the tool results)", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const outputBlock = out.substring(out.indexOf("## Output"));
    expect(outputBlock).toContain("as { type, id, reason }");
    expect(outputBlock).not.toContain("`fields`");
    expect(outputBlock).not.toMatch(/values you quoted in `?answer`?/i);
  });

  it("Tools section instructs describe-first + error recovery (do not stop on first error)", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const toolsBlock = out.substring(out.indexOf("## Tools"), out.indexOf("## Output"));
    expect(toolsBlock).toMatch(/before searching, reading, or traversing/i);
    expect(toolsBlock).toMatch(/lists valid fields or relationships/i);
    expect(toolsBlock).toMatch(/never stop on the first error/i);
  });

  it("contains no entity-type-specific examples (regression guard against overly-specific prompts)", () => {
    const out = renderGraphNodeSystemPrompt("any");
    // Specific entity names that previously crept in via worked examples — must never reappear.
    const forbidden = [
      "BoM",
      "bom-entries",
      "line-items",
      "WO-RSET-",
      "Faby and Carlo",
      "Acme",
      "scheduled_start_date",
      "work_order_type",
    ];
    for (const token of forbidden) {
      expect(out).not.toContain(token);
    }
  });

  it("Tools section tells the LLM to prefer entities already in context over resolve_entity", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/Entities already in this conversation/);
    expect(out).toMatch(/treat that entity as resolved/i);
    expect(out).toMatch(/Do not call `?resolve_entity`? for a name that is already resolved/i);
  });

  it("search_entities description points the LLM at resolve_entity for name lookup", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const searchBlock = out.substring(out.indexOf("search_entities"));
    expect(searchBlock).toMatch(/does not search by name/i);
    expect(searchBlock).toMatch(/resolve_entity/);
  });

  it("describes the search_entities reply with applied, not matchMode", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const searchIdx = out.indexOf("- search_entities(");
    const searchBlock = out.substring(searchIdx, out.indexOf("\n\n", searchIdx));
    expect(searchBlock).toContain("carries applied ({ filters, sort, limit })");
    expect(searchBlock).toContain("carries no matchMode");
  });

  it("Tools preamble makes resolve_entity the first step for user-named entities", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const toolsIdx = out.indexOf("## Tools");
    const firstListIdx = out.indexOf("- resolve_entity(", toolsIdx);
    const preamble = out.substring(toolsIdx, firstListIdx);
    expect(preamble).toMatch(/first tool call .* `?resolve_entity/i);
    expect(preamble).toMatch(/do not guess a type/i);
  });

  it("resolve_entity entry gives explicit per-tier score-margin thresholds", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const resolveBlock = out.substring(out.indexOf("resolve_entity"));
    expect(resolveBlock).toMatch(/0\.15/);
    expect(resolveBlock).toMatch(/0\.08/);
  });

  it("Output section instructs the LLM to write a concise prose answer for the user's question", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const outputBlock = out.substring(out.indexOf("## Output"));
    expect(outputBlock).toMatch(/`?answer`?[^]*concise[^]*prose reply/i);
    expect(outputBlock).toMatch(/markdown bullet list|enumeration/i);
  });

  it("teaches the LLM about bridge entities", () => {
    const out = renderGraphNodeSystemPrompt("- demo — anything");
    expect(out).toContain("bridge → ");
    expect(out).toContain("__materialised");
    expect(out).toMatch(/module access/i);
  });

  it("instructs the LLM to use ids from previous-turn nested records directly", () => {
    const out = renderGraphNodeSystemPrompt("- demo — anything");
    expect(out).toMatch(/nested relationships also carry/i);
    expect(out).toMatch(/those ids are addressable/i);
    expect(out).toMatch(/do not call `?resolve_entity`? for a record whose id you already have/i);
  });

  it("forbids the LLM from asking the user a clarifying question", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/Never ask the user a clarifying question/i);
    expect(out).toMatch(/After `?resolve_entity`? returns at least one usable candidate/i);
  });

  it("instructs the LLM to follow the recommendation field from resolve_entity when present", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const resolveBlock = out.substring(out.indexOf("resolve_entity"));
    expect(resolveBlock).toMatch(/optional `?recommendation`?/i);
    expect(resolveBlock).toMatch(/If the response carries `?recommendation`?, follow it/i);
  });

  it("treats a literal-summary match as the answer without further disambiguation", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const resolveBlock = out.substring(out.indexOf("resolve_entity"));
    expect(resolveBlock).toMatch(/equals the user's literal phrase/i);
    expect(resolveBlock).toMatch(/never split the phrase into multiple `?resolve_entity`? calls/i);
    expect(resolveBlock).toMatch(/Do not refuse the user when at least one usable candidate exists/i);
  });

  it("documents availableOnRead and the read_entity dedup notice", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toContain("availableOnRead");
    expect(out).toContain("alreadyRead");
  });

  it("does not contain predecessor's dead-end patches", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).not.toContain("Important — `fields`");
    expect(out).not.toContain("Important — container queries");
    expect(out).not.toContain("resolve_entity is step 1 of a chain");
    expect(out).not.toContain("do not split a multi-word phrase");
    expect(out).not.toContain("you are a retrieval step, not a writer");
    expect(out).not.toContain("a separate synthesizer downstream will phrase the user-facing answer");
  });
});

describe("renderGraphNodeSystemPrompt — domain slots", () => {
  const fullDomain = {
    role: "ROLE_SLOT_MARKER.",
    depth: "DEPTH_SLOT_MARKER.",
    disambiguation: "DISAMBIGUATION_SLOT_MARKER.",
    dataConventions: "DATA_CONVENTIONS_SLOT_MARKER.",
    outputRules: "OUTPUT_RULES_SLOT_MARKER.",
  };

  it("kernel-only render opens with the neutral role default", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toContain("You help a user explore their organisation's data.");
  });

  it("a supplied role replaces the neutral default", () => {
    const out = renderGraphNodeSystemPrompt("any", fullDomain);
    expect(out).toContain("ROLE_SLOT_MARKER.");
    expect(out).not.toContain("You help a user explore their organisation's data.");
  });

  it("renders every slot at its documented position", () => {
    const out = renderGraphNodeSystemPrompt("any", fullDomain);
    // role: inside # Role, before ## Your data
    expect(out.indexOf("ROLE_SLOT_MARKER.")).toBeGreaterThan(out.indexOf("# Role"));
    expect(out.indexOf("ROLE_SLOT_MARKER.")).toBeLessThan(out.indexOf("## Your data"));
    // dataConventions: after the money mechanism, before ## Tools
    expect(out.indexOf("DATA_CONVENTIONS_SLOT_MARKER.")).toBeGreaterThan(out.indexOf("_formatted"));
    expect(out.indexOf("DATA_CONVENTIONS_SLOT_MARKER.")).toBeLessThan(out.indexOf("## Tools"));
    // disambiguation: after the never-ask rule, before the resolve_entity bullet
    expect(out.indexOf("DISAMBIGUATION_SLOT_MARKER.")).toBeGreaterThan(
      out.indexOf("Never ask the user a clarifying question"),
    );
    expect(out.indexOf("DISAMBIGUATION_SLOT_MARKER.")).toBeLessThan(out.indexOf("- resolve_entity("));
    // depth: after the traverse bullet, before tool-error recovery
    expect(out.indexOf("DEPTH_SLOT_MARKER.")).toBeGreaterThan(out.indexOf("- traverse("));
    expect(out.indexOf("DEPTH_SLOT_MARKER.")).toBeLessThan(out.indexOf("If a tool returns { error"));
    // outputRules: after the answer bullet, before the entities bullet
    expect(out.indexOf("OUTPUT_RULES_SLOT_MARKER.")).toBeGreaterThan(out.indexOf("- answer — "));
    expect(out.indexOf("OUTPUT_RULES_SLOT_MARKER.")).toBeLessThan(out.indexOf("- entities — "));
  });

  it("leaves no stray {DOMAIN_*} token, with or without a domain", () => {
    expect(renderGraphNodeSystemPrompt("any")).not.toMatch(/\{DOMAIN_/);
    expect(renderGraphNodeSystemPrompt("any", fullDomain)).not.toMatch(/\{DOMAIN_/);
    expect(renderGraphNodeSystemPrompt("any", { role: "only role" })).not.toMatch(/\{DOMAIN_/);
  });

  it("kernel-only output carries no ERP doctrine", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).not.toContain("ERP");
    expect(out).not.toMatch(/cents/i);
    expect(out).not.toMatch(/orders/i);
    expect(out).not.toContain("typical question needs two or three");
  });

  it("keeps the money mechanism in the kernel", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/minor units/);
    expect(out).toContain("_formatted");
  });

  it("keeps the generic type-fit rule and the state-assumption sentence in the kernel", () => {
    const out = renderGraphNodeSystemPrompt("any");
    expect(out).toMatch(/pick the one whose type and connected relationships best fit/i);
    expect(out).toMatch(/State the assumption you made in the reason clause/);
  });

  it("collapses blank runs left by empty slots", () => {
    expect(renderGraphNodeSystemPrompt("any")).not.toMatch(/\n{3,}/);
  });

  it("inserts slot and graph-map text literally, even when it contains replacement patterns like $& or $'", () => {
    const out = renderGraphNodeSystemPrompt("map with $& and $' inside", {
      role: "Costs run $100, $200 & more — $& $` $' $1 stay literal.",
      depth: "Budget $& check.",
    });
    expect(out).toContain("map with $& and $' inside");
    expect(out).toContain("Costs run $100, $200 & more — $& $` $' $1 stay literal.");
    expect(out).toContain("Budget $& check.");
    expect(out).not.toContain("{DOMAIN_ROLE}");
  });
});

describe("describeDomainLayer", () => {
  it("reports kernel for every slot when no domain is configured", () => {
    expect(describeDomainLayer(undefined)).toBe(
      "graph node domain layer: role=kernel depth=kernel disambiguation=kernel dataConventions=kernel outputRules=kernel",
    );
  });

  it("reports supplied per non-empty slot", () => {
    expect(describeDomainLayer({ role: "r", depth: "d", disambiguation: " " })).toBe(
      "graph node domain layer: role=supplied depth=supplied disambiguation=kernel dataConventions=kernel outputRules=kernel",
    );
  });
});

describe("renderGraphNodeSystemPrompt — polymorphic related traversal", () => {
  it("documents the polymorphic `related` traversal in the traverse bullet", () => {
    const out = renderGraphNodeSystemPrompt("any");
    const traverseIdx = out.indexOf("- traverse(");
    const traverseBlock = out.substring(traverseIdx, out.indexOf("\n\n", traverseIdx));
    expect(traverseBlock).toContain("related");
    expect(traverseBlock).toContain("tagged");
    expect(traverseBlock).toMatch(/mixed types/i);
    expect(traverseBlock).toMatch(/filters and sort do not apply/i);
    expect(traverseBlock).toMatch(/search_entities/);
  });
});

describe("renderGraphNodeSystemPrompt — up-front catalog", () => {
  const domain = { role: "You help a reviewer.", depth: "Walk two edges." };
  const catalog = "T things\n  name string D1\nGuide: abstract fixture without backticks";
  const linesOf = (text: string) => new Set(text.split("\n"));

  it("without a catalog the prompt is unchanged", () => {
    expect(renderGraphNodeSystemPrompt("- things — anything", domain, undefined)).toBe(
      renderGraphNodeSystemPrompt("- things — anything", domain),
    );
  });

  it("with a catalog the prompt says descriptions are already given and does not require describe_entity", () => {
    const out = renderGraphNodeSystemPrompt("- things — anything", domain, catalog);
    expect(out).toContain(catalog);
    expect(out).not.toContain("{GRAPH_CATALOG}");
    expect(out).toMatch(/already described/i);
    expect(out).not.toMatch(/Call this for every type you intend to touch/);
    expect(out).not.toMatch(/To learn the fields and relationships of any type, call/);
    expect(out).not.toMatch(/will refuse to run on a type that has not been described/);
    // The describe_entity entry is still documented, as a fallback.
    expect(out).toMatch(/^- describe_entity\(type\) — /m);
  });

  it("with a catalog the tool chain after resolve_entity skips describe_entity", () => {
    const out = renderGraphNodeSystemPrompt("- things — anything", domain, catalog);
    expect(out).toContain("immediately continue: search_entities / traverse / read_entity → answer.");
    expect(out).not.toContain("immediately continue: describe_entity");
    expect(out).toContain("proceed with the typed tools, using its type's description");
    expect(out).not.toContain("proceed with describe_entity + the typed tools");
  });

  it("up-front prompt text contains no backticks and no dynamic placeholders", () => {
    const without = linesOf(renderGraphNodeSystemPrompt("- things — anything", domain));
    const added = [...linesOf(renderGraphNodeSystemPrompt("- things — anything", domain, catalog))].filter(
      (line) => !without.has(line),
    );
    expect(added.length).toBeGreaterThan(0);
    for (const line of added) {
      expect(line.includes("`")).toBe(false);
      expect(line).not.toMatch(/\$\{/);
    }
  });
});

describe("graph node system prompt — guard tests", () => {
  for (const [name, PROMPT] of [
    ["GRAPH_NODE_SYSTEM_PROMPT_BASE", GRAPH_NODE_SYSTEM_PROMPT_BASE],
    ["GRAPH_NODE_SYSTEM_PROMPT_UPFRONT_BASE", GRAPH_NODE_SYSTEM_PROMPT_UPFRONT_BASE],
  ] as const) {
    it(`${name} contains no backticks (template-literal safety)`, () => {
      expect(PROMPT.includes("`")).toBe(false);
    });
    it(`${name} contains no dynamic placeholders (data travels via inputParams)`, () => {
      expect(PROMPT).not.toMatch(/\$\{/);
    });
  }
});
