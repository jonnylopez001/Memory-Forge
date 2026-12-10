import { describe, expect, it, vi } from "vitest";
import { createVectorOps, pointToRecord, recordToPoint } from "../src/vectors.js";
import { executeExport, executeForget, executeGet, executeList } from "../src/ops.js";
import type { QdrantHandle } from "../src/qdrant.js";
import type { PluginConfig } from "../src/config.js";

const namespace = "agent=zatch:user=fixture:environment=lab";
const id = "11111111-1111-4111-8111-111111111111";
const deletedAt = "2026-09-06T00:00:00.000Z";
const config = { scoping: { requireNamespace: true, defaultEnvironment: "lab" } } as PluginConfig;
const live = { id, vector: [1, 0], payload: { namespace, text: "fixture" } };
const deleted = { ...live, payload: { ...live.payload, deletedAt } };

function setup(points = [live]) {
  // The harness models a single Qdrant scroll: the first call returns
  // the fixture points with a cursor; subsequent calls return an empty
  // page with no next cursor. Real Qdrant terminates with
  // `next_page_offset: null` once the index is exhausted. `memory_list`
  // and `memory_export` are independent calls, so the mock queue must
  // be reset between them — otherwise the second call lands on the
  // empty tail and returns zero points.
  const buildScroll = () =>
    vi
      .fn()
      .mockResolvedValueOnce({
        points,
        next_page_offset: points[points.length - 1]?.id ?? null,
      })
      .mockResolvedValue({ points: [], next_page_offset: null });
  const buildCount = () => vi.fn().mockResolvedValue({ count: points.length });
  const raw = {
    query: vi.fn().mockResolvedValue({ points: [] }),
    retrieve: vi.fn().mockResolvedValue(points),
    scroll: buildScroll(),
    count: buildCount(),
    setPayload: vi.fn().mockResolvedValue({ status: "completed" }),
    upsert: vi.fn().mockResolvedValue({ status: "completed" }),
  };
  const handle = { raw, targetCollection: "fixture" } as unknown as QdrantHandle;
  return { raw, vectors: createVectorOps(handle), deps: { config, qdrantClient: handle.raw, ownedCollection: "fixture" } };
}

// Each list/export call must see a fresh `scroll` mock queue, or the
// second call lands on the empty tail and returns zero points.
function freshScrollFor(points: ReturnType<typeof setup>["raw"]["scroll"]) {
  return () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce({
        points: points,
        next_page_offset: points[points.length - 1]?.id ?? null,
      })
      .mockResolvedValue({ points: [], next_page_offset: null });
    return fn;
  };
}

function expectLiveFilter(filter: unknown) {
  expect(filter).toMatchObject({ must: expect.arrayContaining([
    { key: "namespace", match: { value: namespace } },
    { is_empty: { key: "deletedAt" } },
  ]) });
}

describe("soft-delete lifecycle", () => {
  it("preserves tombstones through payload round-trips", () => {
    const record = pointToRecord(id, [1, 0], deleted.payload);
    expect(record.deletedAt).toBe(deletedAt);
    expect(recordToPoint(record).payload.deletedAt).toBe(deletedAt);
    expect(pointToRecord(id, [1, 0], live.payload).deletedAt).toBeUndefined();
  });

  it("filters tombstones at the database before semantic ranking", async () => {
    const { raw, vectors } = setup();
    await vectors.searchByVector(namespace, [1, 0], { limit: 1, minimumScore: 0 });
    expectLiveFilter(raw.query.mock.calls[0][1].filter);
  });

  it("uses the same live filter for count, page, and export", async () => {
    const { raw, deps } = setup();
    const list = await executeList({ namespace }, deps);
    expect(list.ok && list.items.length).toBe(1);
    expectLiveFilter(raw.count.mock.calls[0][1].filter);
    expectLiveFilter(raw.scroll.mock.calls[0][1].filter);
    // Reset the scroll/count queues so the second call (export) sees
    // the live data again instead of landing on the empty tail.
    raw.scroll = freshScrollFor([live])();
    raw.count.mockClear();
    raw.count.mockResolvedValue({ count: 1 });
    const exported = await executeExport({ namespace }, deps);
    // Export now paginates: the first scroll reads the live page, the
    // synthetic-cursor probe lands on the second (empty) call.
    expect(exported.ok && exported.items.length).toBe(1);
    expectLiveFilter(raw.count.mock.calls[0][1].filter);
    expectLiveFilter(raw.scroll.mock.calls[0][1].filter);
  });

  it("does not request or expose vectors when listing or reading a record", async () => {
    const { raw, vectors, deps } = setup();
    expect(await executeList({ namespace }, deps)).toMatchObject({
      ok: true, items: [{ id, text: "fixture", embedding: [] }],
    });
    expect(raw.scroll).toHaveBeenCalledWith("fixture", expect.objectContaining({
      with_vector: false,
    }));

    expect(await executeGet({ namespace, id, followAliases: false }, { config, vectors }))
      .toMatchObject({ ok: true, record: { id, text: "fixture", embedding: [] } });
    expect(raw.retrieve).toHaveBeenLastCalledWith("fixture", expect.objectContaining({
      ids: [id], with_vector: false,
    }));

    const stored = await vectors.getById(namespace, id);
    expect(stored?.embedding).toEqual(live.vector);
    expect(raw.retrieve).toHaveBeenLastCalledWith("fixture", expect.objectContaining({
      ids: [id], with_vector: true,
    }));
  });

  it("does not expose tombstones even if an adapter returns one", async () => {
    const { deps, raw } = setup([deleted]);
    const list = await executeList({ namespace }, deps);
    raw.scroll = freshScrollFor([deleted])();
    raw.count.mockClear();
    raw.count.mockResolvedValue({ count: 1 });
    const exported = await executeExport({ namespace }, deps);
    expect(list.ok && list.items).toEqual([]);
    // The server-side `is_empty: deletedAt` filter excludes the tombstone
    // before the first page is materialised, so the result is empty
    // even though the harness would otherwise hand it back.
    expect(exported.ok && exported.items).toEqual([]);
  });

  it("retains the tombstone in explicitly requested audit reads", async () => {
    const { raw, deps } = setup([deleted]);
    const list = await executeList({ namespace, includeDeleted: true }, deps);
    raw.scroll = freshScrollFor([deleted])();
    raw.count.mockClear();
    raw.count.mockResolvedValue({ count: 1 });
    const exported = await executeExport({ namespace, includeDeleted: true }, deps);
    expect(list.ok && list.items[0].deletedAt).toBe(deletedAt);
    expect(exported.ok && exported.items[0].deletedAt).toBe(deletedAt);
    // Audit reads drop the tombstone filter — only namespace remains.
    expect(raw.scroll.mock.calls[0][1].filter.must).toEqual([
      { key: "namespace", match: { value: namespace } },
    ]);
  });

  it("forgets only the requested ID in its namespace and waits for completion", async () => {
    const { raw, vectors } = setup();
    const result = await executeForget({ namespace, ids: [id] }, { config, vectors });
    expect(result.ok && result.deleted).toEqual([id]);
    expect(raw.setPayload).toHaveBeenCalledWith("fixture", {
      wait: true,
      payload: { deletedAt: expect.any(String) },
      filter: { must: [
        { has_id: [id] },
        { key: "namespace", match: { value: namespace } },
      ] },
    });
  });
});

describe("payload-hash lookup adapter", () => {
  it("uses an exact hash plus a live namespace filter, without vector search", async () => {
    const { raw, vectors } = setup();
    const result = await vectors.findByContentHash(namespace, "sha256:fixture");
    expect(result?.id).toBe(id);
    const request = raw.scroll.mock.calls[0][1];
    expectLiveFilter(request.filter.must[0]);
    expect(request.filter.must[1]).toEqual({ key: "contentHash", match: { value: "sha256:fixture" } });
    expect(request.with_vector).toBe(false);
    expect(raw.query).not.toHaveBeenCalled();
  });
});
