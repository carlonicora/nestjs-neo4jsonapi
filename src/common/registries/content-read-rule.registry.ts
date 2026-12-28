/** Who may read the content of one label, as the assistant's text search must apply it. */
export interface ContentReadRule {
  /** Neo4j label of the content the rule protects. */
  label: string;
  /**
   * One boolean Cypher expression: may the current user read the content bound to `alias`?
   * - Only `$currentUserId` and `$companyId` are bound. `currentUser` and `company` are out of
   *   scope where this runs: written as a node they would match ANY user or company. Write
   *   `(:User {id: $currentUserId})`.
   * - Keep every node pattern inside `EXISTS { … }`: the dev/test record-rule guard reads top-level matches.
   */
  predicate: (params: { alias: string }) => string;
  /** Keep this label's content out of communities and out of shared key-concept descriptions. */
  excludeFromCommunities?: boolean;
}

const LABEL = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PARAMETER = /\$`?([A-Za-z_][A-Za-z0-9_]*)/g;
const REQUEST_ALIAS = /\(\s*(company|currentUser)\b/;
const BOUND_PARAMETERS = ["currentUserId", "companyId"];

/**
 * Label → read rule, for content whose readers are not the whole company.
 *
 * A package or an app registers its rules in its module's `onModuleInit`. The registry is read at
 * query time, so module order does not matter. With no rule registered every retrieval query is
 * the text it was before rules existed.
 *
 * `AgentScopeFilterService` applies the rules to chunks, facts and key concepts. Communities have
 * no reader to check: they leave out the labels that set `excludeFromCommunities`.
 *
 * NOT @Injectable: one instance shared by every module, like `entityTenancyRegistry`.
 */
export class ContentReadRuleRegistry {
  private readonly rules = new Map<string, ContentReadRule>();

  /** Adds a rule, or replaces the rule of the same label. An invalid rule throws and nothing is stored. */
  register(rule: ContentReadRule): void {
    if (!LABEL.test(rule.label)) throw new Error(`contentReadRuleRegistry: "${rule.label}" is not a valid Neo4j label`);

    const probe = rule.predicate({ alias: "content" });
    if (!probe?.trim()) throw new Error(`contentReadRuleRegistry: the rule of "${rule.label}" has an empty predicate`);

    for (const [, parameter] of probe.matchAll(PARAMETER)) {
      if (!BOUND_PARAMETERS.includes(parameter))
        throw new Error(
          `contentReadRuleRegistry: the rule of "${rule.label}" uses $${parameter}; ` +
            `only $currentUserId and $companyId are bound`,
        );
    }

    if (REQUEST_ALIAS.test(probe))
      throw new Error(
        `contentReadRuleRegistry: the rule of "${rule.label}" cannot hold: currentUser and company are not in scope; ` +
          `match (:User {id: $currentUserId}) or (:Company {id: $companyId}) instead`,
      );

    this.rules.set(rule.label, rule);
  }

  /**
   * One boolean expression per rule, to be joined with AND on the content bound to `alias`. Content
   * of any other label passes. With no user nobody can be checked, so the label is refused altogether.
   */
  conjuncts(params: { alias: string; hasUser: boolean }): string[] {
    return Array.from(this.rules.values()).map((rule) =>
      params.hasUser
        ? `(NOT ${params.alias}:${rule.label} OR (${rule.predicate({ alias: params.alias })}))`
        : `NOT ${params.alias}:${rule.label}`,
    );
  }

  /** The labels kept out of communities and of shared key-concept descriptions, in registration order. */
  communityExcludedLabels(): string[] {
    return Array.from(this.rules.values())
      .filter((rule) => rule.excludeFromCommunities)
      .map((rule) => rule.label);
  }

  /** Test helper: removes every rule. */
  clear(): void {
    this.rules.clear();
  }
}

export const contentReadRuleRegistry = new ContentReadRuleRegistry();
