import { describe, expect, it, vi } from "vitest";
import type { QdrantClient } from "@qdrant/js-client-rest";
import { executeList } from "../src/ops.js";
import type { PluginConfig } from "../src/config.js";

const namespace = "agent=zatch:user=fixture:environment=lab";
const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const config = { scoping: { requireNamespace: true, defaultEnvironment: "lab" } } as PluginConfig;
function setup() {
  const count = vi.fn().mockResolvedValue({ count: 2 });
  const scroll = vi.fn()
    .mockResolvedValueOnce({ points: [{ id: firstId, payload: { namespace, text: "First" } }], next_page_offset: secondId })
    .mockResolvedValueOnce({ points: [{ id: secondId, payload: { namespace, text: "Second" } }], next_page_offset: null });
  return { count, scroll, deps: { config, qdrantClient: { count, scroll } as unknown as QdrantClient, ownedCollection: "fixture" } };
}

describe("list cursor pagination", () => {
  it("round-trips the server cursor, retaining filters and total through the last page", async () => {
    const { scroll, count, deps } = setup();
    const input = { namespace, category: "fact", limit: 1 };
    const first = await executeList(input, deps);
    expect(first).toMatchObject({ ok: true, total: 2, nextCursor: secondId, items: [{ id: firstId }] });
    if (!first.ok) return;
    const second = await executeList({ ...input, cursor: first.nextCursor }, deps);
    expect(second).toMatchObject({ ok: true, total: 2, nextCursor: null, items: [{ id: secondId }] });
    expect(scroll.mock.calls[0][1].offset).toBeUndefined();
    expect(scroll.mock.calls[1][1].offset).toBe(secondId);
    expect(scroll.mock.calls[1][1].filter).toEqual(scroll.mock.calls[0][1].filter);
    expect(count.mock.calls[1][1].filter).toEqual(scroll.mock.calls[1][1].filter);
    expect(scroll.mock.calls[1][1].filter.must).toContainEqual({ key: "namespace", match: { value: namespace } });
    expect(scroll.mock.calls[1][1].filter.must).toContainEqual({ is_empty: { key: "deletedAt" } });
  });

  it("preserves a numeric zero cursor rather than treating it as end-of-list", async () => {
    const { scroll, deps } = setup();
    scroll.mockReset().mockResolvedValue({ points: [], next_page_offset: 0 });
    const result = await executeList({ namespace, cursor: 0 }, deps);
    expect(result).toMatchObject({ ok: true, nextCursor: 0 });
    expect(scroll.mock.calls[0][1].offset).toBe(0);
  });

  it("returns a terminal cursor for an empty result", async () => {
    const { scroll, count, deps } = setup();
    scroll.mockReset().mockResolvedValue({ points: [], next_page_offset: null });
    count.mockResolvedValue({ count: 0 });
    expect(await executeList({ namespace }, deps)).toMatchObject({ ok: true, items: [], total: 0, nextCursor: null });
  });

  it("rejects invalid/lossy cursors and the retired row-offset API before querying", async () => {
    const { scroll, count, deps } = setup();
    for (const extra of [{ cursor: "garbage" }, { cursor: -1 }, { cursor: 1.5 },
      { cursor: Number.MAX_SAFE_INTEGER + 1 }, { cursor: null }, { offset: 20 }]) {
      expect(await executeList({ namespace, ...extra }, deps)).toMatchObject({ ok: false, code: "invalid_input" });
    }
    expect(scroll).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });
});
