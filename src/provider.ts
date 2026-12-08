/** Caller-bound, read-only provider adapter. */
import { authorizeOwnerNamespace, type ForgeAudience } from "./authority.js";
import { canonicalizeNamespace, parseNamespace } from "./namespace.js";
import type { PluginConfig } from "./config.js";

type Caller = {
  authority:
    | { kind: "session"; sandboxed: boolean; audience?: ForgeAudience }
    | { kind: "operator"; scopes: readonly string[] }
    | { kind: "host"; operation: string };
  assertCurrent(): void;
  signal?: AbortSignal;
};

export type ProviderBackend = {
  search(namespace: string, query: string, limit: number, minScore: number, guard: () => void): Promise<Array<{ id: string; text: string; score: number }>>;
  get(namespace: string, id: string, guard: () => void): Promise<{ id: string; text: string } | null>;
  health(guard: () => void): Promise<"ready" | "degraded" | "unavailable">;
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
      return { provider: {
        capabilities: { sources: ["memory"] as const, pagination: false, candidates: [] as const, projectFilter: false },
        async search(request: { query: string; maxResults?: number; minScore?: number; cursor?: string; sources?: ("memory" | "sessions")[]; activeProjectKeys?: readonly string[] }) {
          const namespace = authorize();
          if (!request.query.trim() || request.query.length > 2000 || request.cursor || request.activeProjectKeys?.length || request.sources?.some(s => s !== "memory")) throw new Error("Unsupported memory search request");
          const limit = request.maxResults ?? 5;
          const minScore = request.minScore ?? 0;
          if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error("Invalid memory search bounds");
          const rows = await backend.search(namespace, request.query, limit, minScore, current);
          current();
          return { hits: rows.filter(row => Number.isFinite(row.score) && row.score >= minScore).slice(0, limit).map(row => ({ reference: { providerId, id: row.id }, excerpt: row.text, score: row.score, source: "memory" })) };
        },
        async get(request: { reference: { providerId: string; id: string; revision?: string; fragment?: string }; from?: number; lines?: number }) {
          const namespace = authorize();
          if (request.reference.providerId !== providerId || request.reference.revision || request.reference.fragment) return { status: "not_found" as const };
          if ((request.from !== undefined && (!Number.isInteger(request.from) || request.from < 1)) || (request.lines !== undefined && (!Number.isInteger(request.lines) || request.lines < 1 || request.lines > 1000))) throw new Error("Invalid memory read bounds");
          const row = await backend.get(namespace, request.reference.id, current);
          current();
          if (!row || row.id !== request.reference.id) return { status: "not_found" as const };
          const lines = row.text.split("\n");
          const from = request.from ?? 1;
          const count = request.lines ?? 1000;
          const end = Math.min(from - 1 + count, lines.length);
          return { status: "ok" as const, reference: { providerId, id: row.id }, text: lines.slice(from - 1, end).join("\n"), from, lines: Math.max(0, end - from + 1), truncated: end < lines.length, ...(end < lines.length ? { nextFrom: end + 1 } : {}) };
        },
        async health() {
          current();
          const status = await backend.health(current);
          current();
          return { status };
        },
        async close() { closed = true; },
      } };
    },
  };
}
