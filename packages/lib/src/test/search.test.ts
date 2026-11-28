import type { FindPage, FindQuery, SearchHit } from "@foundry/core/search";
import { describe, expect, it } from "vitest";

describe("core search contract", () => {
  it("models text, filter, and vector find queries with scored search hits", () => {
    interface Doc {
      readonly id: string;
      readonly title: string;
    }

    const query: FindQuery<{ readonly status?: string }> = {
      cursor: "c1",
      filter: { status: "active" },
      limit: 20,
      query: "foundry",
      vector: [0.1, 0.2, 0.3],
    };

    const hit: SearchHit<Doc> = {
      highlights: { title: ["<em>foundry</em>"] },
      item: { id: "doc_1", title: "foundry" },
      score: 0.98,
    };

    const page: FindPage<Doc> = {
      items: [hit],
      nextCursor: "c2",
      total: 1,
    };

    expect(query.limit).toBe(20);
    expect(page.items[0]?.item.id).toBe("doc_1");
    expect(page.items[0]?.score).toBe(0.98);
  });
});
