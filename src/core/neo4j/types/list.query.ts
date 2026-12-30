/**
 * One hop from the listed record towards a related one. `direction` is read from the record the
 * hop starts at; default "out".
 */
export type ListPathStep = { relationship: string; direction?: "out" | "in"; label: string };

/**
 * A filter a list accepts, sent as `filter[<name>]=<value>[,<value>…]`. Every identifier here is
 * written in code; request values are checked against the declaration and bound as parameters.
 */
export type ListFilterDefinition =
  /** A status-like field; the record matches any of the values sent. */
  | { kind: "values"; field: string; values: readonly string[] }
  /** A yes/no field: `true` or `false`; both together filter nothing. */
  | { kind: "boolean"; field: string }
  /** A related record, by 1 to 50 ids. An id is checked for its form only, not for its existence. */
  | { kind: "record"; path: readonly ListPathStep[] }
  /** Two calendar days, `<from>,<to>`, both included. The days of a datetime field are UTC days. */
  | { kind: "period"; field: string }
  /** As above, for a record that lasts from `start` to `end`: it matches when the two overlap. */
  | { kind: "period"; start: string; end: string }
  /**
   * Named conditions, of which a request sends exactly one. The function gets the node alias and
   * returns a Cypher boolean expression, which may use `$currentUserId` and no other parameter.
   */
  | { kind: "condition"; conditions: Readonly<Record<string, (alias: string) => string>> };

/** Filter name → definition. */
export type ListFilterDefinitions = Readonly<Record<string, ListFilterDefinition>>;

/** How a list sorts by something other than the plain value of a `sortable` field. Empty values come last. */
export type ListSortRule =
  /** A text property of a related record, compared without case. */
  | { kind: "related"; path: readonly ListPathStep[]; property: string }
  /** The position of the field's value in `values`; any other value counts as empty. */
  | { kind: "rank"; field: string; values: readonly string[] }
  /** A yes/no field: `first` comes first when ascending, `empty` is what a missing value counts as. */
  | { kind: "boolean"; field: string; first: boolean; empty: boolean };

/** Sort name → rule. */
export type ListSortRules = Readonly<Record<string, ListSortRule>>;
