/**
 * memory_store tool implementation.
 *
 * Pipeline (every step is explicit so the operator can see what happened):
 *   1. Validate input against the schema (zod).
 *   2. Validate the namespace against the policy.
 *   3. Reject secrets (regex sweep — fails closed, never embeds).
 *   4. Classify for prompt-injection risk; quarantine `medium`/`high`.
 *   5. Compute contentHash; check for duplicates by hash within the namespace.
 *   6. Embed via the configured provider.
 *   7. Persist via VectorOps.upsert.
 *
 * The tool returns the persisted record plus a provenance block. It never
 * throws on the user-facing path — failures are returned as a structured
 * result with `ok: false` and a `code` string the operator can grep for.
 */

import { createHash, randomUUID } from "node:crypto";

import type { PluginConfig } from "./config.js";
import { MemoryInputSchema, type MemoryInput, type MemoryRecord } from "./schema.js";
import { buildNamespace, parseNamespace, NamespaceError } from "./namespace.js";
import {
  classifyInjection,
  findMetadataSecret,
  toMemoryToolRecord,
  rejectSecrets,
  shouldQuarantine,
  SecretLeakError,
} from "./safety.js";
import { EmbeddingError } from "./errors.js";
import type { EmbeddingProvider } from "./embeddings.js";
import type { VectorOps } from "./vectors.js";

/* -------------------------------------------------------------------------- */
/* Keyed mutex                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Serialises async work per key so two concurrent calls with the same
 * key cannot interleave. Used by `executeStore` to close the race
 * window between the dedup lookup and the upsert — without it, two
 * parallel stores with identical text would both miss the lookup
 * and create duplicate records.
 *
 * The lock chain is `await previous.then(() => next)` so an error
 * in one caller does not poison the next acquirer's lock; ordering
 * is what matters, not error chaining.
 */
export class KeyedMutex {
  private readonly chains = new Map<string, Promise<unknown>>();

  /** Exposed for tests only, to assert the chain map doesn't grow unbounded. */
  get size(): number {
    return this.chains.size;
  }

  async acquire(key: string): Promise<() => void> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let resolveNext!: () => void;
    const next = new Promise<void>((resolve) => {
      resolveNext = () => resolve();
    });
    const chained = previous.then(() => next);
    this.chains.set(key, chained);
    try {
      await previous;
    } catch {
      // Swallow: the previous caller already returned its error to
      // its own caller. We only care about ordering, not about
      // chaining rejections.
    }
    return () => {
      resolveNext();
      // Only drop the entry if no later acquirer has superseded it;
      // otherwise this would delete a newer acquirer's chain.
      if (this.chains.get(key) === chained) {
        this.chains.delete(key);
      }
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

export type StoreResult =
  | {
      ok: true;
      record: MemoryRecord;
      /** True when a prior record with the same contentHash already existed. */
      deduplicated: boolean;
    }
  | {
      ok: false;
      code: StoreErrorCode;
      message: string;
    };

export type StoreErrorCode =
  | "invalid_input"
  | "invalid_namespace"
  | "secret_detected"
  | "prompt_injection"
  | "embedding_failed"
  | "duplicate"
  | "persist_failed";

/* -------------------------------------------------------------------------- */
/* Store pipeline                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Process-wide per-(namespace, contentHash) mutex. Two concurrent
 * stores with identical text and namespace cannot interleave their
 * dedup-lookup and upsert steps, so the lookup miss → upsert race
 * that would otherwise produce duplicate records is closed.
 *
 * Scoped to the (namespace, contentHash) pair rather than a single
 * global lock so unrelated stores still run in parallel.
 */
const storeMutex = new KeyedMutex();

export type StoreDeps = {
  config: PluginConfig;
  embedding: EmbeddingProvider;
  vectors: VectorOps;
};

export async function executeStore(
  rawInput: unknown,
  deps: StoreDeps,
): Promise<StoreResult> {
  // 1. Validate input shape.
  const parsed = MemoryInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_input",
      message: parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; "),
    };
  }
  const input: MemoryInput = parsed.data;

  // 2. Validate namespace. We rebuild it against policy (default environment
  //    fallback, etc.) so the stored namespace string is canonical.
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

  // 3. Reject secrets BEFORE embedding.
  try {
    rejectSecrets(input.text);
  } catch (err) {
    if (err instanceof SecretLeakError) {
      return {
        ok: false,
        code: "secret_detected",
        message: `input matched ${err.matchedPattern}`,
      };
    }
    throw err;
  }
  // Tags and source references are persisted too, so they get the same check.
  const metadataLeak = findMetadataSecret(input);
  if (metadataLeak) {
    return {
      ok: false,
      code: "secret_detected",
      message: `${metadataLeak.field} matched ${metadataLeak.pattern}`,
    };
  }

  // 4. Classify prompt-injection risk; quarantine medium/high.
  const injection = classifyInjection(input.text);
  if (shouldQuarantine(injection)) {
    return {
      ok: false,
      code: "prompt_injection",
      message: `quarantined: ${injection.risk} risk (${injection.reasons.join(", ")})`,
    };
  }

  // 5. Compute contentHash; serialise the dedup-lookup / embed /
  //    upsert window per (namespace, contentHash) so two parallel
  //    stores with identical text cannot both miss the lookup and
  //    both insert. The mutex is scoped to this pair so unrelated
  //    stores still run concurrently.
  const contentHash = sha256(input.text);
  const lockKey = `${namespace}\u0000${contentHash}`;
  const release = await storeMutex.acquire(lockKey);
  try {
    let existing: MemoryRecord | null;
    try {
      existing = await deps.vectors.findByContentHash(namespace, contentHash);
    } catch (err) {
      return {
        ok: false,
        code: "persist_failed",
        message: `deduplication lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (existing) {
      return {
        ok: false,
        code: "duplicate",
        message: `existing record ${existing.id} has the same contentHash`,
      };
    }

    // 6. Embed.
    let embedded;
    try {
      embedded = await deps.embedding.embed({ input: input.text });
    } catch (err) {
      if (err instanceof EmbeddingError) {
        return {
          ok: false,
          code: "embedding_failed",
          message: err.message,
        };
      }
      throw err;
    }
    const vector = embedded.vectors[0];
    if (!vector) {
      return {
        ok: false,
        code: "embedding_failed",
        message: "embedding provider returned no vectors",
      };
    }

    // 7. Build the record and persist.
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id: randomUUID(),
      namespace,
      text: input.text,
      contentHash,
      embedding: vector,
      category: input.category,
      tags: input.tags,
      importance: input.importance,
      confidence: input.confidence,
      source: input.source,
      sourceSessionId: input.sourceSessionId,
      sourceRef: input.sourceRef,
      supersedesId: input.supersedesId,
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt,
      safety: {
        redacted: false,
        injectionRisk: injection.risk,
        reviewed: false,
      },
    };

    try {
      await deps.vectors.upsert(record);
    } catch (err) {
      return {
        ok: false,
        code: "persist_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // Post-upsert uniqueness check: re-query by contentHash and
    // confirm the just-inserted record is the only one. Catches
    // duplicates created by a concurrent process that bypassed
    // the in-process mutex. If another record with the same hash
    // exists, delete ours and return duplicate so the caller
    // gets the same answer they'd get from the pre-upsert check.
    try {
      const others = await deps.vectors.findByContentHash(
        namespace,
        contentHash,
        record.id,
      );
      if (others && others.id !== record.id) {
        // Best-effort cleanup of the losing record. If the delete
        // fails we still surface the duplicate result — the next
        // dedup lookup will find both, but the caller asked for
        // a single canonical record.
        await deps.vectors.softDelete(namespace, record.id, now).catch(() => {});
        return {
          ok: false,
          code: "duplicate",
          message: `existing record ${others.id} has the same contentHash`,
        };
      }
    } catch {
      // The post-upsert check is best-effort. If the network blips
      // we do not fail the operation — the caller already has the
      // record and a subsequent store attempt will surface the
      // duplicate.
    }

    return {
      ok: true,
      record: toMemoryToolRecord(record),
      deduplicated: false,
    };
  } finally {
    release();
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}
