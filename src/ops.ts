/**
 * Read-mostly tool implementations: memory_get, memory_list, memory_forget,
 * memory_update, memory_export.
 *
 * All four share the same namespace-discipline shape as store/recall:
 * validate input → resolve namespace → enforce via the Qdrant filter.
 *
 * memory_get: chain-aware read by ID. Walks the `supersedesId` chain
 * forward to the head so a caller holding an old alias still gets the
 * current truth. Returns the head plus the chain of superseded IDs.
 *
 * memory_list: paginated, scoped listing. Server-side filter on namespace,
 * optional category/tag filters. Excludes soft-deleted records by default.
 *
 * memory_forget: ID-based soft delete. The list-based variant requires
 * explicit disambiguation (operator must supply the IDs); a query-based
 * delete is intentionally NOT supported in v1.
 *
 * memory_update: by ID or supersede. The new text gets a fresh contentHash,
 * a fresh embedding, and a bumped `updatedAt`. If the operator chose to
 * supersede, the new record's `supersedesId` points to the old id.
 *
 * memory_export: authorized namespace dump. Vectors are excluded by default
 * (they're huge and operator-run exports usually want plain text).
 */

import { createHash, randomUUID } from "node:crypto";

import { QdrantClient } from "@qdrant/js-client-rest";
import type { Schemas } from "@qdrant/js-client-rest";
import { z } from "zod";

import type { PluginConfig } from "./config.js";
import type { MemoryRecord } from "./schema.js";
import { buildNamespace, parseNamespace, NamespaceError } from "./namespace.js";
import { rejectSecrets, SecretLeakError, classifyInjection, findMetadataSecret, shouldQuarantine, toMemoryToolRecord } from "./safety.js";
import { EmbeddingError } from "./errors.js";
import type { EmbeddingProvider } from "./embeddings.js";
import type { VectorOps } from "./vectors.js";
import {
  buildNamespaceFilter,
  pointToRecord,
  recordToPoint,
} from "./vectors.js";

/* -------------------------------------------------------------------------- */
/* memory_list                                                                */
/* -------------------------------------------------------------------------- */

/** Qdrant point-ID cursor, not a row offset. Reject lossy JS numeric IDs. */
export const ScrollCursorSchema = z.union([
  z.string().uuid(),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
]);
export type ScrollCursor = z.infer<typeof ScrollCursorSchema>;

export const ListInputSchema = z.object({
  namespace: z.string().min(1),
  category: z
    .enum(["fact", "preference", "decision", "project", "episode", "runbook"])
    .optional(),
  tag: z.string().min(1).max(64).optional(),
  limit: z.number().int().positive().max(100).default(20),
  cursor: ScrollCursorSchema.optional(),
  includeDeleted: z.boolean().default(false),
}).strict();
export type ListInput = z.infer<typeof ListInputSchema>;

export type ListResult =
  | {
      ok: true;
      namespace: string;
      total: number;
      items: MemoryRecord[];
      nextCursor: ScrollCursor | null;
    }
  | {
      ok: false;
      code: "invalid_input" | "invalid_namespace" | "list_failed";
      message: string;
    };

export type ListDeps = {
  config: PluginConfig;
  qdrantClient: QdrantClient;
  ownedCollection: string;
  assertCurrent?: () => void;
};

export async function executeList(
  rawInput: unknown,
  deps: ListDeps,
): Promise<ListResult> {
  const parsed = ListInputSchema.safeParse(rawInput);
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

  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return { ok: false, code: "invalid_namespace", message: err.message };
    }
    throw err;
  }

  const filter = buildListFilter(namespace, input);
  try {
    deps.assertCurrent?.();
    const count = await deps.qdrantClient.count(deps.ownedCollection, {
      filter,
      exact: true,
    });
    deps.assertCurrent?.();
    const scroll = await deps.qdrantClient.scroll(deps.ownedCollection, {
      filter,
      limit: input.limit,
      offset: input.cursor,
      with_payload: true,
      with_vector: false,
    });
    // Server-side filter is authoritative; client-side is defense-in-depth
    // in case an adapter (mock or remote proxy) returns a tombstone it
    // should not have.
    const items = scroll.points
      .map((p) =>
        pointToRecord(
          String(p.id),
          [],
          (p.payload ?? {}) as Record<string, unknown>,
        ),
      )
      .filter((it) => it.namespace === namespace &&
        (input.includeDeleted || it.deletedAt === undefined))
      .map(toMemoryToolRecord);
    return {
      ok: true,
      namespace,
      total: Number(count.count ?? items.length),
      items,
      nextCursor:
        scroll.next_page_offset == null
          ? null
          : ScrollCursorSchema.parse(scroll.next_page_offset),
    };
  } catch (err) {
    return {
      ok: false,
      code: "list_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildListFilter(namespace: string, input: ListInput): Schemas["Filter"] {
  const base = buildNamespaceFilter(namespace, {
    excludeDeleted: !input.includeDeleted,
  });
  // The schema types `must` as `Condition | Condition[] | null` (union with
  // a bare object fallback). Force it to the array shape so we can append.
  const must: NonNullable<Schemas["Filter"]["must"]> = Array.isArray(base.must)
    ? [...base.must]
    : base.must
      ? [base.must]
      : [];
  if (input.category) {
    must.push({
      key: "category",
      match: { value: input.category },
    });
  }
  if (input.tag) {
    // Qdrant's `MatchAny` takes a *list* of candidates; a single tag is a
    // length-1 list. The old `any: { value: ... }` shape is silently
    // rejected as an empty match — the filter returns nothing.
    must.push({
      key: "tags",
      match: { any: [input.tag] },
    });
  }
  return { ...base, must };
}

/* -------------------------------------------------------------------------- */
/* memory_get                                                                 */
/* -------------------------------------------------------------------------- */

export const GetInputSchema = z.object({
  namespace: z.string().min(1),
  id: z.string().uuid(),
  /**
   * When false, return the raw record at `id` without following the
   * `supersedesId` chain. Defaults to true: a caller holding an old
   * alias should get the current truth, not a tombstoned predecessor.
   */
  followAliases: z.boolean().default(true),
}).strict();
export type GetInput = z.infer<typeof GetInputSchema>;

export type GetResult =
  | {
      ok: true;
      namespace: string;
      /** The record at the head of the chain (or the raw record if aliases were not followed). */
      record: MemoryRecord;
      /**
       * Ordered list of superseded IDs visited on the way to the head,
       * oldest first. Empty when the requested ID was already the head
       * or when `followAliases` was false.
       */
      chain: string[];
    }
  | {
      ok: false;
      code: "invalid_input" | "invalid_namespace" | "not_found";
      message: string;
    };

export type GetDeps = {
  config: PluginConfig;
  vectors: VectorOps;
};

/** Hard ceiling on chain length to prevent pathological loops. */
const MAX_CHAIN_DEPTH = 64;

export async function executeGet(
  rawInput: unknown,
  deps: GetDeps,
): Promise<GetResult> {
  const parsed = GetInputSchema.safeParse(rawInput);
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

  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return { ok: false, code: "invalid_namespace", message: err.message };
    }
    throw err;
  }

  const start = await deps.vectors.getById(namespace, input.id, { withVector: false });
  if (!start) {
    return { ok: false, code: "not_found", message: `no record with id ${input.id}` };
  }

  // Audit reads can return the selected record, including tombstones.
  if (!input.followAliases) {
    return { ok: true, namespace, record: toMemoryToolRecord(start), chain: [] };
  }

  // Walk forward to the head. A record is the head when it is live
  // AND no successor points at it. A deleted record is always a
  // predecessor; we still surface the head in that case.
  const chain: string[] = [];
  let current = start;
  let truncated = false;
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    if (current.deletedAt) {
      chain.push(current.id);
    }
    const successor = await deps.vectors.findBySupersedesId(namespace, current.id);
    if (!successor) break;
    chain.push(current.id);
    current = successor;
    if (depth === MAX_CHAIN_DEPTH - 1) {
      truncated = true;
    }
  }
  if (truncated) {
    return {
      ok: false,
      code: "not_found",
      message: `supersede chain from ${input.id} exceeds ${MAX_CHAIN_DEPTH} hops`,
    };
  }
  return {
    ok: true,
    namespace,
    record: toMemoryToolRecord(current),
    chain: chain.filter((id, idx) => idx === 0 || id !== chain[idx - 1]),
  };
}

/* -------------------------------------------------------------------------- */
/* memory_forget                                                              */
/* -------------------------------------------------------------------------- */

export const ForgetInputSchema = z.object({
  namespace: z.string().min(1),
  ids: z.array(z.string().uuid()).min(1).max(100),
});
export type ForgetInput = z.infer<typeof ForgetInputSchema>;

export type ForgetResult =
  | {
      ok: true;
      namespace: string;
      deleted: string[];
      missing: string[];
    }
  | {
      ok: false;
      code: "invalid_input" | "invalid_namespace" | "forget_failed";
      message: string;
    };

export type ForgetDeps = {
  config: PluginConfig;
  vectors: VectorOps;
};

export async function executeForget(
  rawInput: unknown,
  deps: ForgetDeps,
): Promise<ForgetResult> {
  const parsed = ForgetInputSchema.safeParse(rawInput);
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

  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return { ok: false, code: "invalid_namespace", message: err.message };
    }
    throw err;
  }

  // Per-id lookups and soft-deletes are independent, so dispatch them
  // concurrently instead of round-tripping one id at a time.
  const at = new Date().toISOString();
  const outcomes = await Promise.all(
    input.ids.map(async (id) => {
      const existing = await deps.vectors.getById(namespace, id);
      if (!existing) {
        return { id, kind: "missing" as const };
      }
      try {
        await deps.vectors.softDelete(namespace, id, at);
        return { id, kind: "deleted" as const };
      } catch (err) {
        return {
          id,
          kind: "error" as const,
          message: `${id}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }),
  );
  const firstError = outcomes.find((o) => o.kind === "error");
  if (firstError && firstError.kind === "error") {
    return { ok: false, code: "forget_failed", message: firstError.message };
  }
  return {
    ok: true,
    namespace,
    deleted: outcomes.filter((o) => o.kind === "deleted").map((o) => o.id),
    missing: outcomes.filter((o) => o.kind === "missing").map((o) => o.id),
  };
}

/* -------------------------------------------------------------------------- */
/* memory_update                                                              */
/* -------------------------------------------------------------------------- */

export const UpdateInputSchema = z.object({
  namespace: z.string().min(1),
  id: z.string().uuid(),
  text: z.string().min(1).max(16_000).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  tags: z.array(z.string().min(1)).max(32).optional(),
  category: z
    .enum(["fact", "preference", "decision", "project", "episode", "runbook"])
    .optional(),
  supersede: z.boolean().default(false),
});
export type UpdateInput = z.infer<typeof UpdateInputSchema>;

export type UpdateResult =
  | {
      ok: true;
      record: MemoryRecord;
      supersededId: string | null;
    }
  | {
      ok: false;
      code:
        | "invalid_input"
        | "invalid_namespace"
        | "secret_detected"
        | "prompt_injection"
        | "not_found"
        | "superseded"
        | "embedding_failed"
        | "supersede_incomplete"
        | "persist_failed";
      message: string;
    };

export type UpdateDeps = {
  config: PluginConfig;
  vectors: VectorOps;
  embedding: EmbeddingProvider;
};

export async function executeUpdate(
  rawInput: unknown,
  deps: UpdateDeps,
): Promise<UpdateResult> {
  const parsed = UpdateInputSchema.safeParse(rawInput);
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

  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return { ok: false, code: "invalid_namespace", message: err.message };
    }
    throw err;
  }

  const existing = await deps.vectors.getById(namespace, input.id);
  if (!existing || existing.id !== input.id || existing.namespace !== namespace || existing.deletedAt) {
    return { ok: false, code: "not_found", message: `no record with id ${input.id}` };
  }

  // Refuse to update a record that has already been superseded: the
  // caller should be operating on the head, not an alias. If the
  // successor is missing (e.g. data loss), the operator can still
  // force a new chain by passing `supersede: true`, which creates a
  // fresh record from the current payload of `existing`.
  if (!input.supersede) {
    const successor = await deps.vectors.findBySupersedesId(
      namespace,
      existing.id,
    );
    if (successor) {
      return {
        ok: false,
        code: "superseded",
        message: `record ${existing.id} was superseded by ${successor.id}; update the head instead`,
      };
    }
  }

  // New tags are persisted with the record, so reject secrets in them too.
  const metadataLeak = input.tags === undefined ? null : findMetadataSecret({ tags: input.tags });
  if (metadataLeak) {
    return {
      ok: false,
      code: "secret_detected",
      message: `${metadataLeak.field} matched ${metadataLeak.pattern}`,
    };
  }

  // If text changed, redo secret + embedding + contentHash.
  let nextText = existing.text;
  let nextEmbedding = existing.embedding;
  let nextContentHash = existing.contentHash;
  if (input.text !== undefined && input.text !== existing.text) {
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
    const injection = classifyInjection(input.text);
    if (shouldQuarantine(injection)) {
      return { ok: false, code: "prompt_injection", message: `quarantined: ${injection.risk} risk` };
    }
    let embedded;
    try {
      embedded = await deps.embedding.embed({ input: input.text });
    } catch (err) {
      if (err instanceof EmbeddingError) {
        return { ok: false, code: "embedding_failed", message: err.message };
      }
      throw err;
    }
    const vec = embedded.vectors[0];
    if (!vec) {
      return {
        ok: false,
        code: "embedding_failed",
        message: "embedding provider returned no vectors",
      };
    }
    nextText = input.text;
    nextEmbedding = vec;
    nextContentHash = sha256(input.text);
  }

  let supersededId: string | null = null;
  let nextId = existing.id;
  let nextSupersedesId = existing.supersedesId;
  if (input.supersede) {
    supersededId = existing.id;
    nextId = randomUUID();
    nextSupersedesId = existing.id;
  }

  const updated: MemoryRecord = {
    ...existing,
    id: nextId,
    text: nextText,
    contentHash: nextContentHash,
    embedding: nextEmbedding,
    safety: input.text !== undefined && input.text !== existing.text
      ? { redacted: false, injectionRisk: "low", reviewed: false }
      : existing.safety,
    importance: input.importance ?? existing.importance,
    confidence: input.confidence ?? existing.confidence,
    tags: input.tags ?? existing.tags,
    category: input.category ?? existing.category,
    supersedesId: nextSupersedesId,
    updatedAt: new Date().toISOString(),
  };

  try {
    // Persist first: a failed replacement must never retire the active record.
    await deps.vectors.upsert(updated);
  } catch (err) {
    return {
      ok: false,
      code: "persist_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (input.supersede && supersededId) {
    try {
      await deps.vectors.softDelete(namespace, supersededId, updated.updatedAt);
    } catch (err) {
      // Do not roll back the replacement: the delete may have completed
      // despite a timeout. Keep both IDs visible for idempotent recovery.
      return {
        ok: false,
        code: "supersede_incomplete",
        message: `replacement ${nextId} persisted, but retirement of ${supersededId} was not confirmed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    ok: true,
    record: toMemoryToolRecord(updated),
    supersededId,
  };
}

/* -------------------------------------------------------------------------- */
/* memory_export                                                              */
/* -------------------------------------------------------------------------- */

/** Safety brake on `executeExport`'s accumulated response size, independent of `maxPages`/`pageSize`. */
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;

export const ExportInputSchema = z.object({
  namespace: z.string().min(1),
  includeDeleted: z.boolean().default(false),
  /** Server-side page size; not a hard cap on the returned `count`. */
  pageSize: z.number().int().positive().max(1000).default(500),
  /** Point-ID cursor to resume from; same shape as memory_list `cursor`. */
  cursor: ScrollCursorSchema.optional(),
  /** Safety brake; export walks every page until exhausted. */
  maxPages: z.number().int().positive().max(1000).default(20),
}).strict();
export type ExportInput = z.infer<typeof ExportInputSchema>;

export type ExportResult =
  | {
      ok: true;
      namespace: string;
      /** Canonical count from Qdrant, not the number of items returned. */
      total: number;
      /** Items returned in this call; may be `total` or a single page. */
      count: number;
      items: Array<Omit<MemoryRecord, "embedding">>;
      /** True when the result was capped by `maxPages` rather than exhausted. */
      truncated: boolean;
      /** True when more items remain to be exported. */
      hasMore: boolean;
      /** Point-ID cursor for the next page, or null when `hasMore` is false. */
      nextCursor: ScrollCursor | null;
    }
  | {
      ok: false;
      code: "invalid_input" | "invalid_namespace" | "export_failed";
      message: string;
    };

export type ExportDeps = {
  config: PluginConfig;
  qdrantClient: QdrantClient;
  ownedCollection: string;
  assertCurrent?: () => void;
};

export async function executeExport(
  rawInput: unknown,
  deps: ExportDeps,
): Promise<ExportResult> {
  const parsed = ExportInputSchema.safeParse(rawInput);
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

  let namespace: string;
  try {
    namespace = buildNamespace(
      parseNamespace(input.namespace),
      deps.config,
    );
  } catch (err) {
    if (err instanceof NamespaceError) {
      return { ok: false, code: "invalid_namespace", message: err.message };
    }
    throw err;
  }

  const filter = buildNamespaceFilter(namespace, {
    excludeDeleted: !input.includeDeleted,
  });
  try {
    // Canonical total comes from Qdrant, not from the page we happen to read.
    deps.assertCurrent?.();
    const countResponse = await deps.qdrantClient.count(deps.ownedCollection, {
      filter,
      exact: true,
    });
    const total = Number(countResponse.count ?? 0);

    const items: Array<Omit<MemoryRecord, "embedding">> = [];
    let cursor: ScrollCursor | undefined = input.cursor;
    let pages = 0;
    let nextCursor: ScrollCursor | null = null;
    let truncated = false;
    let exportedBytes = 0;
    pageLoop: while (pages < input.maxPages) {
      deps.assertCurrent?.();
      const page = await deps.qdrantClient.scroll(deps.ownedCollection, {
        filter,
        limit: input.pageSize,
        offset: cursor,
        with_payload: true,
        with_vector: false,
      });
      pages += 1;
      for (const p of page.points) {
        const rec = pointToRecord(
          String(p.id),
          [],
          (p.payload ?? {}) as Record<string, unknown>,
        );
        // Server-side filter is authoritative; client-side is
        // defense-in-depth in case an adapter returns a foreign row or tombstone.
        if (rec.namespace !== namespace) continue;
        if (!input.includeDeleted && rec.deletedAt !== undefined) continue;
        const toolRecord = toMemoryToolRecord(rec);
        // Safety brake: `maxPages`/`pageSize` alone permit up to 1,000,000
        // records in one response. Stop and hand back a resume cursor once
        // the accumulated payload would exceed a sane single-response budget.
        const recordBytes = Buffer.byteLength(JSON.stringify(toolRecord), "utf8");
        if (exportedBytes + recordBytes > MAX_EXPORT_BYTES) {
          truncated = true;
          nextCursor = ScrollCursorSchema.parse(p.id);
          break pageLoop;
        }
        exportedBytes += recordBytes;
        items.push(toolRecord);
      }
      // Qdrant's `next_page_offset` is `null`/`undefined` when the page
      // was short of the limit; when the page is exactly full it is
      // also undefined because the server cannot tell whether more
      // points exist. Synthesize a cursor from the last seen ID so the
      // caller can resume safely. The next page is a no-op (empty) if
      // the index was genuinely exhausted.
      const lastPoint = page.points[page.points.length - 1];
      const syntheticCursor: ScrollCursor | null = lastPoint
        ? ScrollCursorSchema.parse(lastPoint.id)
        : null;
      const serverCursor =
        page.next_page_offset == null
          ? null
          : ScrollCursorSchema.parse(page.next_page_offset);
      const effectiveNext: ScrollCursor | null =
        serverCursor ?? (page.points.length >= input.pageSize ? syntheticCursor : null);
      if (effectiveNext == null) {
        nextCursor = null;
        break;
      }
      nextCursor = effectiveNext;
      if (pages >= input.maxPages) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }
    return {
      ok: true,
      namespace,
      total,
      count: items.length,
      items,
      // `truncated` means we stopped early to honour `maxPages`, not
      // "Qdrant had more". If the walk exhausted the scroll naturally we
      // are not truncated even when `count < total` — that gap is
      // reflected in `hasMore` and the canonical `total`.
      truncated,
      hasMore: nextCursor != null || items.length < total,
      nextCursor,
    };
  } catch (err) {
    return {
      ok: false,
      code: "export_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers (shared with store/recall)                                         */
/* -------------------------------------------------------------------------- */

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}


// Re-export for the index wiring — quiet the "unused" lint if any.
export { recordToPoint };
