/**
 * memory_recall tool implementation.
 *
 * Pipeline:
 *   1. Validate input + namespace.
 *   2. Reject secrets in the query (defense in depth — same sweep as store).
 *   3. Embed the query.
 *   4. Search the owned collection (namespace filter always enforced).
 *   5. Fan-out to namespace-filtered read-only sources (results
 *      carry `source: "external-readonly"` + the source name so downstream
 *      consumers can apply their own trust policy).
 *   6. Apply the configured `minimumScore` per source.
 *   7. Rank each bucket: hybrid dense+lexical (BM25) scoring, optional
 *      recency decay (`retrieval.temporalHalfLifeDays`, disabled by
 *      default), then MMR diversification (see ./ranking.ts). Owned
 *      results still lead the merge — the ownership policy is unchanged.
 *   8. Trim to `resultLimit`, THEN truncate overly long texts to
 *      `maxInjectedChars`. Truncation happens after selection so the
 *      lexical scorer sees full text.
 *
 * Returns the original query, the embedding latency, and a list of hits
 * with full provenance.
 */

import { QdrantClient } from "@qdrant/js-client-rest";
import type { Schemas } from "@qdrant/js-client-rest";
import { z } from "zod";

import type { PluginConfig } from "./config.js";
import { MemoryInputSchema } from "./schema.js";
import type { MemoryRecord } from "./schema.js";
import { buildNamespace, parseNamespace, NamespaceError } from "./namespace.js";
import { rejectSecrets, SecretLeakError, isRecallable } from "./safety.js";
import { EmbeddingError } from "./errors.js";
import type { EmbeddingProvider } from "./embeddings.js";
import type { VectorOps } from "./vectors.js";
import { pointToRecord, buildNamespaceFilter } from "./vectors.js";
import {
  bm25Scores,
  fuseHybrid,
  mmrSelect,
  normalize01,
  temporalDecay,
  tokenize,
} from "./ranking.js";

/* -------------------------------------------------------------------------- */
/* Input schema (extends MemoryInputSchema — but recall uses different fields)*/
/* -------------------------------------------------------------------------- */

export const RecallInputSchema = z.object({
  namespace: z.string().min(1),
  query: z.string().min(1).max(2_000),
  candidateLimit: z.number().int().positive().max(100).optional(),
  resultLimit: z.number().int().positive().max(50).optional(),
  minimumScore: z.number().min(0).max(1).optional(),
  includeReadOnly: z.boolean().default(true),
});
export type RecallInput = z.infer<typeof RecallInputSchema>;

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

export type RecallHit = {
  source: "owned" | "external-readonly";
  /** Source collection name (always set, even for owned). */
  collection: string;
  /** The matched record. */
  record: MemoryRecord;
  /** Cosine similarity score from Qdrant. */
  score: number;
  /** Text after the maxInjectedChars truncation. */
  truncated: boolean;
};

export type RecallResult =
  | {
      ok: true;
      query: string;
      namespace: string;
      embeddingLatencyMs: number;
      searchLatencyMs: number;
      hits: RecallHit[];
    }
  | {
      ok: false;
      code: RecallErrorCode;
      message: string;
    };

export type RecallErrorCode =
  | "invalid_input"
  | "invalid_namespace"
  | "secret_detected"
  | "embedding_failed"
  | "search_failed";

/* -------------------------------------------------------------------------- */
/* Recall pipeline                                                            */
/* -------------------------------------------------------------------------- */

export type RecallDeps = {
  config: PluginConfig;
  embedding: EmbeddingProvider;
  vectors: VectorOps;
  qdrantClient: QdrantClient;
  /** Override the owned collection name (used in tests). */
  ownedCollection: string;
  /** Latency hook for diagnostics. */
  onLatency?: (stage: string, ms: number) => void;
};

export async function executeRecall(
  rawInput: unknown,
  deps: RecallDeps,
): Promise<RecallResult> {
  const parsed = RecallInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_input",
      message: parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; "),
    };
  }
  const input = parsed.data;

  // 1. Namespace.
  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return {
        ok: false,
        code: "invalid_namespace",
        message: err.message,
      };
    }
    throw err;
  }

  // 2. Sweep the query for secrets (defense in depth).
  try {
    rejectSecrets(input.query);
  } catch (err) {
    if (err instanceof SecretLeakError) {
      return {
        ok: false,
        code: "secret_detected",
        message: `query matched ${err.matchedPattern}`,
      };
    }
    throw err;
  }

  // 3. Embed.
  const candidateLimit = input.candidateLimit ?? deps.config.retrieval.candidateLimit;
  const resultLimit = input.resultLimit ?? deps.config.retrieval.resultLimit;
  const minimumScore = input.minimumScore ?? deps.config.retrieval.minimumScore;
  const maxInjectedChars = deps.config.retrieval.maxInjectedChars;

  const embedded = await time(deps, "embed", () =>
    deps.embedding.embed({ input: input.query }),
  );
  const vector = embedded.vectors[0];
  if (!vector) {
    return {
      ok: false,
      code: "embedding_failed",
      message: "embedding provider returned no vectors",
    };
  }

  // 4. Owned search.
  const searchStart = Date.now();
  let ownedHits: RecallHit[] = [];
  try {
    const owned = await deps.vectors.searchByVector(namespace, vector, {
      limit: candidateLimit,
      minimumScore,
    });
    ownedHits = owned.map((h) => ({
      source: "owned" as const,
      collection: deps.ownedCollection,
      record: h.record,
      score: h.score,
      truncated: false,
    }));
  } catch (err) {
    return {
      ok: false,
      code: "search_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  // 5. Read-only fan-out.
  let externalHits: RecallHit[] = [];
  if (input.includeReadOnly && deps.config.readOnlySources.length > 0) {
    externalHits = await searchReadOnlySources(deps, namespace, vector, {
      limit: candidateLimit,
      minimumScore,
    });
  }

  // 6. Rank each bucket: hybrid dense+lexical, then MMR diversification.
  const safeHits = (hits: RecallHit[]) => hits.filter(
    (hit) => hit.record.namespace === namespace && isRecallable(hit.record),
  );
  const orderedOwned = orderBucket(safeHits(ownedHits), input.query, deps.config.retrieval);
  const orderedExternal = orderBucket(
    safeHits(externalHits),
    input.query,
    deps.config.retrieval,
  );

  // 7-8. Merge owned-first, trim to resultLimit, truncate for injection.
  const merged = [...orderedOwned, ...orderedExternal]
    .slice(0, resultLimit)
    .map((hit) => {
      const t = truncateText(hit.record.text, maxInjectedChars);
      return {
        ...hit,
        record: { ...hit.record, text: t.text },
        truncated: t.truncated,
      };
    });

  return {
    ok: true,
    query: input.query,
    namespace,
    embeddingLatencyMs: embedded.latencyMs,
    searchLatencyMs: Date.now() - searchStart,
    hits: merged,
  };
}

/* -------------------------------------------------------------------------- */
/* Read-only source fan-out                                                  */
/* -------------------------------------------------------------------------- */

type SearchOpts = {
  limit: number;
  minimumScore: number;
};

async function searchReadOnlySources(
  deps: RecallDeps,
  namespace: string,
  vector: number[],
  opts: SearchOpts,
): Promise<RecallHit[]> {
  // Each source is an independent read against its own collection, so
  // fan them out concurrently rather than paying N sequential round-trips.
  const perSource = await Promise.all(
    deps.config.readOnlySources.map(async (sourceName): Promise<RecallHit[]> => {
      try {
        const response = await deps.qdrantClient.query(sourceName, {
          query: { nearest: vector },
          limit: opts.limit,
          score_threshold: opts.minimumScore,
          filter: buildNamespaceFilter(namespace),
          with_payload: true,
          with_vector: true,
        });
        return response.points.map((hit) => {
          const id = String(hit.id);
          const vec = (hit.vector as number[] | undefined) ?? [];
          // Require compatible payload namespaces as well as embeddings.
          // Unscoped legacy records need an explicit importer/adapter first.
          const payload = (hit.payload ?? {}) as Record<string, unknown>;
          const record = pointToRecord(id, vec, payload);
          return {
            source: "external-readonly" as const,
            collection: sourceName,
            record,
            score: Number(hit.score ?? 0),
            truncated: false,
          };
        });
      } catch {
        // External source failure is non-fatal — one bad collection
        // shouldn't kill the whole recall. Errors are visible via the
        // memory_status tool.
        return [];
      }
    }),
  );
  return perSource.flat();
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type RetrievalSettings = PluginConfig["retrieval"];

/**
 * Order one bucket: fuse the dense-cosine ranking with a BM25 lexical
 * ranking over the bucket's texts, then diversify with MMR. When the
 * lexical signal is flat the fused order equals the dense order, and
 * stable sorts keep deterministic output on ties.
 */
function orderBucket(
  hits: RecallHit[],
  query: string,
  settings: RetrievalSettings,
): RecallHit[] {
  if (hits.length <= 1) return hits;

  const byIndex = hits.map((_, i) => i);
  const denseRanked = [...byIndex].sort((a, b) => hits[b].score - hits[a].score);

  const lexicalScores = bm25Scores(
    tokenize(query),
    hits.map((hit) => tokenize(hit.record.text)),
  );

  // Fuse along the dense ranking so scores line up with candidate order.
  const fused = fuseHybrid(
    denseRanked.map((i) => hits[i].score),
    denseRanked.map((i) => lexicalScores[i]),
    settings.lexicalWeight,
  );

  // Recency decay (opt-in, disabled unless temporalHalfLifeDays is set):
  // applied after fusion so dense+lexical relevance is scaled, not replaced.
  const decayed = fused.map(
    (score, i) =>
      score *
      temporalDecay(hits[denseRanked[i]].record.updatedAt, settings.temporalHalfLifeDays),
  );

  const order = mmrSelect(
    normalize01(decayed),
    // Align with the fused/relevance order above (dense-ranked), not the
    // original hits order.
    denseRanked.map((i) => hits[i].record.embedding),
    settings.mmrLambda,
    hits.length,
  );
  // MMR indices are positions in the dense-ranked alignment, not the
  // original hits order — remap before returning.
  return order.map((i) => hits[denseRanked[i]]);
}

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

async function time<T>(
  deps: RecallDeps,
  stage: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const result = await fn();
  deps.onLatency?.(stage, Date.now() - start);
  return result;
}
