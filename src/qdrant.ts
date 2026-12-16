/**
 * Qdrant client wrapper.
 *
 * Thin facade over @qdrant/js-client-rest that:
 *  - Carries the API key from the resolved secrets (never from raw env).
 *  - Applies the configured timeout per call site.
 *  - Surfaces a narrow exception type ({QdrantError}) so the rest of the plugin
 *    can branch on it without parsing strings.
 *  - Exposes only the operations the plugin actually needs (collection/alias
 *    lifecycle + health + counts). Recall / upsert / delete are layered in
 *    Phase 2.
 *
 * Phase 1c scope.
 */

import { QdrantClient } from "@qdrant/js-client-rest";
import type { Schemas } from "@qdrant/js-client-rest";

import type { PluginConfig, ResolvedSecrets } from "./config.js";

type CollectionInfo = Schemas["CollectionInfo"];
type CollectionsResponse = Schemas["CollectionsResponse"];
type CollectionsAliasesResponse = Schemas["CollectionsAliasesResponse"];
type AliasDescription = CollectionsAliasesResponse["aliases"][number];

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class QdrantError extends Error {
  readonly operation: string;
  override readonly cause: unknown;

  constructor(operation: string, message: string, cause?: unknown) {
    super(`qdrant.${operation}: ${message}`);
    this.name = "QdrantError";
    this.operation = operation;
    this.cause = cause;
  }
}

/* -------------------------------------------------------------------------- */
/* Wrapper                                                                    */
/* -------------------------------------------------------------------------- */

export type QdrantHandle = {
  /** Underlying client; useful for adapters but not for plugin code. */
  readonly raw: QdrantClient;
  /** Effective URL (for diagnostics). */
  readonly url: string;
  /** True when the API key is configured (handy for status output). */
  readonly hasApiKey: boolean;
  /** Alias used for all normal collection operations. */
  readonly targetCollection: string;
  /** Alias used for all normal collection operations. */
  readonly targetAlias: string;
  /** Concrete collection bootstrap creates and initially assigns to the alias. */
  readonly ownedCollection: string;
};

/**
 * Build a configured Qdrant client. The API key is read from the resolved
 * secrets (which already came from the configured env var). Callers that want
 * auth disabled can pass an empty string explicitly — Qdrant exposes unauth
 * endpoints on a private network anyway.
 */
export function createQdrantClient(
  config: PluginConfig,
  secrets: ResolvedSecrets,
  overrides?: {
    /** Override the concrete owned collection used during bootstrap. */
    ownedCollection?: string;
  },
): QdrantHandle {
  // Validate transport security: reject non-HTTPS for non-loopback destinations
  const url = new URL(config.qdrant.url);
  const hostname = url.hostname.replace(/^\[|\]$/g, ""); // Strip IPv6 brackets
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  if (url.protocol !== "https:" && !isLoopback) {
    throw new QdrantError(
      "bootstrap",
      `Qdrant URL must use HTTPS for non-loopback destinations (got ${config.qdrant.url})`,
    );
  }

  const targetAlias = config.qdrant.collectionAlias;
  const ownedCollection =
    overrides?.ownedCollection ?? deriveCollectionFromAlias(config);

  const raw = new QdrantClient({
    url: config.qdrant.url,
    apiKey: secrets.qdrantApiKey ?? undefined,
    timeout: config.qdrant.timeoutMs,
    // The NAS HTTP proxy does not expose Qdrant's root version endpoint, while
    // the authenticated collection APIs are healthy. Skip only this client
    // library's advisory background probe; normal operations still fail loudly.
    checkCompatibility: false,
  });

  return {
    raw,
    url: config.qdrant.url,
    hasApiKey: Boolean(secrets.qdrantApiKey),
    targetCollection: targetAlias,
    targetAlias,
    ownedCollection,
  };
}

/* -------------------------------------------------------------------------- */
/* Health / discovery                                                         */
/* -------------------------------------------------------------------------- */

export type QdrantHealth = {
  ok: boolean;
  /** Qdrant version string from the server, when available. */
  version?: string;
  /** Latency observed for the health probe, in ms. */
  latencyMs: number;
  /** Error message when not ok. */
  error?: string;
};

/**
 * Probe the Qdrant server. Uses the lightweight `getCollections` call as a
 * connectivity check; that's already what the JS client uses internally for
 * `healthCheck` but with better error classification.
 */
export async function probeQdrant(handle: QdrantHandle): Promise<QdrantHealth> {
  const started = Date.now();
  try {
    // The QdrantClient constructor already applies the configured timeout
    // per request, so we don't need a separate guard here.
    const list = await handle.raw.getCollections();
    return {
      ok: true,
      version: extractVersion(list),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Collection / alias lifecycle                                               */
/* -------------------------------------------------------------------------- */

export type CollectionSummary = {
  name: string;
  vectorSize: number;
  distance: string;
  pointsCount: number;
  vectorsCount: number;
  segmentsCount?: number;
};

export type BootstrapResult = {
  /** True when the alias already pointed at the desired collection. */
  aliasAlreadyCorrect: boolean;
  /** True when the collection was created in this run. */
  collectionCreated: boolean;
  /** Final state: the alias points at this collection. */
  activeCollection: string;
};

/**
 * Ensure the plugin's owned collection exists and the alias points at it.
 *
 * Idempotent. Safe to call on every boot. The flow is:
 *   1. Resolve the alias → if it already points at our collection, done.
 *   2. If the collection doesn't exist, create it with the right vector spec.
 *   3. Point the alias at the collection (creating the alias if needed).
 *
 * We do NOT auto-migrate to a new versioned collection. Migrating is an
 * operator decision (Phase 3+).
 */
export async function bootstrapCollection(
  handle: QdrantHandle,
  vectorSize: number,
  distance: Schemas["Distance"] = "Cosine",
  quantization: PluginConfig["qdrant"]["quantization"] = "none",
): Promise<BootstrapResult> {
  const aliasInfo = await safe(() => handle.raw.getAliases());
  const targetName = handle.ownedCollection;

  if (aliasInfo.ok) {
    const ourAlias = aliasInfo.value.aliases.find(
      (a: AliasDescription) => a.alias_name === handle.targetAlias,
    );
    if (ourAlias) {
      const pointsAt = ourAlias.collection_name;
      if (pointsAt === targetName) {
        return {
          aliasAlreadyCorrect: true,
          collectionCreated: false,
          activeCollection: targetName,
        };
      }
      // Alias exists but points elsewhere — that's a misconfiguration. Rather
      // than silently re-pointing, surface it. Operator decides.
      throw new QdrantError(
        "bootstrap",
        `alias "${handle.targetAlias}" points at "${pointsAt}", expected "${targetName}"`,
      );
    }
  }

  const existing = await safe(() => handle.raw.getCollection(targetName));
  if (!existing.ok) {
    await withChecked(() =>
      handle.raw.createCollection(targetName, {
        vectors: {
          size: vectorSize,
          distance,
        },
        quantization_config: buildQuantizationConfig(quantization),
      }),
    );
  }

  await withChecked(() =>
    handle.raw.updateCollectionAliases({
      actions: [
        {
          create_alias: {
            collection_name: targetName,
            alias_name: handle.targetAlias,
          },
        },
      ],
    }),
  );

  return {
    aliasAlreadyCorrect: false,
    collectionCreated: !existing.ok,
    activeCollection: targetName,
  };
}

/**
 * Read counts for the plugin's owned collection. Returns null when the
 * collection does not exist yet (e.g. first boot before bootstrap).
 */
export async function getCollectionSummary(
  handle: QdrantHandle,
): Promise<CollectionSummary | null> {
  const info = await safe(() => handle.raw.getCollection(handle.targetCollection));
  if (!info.ok) return null;
  const c = info.value as CollectionInfo;
  const vectors = c.config?.params?.vectors;
  const size =
    typeof vectors === "object" && vectors !== null && "size" in vectors
      ? Number((vectors as { size: number }).size)
      : 0;
  const distance =
    typeof vectors === "object" && vectors !== null && "distance" in vectors
      ? String((vectors as { distance: string }).distance)
      : "unknown";
  return {
    name: handle.targetCollection,
    vectorSize: size,
    distance,
    pointsCount: Number(c.points_count ?? 0),
    vectorsCount: Number(c.indexed_vectors_count ?? 0),
    segmentsCount: c.segments_count !== undefined ? Number(c.segments_count) : undefined,
  };
}

/**
 * List the read-only source collections and whether each one is reachable.
 * Used by `memory_status` and by Phase 2's recall fan-out.
 */
export async function listSourceCollections(
  handle: QdrantHandle,
  names: readonly string[],
): Promise<Array<{ name: string; ok: boolean; error?: string }>> {
  const out: Array<{ name: string; ok: boolean; error?: string }> = [];
  for (const name of names) {
    const res = await safe(() => handle.raw.getCollection(name));
    if (res.ok) {
      out.push({ name, ok: true });
    } else {
      out.push({
        name,
        ok: false,
        error: res.error instanceof Error ? res.error.message : String(res.error),
      });
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Translate the configured quantization mode into Qdrant's collection
 * creation payload. "scalar" (int8) is the safe default recommendation for
 * high-dimensional embeddings (~4x memory reduction, minimal accuracy
 * loss); "binary" trades more accuracy for ~32x reduction and is only
 * recommended at >=1024 dimensions.
 * Reference: https://qdrant.tech/documentation/manage-data/quantization/
 */
function buildQuantizationConfig(
  quantization: PluginConfig["qdrant"]["quantization"],
): Schemas["CreateCollection"]["quantization_config"] {
  switch (quantization) {
    case "scalar":
      return { scalar: { type: "int8", quantile: 0.99, always_ram: true } };
    case "binary":
      return { binary: { always_ram: true } };
    case "none":
    default:
      return undefined;
  }
}

function deriveCollectionFromAlias(config: PluginConfig): string {
  // Default convention: openclaw_memory_forge_active → openclaw_memory_forge_v1
  if (config.qdrant.collectionAlias.endsWith("_active")) {
    return `${config.qdrant.collectionAlias.slice(0, -"_active".length)}_v1`;
  }
  return `${config.qdrant.collectionAlias}_v1`;
}

function extractVersion(list: CollectionsResponse): string | undefined {
  // The SDK returns a plain collections list; not all Qdrant versions expose
  // a top-level version. We probe the root endpoint if needed.
  const maybeVersion = (list as unknown as { version?: string }).version;
  return typeof maybeVersion === "string" ? maybeVersion : undefined;
}

async function safe<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function withChecked(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    throw new QdrantError("rpc", err instanceof Error ? err.message : String(err), err);
  }
}

// Re-export the alias type for callers that want to inspect alias state.
export type { AliasDescription as QdrantAliasDescription };
