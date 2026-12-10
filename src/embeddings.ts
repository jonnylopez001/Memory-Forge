/**
 * Embedding provider interface + Ollama implementation.
 *
 * Phase 1c scope:
 *   - `EmbeddingProvider` interface (model-agnostic; OpenAI-compatible impl
 *     is a Phase 4+ addition).
 *   - Ollama implementation hitting `/api/embeddings` over fetch.
 *   - Strict output-shape validation (4096-dim Cosine per the project default)
 *     so misconfigured providers fail loud at boot, not during a recall.
 *
 * The interface is intentionally minimal: embed, optionally batch, ping. The
 * unit is "an array of floats of length `dimensions`". Vector normalization
 * is Qdrant's job (Cosine), so we don't normalize here.
 */

import { EmbeddingError } from "./errors.js";
import type { PluginConfig } from "./config.js";

/* -------------------------------------------------------------------------- */
/* Interface                                                                  */
/* -------------------------------------------------------------------------- */

export type EmbeddingRequest = {
  /** Text to embed. Single string is the common case; arrays are batched. */
  input: string | string[];
  /** Optional model override; defaults to the provider's configured model. */
  model?: string;
};

export type EmbeddingResponse = {
  /** One vector per input string, in the same order. */
  vectors: number[][];
  /** Model that produced the vectors (for provenance). */
  model: string;
  /** Wall-clock latency in ms. */
  latencyMs: number;
};

export type EmbeddingHealth = {
  ok: boolean;
  /** Provider name (e.g. "ollama"). */
  provider: string;
  /** Model name (e.g. "qwen3-embedding:8b"). */
  model: string;
  /** Latency of the probe, in ms. */
  latencyMs: number;
  /** Error message when not ok. */
  error?: string;
};

export interface EmbeddingProvider {
  /** Human-readable name for status output. */
  readonly name: string;
  /** Model this provider is configured to use. */
  readonly model: string;
  /** Vector dimensions this provider produces. */
  readonly dimensions: number;
  /** Embed one or more strings. Throws EmbeddingError on failure. */
  embed(req: EmbeddingRequest): Promise<EmbeddingResponse>;
  /** Lightweight liveness probe. Never throws. */
  ping(): Promise<EmbeddingHealth>;
}

/* -------------------------------------------------------------------------- */
/* Ollama implementation                                                      */
/* -------------------------------------------------------------------------- */

export type OllamaFetch = typeof fetch;

export type OllamaOptions = {
  /** Inject a fetch impl (tests). */
  fetchImpl?: OllamaFetch;
  /** Per-request timeout, in ms. Defaults to the configured embedding timeout. */
  timeoutMs?: number;
};

/**
 * Ollama embedding client. Calls `/api/embeddings` for each input; we
 * internally batch by issuing parallel requests so the provider can keep
 * its single-string contract simple. Ollama's `/api/embed` accepts a batch
 * but the per-input contract is friendlier for Phase 2's recall hot path.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly name = "ollama";
  readonly model: string;
  readonly dimensions: number;
  private readonly baseUrl: string;
  private readonly fetchImpl: OllamaFetch;
  private readonly timeoutMs: number;

  constructor(config: PluginConfig, options: OllamaOptions = {}) {
    const e = config.embedding;
    if (e.provider !== "ollama") {
      throw new EmbeddingError(
        "constructor",
        `OllamaEmbeddingProvider cannot serve provider="${e.provider}"`,
      );
    }
    const url = new URL(e.baseUrl);
    const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
      throw new EmbeddingError(
        "constructor",
        "Ollama embedding URLs must use HTTPS for non-loopback destinations",
      );
    }
    this.baseUrl = e.baseUrl.replace(/\/+$/, "");
    this.model = e.model;
    this.dimensions = e.dimensions;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? e.timeoutMs;
  }

  async embed(req: EmbeddingRequest): Promise<EmbeddingResponse> {
    const inputs = Array.isArray(req.input) ? req.input : [req.input];
    if (inputs.length === 0) {
      return { vectors: [], model: this.model, latencyMs: 0 };
    }
    const model = req.model ?? this.model;
    const started = Date.now();

    const results = await Promise.all(
      inputs.map((text) => this.embedOne(text, model)),
    );

    return {
      vectors: results,
      model,
      latencyMs: Date.now() - started,
    };
  }

  async ping(): Promise<EmbeddingHealth> {
    const started = Date.now();
    try {
      // Tags endpoint is the cheapest liveness probe; works even when no
      // model is downloaded yet.
      const res = await this.fetchWithTimeout(
        `${this.baseUrl}/api/tags`,
        { method: "GET" },
        async (response) => ({ ok: response.ok, status: response.status }),
      );
      if (!res.ok) {
        return {
          ok: false,
          provider: this.name,
          model: this.model,
          latencyMs: Date.now() - started,
          error: `HTTP ${res.status}`,
        };
      }
      return {
        ok: true,
        provider: this.name,
        model: this.model,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /* -- internals ---------------------------------------------------------- */

  private async embedOne(text: string, model: string): Promise<number[]> {
    if (text.trim().length === 0) {
      throw new EmbeddingError("embed", "empty input");
    }
    const payload = await this.fetchWithTimeout(
      `${this.baseUrl}/api/embeddings`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: text }),
      },
      async (response) => {
        if (!response.ok) {
          const body = await safeText(response);
          throw new EmbeddingError(
            "embed",
            `HTTP ${response.status} from Ollama: ${body.slice(0, 200)}`,
          );
        }
        return (await response.json()) as { embedding?: unknown };
      },
    );
    const vec = normalizeVector(payload.embedding);
    if (vec.length !== this.dimensions) {
      throw new EmbeddingError(
        "embed",
        `dimension mismatch: got ${vec.length}, expected ${this.dimensions}`,
      );
    }
    return vec;
  }

  private async fetchWithTimeout<T>(
    url: string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: controller.signal,
      });
      return await read(response);
    } catch (err) {
      if (controller.signal.aborted) {
        throw new EmbeddingError(
          "fetch",
          `timeout after ${this.timeoutMs}ms (${url})`,
        );
      }
      if (err instanceof EmbeddingError) throw err;
      throw new EmbeddingError(
        "fetch",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function normalizeVector(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new EmbeddingError("embed", `embedding is not an array (got ${typeof raw})`);
  }
  const out: number[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new EmbeddingError("embed", `non-numeric value at index ${i}`);
    }
    out[i] = v;
  }
  return out;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
