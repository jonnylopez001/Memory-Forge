/**
 * Security regression tests for memory-qdrant-forge.
 * Ensures transport security requirements are enforced.
 */

import { describe, test, expect } from "vitest";
import { createQdrantClient } from "../src/qdrant.js";
import type { PluginConfig, ResolvedSecrets } from "../src/config.js";

const MINIMAL_CONFIG: PluginConfig = {
  qdrant: {
    url: "https://qdrant.example.com:30417",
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
  providerOwnerNamespaces: {},
  legacyImport: {
    mappings: [],
    unscopedPolicy: "skip",
    defaultAgent: "legacy",
    maxRecords: 1000,
    dryRun: false,
  },
  scoping: {
    requireNamespace: true,
    defaultEnvironment: "lab",
  },
  retrieval: {
    candidateLimit: 20,
    resultLimit: 5,
    minimumScore: 0.65,
    maxInjectedChars: 1200,
    lexicalWeight: 0.3,
    mmrLambda: 0.7,
  },
  automation: {
    autoRecall: false,
    autoRecallMode: "inject",
    autoCapture: false,
    maxCapturesPerHour: 10,
    captureMinChars: 40,
    captureMaxChars: 2000,
  },
};

const MINIMAL_SECRETS: ResolvedSecrets = {
  qdrantApiKey: "test-api-key",
};

function cloneConfig(overrides: Partial<PluginConfig>): PluginConfig {
  return JSON.parse(JSON.stringify({ ...MINIMAL_CONFIG, ...overrides }));
}

describe("Security: Transport validation", () => {
  test("accepts HTTPS URL", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "https://qdrant.example.com:30417" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTPS with custom port", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "https://qdrant.example.com:443" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTPS localhost", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "https://localhost:30417" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTPS 127.0.0.1", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "https://127.0.0.1:30417" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTPS IPv6 loopback", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "https://[::1]:30417" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("rejects HTTP for non-loopback IP", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://10.0.0.238:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).toThrow(/must use HTTPS/);
  });

  test("rejects HTTP for remote hostname", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://qdrant.example.com:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).toThrow(/must use HTTPS/);
  });

  test("rejects HTTP for public IP", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://1.2.3.4:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).toThrow(/must use HTTPS/);
  });

  test("accepts HTTP for localhost", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://localhost:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTP for 127.0.0.1", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://127.0.0.1:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("accepts HTTP for IPv6 loopback", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://[::1]:30413" } });
    expect(() => createQdrantClient(config, MINIMAL_SECRETS)).not.toThrow();
  });

  test("error message includes the problematic URL", () => {
    const config = cloneConfig({ qdrant: { ...MINIMAL_CONFIG.qdrant, url: "http://10.0.0.238:30413" } });
    try {
      createQdrantClient(config, MINIMAL_SECRETS);
      throw new Error("Expected to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("10.0.0.238");
      expect((err as Error).message).toContain("HTTPS");
    }
  });
});

describe("Security: Config validation", () => {
  test("loadConfig rejects missing qdrant.url", async () => {
    const { loadConfig } = await import("../src/config.js");
    const result = loadConfig({
      qdrant: { apiKeyEnv: "QDRANT_API_KEY" },
      embedding: { provider: "ollama", baseUrl: "http://localhost:11434", model: "test", dimensions: 4096 },
    }, {});
    expect(result.ok).toBe(false);
  });

  test("loadConfig rejects missing embedding config", async () => {
    const { loadConfig } = await import("../src/config.js");
    const result = loadConfig({
      qdrant: { url: "https://qdrant.example.com:30417" },
    }, {});
    expect(result.ok).toBe(false);
  });

  test("loadConfig accepts complete valid config", async () => {
    const { loadConfig } = await import("../src/config.js");
    const result = loadConfig({
      qdrant: { url: "https://qdrant.example.com:30417" },
      embedding: { provider: "ollama", baseUrl: "http://localhost:11434", model: "test", dimensions: 4096 },
    }, {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.qdrant.url).toBe("https://qdrant.example.com:30417");
    }
  });

  test("loadConfig resolves API key from env var", async () => {
    const { loadConfig } = await import("../src/config.js");
    const result = loadConfig({
      qdrant: { url: "https://qdrant.example.com:30417", apiKeyEnv: "MY_QDRANT_KEY" },
      embedding: { provider: "ollama", baseUrl: "http://localhost:11434", model: "test", dimensions: 4096 },
    }, { MY_QDRANT_KEY: "secret-key-123" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.secrets.qdrantApiKey).toBe("secret-key-123");
    }
  });
});
