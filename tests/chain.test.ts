import { describe, expect, it, vi } from "vitest";
import { executeGet, executeUpdate } from "../src/ops.js";
import type { MemoryRecord } from "../src/schema.js";
import type { PluginConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embeddings.js";
import type { VectorOps } from "../src/vectors.js";

const namespace = "agent=zatch:user=fixture:environment=lab";
const oldId = "11111111-1111-4111-8111-111111111111";
const headId = "22222222-2222-4222-8222-222222222222";
const config = { scoping: { requireNamespace: true, defaultEnvironment: "lab" } } as PluginConfig;

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, namespace, text, embedding: [1, 0], contentHash: `sha256:${id}`,
    category: "fact", tags: [], importance: 0.5, confidence: 0.7, source: "explicit",
    createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z",
    safety: { redacted: false, injectionRisk: "low", reviewed: false },
    ...extra,
  };
}

/** Build a mock VectorOps where `findBySupersedesId` is data-driven. */
function makeOps(records: Map<string, MemoryRecord>): VectorOps {
  const upsert = vi.fn(async (r: MemoryRecord) => { records.set(r.id, r); });
  const softDelete = vi.fn(async (_n: string, key: string, at: string) => {
    const rec = records.get(key);
    if (rec) rec.deletedAt = at;
  });
  return {
    upsert,
    softDelete,
    getById: async (_n, key) => records.get(key) ?? null,
    findByContentHash: async () => null,
    findBySupersedesId: async (_n, supersededId) => {
      for (const rec of records.values()) {
        if (rec.supersedesId === supersededId) return rec;
      }
      return null;
    },
    searchByVector: async () => [],
  };
}

const embedding = { embed: async () => ({ vectors: [[0, 1]], latencyMs: 0 }) } as unknown as EmbeddingProvider;

describe("memory_get chain-aware reads", () => {
  it("returns the head when given the head", async () => {
    const head = makeRecord(headId, "Head text");
    const records = new Map([[headId, head]]);
    const vectors = makeOps(records);
    const result = await executeGet({ namespace, id: headId }, { config, vectors });
    expect(result).toMatchObject({
      ok: true,
      namespace,
      record: { id: headId, text: "Head text" },
      chain: [],
    });
  });

  it("walks the supersedesId chain forward to the head", async () => {
    const old = makeRecord(oldId, "Original", { deletedAt: "2026-09-02T00:00:00Z" });
    const head = makeRecord(headId, "Replacement", { supersedesId: oldId });
    const records = new Map([
      [oldId, old],
      [headId, head],
    ]);
    const vectors = makeOps(records);
    const result = await executeGet({ namespace, id: oldId }, { config, vectors });
    expect(result).toMatchObject({
      ok: true,
      namespace,
      record: { id: headId, text: "Replacement", embedding: [] },
    });
    if (!result.ok) return;
    expect(result.chain).toEqual([oldId]);
  });

  it("walks a multi-step chain A → B → C to C", async () => {
    const aId = "11111111-1111-4111-8111-111111111111";
    const bId = "22222222-2222-4222-8222-222222222222";
    const cId = "33333333-3333-4333-8333-333333333333";
    const a = makeRecord(aId, "A", { deletedAt: "2026-09-02T00:00:00Z" });
    const b = makeRecord(bId, "B", { supersedesId: aId, deletedAt: "2026-09-03T00:00:00Z" });
    const c = makeRecord(cId, "C", { supersedesId: bId });
    const records = new Map([
      [aId, a],
      [bId, b],
      [cId, c],
    ]);
    const vectors = makeOps(records);
    const result = await executeGet({ namespace, id: aId }, { config, vectors });
    expect(result).toMatchObject({ ok: true, record: { id: cId, text: "C" } });
    if (!result.ok) return;
    expect(result.chain).toEqual([aId, bId]);
  });

  it("returns not_found when the chain is longer than MAX_CHAIN_DEPTH", async () => {
    const records = new Map<string, MemoryRecord>();
    const root = makeRecord(oldId, "Root", { deletedAt: "2026-09-02T00:00:00Z" });
    records.set(oldId, root);
    let prev = oldId;
    for (let i = 0; i < 70; i += 1) {
      const id = `${(i + 1).toString().padStart(8, "0")}-1111-4111-8111-111111111111`;
      const rec = makeRecord(id, `Step ${i}`, { supersedesId: prev, deletedAt: "2026-09-02T00:00:00Z" });
      records.set(id, rec);
      prev = id;
    }
    const vectors = makeOps(records);
    const result = await executeGet({ namespace, id: oldId }, { config, vectors });
    expect(result).toMatchObject({ ok: false, code: "not_found" });
  });

  it("returns not_found when the id does not exist", async () => {
    const records = new Map<string, MemoryRecord>();
    const vectors = makeOps(records);
    const result = await executeGet({ namespace, id: oldId }, { config, vectors });
    expect(result).toMatchObject({ ok: false, code: "not_found" });
  });

  it("followAliases=false returns the raw record even when superseded", async () => {
    const old = makeRecord(oldId, "Original", { deletedAt: "2026-09-02T00:00:00Z" });
    const head = makeRecord(headId, "Replacement", { supersedesId: oldId });
    const records = new Map([[oldId, old], [headId, head]]);
    const vectors = makeOps(records);
    const result = await executeGet(
      { namespace, id: oldId, followAliases: false },
      { config, vectors },
    );
    expect(result).toMatchObject({
      ok: true,
      record: { id: oldId, text: "Original", deletedAt: "2026-09-02T00:00:00Z" },
      chain: [],
    });
  });

  it("returns not_found when the id does not exist in the requested namespace", async () => {
    const records = new Map<string, MemoryRecord>();
    const vectors = makeOps(records);
    const result = await executeGet(
      { namespace: "agent=zatch:user=other:environment=lab", id: oldId },
      { config, vectors },
    );
    expect(result).toMatchObject({ ok: false, code: "not_found" });
  });

  it("rejects an invalid namespace string before querying", async () => {
    const records = new Map<string, MemoryRecord>();
    const vectors = makeOps(records);
    const result = await executeGet(
      { namespace: "garbage", id: oldId },
      { config, vectors },
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_namespace" });
  });
});

describe("memory_update alias enforcement", () => {
  it("refuses to update a record that has been superseded", async () => {
    const old = makeRecord(oldId, "Original");
    const head = makeRecord(headId, "Replacement", { supersedesId: oldId });
    const records = new Map([[oldId, old], [headId, head]]);
    const vectors = makeOps(records);
    const result = await executeUpdate(
      { namespace, id: oldId, text: "Trying to mutate the old one" },
      { vectors, embedding, config },
    );
    expect(result).toMatchObject({ ok: false, code: "superseded" });
    if (!result.ok) return;
    expect(result.message).toContain(headId);
    expect(records.get(oldId)?.text).toBe("Original");
  });

  it("allows updating the head of a chain", async () => {
    const head = makeRecord(headId, "Head text");
    const records = new Map([[headId, head]]);
    const vectors = makeOps(records);
    const result = await executeUpdate(
      { namespace, id: headId, importance: 0.9 },
      { vectors, embedding, config },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.id).toBe(headId);
    expect(result.record.importance).toBe(0.9);
  });

  it("still allows supersede=true to create a fresh chain from a superseded record", async () => {
    const old = makeRecord(oldId, "Original");
    const head = makeRecord(headId, "Replacement", { supersedesId: oldId });
    const records = new Map([[oldId, old], [headId, head]]);
    const vectors = makeOps(records);
    // `supersede: true` is the escape hatch: the operator chose to
    // create a new chain from the old record's payload, ignoring the
    // existing successor.
    const result = await executeUpdate(
      { namespace, id: oldId, text: "Force fresh chain", supersede: true },
      { vectors, embedding, config },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.supersedesId).toBe(oldId);
    expect(result.record.text).toBe("Force fresh chain");
  });
});
