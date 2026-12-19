/**
 * Ambient declarations for the host plugin-sdk helpers this plugin
 * dynamically imports at runtime (see transcripts-sdk.ts). `openclaw` is a
 * peer dependency, resolved by the host process that loads this plugin — it
 * is never installed in this repo's own node_modules, so a real module
 * resolution here would break `tsc`/`vitest` in this dev environment.
 *
 * This file must have no top-level import/export of its own: that is what
 * makes TypeScript treat `declare module "..."` below as declaring a new
 * ambient module rather than augmenting an existing (and in this repo,
 * unresolvable) one.
 */
/**
 * Host-private memory session SDK (listed in the host's private-local-only
 * subpaths). Only the fields Forge reads are declared; the host may
 * change this surface without notice, so every caller is guarded.
 */
declare module "openclaw/plugin-sdk/memory-core-host-engine-sessions" {
  type SessionKind = "interactive" | "cron" | "heartbeat" | "subagent" | "unknown";
  export type SessionTranscriptCorpusEntry = {
    agentId: string;
    sessionFile: string;
    sessionId: string;
    artifactKind: "active-session" | "retained-session" | "archive-artifact";
    sessionKey?: string;
    storePath?: string;
    transcriptSource?: "sqlite";
    updatedAtMs?: number;
    generatedByDreamingNarrative?: boolean;
    generatedByCronRun?: boolean;
    sessionKind?: SessionKind;
  };
  export function listSessionTranscriptCorpusEntriesForAgent(
    agentId: string,
    options?: { config?: unknown; includeRetainedSqlite?: boolean; includeContentRevision?: boolean; readOnly?: boolean },
  ): Promise<SessionTranscriptCorpusEntry[]>;
  export type SessionEntryOptions = {
    sessionKind?: SessionKind;
    sessionKey?: string;
    agentId?: string;
    sessionId?: string;
    storePath?: string;
    updatedAtMs?: number;
  };
  export function loadMemorySearchSessionStore(
    config: unknown,
    selection: { agentId: string; sessionIds: string[]; sessionKeys: string[] },
  ): Promise<{ store: Record<string, {
    sessionId: string;
    chatType?: string;
    delivery?: { kind: string; origin?: { chatType?: string } };
  }> }>;
  export function statSessionEntry(path: string, options?: SessionEntryOptions): Promise<{ size: number } | null>;
  export function buildSessionEntry(
    absPath: string,
    options?: SessionEntryOptions,
  ): Promise<{
    content: string;
    messageTimestampsMs: number[];
    lineProvenance: Array<{
      originClass: "owner" | "agent" | "untrusted" | "system";
      sessionKind: SessionKind;
      observedAt: number;
    }>;
  } | null>;
}
