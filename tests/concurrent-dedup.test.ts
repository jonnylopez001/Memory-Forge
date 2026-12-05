import { describe, expect, it } from "vitest";
import { executeStore } from "../src/store.js";
import type { MemoryRecord } from "../src/schema.js";
import type { VectorOps } from "../src/vectors.js";
import type { PluginConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embeddings.js";

const namespace = "agent=zatch:user=fixture:environment=lab";

function makeConfig(): PluginConfig {
  return {
    qdrant: {
      url: "http://10.0.0.223:30413",
      apiKeyEnv: "QDRANT_API_KEY",
      collectionAlias: "openclaw_memory_forge_active",
      timeoutMs: 5000,
    },
    embedding: {
      provider: "ollama",
      baseUrl: "http://localhost:11434",
      model: "qwen3-embedding:8b",
      dimensions: 4096,
    },
    readOnlySources: [],
    scoping: { requireNamespace: true, defaultEnvironment: "lab" },
    retrieval: {
      candidateLimit: 20,
      resultLimit: 5,
      minimumScore: 0.65,
      maxInjectedChars: 1200,
    },
    automation: { autoRecall: false, autoCapture: false },
  };
}

/**
 * Build a VectorOps mock that serialises lookups behind a controllable
 * delay so we can force two callers to interleave between
 * `findByContentHash` and `upsert` — exactly the race the in-process
 * mutex must close. Both callers must see only one persisted record.
 */
function makeRaceOps(): VectorOps {
  const records = new Map<string, MemoryRecord>();
  // First lookup resolves only after the upsert has happened,
  // guaranteeing a window where two parallel calls can both miss.
  let allowFirstLookup = false;
  const vectors: VectorOps = {
    upsert: async (r) => {
      records.set(r.id, r);
      // Once an upsert lands, the next lookup is allowed to see it.
      allowFirstLookup = true;
    },
    softDelete: async (_n, id, at) => {
      const rec = records.get(id);
      if (rec) rec.deletedAt = at;
    },
    getById: async (_n, id) => records.get(id) ?? null,
    findByContentHash: async (_n, hash) => {
      if (!allowFirstLookup) return null;
      for (const rec of records.values()) {
        if (!rec.deletedAt && rec.contentHash === hash) return rec;
      }
      return null;
    },
    findBySupersedesId: async () => null,
    searchByVector: async () => [],
  };
  return vectors;
}

function makeEmbedding(): EmbeddingProvider {
  return {
    name: "ollama",
    model: "qwen3-embedding:8b",
    dimensions: 4096,
    embed: async () => ({
      vectors: [new Array(4096).fill(0.1)],
      model: "qwen3-embedding:8b",
      latencyMs: 0,
    }),
    ping: async () => ({
      ok: true,
      provider: "ollama",
      model: "qwen3-embedding:8b",
      dimensions: 4096,
    }),
  };
}

describe("concurrent deduplication", () => {
  it("two parallel stores with identical text produce exactly one record", async () => {
    const vectors = makeRaceOps();
    const embedding = makeEmbedding();
    const deps = { vectors, embedding, config: makeConfig() };
    const input = { namespace, text: "identical content", category: "fact" };

    const [first, second] = await Promise.all([
      executeStore(input, deps),
      executeStore(input, deps),
    ]);

    const successes = [first, second].filter((r) => r.ok);
    const duplicates = [first, second].filter((r) => !r.ok && r.code === "duplicate");
    // Exactly one must win; the other must be reported as a duplicate.
    // Without the mutex, the race window would let both succeed.
    expect(successes).toHaveLength(1);
    expect(duplicates).toHaveLength(1);
  });

  it("stores with different contentHashes still run in parallel", async () => {
    const vectors = makeRaceOps();
    const embedding = makeEmbedding();
    const deps = { vectors, embedding, config: makeConfig() };
    const [a, b] = await Promise.all([
      executeStore(
        { namespace, text: "content A", category: "fact" },
        deps,
      ),
      executeStore(
        { namespace, text: "content B", category: "fact" },
        deps,
      ),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
  });

  it("a second store after the first completes still returns duplicate", async () => {
    const vectors = makeRaceOps();
    const embedding = makeEmbedding();
    const deps = { vectors, embedding, config: makeConfig() };
    const input = { namespace, text: "sequential content", category: "fact" };
    const first = await executeStore(input, deps);
    const second = await executeStore(input, deps);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "duplicate" });
  });
});
