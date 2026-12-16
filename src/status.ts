/**
 * memory_status tool.
 *
 * Diagnostic-only — never reads vectors, never modifies state. Used by the
 * OpenClaw diagnostics UI and by operators to confirm the plugin is wired
 * correctly after install.
 *
 * Output is structured JSON-shaped (the OpenClaw tool contract returns a
 * JSON string under the `text` field for text-only UIs, but the underlying
 * object is preserved so callers can re-parse).
 *
 * Phase 1c scope. After Phase 2 ships, this will also include per-tool
 * counters (store/recall/forget calls in the last hour) — but those
 * counters don't exist yet.
 */

import type { PluginConfig, ResolvedSecrets } from "./config.js";
import type { QdrantHandle } from "./qdrant.js";
import {
  getCollectionSummary,
  listSourceCollections,
  probeQdrant,
  type CollectionSummary,
} from "./qdrant.js";
import type { EmbeddingProvider } from "./embeddings.js";

export const PLUGIN_VERSION = "2026.12.13-alpha.1";
export const PLUGIN_ID = "memory-qdrant-forge";

type ProviderReachability = { reachable: boolean; latencyMs: number };

export type ProviderDiagnosticsResult =
  | { operation: "status"; qdrant: ProviderReachability; ollama: ProviderReachability }
  | { operation: "embedding"; ready: false }
  | { operation: "embedding"; ready: true; dimensions: number; latencyMs: number };

export async function checkProviders(
  qdrant: QdrantHandle,
  embedding: EmbeddingProvider,
): Promise<ProviderDiagnosticsResult> {
  const [storage, ollama] = await Promise.all([probeQdrant(qdrant), embedding.ping()]);
  return {
    operation: "status",
    qdrant: { reachable: storage.ok, latencyMs: storage.latencyMs },
    ollama: { reachable: ollama.ok, latencyMs: ollama.latencyMs },
  };
}

export async function testEmbedding(embedding: EmbeddingProvider): Promise<ProviderDiagnosticsResult> {
  try {
    // The embedding client validates vector length and numeric values. Discard the vector.
    const { latencyMs } = await embedding.embed({ input: "Memory Forge readiness check" });
    return { operation: "embedding", ready: true, dimensions: embedding.dimensions, latencyMs };
  } catch {
    return { operation: "embedding", ready: false };
  }
}

export type MemoryStatusSource = {
  name: string;
  ok: boolean;
  error?: string;
};

export type MemoryStatus = {
  pluginId: string;
  pluginVersion: string;
  ok: boolean;
  qdrant: {
    url: string;
    hasApiKey: boolean;
    reachable: boolean;
    version?: string;
    latencyMs: number;
    error?: string;
  };
  embedding: {
    provider: string;
    model: string;
    dimensions: number;
    ok: boolean;
    latencyMs: number;
    error?: string;
  };
  ownedCollection: {
    alias: string;
    name: string | null;
    summary: CollectionSummary | null;
  };
  readOnlySources: MemoryStatusSource[];
  summary: string;
};

export type MemoryStatusInput = {
  qdrant: QdrantHandle;
  config: PluginConfig;
  secrets: ResolvedSecrets;
  embedding: EmbeddingProvider;
  /** Optional pre-set last error (e.g. collected from a previous failure). */
  lastError?: { message: string; occurredAt: string } | null;
};

/**
 * Build the status snapshot. Always returns an object — never throws.
 * Individual subsystem failures are surfaced as `ok: false` plus a
 * `summary` line so the operator sees the headline without parsing JSON.
 */
export async function buildMemoryStatus(
  input: MemoryStatusInput,
): Promise<MemoryStatus> {
  const { qdrant, config, secrets, embedding } = input;

  // Run qdrant probe, source-collection probe, and embedding probe in
  // parallel — they're independent and the boot-time status call should be
  // snappy.
  const [qdrantHealth, sources, embeddingHealth] = await Promise.all([
    probeQdrant(qdrant),
    listSourceCollections(qdrant, config.readOnlySources),
    embedding.ping(),
  ]);

  let ownedSummary: CollectionSummary | null = null;
  let collectionError: string | undefined;
  if (qdrantHealth.ok) {
    try {
      ownedSummary = await getCollectionSummary(qdrant);
    } catch (err) {
      collectionError = err instanceof Error ? err.message : String(err);
    }
  }

  const ok =
    qdrantHealth.ok &&
    embeddingHealth.ok &&
    sources.every((s) => s.ok) &&
    ownedSummary !== null &&
    collectionError === undefined;

  const summary = buildSummaryLine({
    ok,
    qdrantOk: qdrantHealth.ok,
    embeddingOk: embeddingHealth.ok,
    sourcesOk: sources.every((s) => s.ok),
    hasCollection: ownedSummary !== null,
    lastError: input.lastError ?? null,
  });

  return {
    pluginId: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
    ok,
    qdrant: {
      url: config.qdrant.url,
      hasApiKey: Boolean(secrets.qdrantApiKey),
      reachable: qdrantHealth.ok,
      version: qdrantHealth.version,
      latencyMs: qdrantHealth.latencyMs,
      error: qdrantHealth.error,
    },
    embedding: {
      provider: embedding.name,
      model: embedding.model,
      dimensions: embedding.dimensions,
      ok: embeddingHealth.ok,
      latencyMs: embeddingHealth.latencyMs,
      error: embeddingHealth.error,
    },
    ownedCollection: {
      alias: config.qdrant.collectionAlias,
      name: qdrant.targetCollection,
      summary: ownedSummary,
    },
    readOnlySources: sources,
    summary,
  };
}

/* -------------------------------------------------------------------------- */
/* Formatting                                                                 */
/* -------------------------------------------------------------------------- */

function buildSummaryLine(args: {
  ok: boolean;
  qdrantOk: boolean;
  embeddingOk: boolean;
  sourcesOk: boolean;
  hasCollection: boolean;
  lastError: { message: string; occurredAt: string } | null;
}): string {
  if (args.ok) {
    return "ok: qdrant + embedding + read-only sources + owned collection all reachable";
  }
  const parts: string[] = [];
  if (!args.qdrantOk) parts.push("qdrant unreachable");
  if (!args.embeddingOk) parts.push("embedding provider unreachable");
  if (!args.sourcesOk) parts.push("one or more read-only sources unreachable");
  if (!args.hasCollection) parts.push("owned collection not bootstrapped");
  if (args.lastError) {
    parts.push(`last operation error: ${args.lastError.message}`);
  }
  return `degraded: ${parts.join("; ")}`;
}
