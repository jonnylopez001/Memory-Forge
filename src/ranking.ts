/**
 * Retrieval-quality primitives (Phase 4).
 *
 * The Qdrant search returns a dense-cosine ranking. Two things improve on
 * it client-side, over the candidates we already fetched:
 *
 *   1. Hybrid scoring — a lightweight BM25 lexical score over the
 *      candidate texts, fused with the dense cosine. Exact-keyword
 *      matches that dense embeddings underscore get pulled up. Dense
 *      keeps its native [0, 1] scale as the primary signal; the lexical
 *      signal is min-max normalised over the bucket and added at a
 *      configurable weight.
 *   2. MMR — maximal marginal relevance diversifies the final order so
 *      near-duplicate records don't crowd out distinct ones.
 *
 * Both operate per-bucket (owned / external-readonly); the owned-first
 * merge policy in recall.ts is unchanged.
 */

/* ------------------------------ tokenization ----------------------------- */

/** Lowercase word tokens (letters, digits, underscore). */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
}

/* ---------------------------------- BM25 ---------------------------------- */

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/**
 * BM25 score of each document against the query tokens. The candidate
 * set IS the corpus — document frequencies come from the fetched
 * candidates, which is exactly the local evidence we want. Repeating a
 * query term does not multiply its contribution.
 */
export function bm25Scores(
  queryTokens: string[],
  docsTokens: string[][],
): number[] {
  const n = docsTokens.length;
  if (n === 0) return [];
  if (queryTokens.length === 0) return docsTokens.map(() => 0);

  const docLens = docsTokens.map((doc) => doc.length);
  const avgLen = docLens.reduce((sum, len) => sum + len, 0) / n || 1;

  const df = new Map<string, number>();
  for (const doc of docsTokens) {
    for (const term of new Set(doc)) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  return docsTokens.map((doc) => {
    const tf = new Map<string, number>();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of new Set(queryTokens)) {
      const freq = tf.get(term) ?? 0;
      if (freq === 0) continue;
      const occurrences = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - occurrences + 0.5) / (occurrences + 0.5));
      const denom =
        freq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgLen));
      score += idf * ((freq * (BM25_K1 + 1)) / denom);
    }
    return score;
  });
}

/* --------------------------------- fusion -------------------------------- */

/**
 * Min-max scale values into [0, 1]. Constant input maps to 0.5 so a
 * flat signal stays neutral instead of collapsing to 0.
 */
export function normalize01(values: number[]): number[] {
  if (values.length === 0) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 0.5);
  return values.map((v) => (v - min) / (max - min));
}

/**
 * Fuse the dense cosine ranking with the lexical ranking. Dense keeps
 * its native [0, 1] scale as the primary signal; BM25 is min-max
 * normalised over the bucket and added at `lexicalWeight`. When the
 * lexical signal is flat (no keyword overlap anywhere) the fused order
 * equals the dense order.
 */
export function fuseHybrid(
  denseScores: number[],
  lexicalScores: number[],
  lexicalWeight: number,
): number[] {
  const lexicalNorm = normalize01(lexicalScores);
  return denseScores.map(
    (dense, i) =>
      (1 - lexicalWeight) * dense + lexicalWeight * (lexicalNorm[i] ?? 0),
  );
}

/* --------------------------------- recency -------------------------------- */

/**
 * Exponential recency decay: halves every `halfLifeDays` since `updatedAt`.
 * Returns 1 (no decay) when `halfLifeDays` is unset/non-positive or
 * `updatedAt` doesn't parse — decay is strictly opt-in and never turns a
 * ranking failure into a crash.
 */
export function temporalDecay(
  updatedAt: string,
  halfLifeDays: number | undefined,
  now: number = Date.now(),
): number {
  if (!halfLifeDays || halfLifeDays <= 0) return 1;
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return 1;
  const ageDays = Math.max(0, (now - updatedMs) / (24 * 60 * 60 * 1000));
  return Math.pow(0.5, ageDays / halfLifeDays);
}

/* ---------------------------------- MMR ---------------------------------- */

function cosine(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * Maximal marginal relevance selection. Returns candidate indices in
 * selection order (up to `limit`). `relevance` should be scaled to
 * [0, 1]; `lambda` trades relevance (1) against novelty (0). Missing or
 * empty embeddings contribute zero similarity, so they behave like
 * fully distinct candidates.
 */
export function mmrSelect(
  relevance: number[],
  embeddings: ReadonlyArray<readonly number[]>,
  lambda: number,
  limit: number,
): number[] {
  const n = relevance.length;
  const remaining = new Set<number>();
  for (let i = 0; i < n; i++) remaining.add(i);

  const selected: number[] = [];
  while (selected.length < Math.min(limit, n)) {
    let best = -1;
    let bestValue = -Infinity;
    for (const i of remaining) {
      let maxSim = 0;
      for (const j of selected) {
        maxSim = Math.max(
          maxSim,
          cosine(embeddings[i] ?? [], embeddings[j] ?? []),
        );
      }
      const value = lambda * (relevance[i] ?? 0) - (1 - lambda) * maxSim;
      if (value > bestValue) {
        bestValue = value;
        best = i;
      }
    }
    if (best < 0) break;
    selected.push(best);
    remaining.delete(best);
  }
  return selected;
}

/* ------------------------------ hybrid order ------------------------------ */

export type RankItem = {
  text: string;
  /** Dense cosine score from the vector search. */
  score: number;
  embedding?: readonly number[];
  updatedAt?: string;
};

export type RankSettings = {
  lexicalWeight: number;
  mmrLambda: number;
  temporalHalfLifeDays?: number;
};

/**
 * Order candidates: fuse the dense ranking with BM25 over the candidates'
 * texts, apply opt-in recency decay, then diversify with MMR. Returns
 * indices into `items`. When the lexical signal is flat and decay is off,
 * MMR over distinct items keeps the dense order; stable sorts keep ties
 * deterministic.
 */
export function rankHybrid(items: readonly RankItem[], query: string, settings: RankSettings): number[] {
  if (items.length <= 1) return items.map((_, i) => i);

  const denseRanked = items.map((_, i) => i).sort((a, b) => items[b].score - items[a].score);
  const lexicalScores = bm25Scores(tokenize(query), items.map((item) => tokenize(item.text)));

  // Fuse along the dense ranking so scores line up with candidate order.
  const fused = fuseHybrid(
    denseRanked.map((i) => items[i].score),
    denseRanked.map((i) => lexicalScores[i]),
    settings.lexicalWeight,
  );
  // Decay scales dense+lexical relevance; it never replaces it.
  const decayed = fused.map((score, i) =>
    score * temporalDecay(items[denseRanked[i]].updatedAt ?? "", settings.temporalHalfLifeDays));

  const order = mmrSelect(
    normalize01(decayed),
    denseRanked.map((i) => items[i].embedding ?? []),
    settings.mmrLambda,
    items.length,
  );
  // MMR indices are positions in the dense-ranked alignment.
  return order.map((i) => denseRanked[i]);
}
