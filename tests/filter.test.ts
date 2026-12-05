import { describe, expect, it, vi } from "vitest";
import type { QdrantClient } from "@qdrant/js-client-rest";
import { executeList } from "../src/ops.js";
import type { PluginConfig } from "../src/config.js";

const namespace = "agent=zatch:user=fixture:environment=lab";
const config = { scoping: { requireNamespace: true, defaultEnvironment: "lab" } } as PluginConfig;

function setup() {
  const count = vi.fn().mockResolvedValue({ count: 0 });
  const scroll = vi.fn().mockResolvedValue({ points: [], next_page_offset: null });
  return {
    count,
    scroll,
    deps: {
      config,
      qdrantClient: { count, scroll } as unknown as QdrantClient,
      ownedCollection: "fixture",
    },
  };
}

describe("list filter predicates", () => {
  it("builds a category equality predicate", async () => {
    const { scroll, deps } = setup();
    await executeList({ namespace, category: "fact" }, deps);
    const filter = scroll.mock.calls[0][1].filter;
    expect(filter.must).toContainEqual({ key: "category", match: { value: "fact" } });
  });

  it("builds a tag match with a single-element candidate list", async () => {
    // Regression: the old shape `any: { value: <tag> }` is a non-list inside
    // Qdrant's MatchAny.any (which is `string[] | number[]`). It was silently
    // rejected and the filter returned zero hits. The correct shape is a
    // length-1 list of candidates.
    const { scroll, deps } = setup();
    await executeList({ namespace, tag: "pinned" }, deps);
    const filter = scroll.mock.calls[0][1].filter;
    expect(filter.must).toContainEqual({
      key: "tags",
      match: { any: ["pinned"] },
    });
    // Guard against a regression to the old object-of-value shape.
    expect(filter.must).not.toContainEqual({
      key: "tags",
      match: { any: { value: "pinned" } },
    });
  });

  it("keeps the namespace and tombstone filters when category or tag is added", async () => {
    const { scroll, deps } = setup();
    await executeList({ namespace, category: "runbook", tag: "ops" }, deps);
    const filter = scroll.mock.calls[0][1].filter;
    expect(filter.must).toEqual(
      expect.arrayContaining([
        { key: "namespace", match: { value: namespace } },
        { is_empty: { key: "deletedAt" } },
        { key: "category", match: { value: "runbook" } },
        { key: "tags", match: { any: ["ops"] } },
      ]),
    );
  });

  it("rejects empty / unknown categories and empty tags before querying", async () => {
    const { scroll, deps } = setup();
    expect(
      await executeList({ namespace, category: "nope" as never }, deps),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      await executeList({ namespace, tag: "" }, deps),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(scroll).not.toHaveBeenCalled();
  });
});
