import { describe, it, expect } from "vitest";

import {
  parseNamespace,
  buildNamespace,
  isValidNamespace,
  NamespaceError,
} from "../src/namespace.js";
import type { PluginConfig } from "../src/config.js";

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

describe("parseNamespace", () => {
  it("parses a minimal namespace", () => {
    const parts = parseNamespace("agent=main:user=jonathan");
    expect(parts).toEqual({ agent: "main", user: "jonathan" });
  });

  it("parses a full namespace with project and environment", () => {
    const parts = parseNamespace(
      "agent=main:user=jonathan:project=nervehub-v3:environment=prod",
    );
    expect(parts).toEqual({
      agent: "main",
      user: "jonathan",
      project: "nervehub-v3",
      environment: "prod",
    });
  });

  it("rejects empty input", () => {
    expect(() => parseNamespace("")).toThrow(NamespaceError);
    expect(() => parseNamespace("   ")).toThrow(NamespaceError);
  });

  it("rejects segments without key=value form", () => {
    expect(() => parseNamespace("agent=main:user=jonathan:notakey")).toThrow(
      NamespaceError,
    );
  });

  it("rejects empty values", () => {
    expect(() => parseNamespace("agent=:user=jonathan")).toThrow(NamespaceError);
  });

  it("rejects unknown keys", () => {
    expect(() => parseNamespace("agent=main:user=jonathan:foo=bar")).toThrow(
      NamespaceError,
    );
  });

  it("rejects unknown environments", () => {
    expect(() =>
      parseNamespace("agent=main:user=jonathan:environment==staging"),
    ).toThrow(NamespaceError);
  });
});

describe("buildNamespace", () => {
  it("requires agent and user", () => {
    expect(() => buildNamespace({}, makeConfig())).toThrow(NamespaceError);
    expect(() => buildNamespace({ agent: "main" }, makeConfig())).toThrow(
      NamespaceError,
    );
  });

  it("produces a canonical string for minimal input", () => {
    const ns = buildNamespace(
      { agent: "main", user: "jonathan" },
      makeConfig(),
    );
    expect(ns).toBe("agent=main:user=jonathan:environment=lab");
  });

  it("respects explicit environment when given", () => {
    const ns = buildNamespace(
      { agent: "main", user: "jonathan", environment: "prod" },
      makeConfig(),
    );
    expect(ns).toBe("agent=main:user=jonathan:environment=prod");
  });

  it("includes project when provided", () => {
    const ns = buildNamespace(
      { agent: "main", user: "jonathan", project: "nervehub-v3" },
      makeConfig(),
    );
    expect(ns).toBe(
      "agent=main:user=jonathan:project=nervehub-v3:environment=lab",
    );
  });

  it("does not apply default environment when policy disabled", () => {
    const cfg = makeConfig();
    cfg.scoping.requireNamespace = false;
    const ns = buildNamespace({ agent: "main", user: "jonathan" }, cfg);
    expect(ns).toBe("agent=main:user=jonathan");
  });
});

describe("isValidNamespace", () => {
  it("accepts valid namespaces", () => {
    expect(isValidNamespace("agent=main:user=jonathan", makeConfig())).toBe(true);
  });

  it("rejects invalid namespaces", () => {
    expect(isValidNamespace("garbage", makeConfig())).toBe(false);
    expect(isValidNamespace("agent=main", makeConfig())).toBe(false);
  });
});
