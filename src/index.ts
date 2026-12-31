/**
 * openclaw-memory-qdrant-forge
 *
 * Independent OpenClaw memory plugin (Qdrant + Ollama, Option C).
 * Phase 1b: config validation wired in.
 * Phase 1c: Qdrant client + Ollama embeddings + collection/alias bootstrap + memory_status.
 * Phase 2:   memory_store, memory_recall, memory_list, memory_update, memory_forget, memory_export.
 * Phase 4:   hybrid dense+BM25 ranking + MMR diversification in recall.
 * Phase 5:   opt-in recall and capture for a bound owner-private turn.
 */

import { z } from "zod";
import { loadConfig, type PluginConfig, type ResolvedSecrets } from "./config.js";
import {
  createQdrantClient,
  bootstrapCollection,
  type QdrantHandle,
  type BootstrapResult,
} from "./qdrant.js";
import { OllamaEmbeddingProvider, type EmbeddingProvider } from "./embeddings.js";
import {
  buildMemoryStatus,
  checkProviders,
  PLUGIN_VERSION,
  testEmbedding,
  type MemoryStatus,
  type ProviderDiagnosticsResult,
} from "./status.js";
import { createVectorOps, type VectorOps } from "./vectors.js";
import { executeStore } from "./store.js";
import {
  executeGet,
  executeList,
  executeExport,
  executeForget,
  executeUpdate,
} from "./ops.js";
import { executeImport } from "./import.js";
import { isValidNamespace, parseNamespace, buildNamespace, canonicalizeNamespace } from "./namespace.js";
import { authorizeOwnerNamespace, type ForgeAudience } from "./authority.js";
import { createCaptureGate, formatRecallContext, matchesAutomationBinding,
  resolveAutomationContext, type AutomationContext } from "./lifecycle.js";
import { createProviderRuntime, type ConversationRecallContext } from "./provider.js";
import { createProviderBackend } from "./provider-backend.js";
import { guardedEmbedding, guardedVectors } from "./guarded-io.js";
import {
  createEpisodeLister,
  runConsolidation,
  type ConsolidationReport,
  type ConsolidationRunSummary,
} from "./consolidation.js";
import {
  createConsolidationStateStore,
  isConsolidationTrigger,
  reconcileConsolidationCron,
  type CronServiceLike,
  type ReconcileStatus,
} from "./consolidation-schedule.js";
import { createSessionRecall } from "./sessions.js";
import { loadOwnerTranscriptLines, setSessionsSdkLogger } from "./transcripts-sdk.js";

const PLUGIN_ID = "memory-qdrant-forge";
const AdminImportInputSchema = z.object({
  source: z.string().min(1).optional(),
  maxRecords: z.number().int().min(1).max(10_000).optional(),
  dryRun: z.boolean().default(true),
}).strict();

const DiagnosticsInputSchema = z.strictObject({ operation: z.enum(["status", "embedding"]) });

const AdminConsolidateInputSchema = z.strictObject({
  agentId: z.string().min(1).optional(),
  dryRun: z.boolean().default(true),
});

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

type PromptContext = AutomationContext & {
  channel?: string;
  sandboxed?: boolean;
  memoryAudience?: ForgeAudience;
  assertMemoryAudienceCurrent?: () => void;
  inputProvenance?: { kind: string };
  /** Present in the authorized prompt-enrichment phase (`requiresToolAuthority`). */
  toolAuthority?: {
    allows(toolName: string): boolean;
    routeForPluginTool?(pluginId: string, toolName: string): unknown;
    assertActive(): void;
  };
  /** Throws once the runner stops awaiting this handler. Older hosts omit it. */
  hookInvocation?: { assertActive(): void };
};

type BeforePromptBuild = (
  event: { currentUserMessage?: string },
  context: PromptContext,
) => Promise<{ prependContext: string } | undefined>;

interface PluginApi {
  logger: PluginLogger;
  pluginConfig?: unknown;
  config?: unknown;
  registerMemoryCapability?: (capability: {
    providerRuntime: ReturnType<typeof createProviderRuntime>;
    recallToolNames?: readonly string[];
    deterministicRecallToolName?: string;
    supportsPrivateTranscriptRecall?: boolean;
  }) => void;
  registerTool?: (tool: PluginTool | { contextVersion: 2; create: (context: ToolContext) => PluginTool }, opts?: { name?: string; names?: string[] }) => void;
  registerGatewayMethod?: (
    method: string,
    handler: (request: {
      params: Record<string, unknown>;
      assertHandlerCurrent?: () => void;
    }) => Promise<unknown>,
    options: { scope: "operator.admin" | "operator.read"; profileAccess: "required" },
  ) => void;
  on?: {
    (hookName: "before_prompt_build", handler: BeforePromptBuild): void;
    (
      hookName: "before_prompt_build",
      handler: BeforePromptBuild,
      options: { requiresToolAuthority: true | "after-prefilter" },
    ): void;
    (
      hookName: "before_agent_reply",
      handler: BeforeAgentReply,
      options: { eligibleTriggers: readonly ["cron"] },
    ): void;
  };
  registerService?: (service: {
    id: string;
    apiVersion: 2;
    start(ctx: { stateDir: string; getCron?: () => CronServiceLike | null | undefined }): Promise<void>;
    stop(): Promise<void>;
  }) => void;
  runtime?: {
    subagent?: {
      complete?: (params: {
        agentId: string;
        message: string;
        extraSystemPrompt?: string;
        model?: string;
        timeoutMs?: number;
      }) => Promise<{ text: string }>;
    };
  };
}

type BeforeAgentReply = (
  event: { cleanedBody?: string },
  context: { trigger?: string; agentId?: string },
) => Promise<{ handled: boolean; reason?: string } | undefined>;

type ToolContext = {
  agentId?: string;
  sessionId?: string;
  conversationRecall?: ConversationRecallContext;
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
 * Fail-closed authority check for owner-scoped tools.
 * Mirrors the host's providerOwnerNamespaces policy: an agent may only
 * touch its own owner-private namespace, never another agent's.
 * `ownerNs` is resolved by the caller from `runtime.config.providerOwnerNamespaces`
 * so this helper stays free of module-level `runtime` references.
 */
function assertOwnerAuthority(context: ToolContext, agentId: string | undefined, ownerNs: string | undefined): void {
  if (!ownerNs) throw new Error("Memory access denied");
  assertOwnerAudience(context, agentId);
}

/**
 * The caller must be the agent's owner in an unsandboxed, still-current
 * invocation. Protected session recall needs this as well: the host grants
 * `conversationRecall` to any allowlisted direct chat, not only the owner's.
 */
function assertOwnerAudience(context: ToolContext, agentId: string | undefined): void {
  const audience = context.memoryAudience as ForgeAudience | undefined;
  if (
    typeof context.assertInvocationCurrent !== "function" ||
    typeof context.assertMemoryAudienceCurrent !== "function" ||
    audience?.kind !== "owner-private" ||
    !agentId ||
    audience.agentId !== agentId ||
    context.sandboxed !== false
  ) {
    throw new Error("Memory access denied");
  }

  context.assertInvocationCurrent();
  context.assertMemoryAudienceCurrent();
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
    setSessionsSdkLogger(log);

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

    /**
     * The owner's configured namespace, canonicalized against policy.
     *
     * The raw operator string (`agent=zatch:user=owner`) is not what the
     * write path stores — every write rebuilds the namespace through
     * `buildNamespace`, which applies `scoping.defaultEnvironment`
     * (`agent=zatch:user=owner:environment=lab`). Comparing a request
     * namespace against the raw operator string would reject the canonical
     * form, so both sides are canonicalized before comparison.
     */
    const ownerNamespaceFor = (agentId: string | undefined): string | undefined => {
      if (agentId == null || !Object.hasOwn(runtime.config.providerOwnerNamespaces, agentId)) return undefined;
      const raw = runtime.config.providerOwnerNamespaces[agentId];
      if (!raw) return undefined;
      try {
        return canonicalizeNamespace(raw, runtime.config);
      } catch {
        // Fail closed: an unusable operator namespace grants no access.
        return undefined;
      }
    };

    /**
     * Reject any namespace that is not the caller's own owner namespace.
     *
     * `allowOmitted` is set for tools whose namespace defaults to the
     * caller's owner namespace: omitting it is then fine, but supplying a
     * different one is still denied.
     */
    const assertNamespaceAllowed = (
      params: Record<string, unknown>,
      ownerNs: string | undefined,
      allowOmitted = false,
    ): void => {
      if (!ownerNs) throw new Error("Memory access denied");
      const raw = params.namespace;
      if (raw === undefined) {
        if (allowOmitted) return;
        throw new Error("Memory access denied");
      }
      if (typeof raw !== "string") throw new Error("Memory access denied");
      let canonical: string;
      try {
        canonical = canonicalizeNamespace(raw, runtime.config);
      } catch {
        throw new Error("Memory access denied");
      }
      if (canonical !== ownerNs) throw new Error("Memory access denied");
    };

    const providerRuntime = createProviderRuntime(
      createProviderBackend(config, embedding, vectors, qdrant),
      config.providerOwnerNamespaces,
      config,
      createSessionRecall(api.config),
    );
    if (typeof api.registerMemoryCapability === "function") {
      api.registerMemoryCapability({
        providerRuntime,
        recallToolNames: ["forge_memory_recall"],
        deterministicRecallToolName: "forge_memory_recall",
        supportsPrivateTranscriptRecall: true,
      });
    } else {
      log.warn?.("host memory capability API unavailable; provider runtime not registered");
    }

    registerAutomation(api, runtime, providerRuntime, ownerNamespaceFor);

    api.registerGatewayMethod?.(
      "memory-qdrant-forge.import",
      async ({ params, assertHandlerCurrent }) => {
        if (!assertHandlerCurrent) {
          return { ok: false, code: "access_denied", message: "Import authorization unavailable" };
        }
        assertHandlerCurrent();

        const input = AdminImportInputSchema.safeParse(params);
        if (!input.success) {
          return { ok: false, code: "invalid_input", message: input.error.message };
        }
        const source = input.data.source ?? config.readOnlySources[0];
        if (!source || !config.readOnlySources.includes(source)) {
          return { ok: false, code: "invalid_input", message: "Select a configured read-only source" };
        }
        const result = await executeImport({ ...input.data, source }, {
          config,
          qdrantClient: qdrant.raw,
          vectors,
          assertCurrent: assertHandlerCurrent,
        });
        assertHandlerCurrent();
        return result;
      },
      { scope: "operator.admin", profileAccess: "required" },
    );

    let pendingEmbeddingTest: Promise<ProviderDiagnosticsResult> | undefined;
    api.registerGatewayMethod?.(
      `${PLUGIN_ID}.diagnostics`,
      async ({ params, assertHandlerCurrent }) => {
        if (!assertHandlerCurrent) return { ok: false, code: "access_unavailable" };
        assertHandlerCurrent();

        const input = DiagnosticsInputSchema.safeParse(params);
        if (!input.success) return { ok: false, code: "invalid_input" };

        const result = await (input.data.operation === "status"
          ? checkProviders(qdrant, embedding)
          : pendingEmbeddingTest ??= testEmbedding(embedding).finally(() => {
            pendingEmbeddingTest = undefined;
          }));
        assertHandlerCurrent();
        return result;
      },
      { scope: "operator.read", profileAccess: "required" },
    );

    const consolidationStatus = registerConsolidation(api, runtime, ownerNamespaceFor);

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
              return jsonResult<MemoryStatus & { consolidation: ConsolidationStatus }>({
                ...status,
                consolidation: consolidationStatus(),
              });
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
          const ownerNs = ownerNamespaceFor(agentId);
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
                    "Use the configured owner namespace, e.g. agent=main:user=owner. Its canonical form with the configured environment is also accepted.",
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
              let writeDispatched = false;
              try {
                const assertCurrent = () => assertOwnerAuthority(context, agentId, ownerNs);
                assertCurrent();
                assertNamespaceAllowed(p, ownerNs);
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
                    embedding: guardedEmbedding(runtime.embedding, assertCurrent),
                    vectors: guardedVectors(runtime.vectors, ownerNs!, assertCurrent, () => {
                      writeDispatched = true;
                    }),
                  },
                );
                assertCurrent();
                if (!out.ok) {
                  const code = writeDispatched && out.code === "persist_failed" ? "outcome_unknown" : out.code;
                  return textErrorResult("forge_memory_store", out.message, code);
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_store",
                  err instanceof Error ? err.message : String(err),
                  writeDispatched ? "outcome_unknown" : "internal",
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
          const ownerNs = ownerNamespaceFor(agentId);
          return {
            label: "Memory Recall",
            name: "forge_memory_recall",
            description:
              "Search screened Forge-owned records in the specified namespace. When read-only legacy " +
              "collections are configured for this agent, they are searched too unless includeReadOnly " +
              "is false. Each hit reports its origin: \"forge\" (Forge-owned) or \"read-only\" " +
              "(a legacy collection, named in collection); treat read-only hits as less curated.",
            parameters: {
              type: "object",
              required: ["query"],
              properties: {
                namespace: { type: "string", description: "Defaults to the current agent’s owner namespace." },
                query: { type: "string" },
                candidateLimit: { type: "integer", minimum: 1, maximum: 100 },
                resultLimit: { type: "integer", minimum: 1, maximum: 50 },
                minimumScore: { type: "number", minimum: 0, maximum: 1 },
                includeReadOnly: {
                  type: "boolean",
                  description: "Default true. False searches Forge-owned records only; legacy read-only collections are not queried.",
                },
              },
              additionalProperties: false,
            },
            execute: async (_id, params, signal) => {
              const p = params as Record<string, unknown>;
              try {
                if (p.includeReadOnly !== undefined && typeof p.includeReadOnly !== "boolean") {
                  throw new Error("includeReadOnly must be a boolean");
                }
                const recall = context.conversationRecall;
                const protectedRecall = recall?.scope === "same-agent-private" && recall.corpus === "sessions";
                const assertCurrent = () => {
                  signal?.throwIfAborted();
                  if (protectedRecall) {
                    if (p.namespace !== undefined) throw new Error("Memory access denied");
                    assertOwnerAudience(context, agentId);
                  } else {
                    assertOwnerAuthority(context, agentId, ownerNs);
                  }
                };
                assertCurrent();
                if (!protectedRecall) assertNamespaceAllowed(p, ownerNs, true);
                const provider = await providerRuntime.open({
                  agentId: agentId!,
                  context: {
                    authority: {
                      kind: "session",
                      sandboxed: context.sandboxed ?? false,
                      audience: context.memoryAudience as ForgeAudience | undefined,
                      sessionId: context.sessionId,
                      conversationRecall: recall,
                    },
                    assertCurrent,
                    signal,
                  },
                });
                const request = {
                  query: p.query as string,
                  maxResults: (p.resultLimit as number | undefined) ?? 5,
                  minScore: (p.minimumScore as number | undefined) ?? (protectedRecall ? 0 : runtime.config.retrieval.minimumScore),
                  ...(protectedRecall ? { sources: ["sessions" as const] } : {}),
                };
                // Protected recall is sessions-only and never touches memory adapters.
                const result = await (protectedRecall
                  ? provider.provider.search(request)
                  : provider.provider.search(request, {
                    includeReadOnly: (p.includeReadOnly as boolean | undefined) ?? true,
                    withOrigin: true,
                  })).finally(() => provider.provider.close());
                assertCurrent();
                if (protectedRecall) {
                  return jsonResult({
                    results: (result.hits ?? []).map((hit) => ({ snippet: hit.excerpt, score: hit.score })),
                  });
                }
                return jsonResult({
                  hits: (result.hits ?? []).map((h) => {
                    const hit = h as typeof h & { origin?: "forge" | "read-only"; collection?: string };
                    // Fail closed: anything not positively marked Forge-owned is read-only.
                    const origin = hit.origin === "forge" ? "forge" : "read-only";
                    return {
                      ...(hit.reference?.id ? { id: hit.reference.id } : {}),
                      origin,
                      ...(origin === "read-only" && hit.collection ? { collection: hit.collection } : {}),
                      excerpt: hit.excerpt,
                      score: hit.score,
                    };
                  }),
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
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs = ownerNamespaceFor(agentId);
          return {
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
                const assertCurrent = () => assertOwnerAuthority(context, agentId, ownerNs);
                assertCurrent();
                assertNamespaceAllowed(params as Record<string, unknown>, ownerNs);
                const out = await executeList(params, {
                  config: runtime.config,
                  qdrantClient: runtime.qdrant.raw,
                  ownedCollection: runtime.qdrant.targetCollection,
                  assertCurrent,
                });
                assertCurrent();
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
          };
        },
      },
      { name: "forge_memory_list" },
    );

    // --- Memory Get ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs = ownerNamespaceFor(agentId);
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
                assertNamespaceAllowed(p, ownerNs);
                const out = await executeGet(params, {
                  config: runtime.config,
                  vectors: runtime.vectors,
                });
                assertOwnerAuthority(context, agentId, ownerNs);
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
          const ownerNs = ownerNamespaceFor(agentId);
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
              let writeDispatched = false;
              try {
                const assertCurrent = () => assertOwnerAuthority(context, agentId, ownerNs);
                assertCurrent();
                assertNamespaceAllowed(p, ownerNs);
                const out = await executeForget(params, {
                  config: runtime.config,
                  vectors: guardedVectors(runtime.vectors, ownerNs!, assertCurrent, () => {
                    writeDispatched = true;
                  }),
                });
                assertCurrent();
                if (!out.ok) {
                  return textErrorResult("forge_memory_forget", out.message, writeDispatched ? "outcome_unknown" : out.code);
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_forget",
                  err instanceof Error ? err.message : String(err),
                  writeDispatched ? "outcome_unknown" : "internal",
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
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs = ownerNamespaceFor(agentId);
          return {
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
              let writeDispatched = false;
              try {
                const assertCurrent = () => assertOwnerAuthority(context, agentId, ownerNs);
                assertCurrent();
                assertNamespaceAllowed(params as Record<string, unknown>, ownerNs);
                const out = await executeUpdate(params, {
                  config: runtime.config,
                  vectors: guardedVectors(runtime.vectors, ownerNs!, assertCurrent, () => {
                    writeDispatched = true;
                  }),
                  embedding: guardedEmbedding(runtime.embedding, assertCurrent),
                });
                assertCurrent();
                if (!out.ok) {
                  return textErrorResult("forge_memory_update", out.message, out.code);
                }
                return jsonResult(out);
              } catch (err) {
                recordRuntimeError(runtime, err);
                return textErrorResult(
                  "forge_memory_update",
                  err instanceof Error ? err.message : String(err),
                  writeDispatched ? "outcome_unknown" : "internal",
                );
              }
            },
          };
        },
      },
      { name: "forge_memory_update" },
    );

    // --- Memory Export ---
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => {
          const agentId = context.agentId;
          const ownerNs = ownerNamespaceFor(agentId);
          return {
            label: "Memory Export",
            name: "forge_memory_export",
            description:
              "Namespace-scoped export. Vectors are excluded by default for portability. " +
              "Set pageSize and maxPages to bound the response. Pass nextCursor as cursor to continue.",
            parameters: {
              type: "object",
              required: ["namespace"],
              properties: {
                namespace: { type: "string" },
                includeDeleted: { type: "boolean" },
                pageSize: { type: "integer", minimum: 1, maximum: 1000 },
                maxPages: { type: "integer", minimum: 1, maximum: 1000 },
                cursor: {
                  anyOf: [
                    { type: "string", format: "uuid" },
                    { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
                  ],
                },
              },
              additionalProperties: false,
            },
            execute: async (_id, params) => {
              try {
                const assertCurrent = () => assertOwnerAuthority(context, agentId, ownerNs);
                assertCurrent();
                assertNamespaceAllowed(params as Record<string, unknown>, ownerNs);
                const out = await executeExport(params, {
                  config: runtime.config,
                  qdrantClient: runtime.qdrant.raw,
                  ownedCollection: runtime.qdrant.targetCollection,
                  assertCurrent,
                });
                assertCurrent();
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
          };
        },
      },
      { name: "forge_memory_export" },
    );

    log.info?.(
      `${PLUGIN_ID} registered 8 agent tools`,
    );
  },
};

function registerAutomation(
  api: PluginApi,
  runtime: PluginRuntime,
  providerRuntime: ReturnType<typeof createProviderRuntime>,
  ownerNamespaceFor: (agentId: string) => string | undefined,
): void {
  const { config } = runtime;
  const { automation } = config;
  const { binding, namespace: configuredNamespace } = automation;
  if ((!automation.autoRecall && !automation.autoCapture) || !binding || !configuredNamespace) return;

  let namespace: string;
  try {
    namespace = canonicalizeNamespace(configuredNamespace, config);
  } catch {
    return;
  }

  const captureGate = createCaptureGate({
    minChars: automation.captureMinChars,
    maxChars: automation.captureMaxChars,
    maxPerHour: automation.maxCapturesPerHour,
  });

  /**
   * Shared gate for both automation hooks: the turn must be an external owner
   * message on the configured binding, with a current owner-private audience
   * for this agent. Returns the query and an authority guard, or undefined.
   */
  const admitTurn = (
    event: { currentUserMessage?: string },
    context: PromptContext,
  ): { agentId: string; query: string; route: ReturnType<typeof resolveAutomationContext>; guard: () => void } | undefined => {
    const { agentId, memoryAudience } = context;
    const query = event.currentUserMessage?.trim();
    const route = resolveAutomationContext({
      ...context,
      channelId: context.channel ?? context.requester?.channel ?? context.channelId,
    });
    if (!agentId || !query || context.inputProvenance?.kind !== "external_user" ||
        !matchesAutomationBinding(binding, agentId, route)) return undefined;
    try {
      const ownerNamespace = ownerNamespaceFor(agentId);
      const guard = authorizeOwnerNamespace(
        agentId, memoryAudience, namespace, { [agentId]: ownerNamespace ? [ownerNamespace] : [] },
        context.assertMemoryAudienceCurrent, context.sandboxed,
      );
      return { agentId, query, route, guard };
    } catch {
      return undefined;
    }
  };

  if (automation.autoRecall) {
    // Authorized prompt enrichment: runs after the turn's tool policy settles,
    // and recalls only when this turn may call forge_memory_recall itself.
    // A host that cannot prove tool authority omits toolAuthority; fail closed.
    api.on?.("before_prompt_build", async (event, context) => {
      const authority = context.toolAuthority;
      if (!authority || typeof authority.routeForPluginTool !== "function" ||
          !authority.routeForPluginTool(PLUGIN_ID, "forge_memory_recall")) return undefined;
      const turn = admitTurn(event, context);
      if (!turn) return undefined;
      const { agentId, query, guard } = turn;
      try {
        const { provider } = await providerRuntime.open({
          agentId,
          context: {
            authority: { kind: "session", audience: context.memoryAudience, sandboxed: false },
            assertCurrent: () => { authority.assertActive(); guard(); },
          },
        });
        const result = await provider.search({ query: query.slice(0, 2000) })
          .finally(() => provider.close());
        const prependContext = formatRecallContext(result.hits.map((hit) => ({
          source: "forge",
          collection: runtime.qdrant.targetCollection,
          score: hit.score,
          record: { id: hit.reference.id, text: hit.excerpt },
        })));
        authority.assertActive();
        context.hookInvocation?.assertActive();
        guard();
        return prependContext ? { prependContext } : undefined;
      } catch (err) {
        recordRuntimeError(runtime, err);
        return undefined;
      }
    }, { requiresToolAuthority: "after-prefilter" });
  }

  if (automation.autoCapture) {
    api.on?.("before_prompt_build", async (event, context) => {
      const turn = admitTurn(event, context);
      if (!turn || !captureGate(turn.query).ok) return undefined;
      const { query, route, guard } = turn;
      try {
        context.hookInvocation?.assertActive();
        guard();
        const result = await executeStore({
          namespace,
          text: query,
          category: "episode",
          importance: 0.2,
          confidence: 0.5,
          source: "auto-capture",
          sourceSessionId: route.sessionKey,
        }, {
          config,
          embedding: guardedEmbedding(runtime.embedding, guard),
          vectors: guardedVectors(runtime.vectors, namespace, guard),
        });
        if (!result.ok) recordRuntimeError(runtime, result.message);
      } catch (err) {
        recordRuntimeError(runtime, err);
      }
      return undefined;
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Consolidation                                                              */
/* -------------------------------------------------------------------------- */

type ConsolidationStatus = {
  enabled: boolean;
  schedule: string;
  cron: ReconcileStatus | "pending" | "error";
  agents: string[];
  lastRuns: ConsolidationRunSummary[];
};

/**
 * Scheduled runs arrive as a host cron turn (see consolidation-schedule.ts);
 * operators can also preview or run one through the admin Gateway method.
 * Returns a status snapshot getter for forge_memory_status.
 */
function registerConsolidation(
  api: PluginApi,
  runtime: PluginRuntime,
  ownerNamespaceFor: (agentId: string) => string | undefined,
): () => ConsolidationStatus {
  const { config } = runtime;
  const cfg = config.consolidation;
  const log = api.logger;
  let stateDir: string | undefined;
  let cronStatus: ConsolidationStatus["cron"] = "pending";
  const lastRuns = new Map<string, ConsolidationRunSummary>();
  const stateStore = createConsolidationStateStore(() => stateDir);
  const listEpisodes = createEpisodeLister(runtime.qdrant.raw, runtime.qdrant.targetCollection);

  const targetAgents = (): string[] =>
    (cfg.agents.length > 0 ? cfg.agents : Object.keys(config.providerOwnerNamespaces))
      .filter((agentId) => ownerNamespaceFor(agentId) !== undefined);

  const runFor = async (agentId: string, dryRun: boolean, assertCurrent?: () => void): Promise<ConsolidationReport | { ok: false; code: string; message: string }> => {
    const namespace = ownerNamespaceFor(agentId);
    if (!namespace) return { ok: false, code: "access_denied", message: "agent has no owner namespace" };
    const complete = api.runtime?.subagent?.complete;
    if (typeof complete !== "function") {
      return { ok: false, code: "model_unavailable", message: "host subagent completion runtime is unavailable" };
    }
    const report = await runConsolidation({ agentId, namespace, dryRun }, {
      config,
      vectors: runtime.vectors,
      embedding: runtime.embedding,
      listEpisodes,
      complete: async ({ system, message }) => (await complete({
        agentId,
        message,
        extraSystemPrompt: system,
        ...(cfg.model ? { model: cfg.model } : {}),
        timeoutMs: cfg.modelTimeoutMs,
      })).text,
      loadTranscripts: cfg.includeTranscripts ? loadOwnerTranscriptLines : undefined,
      state: stateStore,
      ...(assertCurrent ? { assertCurrent } : {}),
    });
    const { operations: _ops, rejections: _rej, transcriptNote: _note, ...summary } = report;
    lastRuns.set(agentId, summary);
    if (!report.ok) {
      recordRuntimeError(runtime, `consolidation ${report.code}: ${report.message}`);
    }
    log.info?.(`consolidation ${dryRun ? "preview" : "run"} for ${agentId}: ` +
      `${report.ok ? "ok" : report.code} added=${report.added} superseded=${report.superseded} ` +
      `skipped=${report.skipped} rejected=${report.rejected} transcripts=${report.transcripts}`);
    return report;
  };

  api.registerService?.({
    id: `${PLUGIN_ID}-consolidation`,
    apiVersion: 2,
    async start(ctx) {
      stateDir = ctx.stateDir;
      try {
        cronStatus = await reconcileConsolidationCron(ctx.getCron?.() ?? null, cfg, log);
        if (cronStatus === "unavailable" && cfg.enabled) {
          log.warn?.("consolidation is enabled but the host cron service is unavailable; only manual runs will work");
        }
      } catch (err) {
        cronStatus = "error";
        log.warn?.(`consolidation cron reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    async stop() {
      stateDir = undefined;
    },
  });

  // Disabled: reconciliation removes the managed job, so no trigger turn arrives.
  if (cfg.enabled) api.on?.(
    "before_agent_reply",
    async (event, context) => {
      if (!isConsolidationTrigger(context.trigger, event.cleanedBody)) return undefined;
      const results: string[] = [];
      for (const agentId of targetAgents()) {
        try {
          const report = await runFor(agentId, false);
          results.push(`${agentId}=${report.ok ? "ok" : report.code}`);
        } catch (err) {
          recordRuntimeError(runtime, err);
          results.push(`${agentId}=error`);
        }
      }
      return { handled: true, reason: `${PLUGIN_ID}: consolidation ${results.join(" ") || "no eligible agents"}` };
    },
    { eligibleTriggers: ["cron"] },
  );

  api.registerGatewayMethod?.(
    `${PLUGIN_ID}.consolidate`,
    async ({ params, assertHandlerCurrent }) => {
      if (!assertHandlerCurrent) return { ok: false, code: "access_denied", message: "Consolidation authorization unavailable" };
      assertHandlerCurrent();
      const input = AdminConsolidateInputSchema.safeParse(params);
      if (!input.success) return { ok: false, code: "invalid_input", message: input.error.message };
      const agents = targetAgents();
      const agentId = input.data.agentId ?? agents[0];
      if (!agentId || !agents.includes(agentId)) {
        return { ok: false, code: "invalid_input", message: "Select an agent with a configured owner namespace" };
      }
      const result = await runFor(agentId, input.data.dryRun, assertHandlerCurrent);
      assertHandlerCurrent();
      return result;
    },
    { scope: "operator.admin", profileAccess: "required" },
  );

  return () => ({
    enabled: cfg.enabled,
    schedule: cfg.schedule,
    cron: cronStatus,
    agents: targetAgents(),
    lastRuns: [...lastRuns.values()],
  });
}

/* -------------------------------------------------------------------------- */
/* Background bootstrap                                                       */
/* -------------------------------------------------------------------------- */

async function runBootstrap(runtime: PluginRuntime, log: PluginLogger): Promise<void> {
  try {
    runtime.bootstrap.result = await bootstrapCollection(
      runtime.qdrant,
      runtime.config.embedding.dimensions,
      "Cosine",
      runtime.config.qdrant.quantization,
    );
    log.info?.("collection bootstrap complete", { result: runtime.bootstrap.result });
  } catch (err) {
    runtime.bootstrap.error = err instanceof Error ? err.message : String(err);
    log.error?.("collection bootstrap failed", { error: runtime.bootstrap.error });
  }
}

export default plugin;
