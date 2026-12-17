/** Caller-bound, read-only provider adapter. */
import { authorizeOwnerNamespace, type ForgeAudience } from "./authority.js";
import { canonicalizeNamespace, parseNamespace } from "./namespace.js";
import type { PluginConfig } from "./config.js";
import { searchSessionTranscripts, getSessionTranscriptMessage } from "./sessions.js";
import { resolveTranscriptsDir } from "./transcripts-sdk.js";

/** Host-granted bounded recall pass for cross-conversation "Remember". */
type ConversationRecallContext = {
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

/** Only a host-granted, same-agent-private, unsandboxed recall pass may read transcripts. */
function canRecallSessions(authority: Caller["authority"]): boolean {
  return (
    authority.kind === "session" &&
    authority.sandboxed === false &&
    authority.conversationRecall?.scope === "same-agent-private" &&
    authority.conversationRecall?.corpus === "sessions"
  );
}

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
  transcriptsDirResolver: (agentId: string) => Promise<string | null> = resolveTranscriptsDir,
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
        capabilities: { sources: ["memory", "sessions"] as const, pagination: false, candidates: [] as const, projectFilter: false },
        async search(request: { query: string; maxResults?: number; minScore?: number; cursor?: string; sources?: ("memory" | "sessions")[]; activeProjectKeys?: readonly string[] }) {
          current();
          if (!request.query.trim() || request.query.length > 2000 || request.cursor || request.activeProjectKeys?.length) throw new Error("Unsupported memory search request");
          const sources = request.sources ?? ["memory"];
          if (sources.some(s => s !== "memory" && s !== "sessions")) throw new Error("Unsupported memory search request");
          const limit = request.maxResults ?? 5;
          const minScore = request.minScore ?? 0;
          if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error("Invalid memory search bounds");

          const hits: Array<{ reference: { providerId: string; id: string }; excerpt: string; score: number; source: string }> = [];

          if (sources.includes("memory")) {
            const namespace = authorize();
            const rows = await backend.search(namespace, request.query, limit, minScore, current);
            current();
            for (const row of rows) {
              if (Number.isFinite(row.score) && row.score >= minScore) {
                hits.push({ reference: { providerId, id: row.id }, excerpt: row.text, score: row.score, source: "memory" });
              }
            }
          }

          if (sources.includes("sessions") && canRecallSessions(context.authority)) {
            const transcriptsDir = await transcriptsDirResolver(agentId);
            if (transcriptsDir) {
              const excludeSessionId = context.authority.kind === "session" ? context.authority.sessionId : undefined;
              const sessionHits = await searchSessionTranscripts(transcriptsDir, request.query, excludeSessionId, limit);
              current();
              for (const hit of sessionHits) {
                if (hit.score >= minScore) {
                  hits.push({ reference: { providerId, id: hit.id }, excerpt: hit.text, score: hit.score, source: "session" });
                }
              }
            }
          }

          hits.sort((a, b) => b.score - a.score);
          return { hits: hits.slice(0, limit) };
        },
        async get(request: { reference: { providerId: string; id: string; revision?: string; fragment?: string }; from?: number; lines?: number }) {
          current();
          if (request.reference.providerId !== providerId || request.reference.revision || request.reference.fragment) return { status: "not_found" as const };
          if ((request.from !== undefined && (!Number.isInteger(request.from) || request.from < 1)) || (request.lines !== undefined && (!Number.isInteger(request.lines) || request.lines < 1 || request.lines > 1000))) throw new Error("Invalid memory read bounds");
          const from = request.from ?? 1;
          const count = request.lines ?? 1000;

          if (request.reference.id.startsWith("session:")) {
            if (!canRecallSessions(context.authority)) return { status: "not_found" as const };
            const [, sessionId, messageId] = request.reference.id.split(":");
            if (!sessionId || !messageId) return { status: "not_found" as const };
            const transcriptsDir = await transcriptsDirResolver(agentId);
            if (!transcriptsDir) return { status: "not_found" as const };
            const message = await getSessionTranscriptMessage(transcriptsDir, sessionId, messageId);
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
          const status = await backend.health(current);
          current();
          return { status };
        },
        async close() { closed = true; },
      } };
    },
  };
}
