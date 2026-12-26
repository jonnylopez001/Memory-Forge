/** Caller-bound, read-only provider adapter. */
import { authorizeOwnerNamespace, type ForgeAudience } from "./authority.js";
import { canonicalizeNamespace, parseNamespace } from "./namespace.js";
import type { PluginConfig } from "./config.js";
import { createSessionRecall } from "./sessions.js";

/** Host-granted bounded recall pass for cross-conversation "Remember". */
export type ConversationRecallContext = {
  anchorSessionKey: string;
  scope: "same-agent-private";
  corpus: "sessions" | "configured";
};

type SessionAuthority = {
  kind: "session";
  sandboxed: boolean;
  audience?: ForgeAudience;
  sessionId?: string;
  conversationRecall?: ConversationRecallContext;
};

type Caller = {
  authority:
    | SessionAuthority
    | { kind: "operator"; scopes: readonly string[] }
    | { kind: "host"; operation: string };
  assertCurrent(): void;
  signal?: AbortSignal;
};

function sliceLines(text: string, from: number, count: number) {
  const lines = text.split("\n");
  const end = Math.min(from - 1 + count, lines.length);
  return {
    text: lines.slice(from - 1, end).join("\n"),
    from,
    lines: Math.max(0, end - from + 1),
    truncated: end < lines.length,
    ...(end < lines.length ? { nextFrom: end + 1 } : {}),
  };
}

export type ProviderBackend = {
  search(namespace: string, query: string, limit: number, minScore: number, guard: () => void, options?: BackendSearchOptions): Promise<BackendSearchRow[]>;
  get(namespace: string, id: string, guard: () => void): Promise<{ id: string; text: string } | null>;
  health(guard: () => void): Promise<ProviderHealth>;
};

export type BackendSearchOptions = {
  /** Search configured read-only legacy collections too. Defaults to true. */
  includeReadOnly?: boolean;
};

/** `origin` comes from the retrieval path that produced the row, never from record text. */
export type BackendSearchRow = {
  id: string;
  text: string;
  score: number;
  origin?: "forge" | "read-only";
  collection?: string;
};

/** Forge-internal search options. The host never passes these, so its view is unchanged. */
export type ForgeSearchOptions = BackendSearchOptions & {
  /** Attach `origin` (and `collection` for read-only hits) to each memory hit. */
  withOrigin?: boolean;
};

export type ProviderHealth = {
  status: "ready" | "degraded" | "unavailable";
  /** Operator-facing summary; must not contain raw errors, URLs, or cross-agent data. */
  message?: string;
};

const providerId = "memory-qdrant-forge";

/**
 * Namespace mappings are trusted operator configuration, never model input.
 *
 * The configured namespace is canonicalized against policy before use, so it
 * matches the namespace the write path actually stores under. An operator
 * namespace that cannot be canonicalized is dropped rather than used raw —
 * a mismatched filter would silently match nothing.
 */
export function createProviderRuntime(
  backend: ProviderBackend,
  namespaces: Readonly<Record<string, string>>,
  config?: Pick<PluginConfig, "scoping">,
  sessionRecall = createSessionRecall(undefined),
) {
  const canonicalNamespaces: Record<string, string> = {};
  for (const [agentId, raw] of Object.entries(namespaces)) {
    if (!config) {
      canonicalNamespaces[agentId] = raw;
      continue;
    }
    try {
      canonicalNamespaces[agentId] = canonicalizeNamespace(raw, config as PluginConfig);
    } catch {
      // Fail closed: an unusable operator namespace grants no access.
    }
  }
  return {
    async open({ agentId, context }: { agentId: string; context: Caller }) {
      let closed = false;
      const current = () => {
        if (closed || context.signal?.aborted) throw new Error("Memory access unavailable");
        context.assertCurrent();
      };
      const authorize = () => {
        current();
        const namespace = Object.hasOwn(canonicalNamespaces, agentId) ? canonicalNamespaces[agentId] : undefined;
        if (!namespace) throw new Error("Memory access denied");
        if (context.authority.kind === "operator") {
          if (!context.authority.scopes.includes("operator.read") && !context.authority.scopes.includes("operator.admin")) throw new Error("Memory access denied");
          try {
            if (parseNamespace(namespace).agent !== agentId) throw new Error();
          } catch {
            throw new Error("Memory access denied");
          }
          current();
        } else if (context.authority.kind === "session") {
          authorizeOwnerNamespace(agentId, context.authority.audience, namespace,
            { [agentId]: [namespace] }, current, context.authority.sandboxed);
        } else {
          throw new Error("Memory access denied");
        }
        return namespace;
      };
      current();
      const sessionScope = () => {
        const authority = context.authority;
        // Owner only: the host grants conversationRecall to any allowlisted direct chat.
        if (authority.kind !== "session" || authority.sandboxed !== false ||
            authority.audience?.kind !== "owner-private" || authority.audience.agentId !== agentId ||
            authority.conversationRecall?.scope !== "same-agent-private" ||
            authority.conversationRecall.corpus !== "sessions") return null;
        return { agentId, sessionId: authority.sessionId,
          anchorSessionKey: authority.conversationRecall.anchorSessionKey, guard: current };
      };
      return { provider: {
        capabilities: { sources: ["memory", "sessions"] as const, pagination: false, candidates: [] as const, projectFilter: false },
        async search(request: { query: string; maxResults?: number; minScore?: number; cursor?: string; sources?: ("memory" | "sessions")[]; activeProjectKeys?: readonly string[] }, options?: ForgeSearchOptions) {
          current();
          if (!request.query.trim() || request.query.length > 2000 || request.cursor || request.activeProjectKeys?.length) throw new Error("Unsupported memory search request");
          const sources = request.sources ?? ["memory"];
          if (sources.some(s => s !== "memory" && s !== "sessions")) throw new Error("Unsupported memory search request");
          const limit = request.maxResults ?? 5;
          const minScore = request.minScore ?? 0;
          if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error("Invalid memory search bounds");

          if (options?.includeReadOnly !== undefined && typeof options.includeReadOnly !== "boolean") throw new Error("Unsupported memory search request");
          const includeReadOnly = options?.includeReadOnly ?? true;

          const hits: Array<{ reference: { providerId: string; id: string }; excerpt: string; score: number; source: string; origin?: "forge" | "read-only"; collection?: string }> = [];

          if (sources.includes("memory")) {
            const namespace = authorize();
            const rows = await backend.search(namespace, request.query, limit, minScore, current, { includeReadOnly });
            current();
            for (const row of rows) {
              // Fail closed: a row without a known origin is treated as read-only, so it
              // is dropped when read-only sources were excluded and never labelled owned.
              const origin = row.origin === "forge" ? "forge" : "read-only";
              if (!includeReadOnly && origin !== "forge") continue;
              if (Number.isFinite(row.score) && row.score >= minScore) {
                hits.push({
                  reference: { providerId, id: row.id }, excerpt: row.text, score: row.score, source: "memory",
                  ...(options?.withOrigin ? { origin, ...(origin === "read-only" && row.collection ? { collection: row.collection } : {}) } : {}),
                });
              }
            }
          }

          const scope = sources.includes("sessions") ? sessionScope() : null;
          if (scope) {
            const sessionHits = await sessionRecall.search(scope, request.query, limit);
            current();
            for (const hit of sessionHits) {
              if (hit.score >= minScore) {
                hits.push({ reference: { providerId, id: hit.id }, excerpt: hit.text, score: hit.score, source: "session" });
              }
            }
          }

          // Each source arrives in its own relevance order (memory hits are
          // hybrid-ranked, so their scores are not monotonic). Merge by the
          // head score of each source without reordering within a source.
          const queues: (typeof hits)[] = [];
          for (const hit of hits) {
            const queue = queues.find((q) => q[0].source === hit.source);
            if (queue) queue.push(hit); else queues.push([hit]);
          }
          const merged: typeof hits = [];
          while (merged.length < limit) {
            let best: (typeof hits) | undefined;
            for (const queue of queues) {
              if (queue.length > 0 && (!best || queue[0].score > best[0].score)) best = queue;
            }
            if (!best) break;
            merged.push(best.shift()!);
          }
          return { hits: merged };
        },
        async get(request: { reference: { providerId: string; id: string; revision?: string; fragment?: string }; from?: number; lines?: number }) {
          current();
          if (request.reference.providerId !== providerId || request.reference.revision || request.reference.fragment) return { status: "not_found" as const };
          if ((request.from !== undefined && (!Number.isInteger(request.from) || request.from < 1)) || (request.lines !== undefined && (!Number.isInteger(request.lines) || request.lines < 1 || request.lines > 1000))) throw new Error("Invalid memory read bounds");
          const from = request.from ?? 1;
          const count = request.lines ?? 1000;

          if (request.reference.id.startsWith("session:")) {
            const scope = sessionScope();
            if (!scope) return { status: "not_found" as const };
            const message = await sessionRecall.get(scope, request.reference.id);
            current();
            if (!message) return { status: "not_found" as const };
            return { status: "ok" as const, reference: { providerId, id: request.reference.id }, ...sliceLines(message.text, from, count) };
          }

          const namespace = authorize();
          const row = await backend.get(namespace, request.reference.id, current);
          current();
          if (!row || row.id !== request.reference.id) return { status: "not_found" as const };
          return { status: "ok" as const, reference: { providerId, id: row.id }, ...sliceLines(row.text, from, count) };
        },
        async health() {
          current();
          const { status, message } = await backend.health(current);
          current();
          return message ? { status, message } : { status };
        },
        async close() { closed = true; },
      } };
    },
  };
}
