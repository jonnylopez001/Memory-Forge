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

let sessionsSdk: Promise<HostSdk | null> | undefined;

export function loadSessionsSdk(): Promise<HostSdk | null> {
  return sessionsSdk ??= import("openclaw/plugin-sdk/memory-core-host-engine-sessions")
    .then((sdk) => typeof sdk.listSessionTranscriptCorpusEntriesForAgent === "function" &&
      typeof sdk.buildSessionEntry === "function" ? sdk : null)
    .catch(() => null);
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
