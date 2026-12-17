/**
 * Memory record schema (v1).
 *
 * This is the wire shape that lands in the owned Qdrant collection. The
 * namespace policy, contentHash, and safety fields are all enforced on the
 * way in (memory_store) so downstream consumers can trust what they read.
 *
 * The schema is intentionally strict: extra fields are rejected, not
 * silently dropped. That keeps the contract clean across the boundary
 * between this plugin and any importer / migrator. If a future schema
 * revision needs to add fields, that's a v2 schema + a migration plan.
 */

import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Categories / enums                                                         */
/* -------------------------------------------------------------------------- */

export const MemoryCategorySchema = z.enum([
  "fact",
  "preference",
  "decision",
  "project",
  "episode",
  "runbook",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemorySourceSchema = z.enum([
  "explicit",
  "auto-capture",
  "import",
  "consolidation",
]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const InjectionRiskSchema = z.enum(["low", "medium", "high"]);
export type InjectionRisk = z.infer<typeof InjectionRiskSchema>;

/* -------------------------------------------------------------------------- */
/* Safety                                                                     */
/* -------------------------------------------------------------------------- */

export const SafetySchema = z.object({
  /** True when the stored text was redacted prior to embedding. */
  redacted: z.boolean(),
  /** Risk classification from the prompt-injection scan. */
  injectionRisk: InjectionRiskSchema,
  /** True when a human has reviewed the record. */
  reviewed: z.boolean(),
});
export type Safety = z.infer<typeof SafetySchema>;

/* -------------------------------------------------------------------------- */
/* Full record                                                                */
/* -------------------------------------------------------------------------- */

export const MemoryRecordSchema = z.object({
  id: z.string().uuid(),
  namespace: z.string().min(1),
  text: z.string().min(1).max(16_000),
  contentHash: z.string().min(1),
  embedding: z.array(z.number().finite()).readonly(),
  category: MemoryCategorySchema,
  tags: z.array(z.string().min(1)).max(32).default([]),
  importance: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  source: MemorySourceSchema,
  sourceSessionId: z.string().min(1).optional(),
  sourceRef: z.string().min(1).optional(),
  supersedesId: z.string().uuid().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
  deletedAt: z.string().datetime().optional(),
  safety: SafetySchema,
});
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

/* -------------------------------------------------------------------------- */
/* Input / output helpers for the tools                                       */
/* -------------------------------------------------------------------------- */

/**
 * What the operator (or auto-capture) hands to `memory_store`. The
 * plugin fills in the derived fields (`id`, `contentHash`, `embedding`,
 * `createdAt`, `updatedAt`, `safety`).
 */
export const MemoryInputSchema = z
  .object({
  namespace: z.string().min(1),
  text: z.string().min(1).max(16_000),
  category: MemoryCategorySchema,
  tags: z.array(z.string().min(1)).max(32).default([]),
  importance: z.number().min(0).max(1).default(0.5),
  confidence: z.number().min(0).max(1).default(0.7),
  source: MemorySourceSchema.default("explicit"),
  sourceSessionId: z.string().min(1).optional(),
  sourceRef: z.string().min(1).optional(),
  supersedesId: z.string().uuid().optional(),
  expiresAt: z.string().datetime().optional(),
}).strict();
export type MemoryInput = z.infer<typeof MemoryInputSchema>;
