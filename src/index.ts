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
import { createProviderRuntime } from "./provider.js";
import { createProviderBackend } from "./provider-backend.js";
import { authorizeOwnerNamespace, type ForgeAudience } from "./authority.js";
import { guardedEmbedding, guardedVectors } from "./guarded-io.js";
import {
  createCaptureGate,
  formatRecallContext,
  matchesAutomationBinding,
  resolveAutomationContext,
  type AutomationContext,
  type RecallContextHit,
} from "./lifecycle.js";

const PLUGIN_ID = "memory-qdrant-forge";
const PLUGIN_VERSION = "0.1.0";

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
  before_prompt_build: (event: { prompt: string; messages: unknown[] }, ctx: AutomationContext & { channel?: string }) => Promise<{ prependContext: string } | undefined>;
  message_received: (event: { content: string }, ctx: AutomationContext) => Promise<void>;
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
  memoryAudience?: ForgeAudience;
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

    // Legacy operations without effect-level guards remain unavailable.
    const registerTool = (tool: PluginTool, opts: { name?: string; names?: string[] }) => {
      api.registerTool!({ contextVersion: 2, create: (context: ToolContext) => ({
        ...tool,
        async execute(_id, params) {
          if (tool.name !== "forge_memory_recall" && tool.name !== "forge_memory_get" && tool.name !== "forge_memory_store" && tool.name !== "forge_memory_forget") {
            return textErrorResult(tool.name, "Unavailable pending authorization integration", "unavailable");
          }
          let writeDispatched = false;
          const markWriteDispatched = () => { writeDispatched = true; };
          try {
            if (!context.agentId || !context.sessionKey || context.sandboxed !== false ||
                !context.assertInvocationCurrent || !context.assertMemoryAudienceCurrent ||
                !params || typeof params !== "object") throw new Error("denied");
            const args = params as Record<string, unknown>;
            const allowedNamespace = Object.hasOwn(config.providerOwnerNamespaces, context.agentId)
              ? config.providerOwnerNamespaces[context.agentId] : undefined;
            if (typeof args.namespace !== "string" || args.namespace !== allowedNamespace) throw new Error("denied");
            const current = () => { context.assertInvocationCurrent!(); context.assertMemoryAudienceCurrent!(); };
            authorizeOwnerNamespace(context.agentId, context.memoryAudience, args.namespace,
              { [context.agentId]: [allowedNamespace] }, current, context.sandboxed);
            if (tool.name === "forge_memory_store") {
              if (args.source !== undefined || args.sourceSessionId !== undefined || args.sourceRef !== undefined || args.supersedesId !== undefined) throw new Error("denied");
              const out = await executeStore({ ...args, source: "explicit", sourceSessionId: context.sessionKey }, {
                config, embedding: guardedEmbedding(embedding, current), vectors: guardedVectors(vectors, args.namespace, current, markWriteDispatched),
              });
              current();
              if (!out.ok && writeDispatched) return textErrorResult(tool.name, "Write outcome not confirmed; reconcile before retry", "outcome_unknown");
              return out.ok ? jsonResult(out) : textErrorResult(tool.name, out.message, out.code);
            }
            if (tool.name === "forge_memory_forget") {
              if (!Array.isArray(args.ids) || args.ids.length !== 1) throw new Error("denied");
              const out = await executeForget(args, { config, vectors: guardedVectors(vectors, args.namespace, current, markWriteDispatched) });
              current();
              if (!out.ok && writeDispatched) return textErrorResult(tool.name, "Write outcome not confirmed; reconcile before retry", "outcome_unknown");
              return out.ok ? jsonResult(out) : textErrorResult(tool.name, out.message, out.code);
            }
            const { provider } = await providerRuntime.open({ agentId: context.agentId, context: {
              authority: { kind: "session", sandboxed: context.sandboxed, audience: context.memoryAudience },
              assertCurrent: current,
            } });
            try {
              if (tool.name === "forge_memory_recall") {
                if (typeof args.query !== "string" || args.includeReadOnly === true || args.candidateLimit !== undefined ||
                    (args.resultLimit !== undefined && typeof args.resultLimit !== "number") ||
                    (args.minimumScore !== undefined && typeof args.minimumScore !== "number")) throw new Error("denied");
                const out = await provider.search({ query: args.query,
                  ...(typeof args.resultLimit === "number" ? { maxResults: args.resultLimit } : {}),
                  ...(typeof args.minimumScore === "number" ? { minScore: args.minimumScore } : {}) });
                current();
                return jsonResult(out);
              }
              if (typeof args.id !== "string" || (args.followAliases !== undefined && args.followAliases !== false)) throw new Error("denied");
              const out = await provider.get({ reference: { providerId: PLUGIN_ID, id: args.id } });
              current();
              return jsonResult(out);
            } finally {
              await provider.close();
            }
          } catch {
            return writeDispatched
              ? textErrorResult(tool.name, "Write outcome not confirmed; reconcile before retry", "outcome_unknown")
              : textErrorResult(tool.name, "Memory access denied or unavailable", "denied");
          }
        },
      }) }, opts);
    };

    // One registerTool call per tool. Tools are thin wrappers that build
    // their deps from the runtime and call the executeXxx() functions.

    registerTool(
      {
        label: "Memory Status",
        name: "forge_memory_status",
        description:
          "Diagnostic snapshot of the memory-qdrant-forge plugin: Qdrant reachability, " +
          "embedding provider health, the owned collection's point count, and the " +
          "reachability of each read-only source collection. Read-only — never " +
          "modifies vectors.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          try {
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
      },
      { name: "forge_memory_status" },
    );

    registerTool(
      {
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
          try {
            const out = await executeStore(params, {
              config: runtime.config,
              embedding: runtime.embedding,
              vectors: runtime.vectors,
            });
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
      },
      { name: "forge_memory_store" },
    );

    registerTool(
      {
        label: "Memory Recall",
        name: "forge_memory_recall",
        description:
          "Search screened Forge-owned records in the caller's explicitly authorized namespace. " +
          "External sources and candidateLimit are not supported by this restricted tool.",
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
          try {
            const out = await executeRecall(params, {
              config: runtime.config,
              embedding: runtime.embedding,
              vectors: runtime.vectors,
              qdrantClient: runtime.qdrant.raw,
              ownedCollection: runtime.qdrant.targetCollection,
            });
            if (!out.ok) {
              return textErrorResult("forge_memory_recall", out.message, out.code);
            }
            return jsonResult({
              ...out,
              hits: out.hits.map(({ record, ...hit }) => ({
                ...hit,
                record: { ...record, embedding: undefined },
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
      },
      { name: "forge_memory_recall" },
    );

    registerTool(
      {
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
      },
      { name: "forge_memory_list" },
    );

    registerTool(
      {
        label: "Memory Get",
        name: "forge_memory_get",
        description:
          "Read a screened live Forge-owned record by ID in the caller's authorized namespace. " +
          "Supersede-chain and tombstone reads are not supported by this restricted tool.",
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
          try {
            const out = await executeGet(params, {
              config: runtime.config,
              vectors: runtime.vectors,
            });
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
      },
      { name: "forge_memory_get" },
    );

    registerTool(
      {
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
          try {
            const out = await executeForget(params, {
              config: runtime.config,
              vectors: runtime.vectors,
            });
            if (!out.ok) {
              return textErrorResult("forge_memory_forget", out.message, out.code);
            }
            return jsonResult(out);
          } catch (err) {
            recordRuntimeError(runtime, err);
            return textErrorResult(
              "forge_memory_forget",
              err instanceof Error ? err.message : String(err),
              "internal",
            );
          }
        },
      },
      { name: "forge_memory_forget" },
    );

    registerTool(
      {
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
      },
      { name: "forge_memory_update" },
    );

    registerTool(
      {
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
      },
      { name: "forge_memory_export" },
    );

    registerTool(
      {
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
      },
      { name: "forge_memory_import" },
    );

    log.info?.(
      `${PLUGIN_ID} registered 9 tools; scoped store/recall/get and single-record forget are enabled; collection bootstrap running in background`,
    );

    if (config.automation.autoRecall || config.automation.autoCapture) {
      log.warn?.("automation disabled pending trusted audience authorization");
    }
  },
};

/* -------------------------------------------------------------------------- */
/* Controlled automation (Phase 5)                                            */
/* -------------------------------------------------------------------------- */

function setupAutomation(api: PluginApi, runtime: PluginRuntime): void {
  const log = api.logger;
  const { config } = runtime;
  const wantsRecall = config.automation.autoRecall;
  const wantsCapture = config.automation.autoCapture;
  if (!wantsRecall && !wantsCapture) return;

  if (typeof api.on !== "function") {
    log.warn?.("automation requested but api.on is unavailable; automation disabled");
    return;
  }

  const nsRaw = config.automation.namespace?.trim() ?? "";
  if (!nsRaw) {
    log.error?.(
      "automation requested but automation.namespace is unset; refusing to guess a namespace. " +
        "Set plugins.entries.memory-qdrant-forge.config.automation.namespace to enable.",
    );
    return;
  }
  if (!isValidNamespace(nsRaw, config)) {
    log.error?.(`automation.namespace is invalid under the scoping policy: ${nsRaw}`);
    return;
  }
  const nsParts = parseNamespace(nsRaw);
  const namespace = buildNamespace(nsParts, config);
  const binding = config.automation.binding;
  if (!binding || !binding.sessionKey.startsWith(`agent:${nsParts.agent}:`)) {
    log.error?.("automation requires an exact session/sender/channel/account binding for the namespace agent; automation disabled");
    return;
  }

  // --- Auto-recall: inject recalled memories as same-turn context. ---
  if (wantsRecall) {
    api.on("before_prompt_build", async (event, context) => {
      try {
        const ctx = context as AutomationContext & { channel?: string };
        if (!ctx?.agentId || !matchesAutomationBinding(binding, nsParts.agent!, resolveAutomationContext({
          ...ctx,
          channelId: ctx.channel ?? ctx.channelId,
        }))) return undefined;
        const promptTail =
          typeof (event as { prompt?: unknown }).prompt === "string"
            ? ((event as { prompt: string }).prompt.slice(-800).trim())
            : "";
        if (!promptTail) return undefined;

        const out = await executeRecall(
          { namespace, query: promptTail },
          {
            config: runtime.config,
            embedding: runtime.embedding,
            vectors: runtime.vectors,
            qdrantClient: runtime.qdrant.raw,
            ownedCollection: runtime.qdrant.targetCollection,
          },
        );
        if (!out.ok || out.hits.length === 0) return undefined;
        const prependContext = formatRecallContext(
          out.hits as RecallContextHit[],
          config.retrieval.maxInjectedChars,
        );
        if (!prependContext) return undefined;
        if (config.automation.autoRecallMode === "observe") {
          log.info?.("auto-recall observed; context withheld", {
            namespace: nsRaw,
            hitCount: out.hits.length,
            recordIds: out.hits.map((hit) => hit.record.id),
            chars: prependContext.length,
          });
          return undefined;
        }
        return { prependContext };
      } catch (err) {
        recordRuntimeError(runtime, err);
        log.warn?.("auto-recall failed; continuing without injected context", {
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }
    });
    log.info?.("auto-recall enabled (before_prompt_build)", { namespace: nsRaw });
  }

  // --- Auto-capture: store qualifying inbound messages as episodes. ---
  if (wantsCapture) {
    const gate = createCaptureGate({
      minChars: config.automation.captureMinChars,
      maxChars: config.automation.captureMaxChars,
      maxPerHour: config.automation.maxCapturesPerHour,
    });

    api.on("message_received", async (event, context) => {
      try {
        const ctx = context as AutomationContext;
        if (!ctx || !matchesAutomationBinding(binding, nsParts.agent!, resolveAutomationContext(ctx))) return;
        const e = event as { content?: unknown };
        const text = typeof e.content === "string" ? e.content : "";
        if (!text) return;
        const decision = gate(text);
        if (!decision.ok) {
          log.debug?.(`auto-capture skipped (${decision.reason})`);
          return;
        }

        const out = await executeStore(
          {
            namespace,
            text,
            category: "episode",
            source: "auto-capture",
            importance: 0.4,
            confidence: 0.5,
            sourceSessionId: ctx.sessionKey,
          },
          {
            config: runtime.config,
            embedding: runtime.embedding,
            vectors: runtime.vectors,
          },
        );
        if (!out.ok) {
          log.warn?.(`auto-capture rejected by store pipeline (${out.code})`);
        } else {
          log.info?.("auto-captured memory episode", { id: out.record.id });
        }
      } catch (err) {
        recordRuntimeError(runtime, err);
        log.warn?.("auto-capture failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    log.info?.("auto-capture enabled (message_received)", {
      namespace: nsRaw,
      maxPerHour: config.automation.maxCapturesPerHour,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Bootstrap runner                                                           */
/* -------------------------------------------------------------------------- */

async function runBootstrap(runtime: PluginRuntime, log: PluginLogger): Promise<void> {
  try {
    const result = await bootstrapCollection(
      runtime.qdrant,
      runtime.config.embedding.dimensions,
    );
    runtime.bootstrap = { result, error: null };
    log.info?.("collection bootstrap complete", {
      collection: result.activeCollection,
      alias: runtime.qdrant.targetAlias,
      created: result.collectionCreated,
      alreadyCorrect: result.aliasAlreadyCorrect,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    runtime.bootstrap = { result: null, error: message };
    recordRuntimeError(runtime, err);
    log.error?.("collection bootstrap failed; plugin will run in degraded mode", {
      error: message,
    });
  }
}

export default plugin;
