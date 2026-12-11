import { describe, expect, it } from "vitest";
import { searchDocsCatalog } from "../../frontend/src/docs/search";

describe("Octo docs search catalogue", () => {
  it("returns default doc pages when query is empty", () => {
    const defaults = searchDocsCatalog("", 8);
    expect(defaults).toHaveLength(8);
    expect(defaults.every((item) => item.category === "Page")).toBe(true);
  });

  it("finds docs pages, architecture guides, and API routes across keywords", () => {
    const qdrantHits = searchDocsCatalog("qdrant", 6);
    expect(qdrantHits.some((h) => h.href === "/architecture/qdrant" && h.external)).toBe(true);
    expect(qdrantHits.some((h) => h.href === "/docs/retrieval")).toBe(true);

    const falkorHits = searchDocsCatalog("falkordb", 5);
    expect(falkorHits[0]?.href).toBe("/architecture/falkordb");

    const thinHits = searchDocsCatalog("thin mode", 5);
    expect(thinHits.some((h) => h.href === "/docs/mcp")).toBe(true);

    const routeHits = searchDocsCatalog("workspaces.query", 5);
    expect(routeHits.some((h) => h.category === "API Route" && h.href === "/docs/api")).toBe(true);
  });

  it("enforces limit and handles unmatched queries cleanly", () => {
    expect(searchDocsCatalog("a", 3).length).toBeLessThanOrEqual(3);
    expect(searchDocsCatalog("zzzznonexistentquery999")).toEqual([]);
  });
});
