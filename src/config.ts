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
  }),
  embedding: z.object({
    provider: z.enum(["ollama", "openai"]),
    baseUrl: z.string().url().default("http://localhost:11434"),
    model: z.string().min(1).default("qwen3-embedding:8b"),
    dimensions: z.number().int().positive().default(4096),
  }),
  readOnlySources: z.array(z.string().min(1)).default([]),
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
      /** MMR relevance-vs-diversity tradeoff: 1 = pure relevance. */
      mmrLambda: z.number().min(0).max(1).default(0.7),
    })
    .prefault({}),
  automation: z
    .object({
      autoRecall: z.boolean().default(false),
      /** Observe recalled candidates without adding them to the model prompt. */
      autoRecallMode: z.enum(["observe", "inject"]).default("inject"),
      autoCapture: z.boolean().default(false),
      /** Namespace both automations operate in; required when either flag is on. */
      namespace: z.string().optional(),
      /** Exact trusted runtime route allowed to use the pinned namespace. */
      binding: z.object({
        sessionKey: z.string().min(1),
        senderId: z.string().min(1),
        channelId: z.string().min(1),
        accountId: z.string().min(1),
      }).optional(),
      /** Auto-capture rate limit per rolling hour. */
      maxCapturesPerHour: z.number().int().positive().default(10),
      captureMinChars: z.number().int().positive().default(40),
      captureMaxChars: z.number().int().positive().default(2000),
    })
    .prefault({}),
});

export type PluginConfig = z.infer<typeof PluginConfigSchema>;

export const DEFAULT_READ_ONLY_SOURCES = [
  "openclaw-memories",
  "openclaw-knowledge",
  "openclaw-memories-dev",
] as const;

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Built by parsing an empty-ish object through the schema with env-driven
 * overrides for the Qdrant URL, Ollama base URL, embedding model, and
 * embedding dimensions. Single source of truth for the defaults.
 */
export const DEFAULT_CONFIG: PluginConfig = PluginConfigSchema.parse({
  qdrant: {
    url: process.env.QDRANT_URL ?? "http://10.0.0.238:30413",
  },
  embedding: {
    provider: "ollama",
    baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434",
    model: process.env.EMBEDDING_MODEL ?? "qwen3-embedding:8b",
    dimensions: Number.parseInt(process.env.EMBEDDING_DIMENSIONS ?? "4096", 10),
  },
  readOnlySources: [...DEFAULT_READ_ONLY_SOURCES],
});

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

export type ConfigIssue = {
  path: string;
  message: string;
};

export type ResolvedSecrets = {
  qdrantApiKey: string | null;
};

export type LoadConfigResult =
  | { ok: true; value: PluginConfig; secrets: ResolvedSecrets }
  | { ok: false; issues: ConfigIssue[] };

/* -------------------------------------------------------------------------- */
/* Loader                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Validate raw OpenClaw config + resolve secrets.
 *
 * - `raw === undefined | null` falls back to `DEFAULT_CONFIG`.
 * - On validation failure, returns `{ ok: false, issues }` with one entry
 *   per zod issue, each carrying the dotted path + message.
 * - The Qdrant API key is read from `env[config.qdrant.apiKeyEnv]`. The
 *   resolved key is never logged (callers get a boolean via `apiKeyPresent`,
 *   not the value itself).
 */
export function loadConfig(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoadConfigResult {
  const input = raw === undefined || raw === null ? DEFAULT_CONFIG : raw;
  const parsed = PluginConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues: ConfigIssue[] = parsed.error.issues.map((i) => ({
      path: i.path.join(".") || "(root)",
      message: i.message,
    }));
    return { ok: false, issues };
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
