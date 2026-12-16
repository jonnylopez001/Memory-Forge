import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("rejects absent plugin config instead of silently defaulting infrastructure", () => {
    // `DEFAULT_CONFIG` was removed in 25dc6c9: qdrant and embedding are
    // required, so an absent config must fail loudly rather than fall back
    // to hardcoded infrastructure endpoints.
    for (const raw of [undefined, null]) {
      const result = loadConfig(raw, {});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        // zod reports the missing top-level object at path "root", not at a nested field.
        expect(result.issues.join(" ")).toMatch(/root/);
      }
    }
  });

  it("fills nested defaults for a minimal explicit configuration", () => {
    const result = loadConfig(
      {
        qdrant: { url: "http://127.0.0.1:6333" },
        embedding: {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen3-embedding:8b",
          dimensions: 4096,
        },
      },
      {},
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.automation.autoRecall).toBe(false);
      expect(result.value.automation.autoCapture).toBe(false);
      expect(result.value.retrieval.resultLimit).toBe(5);
      expect(result.value.legacyImport.unscopedPolicy).toBe("skip");
      expect(result.value.scoping.requireNamespace).toBe(true);
      expect(result.value.qdrant.quantization).toBe("none");
      expect(result.secrets.qdrantApiKey).toBeNull();
    }
  });

  it("rejects an embedding provider other than ollama", () => {
    const result = loadConfig(
      {
        qdrant: { url: "http://127.0.0.1:6333" },
        embedding: {
          provider: "openai",
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen3-embedding:8b",
          dimensions: 4096,
        },
      },
      {},
    );
    expect(result.ok).toBe(false);
  });

  it("accepts a configured quantization mode", () => {
    const result = loadConfig(
      {
        qdrant: { url: "http://127.0.0.1:6333", quantization: "scalar" },
        embedding: {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen3-embedding:8b",
          dimensions: 4096,
        },
      },
      {},
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.qdrant.quantization).toBe("scalar");
  });

  it("resolves the Qdrant API key from the configured env var only", () => {
    const raw = {
      qdrant: { url: "http://127.0.0.1:6333", apiKeyEnv: "FORGE_TEST_KEY" },
      embedding: {
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen3-embedding:8b",
        dimensions: 4096,
      },
    };
    const withKey = loadConfig(raw, { FORGE_TEST_KEY: " secret-value " });
    expect(withKey.ok).toBe(true);
    if (withKey.ok) {
      expect(withKey.secrets.qdrantApiKey).toBe("secret-value");
      // The key must never live in the config object itself.
      expect(JSON.stringify(withKey.value)).not.toContain("secret-value");
    }
    const withoutKey = loadConfig(raw, {});
    expect(withoutKey.ok).toBe(true);
    if (withoutKey.ok) expect(withoutKey.secrets.qdrantApiKey).toBeNull();
  });
});
