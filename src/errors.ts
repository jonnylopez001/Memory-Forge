/**
 * Plugin error types.
 *
 * One class per integration surface so callers can branch on `instanceof`
 * without parsing strings. The wrapper modules (qdrant.ts, embeddings.ts)
 * throw these; the index.ts / tool handlers translate them to user-facing
 * messages without leaking raw provider error text.
 *
 * Phase 1c scope. Add `ConfigurationError` here if a Phase 2 surface needs
 * a distinct failure mode (e.g. namespace policy violation).
 */

export class EmbeddingError extends Error {
  readonly operation: string;

  constructor(operation: string, message: string) {
    super(`embedding.${operation}: ${message}`);
    this.name = "EmbeddingError";
    this.operation = operation;
  }
}

export class ToolError extends Error {
  readonly tool: string;
  readonly code: string;

  constructor(tool: string, code: string, message: string) {
    super(`${tool}: ${message}`);
    this.name = "ToolError";
    this.tool = tool;
    this.code = code;
  }
}
