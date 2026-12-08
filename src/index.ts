/**
 * openclaw-memory-qdrant-forge
 *
 * Independent OpenClaw memory plugin (Qdrant + Ollama, Option C).
 * Phase 1b: config validation wired in.
 * Phase 1c: Qdrant client + Ollama embeddings + collection/alias bootstrap + memory_status.
 * Phase 2:   memory_store, memory_recall, memory_list, memory_update, memory_forget, memory_export.
 * Phase 4:   hybrid dense+BM25 ranking + MMR diversification in recall.
 * Phase 5:   opt-in automation — auto-recall (before_prompt_build) + auto-capture
 *            (message_received), gated by config + src/lifecycle.ts controls.
 */

import { loadConfig, type PluginConfig, type ResolvedSecrets } from "./config.js";
import {
  createQdrantClient,
  bootstrapCollection,
  type QdrantHandle,
  type BootstrapResult,
} from "./qdrant.js";
import { OllamaEmbeddingProvider, type EmbeddingProvider } from "./embeddings.js";
import { buildMemoryStatus, type MemoryStatus } from "./status.js";
import { createVectorOps, type VectorOps } from "./vectors.js";
import { executeStore } from "./store.js";
import { executeRecall } from "./recall.js";
import {
  executeGet,
  executeList,
  executeExport,
  executeForget,
  executeUpdate,
} from "./ops.js";
import { executeImport } from "./import.js";
import { isValidNamespace, parseNamespace, buildNamespace } from "./namespace.js";
import { type ForgeAudience } from "./authority.js";
import { createProviderRuntime } from "./provider.js";
import { createProviderBackend } from "./provider-backend.js";
import { guardedEmbedding, guardedVectors } from "./guarded-io.js";

const PLUGIN_ID = "memory-qdrant-forge";
const PLUGIN_VERSION = "2026.12.5";

/* -------------------------------------------------------------------------- */
/* Plugin API contract (subset we use)                                        */
/* -------------------------------------------------------------------------- */

interface PluginLogger {
  info?: (message: string, ...args: unknown[]) => void;
  warn?: (message: string, ...args: unknown[]) => void;
  error?: (message: string, ...args: unknown[]) => void;
  debug?: (message: string, ...args: unknown[]) => void;
}

interface PluginToolExecuteFn {
  (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
  ): Promise<ToolResult>;
}

interface PluginTool {
  label: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: PluginToolExecuteFn;
}

type PluginHooks = {
  before_prompt_build: (event: { prompt: string; messages: unknown[] }, ctx: { agentId?: string; sessionKey?: string; senderId?: string; channelId?: string; accountId?: string; requester?: { senderId?: string; channel?: string; accountId?: string } }) => Promise<{ prependContext: string } | undefined>;
  message_received: (event: { content: string }, ctx: { agentId?: string; sessionKey?: string; senderId?: string; channelId?: string; accountId?: string; requester?: { senderId?: string; channel?: string; accountId?: string } }) => Promise<void>;
};

interface PluginApi {
  logger: PluginLogger;
  pluginConfig?: unknown;
  registerMemoryCapability?: (capability: { providerRuntime: ReturnType<typeof createProviderRuntime> }) => void;
  registerTool?: (tool: PluginTool | { contextVersion: 2; create: (context: ToolContext) => PluginTool }, opts?: { name?: string; names?: string[] }) => void;
  /** Hook registration (OpenClaw plugin SDK). Optional — absent in bare hosts. */
  on?: {
    (hookName: "before_prompt_build", handler: PluginHooks["before_prompt_build"], opts?: { priority?: number }): void;
    (hookName: "message_received", handler: PluginHooks["message_received"], opts?: { priority?: number }): void;
  };
}

type ToolContext = {
  agentId?: string;
  sessionKey?: string;
  sandboxed?: boolean;
  memoryAudience?: unknown;
  assertMemoryAudienceCurrent?: () => void;
  assertInvocationCurrent?: () => void;
};

/* -------------------------------------------------------------------------- */
/* Runtime state captured at register()                                       */
/* -------------------------------------------------------------------------- */

interface PluginRuntime {
  config: PluginConfig;
  secrets: ResolvedSecrets;
  qdrant: QdrantHandle;
  embedding: EmbeddingProvider;
  vectors: VectorOps;
  bootstrap: { result: BootstrapResult | null; error: string | null };
  lastError: { message: string; occurredAt: string } | null;
}

function recordRuntimeError(runtime: PluginRuntime, err: unknown): void {
  runtime.lastError = {
    message: err instanceof Error ? err.message : String(err),
    occurredAt: new Date().toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* Tool helpers                                                               */
/* -------------------------------------------------------------------------- */

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
};

function jsonResult<TDetails>(payload: TDetails): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function textErrorResult(name: string, message: string, code: string): ToolResult {
  return {
    content: [{ type: "text", text: `${name}: ${message}` }],
    details: { error: message, code },
    isError: true,
  };
}

/* -------------------------------------------------------------------------- */
/* Authority helpers (host authority checks run on every tool call)           */
/* -------------------------------------------------------------------------- */

/**
 * Fail-closed authority check for the 4 authoritative (write/read) tools.
 * Mirrors the host's providerOwnerNamespaces policy: an agent may only
 * touch its own owner-private namespace, never another agent's.
 * `ownerNs` is resolved by the caller from `runtime.config.providerOwnerNamespaces`
 * so this helper stays free of module-level `runtime` references.
 */
function assertOwnerAuthority(context: ToolContext, agentId: string | undefined, ownerNs: string | undefined): void {
  context.assertInvocationCurrent!();
  context.assertMemoryAudienceCurrent!();
  const aud = context.memoryAudience as ForgeAudience | undefined;
  if (!aud || aud.kind !== "owner-private" || aud.agentId !== agentId) throw new Error("Memory access denied");
  if (context.sandboxed !== false) throw new Error("Memory access denied");
  if (!ownerNs) throw new Error("Memory access denied");
}

/* -------------------------------------------------------------------------- */
/* Plugin                                                                     */
/* -------------------------------------------------------------------------- */

const plugin = {
  id: PLUGIN_ID,
  name: "Memory Forge (Qdrant)",

  register(api: PluginApi): void {
    const log = api.logger;
    log.info?.(`${PLUGIN_ID} v${PLUGIN_VERSION} booting`);

    const result = loadConfig(api.pluginConfig);
    if (!result.ok) {
      log.error?.("plugin config invalid; disabling plugin", {
        issues: result.issues,
      });
      return;
    }

    const { value: config, secrets } = result;

    if (!secrets.qdrantApiKey) {
      log.warn?.(
        `${config.qdrant.apiKeyEnv} is unset; Qdrant calls will fail until it's provided.`,
      );
    }

    const qdrant = createQdrantClient(config, secrets);
    const embedding = new OllamaEmbeddingProvider(config);
    const vectors = createVectorOps(qdrant);

    const runtime: PluginRuntime = {
      config,
      secrets,
      qdrant,
      embedding,
      vectors,
      bootstrap: { result: null, error: null },
      lastError: null,
    };

    const providerRuntime = createProviderRuntime(
      createProviderBackend(config, embedding, vectors, qdrant),
      config.providerOwnerNamespaces,
      config,
    );
    if (typeof api.registerMemoryCapability === "function") {
      api.registerMemoryCapability({
        providerRuntime,
      });
    } else {
      log.warn?.("host memory capability API unavailable; provider runtime not registered");
    }

    // Background bootstrap. Best-effort — failures are surfaced via
    // memory_status rather than blocking plugin startup.
    void runBootstrap(runtime, log);

    if (typeof api.registerTool !== "function") {
      log.warn?.("api.registerTool is unavailable; plugin will not expose tools");
      return;
    }

    // All tools registered directly without authorization wrapper.
    // Namespace is required parameter; agent context is optional.

    // --- Memory Status ---
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          label: "Memory Status",
          name: "forge_memory_status",
          description:
            "Diagnostic snapshot of the memory-qdrant-forge plugin: Qdrant reachability, " +
            "embedding provider health, the owned collection's point count, and the " +
            "reachability of each read-only source collection. Read-only — never " +
            "modifies vectors.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async (_id, params) => {
            try {
              if (Object.keys(params ?? {}).length !== 0) {
                throw new Error("Invalid input: unexpected parameters");
              }
              const status = await buildMemoryStatus({
                qdrant: runtime.qdrant,
                config: runtime.config,
                secrets: runtime.secrets,
                embedding: runtime.embedding,
                lastError: runtime.lastError,
              });
              return jsonResult<MemoryStatus>(status);
            } catch (err) {
              recordRuntimeError(runtime, err);
              return textErrorResult(
                "forge_memory_status",
                err instanceof Error ? err.message : String(err),
                "internal",
              );
            }
          },
        }),
      },
      { name: "forge_memory_status" },
    );

    // --- Memory Store ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs =
            agentId == null ? undefined : runtime.config.providerOwnerNamespaces[agentId];
          return {
            label: "Memory Store",
            name: "forge_memory_store",
            description:
              "Validate, redact, embed, and persist a memory record. Rejects secrets " +
              "and quarantines prompt-injection attempts before embedding. Returns the " +
              "persisted record (without the vector) plus provenance.",
            parameters: {
              type: "object",
              required: ["namespace", "text", "category"],
              properties: {
                namespace: {
                  type: "string",
                  description:
                    "Scoped namespace string, e.g. agent=main:user=jonathan:project=nervehub-v3",
                },
                text: { type: "string", description: "The memory text" },
                category: {
                  type: "string",
                  enum: ["fact", "preference", "decision", "project", "episode", "runbook"],
                },
                tags: { type: "array", items: { type: "string" } },
                importance: { type: "number", minimum: 0, maximum: 1 },
                confidence: { type: "number", minimum: 0, maximum: 1 },
                source: { type: "string", enum: ["explicit", "auto-capture", "import"] },
                sourceSessionId: { type: "string" },
                sourceRef: { type: "string" },
                supersedesId: { type: "string" },
                expiresAt: { type: "string", description: "ISO 8601 datetime" },
              },
              additionalProperties: false,
            },
            execute: async (_id, params) => {
              const p = params as Record<string, unknown>;
              try {
                assertOwnerAuthority(context, agentId, ownerNs);
                if (p.namespace !== ownerNs) throw new Error("Memory access denied");
                if (
                  p.sourceSessionId !== undefined &&
                  p.sourceSessionId !== context.sessionKey
                ) {
                  throw new Error("Memory access denied");
                }
                const out = await executeStore(
                  { ...p, source: "explicit", sourceSessionId: context.sessionKey },
                  {
                    config: runtime.config,
                    embedding: runtime.embedding,
                    vectors: runtime.vectors,
                  },
                );
                context.assertMemoryAudienceCurrent!();
                if (!out.ok) {
                  return textErrorResult("forge_memory_store", out.message, out.code);
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_store",
                  err instanceof Error ? err.message : String(err),
                  "internal",
                );
              }
            },
          };
        },
      },
      { name: "forge_memory_store" },
    );

    // --- Memory Recall ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs =
            agentId == null ? undefined : runtime.config.providerOwnerNamespaces[agentId];
          return {
            label: "Memory Recall",
            name: "forge_memory_recall",
            description:
              "Search screened Forge-owned records in the specified namespace.",
            parameters: {
              type: "object",
              required: ["namespace", "query"],
              properties: {
                namespace: { type: "string" },
                query: { type: "string" },
                candidateLimit: { type: "integer", minimum: 1, maximum: 100 },
                resultLimit: { type: "integer", minimum: 1, maximum: 50 },
                minimumScore: { type: "number", minimum: 0, maximum: 1 },
                includeReadOnly: { type: "boolean" },
              },
              additionalProperties: false,
            },
            execute: async (_id, params) => {
              const p = params as Record<string, unknown>;
              try {
                assertOwnerAuthority(context, agentId, ownerNs);
                if (p.namespace !== ownerNs) throw new Error("Memory access denied");
                const provider = await providerRuntime.open({
                  agentId: agentId!,
                  context: {
                    authority: {
                      kind: "session",
                      sandboxed: context.sandboxed ?? false,
                      audience: context.memoryAudience as ForgeAudience | undefined,
                    },
                    assertCurrent: context.assertInvocationCurrent!,
                  },
                });
                const result = await provider.provider.search({
                  query: p.query as string,
                  maxResults: (p.resultLimit as number | undefined) ?? 5,
                  minScore: (p.minimumScore as number | undefined) ?? 0,
                });
                context.assertInvocationCurrent!();
                context.assertMemoryAudienceCurrent!();
                return jsonResult({
                  hits: (result.hits ?? []).map((h) => ({
                    excerpt: h.excerpt,
                    score: h.score,
                  })),
                });
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_recall",
                  err instanceof Error ? err.message : String(err),
                  "internal",
                );
              }
            },
          };
        },
      },
      { name: "forge_memory_recall" },
    );

    // --- Memory List ---
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          label: "Memory List",
          name: "forge_memory_list",
          description:
            "Paginated, scoped listing of memory records. Filter by category and/or tag. " +
            "Soft-deleted records are excluded by default. Pass nextCursor as cursor " +
            "to continue with the same filters; nextCursor=null ends the listing.",
          parameters: {
            type: "object",
            required: ["namespace"],
            properties: {
              namespace: { type: "string" },
              category: {
                type: "string",
                enum: ["fact", "preference", "decision", "project", "episode", "runbook"],
              },
              tag: { type: "string" },
              limit: { type: "integer", minimum: 1, maximum: 100 },
              cursor: {
                anyOf: [
                  { type: "string", format: "uuid" },
                  { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
                ],
                description: "Point-ID cursor returned as nextCursor, not a row offset. Omit for the first page.",
              },
              includeDeleted: { type: "boolean" },
            },
            additionalProperties: false,
          },
          execute: async (_id, params) => {
            try {
              const out = await executeList(params, {
                config: runtime.config,
                qdrantClient: runtime.qdrant.raw,
                ownedCollection: runtime.qdrant.targetCollection,
              });
              if (!out.ok) {
                return textErrorResult("forge_memory_list", out.message, out.code);
              }
              return jsonResult(out);
            } catch (err) {
              recordRuntimeError(runtime, err);
              return textErrorResult(
                "forge_memory_list",
                err instanceof Error ? err.message : String(err),
                "internal",
              );
            }
          },
        }),
      },
      { name: "forge_memory_list" },
    );

    // --- Memory Get ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs =
            agentId == null ? undefined : runtime.config.providerOwnerNamespaces[agentId];
          return {
            label: "Memory Get",
            name: "forge_memory_get",
            description:
              "Read a screened live Forge-owned record by ID in the specified namespace.",
            parameters: {
              type: "object",
              required: ["namespace", "id"],
              properties: {
                namespace: { type: "string" },
                id: { type: "string", format: "uuid" },
                followAliases: { type: "boolean" },
              },
              additionalProperties: false,
            },
            execute: async (_id, params) => {
              const p = params as Record<string, unknown>;
              try {
                assertOwnerAuthority(context, agentId, ownerNs);
                if (p.namespace !== ownerNs) throw new Error("Memory access denied");
                const out = await executeGet(params, {
                  config: runtime.config,
                  vectors: runtime.vectors,
                });
                context.assertMemoryAudienceCurrent!();
                if (!out.ok) {
                  return textErrorResult("forge_memory_get", out.message, out.code);
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_get",
                  err instanceof Error ? err.message : String(err),
                  "internal",
                );
              }
            },
          };
        },
      },
      { name: "forge_memory_get" },
    );

    // --- Memory Forget ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs =
            agentId == null ? undefined : runtime.config.providerOwnerNamespaces[agentId];
          return {
            label: "Memory Forget",
            name: "forge_memory_forget",
            description:
              "Soft-delete one record by ID. The record's deletedAt timestamp is " +
              "set; the point is not dropped. Pass the IDs explicitly — query-based " +
              "delete is intentionally not supported.",
            parameters: {
              type: "object",
              required: ["namespace", "ids"],
              properties: {
                namespace: { type: "string" },
                ids: { type: "array", minItems: 1, maxItems: 1, items: { type: "string" } },
              },
              additionalProperties: false,
            },
            execute: async (_id, params) => {
              const p = params as Record<string, unknown>;
              try {
                assertOwnerAuthority(context, agentId, ownerNs);
                if (p.namespace !== ownerNs) throw new Error("Memory access denied");
                const out = await executeForget(params, {
                  config: runtime.config,
                  vectors: runtime.vectors,
                });
                context.assertMemoryAudienceCurrent!();
                if (!out.ok) {
                  return textErrorResult("forge_memory_forget", out.message, "outcome_unknown");
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_forget",
                  err instanceof Error ? err.message : String(err),
                  "outcome_unknown",
                );
              }
            },
          };
        },
      },
      { name: "forge_memory_forget" },
    );

    // --- Memory Update ---
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          label: "Memory Update",
          name: "forge_memory_update",
          description:
            "Update an existing record by ID. If text changes, the embedding is recomputed. " +
            "Set supersede=true to create a new record that points back at the old one.",
          parameters: {
            type: "object",
            required: ["namespace", "id"],
            properties: {
              namespace: { type: "string" },
              id: { type: "string" },
              text: { type: "string" },
              importance: { type: "number", minimum: 0, maximum: 1 },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              tags: { type: "array", items: { type: "string" } },
              category: {
                type: "string",
                enum: ["fact", "preference", "decision", "project", "episode", "runbook"],
              },
              supersede: { type: "boolean" },
            },
            additionalProperties: false,
          },
          execute: async (_id, params) => {
            try {
              const out = await executeUpdate(params, {
                config: runtime.config,
                vectors: runtime.vectors,
                embedding: runtime.embedding,
              });
              if (!out.ok) {
                return textErrorResult("forge_memory_update", out.message, out.code);
              }
              return jsonResult(out);
            } catch (err) {
              recordRuntimeError(runtime, err);
              return textErrorResult(
                "forge_memory_update",
                err instanceof Error ? err.message : String(err),
                "internal",
              );
            }
          },
        }),
      },
      { name: "forge_memory_update" },
    );

    // --- Memory Export ---
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          label: "Memory Export",
          name: "forge_memory_export",
          description:
            "Namespace-scoped export. Vectors are excluded by default for portability. " +
            "Use this for backups, drift checks, or feeding an external eval harness.",
          parameters: {
            type: "object",
            required: ["namespace"],
            properties: {
              namespace: { type: "string" },
              includeDeleted: { type: "boolean" },
              limit: { type: "integer", minimum: 1, maximum: 1000 },
            },
            additionalProperties: false,
          },
          execute: async (_id, params) => {
            try {
              const out = await executeExport(params, {
                config: runtime.config,
                qdrantClient: runtime.qdrant.raw,
                ownedCollection: runtime.qdrant.targetCollection,
              });
              if (!out.ok) {
                return textErrorResult("forge_memory_export", out.message, out.code);
              }
              return jsonResult(out);
            } catch (err) {
              recordRuntimeError(runtime, err);
              return textErrorResult(
                "forge_memory_export",
                err instanceof Error ? err.message : String(err),
                "internal",
              );
            }
          },
        }),
      },
      { name: "forge_memory_export" },
    );

    // --- Memory Import ---
    api.registerTool(
      {
        contextVersion: 2,
        create: () => ({
          label: "Memory Import",
          name: "forge_memory_import",
          description:
            "Import legacy records from a configured readOnlySource collection " +
            "into the owned Forge collection. Applies the namespace-mapping " +
            "policy (explicit mappings first, then payload namespace, then the " +
            "unscoped fallback). Records that cannot be mapped are skipped, not " +
            "stored. Pass dryRun=true to preview without writing.",
          parameters: {
            type: "object",
            properties: {
              source: {
                type: "string",
                description: "Source collection name. Defaults to the first readOnlySource.",
              },
              maxRecords: { type: "integer", minimum: 1, maximum: 10_000 },
              dryRun: { type: "boolean" },
            },
            additionalProperties: false,
          },
          execute: async (_id, params) => {
            try {
              const out = await executeImport(params, {
                config: runtime.config,
                qdrantClient: runtime.qdrant.raw,
                vectors: runtime.vectors,
              });
              if (!out.ok) {
                return textErrorResult("forge_memory_import", out.message, out.code);
              }
              return jsonResult(out);
            } catch (err) {
              recordRuntimeError(runtime, err);
              return textErrorResult(
                "forge_memory_import",
                err instanceof Error ? err.message : String(err),
                "internal",
              );
            }
          },
        }),
      },
      { name: "forge_memory_import" },
    );

    log.info?.(
      `${PLUGIN_ID} registered 9 tools; all tools available with namespace parameter`,
    );
  },
};

/* -------------------------------------------------------------------------- */
/* Background bootstrap                                                       */
/* -------------------------------------------------------------------------- */

async function runBootstrap(runtime: PluginRuntime, log: PluginLogger): Promise<void> {
  try {
    runtime.bootstrap.result = await bootstrapCollection(runtime.qdrant, runtime.config.embedding.dimensions);
    log.info?.("collection bootstrap complete", { result: runtime.bootstrap.result });
  } catch (err) {
    runtime.bootstrap.error = err instanceof Error ? err.message : String(err);
    log.error?.("collection bootstrap failed", { error: runtime.bootstrap.error });
  }
}

export default plugin;
