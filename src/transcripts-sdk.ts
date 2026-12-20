/**
 * The only place this plugin touches the host's `openclaw` package at
 * runtime. Resolved lazily via a dynamic import, guarded, and cached: when
 * the real host package is present (the only place this plugin actually
 * runs), it resolves; in any other environment (notably this repo's own
 * tests) it fails safely and session recall returns no hits when the SDK is unavailable.
 *
 * `openclaw` is a peer dependency, resolved by the host process that loads
 * this plugin — it is never installed in this repo's own node_modules, so a
 * real static import here would break `tsc`/`vitest` in this dev
 * environment. See host-sdk-ambient.d.ts for the ambient module declaration
 * that satisfies the type-checker for the dynamic import below without
 * making the module resolvable at runtime outside the real host.
 */
import { isSafeRecallText } from "./safety.js";

import type { SessionTranscriptCorpusEntry, SessionEntryOptions } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";

type HostSdk = typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions");

export type SessionsSdk = Pick<HostSdk, "listSessionTranscriptCorpusEntriesForAgent" | "buildSessionEntry">;

type SdkLogger = { warn?: (message: string) => void; info?: (message: string) => void };

/** Retry a failed SDK load at most this often, so one bad start does not disable recall until restart. */
export const SESSIONS_SDK_RETRY_MS = 60_000;

/**
 * Loads the host session SDK. A success is cached for the process. A failure
 * is cached for `retryMs` and then retried on the next call. The first failure
 * in a run of failures is logged once, so an unavailable SDK does not look
 * like "no matching sessions"; a later recovery is logged too.
 */
export function createSessionsSdkLoader(
  importSdk: () => Promise<Partial<HostSdk>> = () => import("openclaw/plugin-sdk/memory-core-host-engine-sessions"),
  options: { retryMs?: number; now?: () => number; logger?: () => SdkLogger | undefined } = {},
): () => Promise<HostSdk | null> {
  const { retryMs = SESSIONS_SDK_RETRY_MS, now = Date.now, logger = () => undefined } = options;
  let pending: Promise<HostSdk | null> | undefined;
  let failedAt: number | undefined;
  let warned = false;
  return () => {
    if (pending && (failedAt === undefined || now() - failedAt < retryMs)) return pending;
    failedAt = undefined;
    pending = importSdk()
      .then((sdk) => {
        if (typeof sdk.listSessionTranscriptCorpusEntriesForAgent !== "function" ||
            typeof sdk.buildSessionEntry !== "function") {
          throw new Error("required session functions are missing");
        }
        if (warned) logger()?.info?.("host session SDK available again; session recall restored");
        warned = false;
        return sdk as HostSdk;
      })
      .catch((err: unknown) => {
        failedAt = now();
        if (!warned) {
          warned = true;
          logger()?.warn?.(
            "host session SDK unavailable; session recall and transcript consolidation will return nothing " +
            `until it loads (retrying every ${Math.round(retryMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return null;
      });
    return pending;
  };
}

let sessionsSdkLogger: SdkLogger | undefined;

/** Called once at plugin registration so SDK load failures reach the Gateway log. */
export function setSessionsSdkLogger(logger: SdkLogger | undefined): void {
  sessionsSdkLogger = logger;
}

const defaultLoader = createSessionsSdkLoader(undefined, { logger: () => sessionsSdkLogger });

export function loadSessionsSdk(): Promise<HostSdk | null> {
  return defaultLoader();
}

export function sessionEntryOptions(entry: SessionTranscriptCorpusEntry): SessionEntryOptions {
  return {
    sessionKind: entry.sessionKind,
    sessionKey: entry.sessionKey,
    updatedAtMs: entry.updatedAtMs,
    storePath: entry.storePath,
    ...(entry.transcriptSource === "sqlite" ? { agentId: entry.agentId, sessionId: entry.sessionId } : {}),
  };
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
      built = await host.buildSessionEntry(entry.sessionFile, sessionEntryOptions(entry));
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
