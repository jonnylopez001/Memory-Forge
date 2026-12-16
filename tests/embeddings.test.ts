import { describe, it, expect, vi } from "vitest";

import { OllamaEmbeddingProvider } from "../src/embeddings.js";
import { EmbeddingError } from "../src/errors.js";
import { PluginConfigSchema, type PluginConfig } from "../src/config.js";

function makeConfig(overrides: Partial<PluginConfig["embedding"]> = {}): PluginConfig {
  return PluginConfigSchema.parse({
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
      ...overrides,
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
  });
}

type FetchResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function jsonResponse(payload: unknown, status = 200): FetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload)),
  };
}

function errorResponse(status: number, body: string): FetchResponse {
  return {
    ok: false,
    status,
    json: () => Promise.reject(new Error("not json")),
    text: () => Promise.resolve(body),
  };
}

function makeFetchStub(
  router: (url: string, init: RequestInit) => FetchResponse,
): typeof fetch {
  return ((url: unknown, init: unknown) => {
    return Promise.resolve(router(String(url), init as RequestInit));
  }) as typeof fetch;
}

describe("OllamaEmbeddingProvider", () => {
  it("refuses to construct when the configured provider is not ollama", () => {
    // The schema only allows "ollama" today, so build a config the schema
    // would reject directly — this guard exists for any config that reaches
    // the constructor without having gone through PluginConfigSchema.
    const config = makeConfig();
    const unsupported = {
      ...config,
      embedding: { ...config.embedding, provider: "openai" },
    } as unknown as PluginConfig;
    expect(() => {
      new OllamaEmbeddingProvider(unsupported);
    }).toThrow(EmbeddingError);
  });

  it.each([
    "http://ollama.example",
    "http://192.0.2.10:11434",
    "http://localhost.example:11434",
    "file://localhost/ollama",
  ])("rejects unsupported transport for %s", (baseUrl) => {
    expect(() => new OllamaEmbeddingProvider(makeConfig({ baseUrl })))
      .toThrow("Ollama embedding URLs must use HTTPS for non-loopback destinations");
  });

  it.each([
    "https://ollama.example",
    "http://localhost:11434",
    "http://127.0.0.1:11434",
    "http://[::1]:11434",
  ])("accepts the configured transport and disables redirects for %s", async (baseUrl) => {
    const provider = new OllamaEmbeddingProvider(makeConfig({ baseUrl, dimensions: 1 }), {
      fetchImpl: makeFetchStub((url, init) => {
        expect(url).toBe(`${baseUrl}/api/embeddings`);
        expect(init.redirect).toBe("error");
        return jsonResponse({ embedding: [1] });
      }),
    });
    await expect(provider.embed({ input: "ordinary memory" })).resolves.toMatchObject({ vectors: [[1]] });
  });

  it("reports its name, model, and dimensions", () => {
    const provider = new OllamaEmbeddingProvider(makeConfig());
    expect(provider.name).toBe("ollama");
    expect(provider.model).toBe("qwen3-embedding:8b");
    expect(provider.dimensions).toBe(4096);
  });

  it("embeds a single input and returns one vector", async () => {
    const fakeVector = new Array(4096).fill(0).map((_, i) => i / 4096);
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub((url, init) => {
          expect(init.method).toBe("POST");
          expect(url).toContain("/api/embeddings");
          return jsonResponse({ embedding: fakeVector });
        }),
      },
    );

    const result = await provider.embed({ input: "hello, world" });
    expect(result.vectors).toHaveLength(1);
    expect(result.vectors[0]).toHaveLength(4096);
    expect(result.model).toBe("qwen3-embedding:8b");
  });

  it("batches multiple inputs in parallel", async () => {
    const fakeVector = new Array(4096).fill(0.1);
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub(() => jsonResponse({ embedding: fakeVector })),
      },
    );

    const result = await provider.embed({ input: ["one", "two", "three"] });
    expect(result.vectors).toHaveLength(3);
    for (const v of result.vectors) {
      expect(v).toHaveLength(4096);
    }
  });

  it("lets the default embedding request run beyond Qdrant's timeout", async () => {
    vi.useFakeTimers();
    try {
      const config = makeConfig({ dimensions: 1 });
      const provider = new OllamaEmbeddingProvider(config, {
        fetchImpl: (_url, init) => new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          setTimeout(() => resolve(new Response(JSON.stringify({ embedding: [1] }))), 6000);
        }),
      });
      expect(config.qdrant.timeoutMs).toBe(5000);
      expect(config.embedding.timeoutMs).toBe(15_000);
      const result = provider.embed({ input: "cold start" });
      await vi.advanceTimersByTimeAsync(6000);
      await expect(result).resolves.toMatchObject({ vectors: [[1]] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the configured embedding timeout while reading the response body", async () => {
    vi.useFakeTimers();
    try {
      const provider = new OllamaEmbeddingProvider(makeConfig({ timeoutMs: 7000 }), {
        fetchImpl: async (_url, init) => {
          const response = new Response();
          vi.spyOn(response, "json").mockImplementation(() => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }));
          return response;
        },
      });
      const result = expect(provider.embed({ input: "slow response" }))
        .rejects.toThrow("timeout after 7000ms");
      await vi.advanceTimersByTimeAsync(7000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws on dimension mismatch", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig({ dimensions: 1024 }),
      {
        fetchImpl: makeFetchStub(() =>
          jsonResponse({ embedding: new Array(4096).fill(0.1) }),
        ),
      },
    );
    await expect(provider.embed({ input: "x" })).rejects.toThrow(EmbeddingError);
  });

  it("throws on empty input", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      { fetchImpl: makeFetchStub(() => jsonResponse({})) },
    );
    await expect(provider.embed({ input: "   " })).rejects.toThrow(EmbeddingError);
  });

  it("throws on HTTP error from Ollama", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub(() => errorResponse(500, "model not found")),
      },
    );
    await expect(provider.embed({ input: "x" })).rejects.toThrow(EmbeddingError);
  });

  it("throws on non-array embedding payload", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub(() => jsonResponse({ embedding: "not an array" })),
      },
    );
    await expect(provider.embed({ input: "x" })).rejects.toThrow(EmbeddingError);
  });

  it("returns ok=true on ping when tags responds 200", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub((url) => {
          expect(url).toContain("/api/tags");
          return jsonResponse({ models: [] });
        }),
      },
    );
    const result = await provider.ping();
    expect(result.ok).toBe(true);
    expect(result.provider).toBe("ollama");
    expect(result.model).toBe("qwen3-embedding:8b");
  });

  it("returns ok=false on ping when the server returns 5xx", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: makeFetchStub(() => errorResponse(503, "down")),
      },
    );
    const result = await provider.ping();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("503");
  });

  it("returns ok=false on ping when the fetch rejects", async () => {
    const provider = new OllamaEmbeddingProvider(
      makeConfig(),
      {
        fetchImpl: (() => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch,
      },
    );
    const result = await provider.ping();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });
});
