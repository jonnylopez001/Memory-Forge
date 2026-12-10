/**
 * Shared test fixture for a valid plugin config.
 *
 * `DEFAULT_CONFIG` was removed from `src/config.ts` in commit 25dc6c9
 * ("remove hardcoded infrastructure, enforce HTTPS, no defaults"): every
 * infrastructure value must now be supplied explicitly, so `qdrant` and
 * `embedding` are required schema members with no defaults.
 *
 * Tests that need a config build one from this fixture instead of relying on
 * a removed module-level default. Loopback URLs are used so the HTTPS
 * transport rule in `src/qdrant.ts` stays satisfied without a live service.
 */
import { PluginConfigSchema, type PluginConfig } from "../src/config.js";

export const TEST_CONFIG: PluginConfig = PluginConfigSchema.parse({
  qdrant: { url: "http://127.0.0.1:6333" },
  embedding: {
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3-embedding:8b",
    dimensions: 4096,
  },
});
