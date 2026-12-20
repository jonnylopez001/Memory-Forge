/** Read-only lexical recall over live private conversations exposed by the host. */
import { createHash } from "node:crypto";
import type { SessionTranscriptCorpusEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { isSafeRecallText } from "./safety.js";
import { loadSessionsSdk, sessionEntryOptions, type SessionsSdk } from "./transcripts-sdk.js";

type HostSdk = NonNullable<Awaited<ReturnType<typeof loadSessionsSdk>>>;
export type RecallSdk = SessionsSdk & Pick<HostSdk, "loadMemorySearchSessionStore" | "statSessionEntry">;
type SessionRow = Awaited<ReturnType<RecallSdk["loadMemorySearchSessionStore"]>>["store"][string];

export type SessionRecallScope = {
  agentId: string;
  anchorSessionKey: string;
  sessionId?: string;
  guard(): void;
};

const MAX_SESSIONS = 20;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 2000;

function isPrivateKey(key: string, row: SessionRow, agentId: string): boolean {
  const prefix = `agent:${agentId.toLowerCase()}:`;
  const normalized = key.toLowerCase();
  if (!normalized.startsWith(prefix)) return false;
  const suffix = normalized.slice(prefix.length);
  if (suffix === "global" ||
      /(?:^|:)(?:group|channel|active-memory|cron|heartbeat|hook|node|subagent|incognito)(?::|$)/.test(suffix)) {
    return false;
  }
  const origin = row.delivery?.kind === "external" ? row.delivery.origin?.chatType : undefined;
  const types = [row.chatType, origin].filter((type) => type !== undefined);
  if (types.length) return types.every((type) => type === "direct");
  return !suffix.startsWith("explicit:") && /(?:^|:)(?:direct|dm):/.test(suffix);
}

function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

/**
 * Words that carry no topic on their own: common English function words,
 * contraction fragments, and the phrasing people use when asking to recall
 * something ("remember what we said earlier"). Without this, a line sharing
 * only "the" with the query was a hit.
 */
const STOP_WORDS = new Set([
  "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by",
  "can", "could", "did", "do", "does", "doing", "down", "during", "each", "few", "for", "from", "further",
  "had", "has", "have", "having", "he", "her", "here", "hers", "herself", "him", "himself", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "itself", "just", "me", "more", "most", "my", "myself",
  "no", "nor", "not", "now", "of", "off", "on", "once", "only", "or", "other", "our", "ours", "ourselves",
  "out", "over", "own", "same", "she", "should", "so", "some", "such",
  "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they",
  "this", "those", "through", "to", "too", "under", "until", "up", "very",
  "was", "we", "were", "what", "when", "where", "which", "while", "who", "whom", "why", "will", "with",
  "would", "you", "your", "yours", "yourself", "yourselves",
  // contraction fragments: don't, I'll, we're, I've, it's, I'd, I'm
  "don", "doesn", "didn", "isn", "wasn", "aren", "weren", "won", "wouldn", "couldn", "shouldn",
  "ll", "re", "ve", "d", "m", "s", "t",
  // recall phrasing
  "remember", "recall", "said", "say", "told", "tell", "talked", "talk", "mentioned", "mention",
  "earlier", "previously", "ago", "conversation", "chat",
]);

/** Query words that can identify a topic; single characters and stop words are dropped. */
function queryTerms(query: string): Set<string> {
  return new Set([...tokenize(query)].filter((term) => term.length > 1 && !STOP_WORDS.has(term)));
}

async function guardedRead<T>(guard: () => void, read: () => Promise<T>): Promise<T | null> {
  guard();
  try {
    return await read();
  } catch {
    return null;
  } finally {
    guard();
  }
}

export function createSessionRecall(
  hostConfig: unknown,
  getSdk: () => Promise<RecallSdk | null> = loadSessionsSdk,
) {
  async function inventory(scope: SessionRecallScope, requestedId?: string) {
    const { agentId, anchorSessionKey, guard } = scope;
    const sdk = await guardedRead(guard, getSdk);
    if (!sdk || !hostConfig || !anchorSessionKey ||
        typeof sdk.loadMemorySearchSessionStore !== "function" ||
        typeof sdk.statSessionEntry !== "function") return null;
    const corpus = await guardedRead(guard, () => sdk.listSessionTranscriptCorpusEntriesForAgent(agentId, {
      config: hostConfig, readOnly: true, includeRetainedSqlite: false, includeContentRevision: false,
    }));
    if (!corpus) return null;
    const candidates = corpus.filter((entry) =>
      entry.agentId === agentId && entry.sessionKind === "interactive" &&
      entry.artifactKind === "active-session" && entry.sessionKey &&
      !entry.generatedByCronRun && !entry.generatedByDreamingNarrative &&
      !/\.(?:checkpoint|reset|deleted)\./i.test(entry.sessionFile) &&
      /^[a-z0-9_-]+$/i.test(entry.sessionId) &&
      entry.sessionId !== scope.sessionId && entry.sessionKey !== anchorSessionKey &&
      (!requestedId || entry.sessionId === requestedId),
    ).sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)).slice(0, MAX_SESSIONS);
    if (!candidates.length) return null;

    const metadata = await guardedRead(guard, () => sdk.loadMemorySearchSessionStore(hostConfig, {
      agentId,
      sessionIds: [...new Set([...candidates.map((entry) => entry.sessionId), ...(scope.sessionId ? [scope.sessionId] : [])])],
      sessionKeys: [anchorSessionKey],
    }));
    if (!metadata) return null;
    const { store } = metadata;
    const anchor = Object.hasOwn(store, anchorSessionKey) ? store[anchorSessionKey] : undefined;
    if (!anchor || !anchor.sessionId) return null;
    const aliases = new Map<string, boolean>();
    for (const [key, row] of Object.entries(store)) {
      aliases.set(row.sessionId, aliases.get(row.sessionId) !== false && isPrivateKey(key, row, agentId));
    }
    if (!aliases.get(anchor.sessionId)) return null;
    const sessions = candidates.filter(({ sessionId, sessionKey }) =>
      sessionId !== anchor.sessionId && aliases.get(sessionId) && sessionKey &&
      Object.hasOwn(store, sessionKey) && store[sessionKey]?.sessionId === sessionId);
    return { sdk, sessions };
  }

  async function readSession(sdk: RecallSdk, entry: SessionTranscriptCorpusEntry, guard: () => void) {
    const options = sessionEntryOptions(entry);
    const stat = await guardedRead(guard, () => sdk.statSessionEntry(entry.sessionFile, options));
    if (!stat || !Number.isFinite(stat.size) || stat.size <= 0 || stat.size > MAX_SESSION_BYTES) return null;
    const transcript = await guardedRead(guard, () => sdk.buildSessionEntry(entry.sessionFile, options));
    if (!transcript || transcript.content.length > MAX_SESSION_BYTES) return null;
    return transcript;
  }

  function getLine(transcript: NonNullable<Awaited<ReturnType<typeof readSession>>>, line: string, index: number) {
    const provenance = transcript.lineProvenance[index];
    if (provenance?.originClass !== "owner") return null;
    const text = line.replace(/^User:\s*/, "").trim();
    if (!text || !isSafeRecallText(text)) return null;
    const digest = createHash("sha256").update(JSON.stringify([text, transcript.messageTimestampsMs[index]])).digest("hex");
    return { text, digest };
  }

  return {
    async search(scope: SessionRecallScope, query: string, limit: number) {
      const terms = queryTerms(query);
      if (!terms.size) return [];
      const found = await inventory(scope);
      if (!found) return [];
      const hits: Array<{ id: string; text: string; score: number }> = [];
      let remaining = MAX_LINES;
      for (const entry of found.sessions) {
        if (remaining === 0) break;
        const transcript = await readSession(found.sdk, entry, scope.guard);
        if (!transcript) continue;
        const lines = transcript.content.split("\n", remaining);
        remaining -= lines.length;
        lines.forEach((line, index) => {
          const message = getLine(transcript, line, index);
          if (!message) return;
          const tokens = tokenize(message.text);
          const score = [...terms].filter((term) => tokens.has(term)).length / terms.size;
          if (score > 0) hits.push({ id: `session:${entry.sessionId}:${index}:${message.digest}`, text: message.text, score });
        });
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, limit);
    },
    async get(scope: SessionRecallScope, id: string) {
      const match = /^session:([a-z0-9_-]+):(\d+):([a-f0-9]{64})$/i.exec(id);
      if (!match) return null;
      const [, sessionId, lineNumber, digest] = match;
      const index = Number(lineNumber);
      if (index >= MAX_LINES) return null;
      const found = await inventory(scope, sessionId);
      if (!found || !found.sessions.length) return null;
      const transcript = await readSession(found.sdk, found.sessions[0], scope.guard);
      if (!transcript) return null;
      const line = transcript.content.split("\n", index + 1)[index];
      const message = line === undefined ? null : getLine(transcript, line, index);
      return message?.digest === digest ? { text: message.text } : null;
    },
  };
}
