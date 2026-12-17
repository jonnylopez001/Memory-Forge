/**
 * Ephemeral, per-query lexical search over one agent's own session transcript
 * files, for the host's cross-conversation "Remember" recall pass.
 *
 * Deliberately not persisted or embedded: every call re-reads the raw
 * transcript files directly and never writes anything to Qdrant or any other
 * store. This keeps transcript content inside the host's own file-level
 * trust boundary instead of copying it into a second store with its own
 * retention/access model.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import { isSafeRecallText } from "./safety.js";

const zstdDecompressAsync = promisify(zstdDecompress);

export type SessionTranscriptHit = {
  id: string;
  sessionId: string;
  messageId: string;
  timestamp: string;
  role: "user" | "assistant";
  text: string;
  score: number;
};

/** Resource budget: a cross-conversation recall pass must stay cheap per query. */
const MAX_FILES_SCANNED = 20;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES_SCANNED = 2000;

type TranscriptFile = { path: string; sessionId: string; mtimeMs: number };

/**
 * Live transcript files only: `<uuid>.jsonl` or `<uuid>.jsonl.zst`. A
 * `.deleted.<timestamp>...` suffix marks history the user explicitly
 * discarded — never resurface it. A `.reset.<timestamp>` suffix marks a
 * superseded pre-reset file with no reliable way from here to tell whether
 * its content is still "the same conversation" from the user's point of
 * view, so it is excluded too rather than guessed at.
 */
async function listLiveTranscriptFiles(dir: string): Promise<TranscriptFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files: TranscriptFile[] = [];
  for (const name of names) {
    const match = /^([0-9a-f-]{36})\.jsonl(\.zst)?$/i.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try {
      const st = await stat(path);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      files.push({ path, sessionId: match[1], mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }
  return files;
}

async function readTranscriptLines(path: string): Promise<string[]> {
  const buf = await readFile(path);
  const raw = path.endsWith(".zst") ? await zstdDecompressAsync(buf) : buf;
  return raw.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" && block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

/** Plain lexical overlap, not BM25 — this path is explicitly lexical-only (never embedded). */
function lexicalOverlapScore(queryTerms: Set<string>, text: string): number {
  if (queryTerms.size === 0) return 0;
  const textTerms = tokenize(text);
  if (textTerms.size === 0) return 0;
  let overlap = 0;
  for (const term of queryTerms) if (textTerms.has(term)) overlap += 1;
  return overlap / queryTerms.size;
}

type TranscriptEvent = {
  type?: string;
  id?: string;
  timestamp?: string;
  message?: { role?: string; content?: unknown };
};

function parseEvent(line: string): TranscriptEvent | null {
  try {
    return JSON.parse(line) as TranscriptEvent;
  } catch {
    return null;
  }
}

/**
 * Scans the given agent's transcript directory for messages that overlap
 * the query, excluding `excludeSessionId` (the caller's own live session —
 * the point of cross-conversation recall is *other* conversations) and
 * re-screening every candidate through the same secret/injection checks as
 * every other recall path in this plugin before it can ever be returned.
 */
export async function searchSessionTranscripts(
  transcriptsDir: string,
  query: string,
  excludeSessionId: string | undefined,
  limit: number,
): Promise<SessionTranscriptHit[]> {
  const queryTerms = tokenize(query);
  if (queryTerms.size === 0) return [];
  const files = (await listLiveTranscriptFiles(transcriptsDir))
    .filter((f) => f.sessionId !== excludeSessionId)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_FILES_SCANNED);

  const hits: SessionTranscriptHit[] = [];
  let scanned = 0;
  outer: for (const file of files) {
    let lines: string[];
    try {
      lines = await readTranscriptLines(file.path);
    } catch {
      continue;
    }
    for (const line of lines) {
      if (scanned >= MAX_MESSAGES_SCANNED) break outer;
      const event = parseEvent(line);
      if (event?.type !== "message") continue;
      const role = event.message?.role;
      if (role !== "user" && role !== "assistant") continue;
      scanned += 1;
      const text = extractMessageText(event.message?.content).trim();
      if (!text || !isSafeRecallText(text)) continue;
      const score = lexicalOverlapScore(queryTerms, text);
      if (score <= 0) continue;
      hits.push({
        id: `session:${file.sessionId}:${event.id}`,
        sessionId: file.sessionId,
        messageId: event.id ?? "",
        timestamp: event.timestamp ?? "",
        role,
        text,
        score,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

/** Resolves one message by session+message id, for the provider's `get()` follow-up. */
export async function getSessionTranscriptMessage(
  transcriptsDir: string,
  sessionId: string,
  messageId: string,
): Promise<{ text: string; timestamp: string } | null> {
  const file = (await listLiveTranscriptFiles(transcriptsDir)).find((f) => f.sessionId === sessionId);
  if (!file) return null;
  let lines: string[];
  try {
    lines = await readTranscriptLines(file.path);
  } catch {
    return null;
  }
  for (const line of lines) {
    const event = parseEvent(line);
    if (event?.type === "message" && event.id === messageId) {
      const text = extractMessageText(event.message?.content).trim();
      if (!text || !isSafeRecallText(text)) return null;
      return { text, timestamp: event.timestamp ?? "" };
    }
  }
  return null;
}
