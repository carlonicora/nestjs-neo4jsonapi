const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_ITEMS = 20;
const MAX_DEPTH = 4;

function loggableValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value === "" || UUID.test(value) || DATE.test(value) ? value : `[text, ${value.length} characters]`;
  }
  if (typeof value === "bigint" || value instanceof Date) return String(value);
  if (typeof value !== "object") return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return "[nested]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => loggableValue(item, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `[${value.length - MAX_ITEMS} more]`] : items;
  }
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, loggableValue(item, depth + 1)]));
}

/**
 * The parameters of a failed query as the log may carry them: ids, numbers, booleans and dates as
 * they are, any other text only as its length. A text parameter can be a storage key, a password
 * hash or the content of a record, and none of those belongs in a log.
 */
export function loggableQueryParams(params: unknown): unknown {
  return loggableValue(params, 0);
}
