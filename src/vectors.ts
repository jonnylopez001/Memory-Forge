/**
 * Vector ops against the owned collection.
 *
 * Thin wrapper over the Qdrant SDK that:
 *  - Always carries a namespace filter on read AND write, so records
 *    can never cross the namespace boundary by accident.
 *  - Splits the record payload into Qdrant-point fields (vector +
 *    payload) consistently — same shape on store and on load.
 *  - Exposes the four ops the tools actually need: `upsert`, `search`,
 *    `getById`, `delete` (soft-delete via a `deletedAt` field).
 *
 * Soft-delete model: `delete` writes a `deletedAt` timestamp into the
 * payload rather than dropping the point. This keeps the audit trail
 * intact and lets us add a GC job later without losing history. The
 * search path excludes records whose `deletedAt` is set.
 */

import { QdrantClient } from "@qdrant/js-client-rest";
import type { Schemas } from "@qdrant/js-client-rest";

import type { QdrantHandle } from "./qdrant.js";
import { QdrantError } from "./qdrant.js";
import type { MemoryRecord, Safety } from "./schema.js";

/* -------------------------------------------------------------------------- */
/* Payload serialization                                                      */
/* -------------------------------------------------------------------------- */

export type PointPayload = Omit<MemoryRecord, "id" | "embedding">;

/**
 * Decompose a record into the Qdrant point shape: id, vector, payload.
 * The embedding is the dedicated float-array; everything else lives in
 * the payload as a flat object.
 */
export function recordToPoint(record: MemoryRecord): {
  id: string;
  vector: number[];
  payload: PointPayload;
} {
  return {
    id: record.id,
    vector: [...record.embedding],
    payload: {
      namespace: record.namespace,
      text: record.text,
      contentHash: record.contentHash,
      category: record.category,
      tags: record.tags,
      importance: record.importance,
      confidence: record.confidence,
      source: record.source,
      sourceSessionId: record.sourceSessionId,
      sourceRef: record.sourceRef,
      supersedesId: record.supersedesId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      expiresAt: record.expiresAt,
      deletedAt: record.deletedAt,
      safety: record.safety,
    },
  };
}

/**
 * Reconstruct a record from a Qdrant point. The vector is restored from
 * the dedicated `vectors` field; everything else comes from the payload.
 */
export function pointToRecord(
  id: string,
  vector: number[],
  payload: Record<string, unknown>,
): MemoryRecord {
  const safety = (payload.safety ?? {}) as Partial<Safety>;
  return {
    id,
    embedding: vector,
    namespace: String(payload.namespace ?? ""),
    text: String(payload.text ?? ""),
    contentHash: String(payload.contentHash ?? ""),
    category: payload.category as MemoryRecord["category"],
    tags: Array.isArray(payload.tags) ? (payload.tags as string[]) : [],
    importance: Number(payload.importance ?? 0),
    confidence: Number(payload.confidence ?? 0),
    source: payload.source as MemoryRecord["source"],
    sourceSessionId:
      typeof payload.sourceSessionId === "string"
        ? payload.sourceSessionId
        : undefined,
    sourceRef: typeof payload.sourceRef === "string" ? payload.sourceRef : undefined,
    supersedesId:
      typeof payload.supersedesId === "string" ? payload.supersedesId : undefined,
    createdAt: String(payload.createdAt ?? ""),
    updatedAt: String(payload.updatedAt ?? ""),
    expiresAt:
      typeof payload.expiresAt === "string" ? payload.expiresAt : undefined,
    deletedAt:
      typeof payload.deletedAt === "string" ? payload.deletedAt : undefined,
    safety: {
      redacted: Boolean(safety.redacted),
      injectionRisk: (safety.injectionRisk ?? "low") as Safety["injectionRisk"],
      reviewed: Boolean(safety.reviewed),
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Filters                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Scope reads before ranking/pagination. Qdrant's is_empty matches
 * missing, null, or empty-array fields, so live legacy records without
 * deletedAt remain visible. Audit reads can explicitly include tombstones.
 * Reference: https://qdrant.tech/documentation/search/filtering/#is-empty
 */
export function buildNamespaceFilter(
  namespace: string,
  options: { excludeDeleted?: boolean } = {},
): Schemas["Filter"] {
  const must: NonNullable<Schemas["Filter"]["must"]> = [
    {
      key: "namespace",
      match: { value: namespace },
    },
  ];
  if (options.excludeDeleted !== false) {
    must.push({ is_empty: { key: "deletedAt" } });
  }
  const filter: Schemas["Filter"] = { must };
  return filter;
}

/* -------------------------------------------------------------------------- */
/* VectorOps                                                                  */
/* -------------------------------------------------------------------------- */

export type VectorOps = {
  upsert(record: MemoryRecord): Promise<void>;
  findByContentHash(namespace: string, contentHash: string, excludeId?: string): Promise<MemoryRecord | null>;
  searchByVector(
    namespace: string,
    vector: number[],
    options: { limit: number; minimumScore: number },
  ): Promise<Array<{ record: MemoryRecord; score: number }>>;
  getById(namespace: string, id: string, options?: { withVector?: boolean }): Promise<MemoryRecord | null>;
  /**
   * Return the record (if any) whose `supersedesId` points at `id` in
   * the given namespace. Used by chain-aware reads to walk from a
   * superseded record forward to its successor. There can be at most
   * one such record per (namespace, id) because the schema disallows
   * multiple records sharing the same `supersedesId`.
   */
  findBySupersedesId(
    namespace: string,
    supersededId: string,
  ): Promise<MemoryRecord | null>;
  softDelete(namespace: string, id: string, at: string): Promise<void>;
  /** Merge payload fields into one record, enforcing ID and namespace on the server. */
  patchPayload(
    namespace: string,
    id: string,
    patch: Pick<Partial<PointPayload>, "tags" | "expiresAt" | "updatedAt">,
  ): Promise<void>;
};

export function createVectorOps(handle: QdrantHandle): VectorOps {
  const client = handle.raw;
  const collection = handle.targetCollection;

  return {
    async findByContentHash(namespace, contentHash, excludeId) {
      try {
        const response = await client.scroll(collection, {
          filter: {
            must: [
              buildNamespaceFilter(namespace),
              { key: "contentHash", match: { value: contentHash } },
            ],
            ...(excludeId ? { must_not: [{ has_id: [excludeId] }] } : {}),
          },
          limit: 1,
          with_payload: true,
          with_vector: false,
        });
        const point = response.points[0];
        return point
          ? pointToRecord(String(point.id), [], (point.payload ?? {}) as Record<string, unknown>)
          : null;
      } catch (err) {
        throw new QdrantError("findByContentHash", err instanceof Error ? err.message : String(err), err);
      }
    },

    async upsert(record) {
      try {
        const point = recordToPoint(record);
        await client.upsert(collection, {
          // Wait for the write to be indexed before returning. Without
          // this, the SDK acks the write immediately and any subsequent
          // search/recall can race the indexer and miss the new point.
          wait: true,
          points: [
            {
              id: point.id,
              vector: point.vector,
              payload: point.payload as unknown as Record<string, unknown>,
            },
          ],
        });
      } catch (err) {
        throw new QdrantError(
          "upsert",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },

    async searchByVector(namespace, vector, options) {
      try {
        const response = await client.query(collection, {
          query: { nearest: vector },
          limit: options.limit,
          score_threshold: options.minimumScore,
          filter: buildNamespaceFilter(namespace),
          with_payload: true,
          with_vector: true,
        });
        return response.points.map((hit) => {
          const id = String(hit.id);
          const vec = (hit.vector as number[] | undefined) ?? [];
          const payload = (hit.payload ?? {}) as Record<string, unknown>;
          return {
            record: pointToRecord(id, vec, payload),
            score: Number(hit.score ?? 0),
          };
        });
      } catch (err) {
        throw new QdrantError(
          "search",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },

    async getById(namespace, id, { withVector = true } = {}) {
      try {
        // Use the dedicated retrieve API to fetch by point ID. The
        // namespace filter is then applied post-fetch so the record is
        // only returned if it belongs to the requested namespace.
        const points = await client.retrieve(collection, {
          ids: [id],
          with_payload: true,
          with_vector: withVector,
        });
        const point = points[0];
        if (!point) return null;
        const payload = (point.payload ?? {}) as Record<string, unknown>;
        if (payload.namespace !== namespace) return null;
        const vec = (point.vector as number[] | undefined) ?? [];
        return pointToRecord(String(point.id), vec, payload);
      } catch (err) {
        throw new QdrantError(
          "get",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },

    async softDelete(namespace, id, at) {
      try {
        // One selector enforces both ID and namespace on the server.
        await client.setPayload(collection, {
          wait: true,
          payload: { deletedAt: at },
          filter: {
            must: [
              { has_id: [id] },
              {
                key: "namespace",
                match: { value: namespace },
              },
            ],
          },
        });
      } catch (err) {
        throw new QdrantError(
          "delete",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },

    async patchPayload(namespace, id, patch) {
      try {
        await client.setPayload(collection, {
          wait: true,
          payload: patch,
          filter: {
            must: [
              { has_id: [id] },
              { key: "namespace", match: { value: namespace } },
            ],
          },
        });
      } catch (err) {
        throw new QdrantError(
          "patchPayload",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },

    async findBySupersedesId(namespace, supersededId) {
      try {
        // The successor record has `supersedesId = <old id>`. A live
        // successor is the head of the chain; a deleted successor
        // means the chain forked or was itself superseded — callers
        // should walk further.
        const response = await client.scroll(collection, {
          filter: {
            must: [
              buildNamespaceFilter(namespace, { excludeDeleted: false }),
              { key: "supersedesId", match: { value: supersededId } },
            ],
          },
          limit: 1,
          with_payload: true,
          with_vector: false,
        });
        const point = response.points[0];
        return point
          ? pointToRecord(String(point.id), [], (point.payload ?? {}) as Record<string, unknown>)
          : null;
      } catch (err) {
        throw new QdrantError(
          "findBySupersedesId",
          err instanceof Error ? err.message : String(err),
          err,
        );
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Re-export the client for callers that want to wire their own tests         */
/* -------------------------------------------------------------------------- */

export { QdrantClient };
