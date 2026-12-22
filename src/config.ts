/**
 * Plugin config for memory-qdrant-forge.
 *
 * Phase 1b: zod schema + env-driven secret resolution + structured errors.
 *
 * - The schema is the single source of truth for shape, defaults, and types.
 * - `loadConfig(raw, env?)` validates whatever OpenClaw hands us in
 *   `api.pluginConfig`, resolves the Qdrant API key from the configured env
 *   variable, and returns either a fully-typed config or a structured issues
 *   list (so the entry-point can log specific problems).
 * - The env-var lookup is injectable (`env` parameter) for testability.
 * - NO hardcoded infrastructure defaults - all values must be provided via config or env.
 */

import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const PluginConfigSchema = z.object({
  qdrant: z.object({
    url: z.string().url(),
    apiKeyEnv: z.string().min(1).default("QDRANT_API_KEY"),
    collectionAlias: z.string().min(1).default("openclaw_memory_forge_active"),
    timeoutMs: z.number().int().positive().default(5000),
    /**
     * Quantization applied when the owned collection is first created.
     * Only takes effect at creation time — changing this after the
     * collection exists has no effect without an explicit migration
     * (see docs/ARCHITECTURE.md). "scalar" (int8, ~4x memory reduction,
     * minimal accuracy loss) is the safe default for high-dimensional
     * embeddings; "binary" trades more accuracy for ~32x reduction and
     * is only recommended at >=1024 dimensions.
     */
    quantization: z.enum(["none", "scalar", "binary"]).default("none"),
  }),
  embedding: z.object({
    // Only Ollama is implemented (see embeddings.ts). Widen this once an
    // OpenAI-compatible EmbeddingProvider actually exists.
    provider: z.enum(["ollama"]).default("ollama"),
    baseUrl: z.string().url(),
    model: z.string().min(1),
    dimensions: z.number().int().positive(),
    timeoutMs: z.number().int().positive().max(2_147_483_647).default(15_000),
  }),
  readOnlySources: z.array(z.string().min(1)).default([]),
  /**
   * Live read adapters for legacy collections that carry an agent field but
   * no Forge namespace. A collection listed here (and in `readOnlySources`)
   * is searched in place by the memory provider: a point is visible only to
   * the configured owner namespace of the agent named in `agentField`, and
   * points whose `sourceField` starts with an excluded prefix are dropped.
   * Nothing is copied into the owned collection.
   */
  readOnlyAdapters: z
    .record(
      z.string().min(1),
      z.object({
        agentField: z.string().min(1).default("agent"),
        sourceField: z.string().min(1).default("source"),
        excludeSourcePrefixes: z.array(z.string().min(1)).default([]),
      }).strict(),
    )
    .default({}),
  /** Explicit owner-private namespace per agent; no implicit access. */
  providerOwnerNamespaces: z.record(z.string().min(1), z.string().min(1)).default({}),
  /**
   * Legacy-data mapping/import policy. Controls how records imported
   * from `readOnlySources` get assigned a namespace. The mapping runs
   * once per record; the result is a canonical namespace string that
   * the dedup mechanism can then key off.
   *
   * - explicit mappings win (source collection + payload match).
   * - `unscopedPolicy` covers records with no payload namespace.
   * - records that cannot be mapped are skipped, never stored.
   */
  legacyImport: z
    .object({
      /**
       * Explicit source-collection -> namespace mappings. A record
       * from `source` whose payload matches `payloadFilter` (if any)
       * is assigned `namespace`. Multiple mappings per source are
       * tried in order; the first match wins.
       */
      mappings: z
        .array(
          z.object({
            source: z.string().min(1),
            namespace: z.string().min(1),
            /** Optional payload predicate. All keys must match (deep equal). */
            payloadFilter: z
              .record(
                z.string(),
                z.union([z.string(), z.number(), z.boolean(), z.null()]),
              )
              .optional(),
          }),
        )
        .default([]),
      /**
       * What to do with records that have no payload namespace and
       * don't match any explicit mapping.
       *
       * - "skip": drop the record (default; safest).
       * - "derive": assign a namespace from `defaultAgent` and the
       *   config's default environment. Useful for one-off clean-up
       *   of a known legacy collection.
       * - "agent-only": use `defaultAgent` plus the payload's own
       *   environment/user when present; otherwise skip.
       */
      unscopedPolicy: z.enum(["skip", "derive", "agent-only"]).default("skip"),
      defaultAgent: z.string().min(1).default("legacy"),
      /** Hard ceiling on records imported per call. */
      maxRecords: z.number().int().positive().max(10_000).default(1000),
      /** When true, do not write; report what would be imported. */
      dryRun: z.boolean().default(false),
    })
    .prefault({}),
  scoping: z
    .object({
      requireNamespace: z.boolean().default(true),
      defaultEnvironment: z.enum(["lab", "dev", "test", "prod"]).default("lab"),
    })
    .prefault({}),
  retrieval: z
    .object({
      candidateLimit: z.number().int().positive().default(20),
      resultLimit: z.number().int().positive().default(5),
      minimumScore: z.number().min(0).max(1).default(0.65),
      maxInjectedChars: z.number().int().positive().default(1200),
      /** Weight of the BM25 lexical signal in the hybrid ranking (Phase 4). */
      lexicalWeight: z.number().min(0).max(1).default(0.3),
      /** MMR diversification lambda (0 = max diversity, 1 = max relevance). */
      mmrLambda: z.number().min(0).max(1).default(0.7),
      /**
       * Recency half-life, in days, applied to the fused dense+lexical
       * score before MMR: a record's contribution halves every
       * `temporalHalfLifeDays` since its `updatedAt`. Unset (default)
       * disables decay entirely, preserving today's behavior.
       */
      temporalHalfLifeDays: z.number().positive().optional(),
    })
    .prefault({}),
  automation: z
    .object({
      autoRecall: z.boolean().default(false),
      autoRecallMode: z.enum(["inject", "prepend"]).default("inject"),
      autoCapture: z.boolean().default(false),
      maxCapturesPerHour: z.number().int().positive().default(10),
      captureMinChars: z.number().int().positive().default(40),
      captureMaxChars: z.number().int().positive().default(2000),
      namespace: z.string().optional(),
      binding: z
        .object({
          sessionKey: z.string().min(1),
          senderId: z.string().min(1),
          channelId: z.string().min(1),
          accountId: z.string().min(1),
        })
        .optional(),
    })
    .prefault({}),
  /**
   * Scheduled consolidation: distills auto-captured episodes and owner
   * transcript turns into durable records, and supersedes stale ones.
   * Off by default. See docs/ARCHITECTURE.md "Consolidation".
   */
  consolidation: z
    .object({
      enabled: z.boolean().default(false),
      /** Cron expression for the managed host cron job. */
      schedule: z.string().min(1).default("30 3 * * *"),
      timezone: z.string().min(1).optional(),
      /** Agents to consolidate; empty means every agent in providerOwnerNamespaces. */
      agents: z.array(z.string().min(1)).default([]),
      /** Optional `provider/model` override for the tool-free completions. */
      model: z.string().min(1).optional(),
      modelTimeoutMs: z.number().int().positive().max(3_600_000).default(300_000),
      includeTranscripts: z.boolean().default(true),
      maxTranscriptSessions: z.number().int().positive().max(200).default(20),
      maxTranscriptLines: z.number().int().positive().max(2000).default(200),
      maxEpisodesPerRun: z.number().int().positive().max(1000).default(100),
      /** Total evidence characters sent to the extraction completion. */
      maxInputChars: z.number().int().positive().max(200_000).default(24_000),
      maxCandidatesPerRun: z.number().int().positive().max(200).default(30),
      /** Hard cap on records written (added + superseding) per run. */
      maxWritesPerRun: z.number().int().positive().max(200).default(25),
      /** Fraction of the related-record pool a run may retire (minimum 1). */
      maxSupersedeFraction: z.number().min(0).max(1).default(0.25),
      neighborLimit: z.number().int().positive().max(20).default(5),
      neighborMinScore: z.number().min(0).max(1).default(0.7),
      /** Consumed episodes expire this many days after consolidation. */
      episodeRetentionDays: z.number().int().positive().max(3650).default(30),
    })
    .prefault({}),
});

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type PluginConfig = z.infer<typeof PluginConfigSchema>;

export type ResolvedSecrets = {
  qdrantApiKey: string | null;
};

/* -------------------------------------------------------------------------- */
/* Config loader                                                              */
/* -------------------------------------------------------------------------- */

export type ConfigResult =
  | { ok: true; value: PluginConfig; secrets: ResolvedSecrets }
  | { ok: false; issues: string[] };

/**
 * Validate and resolve config. Accepts raw JSON from OpenClaw and an optional
 * env object (defaults to `process.env`). Returns a typed config plus the
 * resolved Qdrant API key (pulled from the configured env var).
 *
 * The Qdrant API key is NEVER stored in the config object itself — it lives
 * only in the returned `secrets` so it can be passed to the client wrapper
 * without leaking into logs or serialized state.
 */
export function loadConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): ConfigResult {
  const parsed = PluginConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map(
        (i) => `${i.path.join(".") || "root"}: ${i.message}`,
      ),
    };
  }

  const value = parsed.data;
  const apiKeyVar = value.qdrant.apiKeyEnv;
  const qdrantApiKey = env[apiKeyVar]?.trim() || null;

  return {
    ok: true,
    value,
    secrets: { qdrantApiKey },
  };
}

/* -------------------------------------------------------------------------- */
/* No DEFAULT_CONFIG export - all values must be explicitly provided          */
/* -------------------------------------------------------------------------- */
