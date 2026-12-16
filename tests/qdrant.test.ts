import { describe, it, expect, vi } from "vitest";

import {
  bootstrapCollection,
  createQdrantClient,
  getCollectionSummary,
  probeQdrant,
  type QdrantHandle,
} from "../src/qdrant.js";
import type { PluginConfig, ResolvedSecrets } from "../src/config.js";

function makeConfig(overrides: Partial<PluginConfig["qdrant"]> = {}): PluginConfig {
  return {
    qdrant: {
      url: "https://qdrant.example.com:30417",
      apiKeyEnv: "QDRANT_API_KEY",
      collectionAlias: "openclaw_memory_forge_active",
      timeoutMs: 5000,
      ...overrides,
    },
    embedding: {
      provider: "ollama",
      baseUrl: "http://localhost:11434",
      model: "qwen3-embedding:8b",
      dimensions: 4096,
    },
    readOnlySources: ["openclaw-memories", "openclaw-knowledge"],
    scoping: {
      requireNamespace: true,
      defaultEnvironment: "lab",
    },
    retrieval: {
      candidateLimit: 20,
      resultLimit: 5,
      minimumScore: 0.65,
      maxInjectedChars: 1200,
    },
    automation: {
      autoRecall: false,
      autoCapture: false,
    },
  };
}

function makeSecrets(apiKey: string | null = null): ResolvedSecrets {
  return { qdrantApiKey: apiKey };
}

describe("createQdrantClient", () => {
  it("uses the alias for operations and derives a v1 collection for bootstrap", () => {
    const handle = createQdrantClient(
      makeConfig({ collectionAlias: "openclaw_memory_forge_active" }),
      makeSecrets(),
    );
    expect(handle.targetAlias).toBe("openclaw_memory_forge_active");
    expect(handle.targetCollection).toBe("openclaw_memory_forge_active");
    expect(handle.ownedCollection).toBe("openclaw_memory_forge_v1");
  });

  it("respects an explicit override for the bootstrap collection", () => {
    const handle = createQdrantClient(
      makeConfig({ collectionAlias: "openclaw_memory_forge_active" }),
      makeSecrets(),
      { ownedCollection: "openclaw_memory_forge_v2" },
    );
    expect(handle.targetCollection).toBe("openclaw_memory_forge_active");
    expect(handle.targetAlias).toBe("openclaw_memory_forge_active");
    expect(handle.ownedCollection).toBe("openclaw_memory_forge_v2");
  });

  it("falls back to _v1 when the alias doesn't end in _active", () => {
    const handle = createQdrantClient(
      makeConfig({ collectionAlias: "openclaw_memory_forge" }),
      makeSecrets(),
    );
    expect(handle.targetCollection).toBe("openclaw_memory_forge");
    expect(handle.ownedCollection).toBe("openclaw_memory_forge_v1");
  });

  it("reports hasApiKey=false when no secret is provided", () => {
    const handle = createQdrantClient(makeConfig(), makeSecrets(null));
    expect(handle.hasApiKey).toBe(false);
  });

  it("reports hasApiKey=true when a secret is provided", () => {
    const handle = createQdrantClient(makeConfig(), makeSecrets("sk-test"));
    expect(handle.hasApiKey).toBe(true);
  });
});

describe("probeQdrant", () => {
  function makeStubHandle(overrides: {
    getCollections?: () => Promise<unknown>;
  }): QdrantHandle {
    const handle: QdrantHandle = {
      raw: {
        getCollections: overrides.getCollections ?? (() => Promise.resolve({})),
      },
      url: "https://qdrant.example.com:30417",
      hasApiKey: false,
      targetCollection: "openclaw_memory_forge_v1",
      targetAlias: "openclaw_memory_forge_active",
      ownedCollection: "openclaw_memory_forge_v1",
    };
    return handle;
  }

  it("returns ok=true when getCollections succeeds", async () => {
    const handle = makeStubHandle({
      getCollections: () => Promise.resolve({ collections: [] }),
    });
    const result = await probeQdrant(handle);
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
  });

  it("returns ok=false with an error message on failure", async () => {
    const handle = makeStubHandle({
      getCollections: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    const result = await probeQdrant(handle);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("ECONNREFUSED");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("extracts a version string when present in the response", async () => {
    const handle = makeStubHandle({
      getCollections: () =>
        Promise.resolve({ collections: [], version: "1.18.2" }),
    });
    const result = await probeQdrant(handle);
    expect(result.ok).toBe(true);
    expect(result.version).toBe("1.18.2");
  });
});

describe("alias-backed operations", () => {
  it("bootstraps the concrete collection while operational reads use the alias", async () => {
    const getAliases = vi.fn().mockResolvedValue({ aliases: [] });
    const getCollection = vi.fn().mockResolvedValue({
      config: { params: { vectors: { size: 4, distance: "Cosine" } } },
      points_count: 0,
      indexed_vectors_count: 0,
    });
    const updateCollectionAliases = vi.fn().mockResolvedValue({});
    const handle: QdrantHandle = {
      raw: { getAliases, getCollection, updateCollectionAliases },
      url: "http://fixture",
      hasApiKey: false,
      targetCollection: "forge_active",
      targetAlias: "forge_active",
      ownedCollection: "forge_v1",
    } as unknown as QdrantHandle;

    const result = await bootstrapCollection(handle, 4);
    expect(result.activeCollection).toBe("forge_v1");
    expect(getCollection).toHaveBeenCalledWith("forge_v1");
    expect(updateCollectionAliases).toHaveBeenCalledWith({
      actions: [{ create_alias: { collection_name: "forge_v1", alias_name: "forge_active" } }],
    });

    await getCollectionSummary(handle);
    expect(getCollection).toHaveBeenLastCalledWith("forge_active");
  });

  it("creates the collection with no quantization by default", async () => {
    const getAliases = vi.fn().mockResolvedValue({ aliases: [] });
    const getCollection = vi.fn().mockRejectedValue(new Error("not found"));
    const createCollection = vi.fn().mockResolvedValue(true);
    const updateCollectionAliases = vi.fn().mockResolvedValue({});
    const handle: QdrantHandle = {
      raw: { getAliases, getCollection, createCollection, updateCollectionAliases },
      url: "http://fixture",
      hasApiKey: false,
      targetCollection: "forge_active",
      targetAlias: "forge_active",
      ownedCollection: "forge_v1",
    } as unknown as QdrantHandle;

    await bootstrapCollection(handle, 4);
    expect(createCollection).toHaveBeenCalledWith("forge_v1", {
      vectors: { size: 4, distance: "Cosine" },
      quantization_config: undefined,
    });
  });

  it.each([
    ["scalar", { scalar: { type: "int8", quantile: 0.99, always_ram: true } }],
    ["binary", { binary: { always_ram: true } }],
  ] as const)("creates the collection with %s quantization when configured", async (mode, expected) => {
    const getAliases = vi.fn().mockResolvedValue({ aliases: [] });
    const getCollection = vi.fn().mockRejectedValue(new Error("not found"));
    const createCollection = vi.fn().mockResolvedValue(true);
    const updateCollectionAliases = vi.fn().mockResolvedValue({});
    const handle: QdrantHandle = {
      raw: { getAliases, getCollection, createCollection, updateCollectionAliases },
      url: "http://fixture",
      hasApiKey: false,
      targetCollection: "forge_active",
      targetAlias: "forge_active",
      ownedCollection: "forge_v1",
    } as unknown as QdrantHandle;

    await bootstrapCollection(handle, 4, "Cosine", mode);
    expect(createCollection).toHaveBeenCalledWith("forge_v1", {
      vectors: { size: 4, distance: "Cosine" },
      quantization_config: expected,
    });
  });
});
