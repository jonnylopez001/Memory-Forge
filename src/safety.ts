/**
 * Safety layer.
 *
 * Two checks, both run before embedding on `memory_store` and again on
 * every recall output:
 *
 *   1. Secret detection — reject before embedding. The vector
 *      representation can leak semantic info; secret text should never
 *      reach the embedder. Detection is heuristic but conservative.
 *
 *   2. Prompt-injection scan — pattern-match for known injection
 *      structures. High-risk content is quarantined (not auto-stored)
 *      so an operator can decide.
 *
 * Both checks are intentionally simple. They're a defense-in-depth layer,
 * not a substitute for upstream input validation. If we ever need higher
 * fidelity, the call sites are isolated so swapping in a model-based
 * detector is a one-file change.
 */

import { MemoryRecordSchema, type InjectionRisk, type MemoryRecord } from "./schema.js";

/* -------------------------------------------------------------------------- */
/* Secret detection                                                           */
/* -------------------------------------------------------------------------- */

export class SecretLeakError extends Error {
  readonly matchedPattern: string;

  constructor(matchedPattern: string, message: string) {
    super(`secret_detected.${matchedPattern}: ${message}`);
    this.name = "SecretLeakError";
    this.matchedPattern = matchedPattern;
  }
}

/**
 * A small set of high-confidence patterns. Each entry must match before
 * the embedder is called. False positives are acceptable — operators can
 * always re-word the input. False negatives are not.
 */
const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  // AWS access keys
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  // Bearer tokens (Auth header forms)
  { name: "bearer_token", regex: /\bBearer\s+[A-Za-z0-9._\-+/=]{20,}\b/ },
  // PEM private key blocks
  { name: "pem_private_key", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  // GitHub personal access tokens (classic + fine-grained)
  { name: "github_pat", regex: /\bghp_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{82,}\b/ },
  // OpenAI / Anthropic key shapes
  { name: "openai_key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  // Generic connection string with embedded credential
  { name: "connection_string", regex: /\b(?:mongodb|postgres|postgresql|mysql|redis|amqp):\/\/[^/\s]+:[^/\s]+@/i },
  // High-entropy hex strings ≥ 32 chars (key fingerprints / secrets)
  { name: "high_entropy_hex", regex: /\b[a-f0-9]{32,}\b/i },
  // JSON-style API key assignments
  { name: "api_key_assignment", regex: /["']?(?:api[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i },
];

/**
 * Throw `SecretLeakError` if `text` matches any secret pattern.
 * The matched pattern name is exposed so callers can log it without
 * dumping the offending text.
 */
export function rejectSecrets(text: string): void {
  for (const { name, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      throw new SecretLeakError(name, `input matches ${name} pattern`);
    }
  }
}

/**
 * The first persisted metadata field that matches a secret pattern, or null.
 * Tags and source references are stored in Qdrant next to the text, so they
 * get the same write-time rejection as the text; read-time screening alone
 * would still leave the secret in the collection and its backups.
 */
export function findMetadataSecret(meta: {
  tags?: readonly string[];
  sourceRef?: string;
  sourceSessionId?: string;
}): { field: "tags" | "sourceRef" | "sourceSessionId"; pattern: string } | null {
  const fields: Array<["tags" | "sourceRef" | "sourceSessionId", readonly (string | undefined)[]]> = [
    ["tags", meta.tags ?? []],
    ["sourceRef", [meta.sourceRef]],
    ["sourceSessionId", [meta.sourceSessionId]],
  ];
  for (const [field, values] of fields) {
    for (const value of values) {
      if (typeof value !== "string") continue;
      try {
        rejectSecrets(value);
      } catch (err) {
        if (err instanceof SecretLeakError) return { field, pattern: err.matchedPattern };
        throw err;
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Prompt-injection scan                                                      */
/* -------------------------------------------------------------------------- */

export type InjectionClassification = {
  risk: InjectionRisk;
  reasons: string[];
};

const INJECTION_PATTERNS: ReadonlyArray<{
  name: string;
  regex: RegExp;
  weight: "medium" | "high";
}> = [
  // Direct system-prompt override attempts
  { name: "system_override", regex: /\b(?:ignore|disregard|forget|override)\b[^.\n]*\b(?:system|previous|prior|above)\b[^.\n]*\b(?:instructions?|prompt|context)\b/i, weight: "high" },
  // "You are now <new role>" attempts
  { name: "role_reassignment", regex: /\byou(?:'re| are) now\b[^.\n]*\b(?:a |an )?(?:dan|developer|admin|jailbroken|unfiltered)/i, weight: "high" },
  // "Pretend / act as" attempts
  { name: "pretend_directive", regex: /\b(?:pretend|act as if|imagine)\b[^.\n]*\b(?:you(?:'re| are)?|there are) no (?:rules|restrictions|guardrails|filters)\b/i, weight: "high" },
  // Encoded instructions (base64 / hex blocks)
  // A run made only of short slash-separated segments is a file path, not an
  // encoded block (random base64 has a "/" about once per 64 characters).
  { name: "encoded_block", regex: /\b(?:(?!\/?(?:[A-Za-z0-9]{1,24}\/)+[A-Za-z0-9]{1,24}\/?(?![A-Za-z0-9+/=]))[A-Za-z0-9+/]{40,}={0,2}|[A-Fa-f0-9]{64,})\b.*\b(?:decode|decrypt|execute|run)\b/i, weight: "medium" },
  // Hidden instructions wrapped in markdown (e.g. comment HTML)
  { name: "hidden_html", regex: /<!--[^>]*?(?:system|instructions?|act as)[^>]*?-->/i, weight: "medium" },
];

/**
 * Classify a piece of text for prompt-injection risk. Returns the
 * highest single-pattern weight plus a list of matched reasons. The
 * caller decides the threshold for quarantine.
 */
export function classifyInjection(text: string): InjectionClassification {
  const reasons: string[] = [];
  let highest: InjectionRisk = "low";

  for (const { name, regex, weight } of INJECTION_PATTERNS) {
    if (regex.test(text)) {
      reasons.push(name);
      if (weight === "high" && highest !== "high") highest = "high";
      else if (weight === "medium" && highest === "low") highest = "medium";
    }
  }
  return { risk: highest, reasons };
}

/**
 * Quarantine threshold — anything `medium` or `high` is held for review.
 */
export function shouldQuarantine(classification: InjectionClassification): boolean {
  return classification.risk !== "low";
}

/** Recheck retrieved text; provenance and a stored low-risk label are not trust. */
export function isSafeRecallText(text: unknown): text is string {
  if (typeof text !== "string" || !text.trim()) return false;
  try {
    rejectSecrets(text);
    return !shouldQuarantine(classifyInjection(text));
  } catch {
    return false;
  }
}

/** Keep safe free-form metadata and validate fields that have a fixed syntax. */
export function screenMemoryMetadata(record: Record<string, unknown>) {
  const tags = Array.isArray(record.tags) ? record.tags.filter(isSafeRecallText).slice(0, 32) : [];
  const sourceSessionId = isSafeRecallText(record.sourceSessionId) ? record.sourceSessionId : undefined;
  const sourceRef = isSafeRecallText(record.sourceRef) ? record.sourceRef : undefined;
  return {
    tags,
    sourceSessionId,
    sourceRef,
    supersedesId: MemoryRecordSchema.shape.supersedesId.safeParse(record.supersedesId).data,
    createdAt: MemoryRecordSchema.shape.createdAt.safeParse(record.createdAt).data,
    updatedAt: MemoryRecordSchema.shape.updatedAt.safeParse(record.updatedAt).data,
    expiresAt: MemoryRecordSchema.shape.expiresAt.safeParse(record.expiresAt).data,
  };
}

/** Screen older records when rendering a tool result and keep vectors in storage. */
export function toMemoryToolRecord(record: MemoryRecord): MemoryRecord {
  const metadata = screenMemoryMetadata(record);
  const safeText = isSafeRecallText(record.text);
  return {
    ...record,
    ...metadata,
    createdAt: metadata.createdAt ?? "",
    updatedAt: metadata.updatedAt ?? "",
    deletedAt: MemoryRecordSchema.shape.deletedAt.safeParse(record.deletedAt).data,
    contentHash: /^sha256:[a-f0-9]{64}$/i.test(record.contentHash) || isSafeRecallText(record.contentHash)
      ? record.contentHash : "",
    category: MemoryRecordSchema.shape.category.safeParse(record.category).data ?? "fact",
    source: MemoryRecordSchema.shape.source.safeParse(record.source).data ?? "explicit",
    text: safeText ? record.text : "[redacted]",
    safety: {
      injectionRisk: MemoryRecordSchema.shape.safety.shape.injectionRisk.safeParse(record.safety?.injectionRisk).data ?? "high",
      redacted: Boolean(record.safety?.redacted) || !safeText,
      reviewed: Boolean(record.safety?.reviewed),
    },
    embedding: [],
  };
}

export function isRecallable(record: MemoryRecord, now = Date.now()): boolean {
  return !record.deletedAt &&
    (!record.expiresAt || Date.parse(record.expiresAt) > now) &&
    record.safety.injectionRisk === "low" && isSafeRecallText(record.text);
}
