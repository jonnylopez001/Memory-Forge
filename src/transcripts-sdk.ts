/**
 * The only place this plugin touches the host's `openclaw` package at
 * runtime. Resolved lazily via a dynamic import, guarded, and cached: when
 * the real host package is present (the only place this plugin actually
 * runs), it resolves; in any other environment (notably this repo's own
 * tests) it fails safely and session recall just returns no hits instead
 * of crashing or lying about the capability.
 *
 * `openclaw` is a peer dependency, resolved by the host process that loads
 * this plugin — it is never installed in this repo's own node_modules, so a
 * real static import here would break `tsc`/`vitest` in this dev
 * environment. See host-sdk-ambient.d.ts for the ambient module declaration
 * that satisfies the type-checker for the dynamic import below without
 * making the module resolvable at runtime outside the real host.
 */
import { isSafeRecallText } from "./safety.js";

type Resolver = (agentId: string) => string;

let cachedResolver: Resolver | null | undefined;

async function loadResolver(): Promise<Resolver | null> {
  if (cachedResolver !== undefined) return cachedResolver;
  let resolved: Resolver | null;
  try {
    const mod = await import("openclaw/plugin-sdk/memory-host-core");
    resolved = mod.resolveSessionTranscriptsDirForAgent;
  } catch {
    resolved = null;
  }
  cachedResolver = resolved;
  return resolved;
}

/** Null when the host SDK isn't resolvable or the agent id is invalid — never throws. */
export async function resolveTranscriptsDir(agentId: string): Promise<string | null> {
  const resolver = await loadResolver();
  if (!resolver) return null;
  try {
    return resolver(agentId);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Owner transcript lines for consolidation                                   */
/* -------------------------------------------------------------------------- */

export type SessionsSdk = Pick<
  typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions"),
  "listSessionTranscriptCorpusEntriesForAgent" | "buildSessionEntry"
>;

let cachedSessionsSdk: SessionsSdk | null | undefined;

/**
 * The host's memory session SDK reads live transcripts from whatever store
 * the host uses (SQLite on current hosts), which a file scan cannot. It is a
 * host-private subpath, so a refused or changed import degrades to null.
 */
async function loadSessionsSdk(): Promise<SessionsSdk | null> {
  if (cachedSessionsSdk !== undefined) return cachedSessionsSdk;
  try {
    const mod = await import("openclaw/plugin-sdk/memory-core-host-engine-sessions");
    cachedSessionsSdk =
      typeof mod.listSessionTranscriptCorpusEntriesForAgent === "function" &&
      typeof mod.buildSessionEntry === "function"
        ? mod
        : null;
  } catch {
    cachedSessionsSdk = null;
  }
  return cachedSessionsSdk;
}

export type OwnerTranscriptLine = {
  sessionId: string;
  text: string;
  observedAt: number;
};

export type OwnerTranscriptBatch =
  | { available: false; reason: string }
  | {
      available: true;
      lines: OwnerTranscriptLine[];
      /** Per-session high-water marks (epoch ms) to persist after a successful apply. */
      checkpoints: Record<string, number>;
    };

export type OwnerTranscriptBudget = {
  maxSessions: number;
  maxLines: number;
  maxLineChars: number;
  /** Lines containing any marker are dropped (injected recall context, trigger tokens). */
  excludeMarkers: readonly string[];
};

const OWNER_LINE_PREFIX = /^User:\s*/;

/**
 * New owner-authored lines from the agent's interactive sessions since each
 * session's checkpoint, oldest first within a session. Cron, heartbeat,
 * subagent and dreaming transcripts are skipped, and so is every line the
 * host does not attribute to the owner (assistant, tool, other senders).
 */
export async function loadOwnerTranscriptLines(
  agentId: string,
  checkpoints: Readonly<Record<string, number>>,
  budget: OwnerTranscriptBudget,
  sdk?: SessionsSdk | null,
): Promise<OwnerTranscriptBatch> {
  const host = sdk === undefined ? await loadSessionsSdk() : sdk;
  if (!host) return { available: false, reason: "host session SDK unavailable" };

  let corpus;
  try {
    corpus = await host.listSessionTranscriptCorpusEntriesForAgent(agentId, {
      includeRetainedSqlite: false,
      includeContentRevision: false,
      readOnly: true,
    });
  } catch (err) {
    return { available: false, reason: `session listing failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  const eligible = corpus
    .filter((entry) =>
      entry.agentId === agentId &&
      entry.sessionKind === "interactive" &&
      entry.artifactKind === "active-session" &&
      !entry.generatedByCronRun &&
      !entry.generatedByDreamingNarrative &&
      !/\.checkpoint\./i.test(entry.sessionFile) &&
      (entry.updatedAtMs === undefined || entry.updatedAtMs > (checkpoints[entry.sessionId] ?? 0)))
    .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    .slice(0, budget.maxSessions);

  // Keep marks only for sessions that still exist, so the state file stays bounded.
  const liveIds = new Set(corpus.map((entry) => entry.sessionId));
  const nextCheckpoints: Record<string, number> = {};
  for (const [sessionId, mark] of Object.entries(checkpoints)) {
    if (liveIds.has(sessionId)) nextCheckpoints[sessionId] = mark;
  }

  const lines: OwnerTranscriptLine[] = [];
  sessions: for (const entry of eligible) {
    let built;
    try {
      built = await host.buildSessionEntry(entry.sessionFile, {
        sessionKind: "interactive",
        ...(entry.transcriptSource === "sqlite" ? { agentId: entry.agentId, sessionId: entry.sessionId } : {}),
        ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
        ...(entry.storePath ? { storePath: entry.storePath } : {}),
        ...(entry.updatedAtMs !== undefined ? { updatedAtMs: entry.updatedAtMs } : {}),
      });
    } catch {
      continue;
    }
    if (!built) continue;
    const since = checkpoints[entry.sessionId] ?? 0;
    const contentLines = built.content.split("\n");
    for (let i = 0; i < contentLines.length; i += 1) {
      const provenance = built.lineProvenance[i];
      if (provenance?.originClass !== "owner") continue;
      const observedAt = built.messageTimestampsMs[i] || provenance.observedAt || 0;
      if (observedAt <= since) continue;
      if (lines.length >= budget.maxLines) break sessions;
      // Lines older than the mark are consumed even when screened out below.
      nextCheckpoints[entry.sessionId] = Math.max(nextCheckpoints[entry.sessionId] ?? 0, observedAt);
      const text = contentLines[i]!.replace(OWNER_LINE_PREFIX, "").trim();
      if (!text || budget.excludeMarkers.some((marker) => text.includes(marker))) continue;
      if (!isSafeRecallText(text)) continue;
      lines.push({ sessionId: entry.sessionId, text: text.slice(0, budget.maxLineChars), observedAt });
    }
  }
  return { available: true, lines, checkpoints: nextCheckpoints };
}
