/**
 * Legacy-data mapping/import.
 *
 * Reads records from one or more `readOnlySources` collections,
 * applies the configured namespace-mapping policy, and stores the
 * screened records in the owned collection using their existing vectors.
 *
 * The mapping policy has three layers, tried in order:
 *
 *   1. Explicit `mappings[].payloadFilter` matches against the
 *      source record's payload. The first matching mapping wins.
 *   2. If the source record already carries a payload `namespace`,
 *      that namespace is used as-is.
 *   3. Otherwise the `unscopedPolicy` decides:
 *      - "skip": drop the record (default; safest).
 *      - "derive": assign namespace from `defaultAgent` + config
 *        default environment.
 *      - "agent-only": use `defaultAgent` plus the payload's own
 *        environment/user when present; otherwise skip.
 *
 * Records that cannot be mapped are reported in the result as
 * `skipped` with a reason; they are never stored.
 */

import { createHash, randomUUID } from "node:crypto";
import type { QdrantClient } from "@qdrant/js-client-rest";
import type { PluginConfig } from "./config.js";
import type { MemoryRecord, MemoryCategory, MemorySource } from "./schema.js";
import { MemoryCategorySchema, MemorySourceSchema } from "./schema.js";
import {
  buildNamespace,
  parseNamespace,
  NamespaceError,
} from "./namespace.js";
import { pointToRecord } from "./vectors.js";
import type { VectorOps } from "./vectors.js";
import { isSafeRecallText } from "./safety.js";

/** Why a record was not imported. */
export type SkipReason =
  | "no-mapping"
  | "invalid-mapping-namespace"
  | "no-text"
  | "unsafe-text"
  | "no-embedding"
  | "duplicate";

export type ImportResult =
  | {
      ok: true;
      dryRun: boolean;
      source: string;
      scanned: number;
      imported: number;
      skipped: Array<{ id: string; reason: SkipReason; detail?: string }>;
    }
  | {
      ok: false;
      code: "invalid_input" | "invalid_namespace" | "import_failed";
      message: string;
    };

export type ImportDeps = {
  config: PluginConfig;
  qdrantClient: QdrantClient;
  vectors: VectorOps;
  assertCurrent?: () => void;
};

export type ImportInput = {
  /** Source collection name. Defaults to the first readOnlySource. */
  source?: string;
  /** Hard ceiling on records imported per call. Defaults to config.maxRecords. */
  maxRecords?: number;
  /** When true, do not write; report what would be imported. */
  dryRun?: boolean;
};

/**
 * Map a source record to a target namespace, or null if it cannot
 * be mapped. The returned namespace is canonical: it has been parsed
 * and rebuilt against the config's namespace policy so the owned
 * collection's filter will accept it.
 */
export function mapLegacyNamespace(
  sourceName: string,
  payload: Record<string, unknown>,
  config: PluginConfig,
): { namespace: string } | { skip: SkipReason; detail?: string } {
  // 1. Explicit mappings win. Try each in order; first payloadFilter
  //    that matches all its keys claims the record.
  const mappings = config.legacyImport.mappings.filter(
    (m) => m.source === sourceName,
  );
  for (const mapping of mappings) {
    if (!mapping.payloadFilter) {
      return tryBuildNamespace(mapping.namespace, config);
    }
    // JSON.stringify gives us a clean deep-equality check that
    // satisfies TypeScript without losing precision for the
    // primitive values the payloadFilter schema accepts.
    const matches = Object.entries(mapping.payloadFilter).every(
      ([key, expected]) =>
        JSON.stringify(payload[key]) === JSON.stringify(expected),
    );
    if (matches) {
      return tryBuildNamespace(mapping.namespace, config);
    }
  }

  // 2. Payload already carries a namespace — use it verbatim.
  if (typeof payload.namespace === "string" && payload.namespace.length > 0) {
    return tryBuildNamespace(payload.namespace, config);
  }

  // 3. Fall back to the unscopedPolicy.
  switch (config.legacyImport.unscopedPolicy) {
    case "skip":
      return { skip: "no-mapping" };
    case "derive": {
      // Legacy imports get a well-formed namespace: a fixed
      // "legacy" user segment (we don't trust legacy records to
      // carry one) and the default agent + environment from
      // either the payload or the config policy.
      const parts: string[] = [
        `agent=${config.legacyImport.defaultAgent}`,
        "user=legacy",
      ];
      const env = payload.environment;
      if (typeof env === "string") {
        parts.push(`environment=${env}`);
      } else {
        parts.push(`environment=${config.scoping.defaultEnvironment}`);
      }
      return tryBuildNamespace(parts.join(":"), config);
    }
    case "agent-only": {
      const env = payload.environment;
      const user = payload.user;
      if (typeof env !== "string" || typeof user !== "string") {
        return { skip: "no-mapping" };
      }
      return tryBuildNamespace(
        `agent=${config.legacyImport.defaultAgent}:user=${user}:environment=${env}`,
        config,
      );
    }
    default:
      return { skip: "no-mapping" };
  }
}

function tryBuildNamespace(
  raw: string,
  config: PluginConfig,
): { namespace: string } | { skip: SkipReason; detail?: string } {
  try {
    return { namespace: buildNamespace(parseNamespace(raw), config) };
  } catch (err) {
    return {
      skip: "invalid-mapping-namespace",
      detail: err instanceof NamespaceError ? err.message : String(err),
    };
  }
}

function parseCategory(value: unknown): MemoryCategory {
  const parsed = MemoryCategorySchema.safeParse(value);
  return parsed.success ? parsed.data : "fact";
}

function parseSource(value: unknown): MemorySource {
  const parsed = MemorySourceSchema.safeParse(value);
  return parsed.success ? parsed.data : "import";
}

/**
 * Resolve the source collection name from the call input, falling
 * back to the first readOnlySource. Refuses to run if no source is
 * configured — the import tool is intentionally opt-in.
 */
function resolveSource(input: ImportInput, config: PluginConfig): string | null {
  if (input.source) return input.source;
  const first = config.readOnlySources[0];
  return first ?? null;
}

export async function executeImport(
  rawInput: unknown,
  deps: ImportDeps,
): Promise<ImportResult> {
  const input = parseInput(rawInput);
  if (!input.ok) return input;

  const source = resolveSource(input.value, deps.config);
  if (!source) {
    return {
      ok: false,
      code: "invalid_input",
      message:
        "no readOnlySource configured; set readOnlySources in plugin config or pass `source` explicitly",
    };
  }

  const maxRecords = input.value.maxRecords ?? deps.config.legacyImport.maxRecords;
  const dryRun = input.value.dryRun ?? deps.config.legacyImport.dryRun;

  let scanned = 0;
  let imported = 0;
  const skipped: Array<{ id: string; reason: SkipReason; detail?: string }> = [];

  try {
    // Walk the source collection with a cursor. We can't use the
    // owned-collection helpers because the source is foreign.
    // Qdrant's legacy numeric IDs arrive as bigint at runtime, even though
    // the generated SDK type exposes only string | number. Preserve bigint
    // exactly; coercing it to Number would lose precision for 64-bit IDs.
    let cursor: string | number | bigint | undefined;
    while (scanned < maxRecords) {
      deps.assertCurrent?.();
      const page = await deps.qdrantClient.scroll(source, {
        limit: 100,
        offset: cursor as never,
        with_payload: true,
        with_vector: false,
      });
      for (const point of page.points) {
        if (scanned >= maxRecords) break;
        scanned += 1;
        const id = String(point.id);
        const payload = (point.payload ?? {}) as Record<string, unknown>;
        const text = typeof payload.text === "string" ? payload.text : "";
        if (!text.trim()) {
          skipped.push({ id, reason: "no-text" });
          continue;
        }
        const mapped = mapLegacyNamespace(source, payload, deps.config);
        if ("skip" in mapped) {
          skipped.push({ id, reason: mapped.skip, detail: mapped.detail });
          continue;
        }
        if (!isSafeRecallText(text)) {
          skipped.push({ id, reason: "unsafe-text" });
          continue;
        }
        if (dryRun) {
          imported += 1;
          continue;
        }
        deps.assertCurrent?.();
        try {
          const contentHash = `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
          const existing = await deps.vectors.findByContentHash(mapped.namespace, contentHash);
          if (existing) {
            skipped.push({ id, reason: "duplicate" });
            continue;
          }
          // Re-fetch with vector so the record is importable. Some
          // legacy collections strip vectors on the scroll call.
          deps.assertCurrent?.();
          const full = await deps.qdrantClient.retrieve(source, {
            // Preserve Qdrant's native point-ID type. Legacy numeric IDs can
            // be bigint at runtime; stringifying them makes retrieve miss.
            ids: [point.id],
            with_payload: true,
            with_vector: true,
          });
          const fullPoint = full[0];
          if (!fullPoint) {
            skipped.push({ id, reason: "no-embedding" });
            continue;
          }
          const vec = (fullPoint.vector as number[] | undefined) ?? [];
          if (vec.length === 0) {
            skipped.push({ id, reason: "no-embedding" });
            continue;
          }
          const now = new Date().toISOString();
          const record: MemoryRecord = {
            id: randomUUID(),
            namespace: mapped.namespace,
            text,
            contentHash,
            embedding: vec,
            category: parseCategory(payload.category),
            tags: Array.isArray(payload.tags) ? (payload.tags as string[]) : [],
            importance:
              typeof payload.importance === "number"
                ? payload.importance
                : 0.5,
            confidence:
              typeof payload.confidence === "number"
                ? payload.confidence
                : 0.5,
            source: parseSource(payload.source),
            sourceSessionId:
              typeof payload.sourceSessionId === "string"
                ? payload.sourceSessionId
                : undefined,
            sourceRef:
              typeof payload.sourceRef === "string" ? payload.sourceRef : undefined,
            supersedesId:
              typeof payload.supersedesId === "string"
                ? payload.supersedesId
                : undefined,
            createdAt:
              typeof payload.createdAt === "string" ? payload.createdAt : now,
            updatedAt:
              typeof payload.updatedAt === "string" ? payload.updatedAt : now,
            expiresAt:
              typeof payload.expiresAt === "string" ? payload.expiresAt : undefined,
            safety: {
              redacted: false,
              injectionRisk: "low",
              reviewed: false,
            },
          };
          deps.assertCurrent?.();
          await deps.vectors.upsert(record);
          imported += 1;
        } catch (err) {
          deps.assertCurrent?.();
          skipped.push({
            id,
            reason: "import_failed" as SkipReason,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Qdrant can omit next_page_offset on a full scroll page. In that
      // case, resume after the final point ID rather than silently stopping
      // at the first 100 records. A short page is terminal.
      const lastPoint = page.points[page.points.length - 1];
      const next = page.next_page_offset ?? (
        page.points.length >= 100 ? lastPoint?.id : null
      );
      if (next == null) break;
      if (typeof next !== "string" && typeof next !== "number" && typeof next !== "bigint") {
        // Object-shaped cursors are not supported by our scroll loop; stop
        // paging rather than corrupt state.
        break;
      }
      cursor = next;
    }
  } catch (err) {
    return {
      ok: false,
      code: "import_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  return { ok: true, dryRun, source, scanned, imported, skipped };
}

function parseInput(raw: unknown):
  | { ok: true; value: ImportInput }
  | { ok: false; code: "invalid_input"; message: string } {
  if (
    raw === undefined ||
    raw === null ||
    (typeof raw === "object" && Object.keys(raw).length === 0)
  ) {
    return { ok: true, value: {} };
  }
  if (typeof raw !== "object") {
    return { ok: false, code: "invalid_input", message: "input must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const out: ImportInput = {};
  if (typeof obj.source === "string") out.source = obj.source;
  if (typeof obj.maxRecords === "number" && Number.isInteger(obj.maxRecords) && obj.maxRecords > 0) {
    out.maxRecords = obj.maxRecords;
  }
  if (typeof obj.dryRun === "boolean") out.dryRun = obj.dryRun;
  return { ok: true, value: out };
}

// Re-export pointToRecord so callers (and the tool wiring) can
// build the legacy record shape from a raw Qdrant point without
// pulling in the full vectors module.
export { pointToRecord };
