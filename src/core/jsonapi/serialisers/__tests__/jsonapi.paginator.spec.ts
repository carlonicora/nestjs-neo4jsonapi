import { describe, expect, it } from "vitest";
import { JsonApiPaginator } from "../jsonapi.paginator";

/** One row more than the page size: the shape a `{CURSOR}` query returns when a next page exists. */
const fullPage = (size: number) => Array.from({ length: size + 1 }, (_, i) => ({ id: `row-${i}` }));

describe("JsonApiPaginator links keep the sort", () => {
  it("carries sort=-name into links.next when the request URL holds it", () => {
    const query = { sort: "-name", "page[size]": "2" };
    const paginator = new JsonApiPaginator(query);

    const links = paginator.generateLinks(fullPage(2), "https://api.test/things?sort=-name&page[size]=2");

    expect(links.next).toBeDefined();
    expect(links.next).toContain("sort=-name");
    expect(links.next).toContain("page[offset]=2");
  });

  it("carries sort=-name into links.next when the URL has no query string (additional params path)", () => {
    const query = { sort: "-name", "page[size]": "2" };
    const paginator = new JsonApiPaginator(query);

    const links = paginator.generateLinks(fullPage(2), "https://api.test/things");

    expect(links.next).toContain("sort=-name");
  });

  it("carries a multi-key sort into links.next and links.previous on page 2", () => {
    const query = { sort: "lastName,firstName", "page[size]": "2", "page[offset]": "2" };
    const paginator = new JsonApiPaginator(query);

    const links = paginator.generateLinks(
      fullPage(2),
      "https://api.test/things?sort=lastName,firstName&page[size]=2&page[offset]=2",
    );

    expect(links.next).toContain("sort=lastName,firstName");
    expect(links.previous).toContain("sort=lastName,firstName");
  });
});

describe("JsonApiPaginator.takePage", () => {
  const url = "https://api.test/things";
  const query = { "page[size]": "2" };

  it("keeps links.next when a row of a full page is dropped after the read", () => {
    const paginator = new JsonApiPaginator(query);

    const page = paginator.takePage(fullPage(2));
    expect(page.map((row) => row.id)).toEqual(["row-0", "row-1"]);

    const visible = page.filter((row) => row.id !== "row-0");
    const links = paginator.generateLinks(visible, url);

    expect(links.next).toContain("page[size]=2");
    expect(links.next).toContain("page[offset]=2");
    expect(visible.map((row) => row.id)).toEqual(["row-1"]);
  });

  it("keeps links.next when every row of a full page is dropped", () => {
    const paginator = new JsonApiPaginator(query);
    paginator.takePage(fullPage(2));

    expect(paginator.generateLinks([], url).next).toContain("page[offset]=2");
  });

  it("gives the last page no links.next, even when it is exactly full, and keeps links.previous", () => {
    const paginator = new JsonApiPaginator({ ...query, "page[offset]": "2" });
    const page = paginator.takePage([{ id: "row-2" }, { id: "row-3" }]);

    const links = paginator.generateLinks(page, url);

    expect(page).toHaveLength(2);
    expect(links.next).toBeUndefined();
    expect(links.previous).toContain("page[offset]=0");
  });

  it("walks every row once over the pages and leaves the rows it was given untouched", () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ id: `row-${i}` }));
    const seen: string[] = [];
    let offset: string | undefined = "0";

    while (offset !== undefined) {
      const paginator = new JsonApiPaginator({ ...query, "page[offset]": offset });
      const cursor = paginator.generateCursor()!;
      const start = Number(cursor.cursor ?? 0);
      const read = all.slice(start, start + Number(cursor.take));
      const readCount = read.length;

      const page = paginator.takePage(read);
      expect(read).toHaveLength(readCount);
      seen.push(...page.map((row) => row.id));

      const next = paginator.generateLinks(page, url).next;
      offset = next ? new URL(next).searchParams.get("page[offset]")! : undefined;
    }

    expect(seen).toEqual(all.map((row) => row.id));
  });

  it("returns every row with fetchAll, and no links.next", () => {
    const paginator = new JsonApiPaginator({ ...query, fetchAll: "true" });

    const page = paginator.takePage(fullPage(2));

    expect(page).toHaveLength(3);
    expect(paginator.generateLinks(page, url)).toEqual({ self: url });
  });

  it("changes nothing for a list that never calls it", () => {
    const rows = fullPage(2);

    expect(new JsonApiPaginator(query).generateLinks(rows, url).next).toContain("page[offset]=2");
    expect(rows).toHaveLength(2);
    expect(new JsonApiPaginator(query).generateLinks([{ id: "row-0" }], url).next).toBeUndefined();
  });
});
