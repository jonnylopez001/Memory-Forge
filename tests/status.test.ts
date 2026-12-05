import { describe, it, expect } from "vitest";

import { buildMemoryStatus, type MemoryStatus } from "../src/status.js";
import type { QdrantHandle } from "../src/qdrant.js";
import type { EmbeddingProvider } from "../src/embeddings.js";
import type { PluginConfig, ResolvedSecrets } from "../src/config.js";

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
    readOnlySources: ["openclaw-memories", "openclaw-knowledge"],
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

function makeQdrantHandle(overrides: {
  getCollections?: () => Promise<unknown>;
  getCollection?: (name: string) => Promise<unknown>;
  getCollectionResult?: unknown;
  throwOnGetCollection?: boolean;
}): QdrantHandle {
  return {
    raw: {
      getCollections: overrides.getCollections ?? (() => Promise.resolve({})),
      getCollection:
        overrides.getCollection ?? (() => Promise.resolve(overrides.getCollectionResult ?? null)),
    },
    url: "http://10.0.0.223:30413",
    hasApiKey: true,
    targetCollection: "openclaw_memory_forge_active",
    targetAlias: "openclaw_memory_forge_active",
    ownedCollection: "openclaw_memory_forge_v1",
  };
}

function makeEmbedding(overrides: { ok?: boolean; error?: string } = {}): EmbeddingProvider {
  const ok = overrides.ok ?? true;
  return {
    name: "ollama",
    model: "qwen3-embedding:8b",
    dimensions: 4096,
    embed: async () => ({ vectors: [], model: "qwen3-embedding:8b", latencyMs: 0 }),
    ping: async () => ({
      ok,
      provider: "ollama",
      model: "qwen3-embedding:8b",
      latencyMs: 0,
      error: overrides.error,
    }),
  };
}

const FAKE_COLLECTION_INFO = {
  status: "green",
  points_count: 42,
  indexed_vectors_count: 42,
  segments_count: 2,
  config: {
    params: {
      vectors: { size: 4096, distance: "Cosine" },
    },
  },
};

describe("buildMemoryStatus", () => {
  it("returns ok=true when all subsystems are healthy", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({ getCollectionResult: FAKE_COLLECTION_INFO }),
      config: makeConfig(),
      secrets: { qdrantApiKey: "sk" } as ResolvedSecrets,
      embedding: makeEmbedding(),
    });

    expect(status.ok).toBe(true);
    expect(status.qdrant.reachable).toBe(true);
    expect(status.embedding.ok).toBe(true);
    expect(status.ownedCollection.summary?.pointsCount).toBe(42);
    expect(status.readOnlySources.every((s) => s.ok)).toBe(true);
    expect(status.summary).toMatch(/^ok:/);
  });

  it("returns ok=false when qdrant is unreachable", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({
        getCollections: () => Promise.reject(new Error("ECONNREFUSED")),
      }),
      config: makeConfig(),
      secrets: { qdrantApiKey: null },
      embedding: makeEmbedding(),
    });

    expect(status.ok).toBe(false);
    expect(status.qdrant.reachable).toBe(false);
    expect(status.qdrant.error).toBe("ECONNREFUSED");
    expect(status.qdrant.hasApiKey).toBe(false);
    expect(status.summary).toMatch(/qdrant unreachable/);
  });

  it("returns ok=false when the embedding provider is down", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({ getCollectionResult: FAKE_COLLECTION_INFO }),
      config: makeConfig(),
      secrets: { qdrantApiKey: "sk" } as ResolvedSecrets,
      embedding: makeEmbedding({ ok: false, error: "HTTP 503" }),
    });

    expect(status.ok).toBe(false);
    expect(status.embedding.ok).toBe(false);
    expect(status.embedding.error).toBe("HTTP 503");
    expect(status.summary).toMatch(/embedding provider unreachable/);
  });

  it("returns ok=false when a read-only source is unreachable", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({
        getCollectionResult: FAKE_COLLECTION_INFO,
        getCollection: (name: string) => {
          if (name === "openclaw-memories") {
            return Promise.reject(new Error("404"));
          }
          return Promise.resolve(FAKE_COLLECTION_INFO);
        },
      }),
      config: makeConfig(),
      secrets: { qdrantApiKey: "sk" } as ResolvedSecrets,
      embedding: makeEmbedding(),
    });

    expect(status.ok).toBe(false);
    const bad = status.readOnlySources.find((s) => s.name === "openclaw-memories");
    expect(bad?.ok).toBe(false);
    expect(bad?.error).toBe("404");
    expect(status.summary).toMatch(/read-only sources unreachable/);
  });

  it("returns ok=false when the owned collection is missing", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({ getCollectionResult: null }),
      config: makeConfig(),
      secrets: { qdrantApiKey: "sk" } as ResolvedSecrets,
      embedding: makeEmbedding(),
    });

    expect(status.ok).toBe(false);
    expect(status.ownedCollection.summary).toBeNull();
    expect(status.summary).toMatch(/owned collection not bootstrapped/);
  });

  it("includes the last error in the summary line when provided", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({
        getCollections: () => Promise.reject(new Error("ECONNREFUSED")),
      }),
      config: makeConfig(),
      secrets: { qdrantApiKey: null },
      embedding: makeEmbedding(),
      lastError: {
        message: "bootstrap failed: timer expired",
        occurredAt: "2026-08-15T15:00:00Z",
      },
    });

    expect(status.summary).toMatch(/last operation error: bootstrap failed: timer expired/);
  });

  it("exports a stable JSON shape (no extra fields)", async () => {
    const status = await buildMemoryStatus({
      qdrant: makeQdrantHandle({ getCollectionResult: FAKE_COLLECTION_INFO }),
      config: makeConfig(),
      secrets: { qdrantApiKey: "sk" } as ResolvedSecrets,
      embedding: makeEmbedding(),
    });
    const expectedKeys = [
      "pluginId",
      "pluginVersion",
      "ok",
      "qdrant",
      "embedding",
      "ownedCollection",
      "readOnlySources",
      "summary",
    ].sort();
    expect(Object.keys(status).sort()).toEqual(expectedKeys);
  });
});
