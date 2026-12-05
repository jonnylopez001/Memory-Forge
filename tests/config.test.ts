import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses the documented defaults when plugin config is absent", () => {
    for (const raw of [undefined, null]) {
      const result = loadConfig(raw, {});
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toEqual(DEFAULT_CONFIG);
        expect(result.secrets.qdrantApiKey).toBeNull();
      }
    }
  });

  it("fills nested defaults for a minimal explicit configuration", () => {
    const result = loadConfig({ qdrant: { url: "http://127.0.0.1:6333" }, embedding: { provider: "ollama" } }, {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.automation.autoRecall).toBe(false);
      expect(result.value.automation.autoCapture).toBe(false);
      expect(result.value.retrieval.resultLimit).toBe(5);
      expect(result.value.legacyImport.unscopedPolicy).toBe("skip");
      expect(result.value.scoping.requireNamespace).toBe(true);
    }
  });
});
