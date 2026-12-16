import { describe, it, expect } from "vitest";

import {
  bm25Scores,
  fuseHybrid,
  mmrSelect,
  normalize01,
  temporalDecay,
  tokenize,
} from "../src/ranking.js";

describe("tokenize", () => {
  it("lowercases and strips punctuation", () => {
    expect(tokenize("Qdrant Collection-alias! bootstrap_2")).toEqual([
      "qdrant",
      "collection",
      "alias",
      "bootstrap_2",
    ]);
  });

  it("returns empty array for symbol-only text", () => {
    expect(tokenize("!!! ... ---")).toEqual([]);
  });
});

describe("bm25Scores", () => {
  it("scores docs containing query terms above docs that don't", () => {
    const docs = [
      tokenize("grocery list milk eggs bread"),
      tokenize("qdrant collection alias bootstrap runbook"),
      tokenize("meeting minutes finance review"),
    ];
    const scores = bm25Scores(tokenize("qdrant alias"), docs);
    expect(scores[1]).toBeGreaterThan(scores[0]);
    expect(scores[1]).toBeGreaterThan(scores[2]);
  });

  it("returns all zeros when nothing matches", () => {
    const docs = [tokenize("alpha beta"), tokenize("gamma delta")];
    expect(bm25Scores(tokenize("qdrant"), docs)).toEqual([0, 0]);
  });

  it("does not multiply score for repeated query terms", () => {
    const docs = [tokenize("qdrant alias setup")];
    const once = bm25Scores(tokenize("qdrant"), docs);
    const twice = bm25Scores(tokenize("qdrant qdrant"), docs);
    expect(twice[0]).toBe(once[0]);
  });
});

describe("normalize01", () => {
  it("scales to the unit interval", () => {
    const out = normalize01([2, 4, 6]);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0.5);
    expect(out[2]).toBe(1);
  });

  it("maps constant input to neutral 0.5", () => {
    expect(normalize01([7, 7, 7])).toEqual([0.5, 0.5, 0.5]);
  });
});

describe("fuseHybrid", () => {
  it("pulls an exact-keyword match past a higher dense score", () => {
    // Dense says B wins by a wide margin; lexical says only A matches.
    const fused = fuseHybrid([0.66, 0.95], [10, 0], 0.3);
    expect(fused[0]).toBeGreaterThan(fused[1]);
  });

  it("keeps dense order when the lexical signal is flat", () => {
    const fused = fuseHybrid([0.8, 0.9], [0, 0], 0.3);
    expect(fused[1]).toBeGreaterThan(fused[0]);
  });
});

describe("eval corpus", () => {
  // Mini eval corpus: six candidates, one exact-keyword doc that dense
  // ranks last. Hybrid ranking must move it to the top; pure dense would
  // leave it at position 6 of 6.
  const corpus = [
    { id: "sync-notes", text: "weekly team sync notes about roadmap planning" },
    { id: "grocery", text: "grocery list milk eggs bread" },
    {
      id: "runbook",
      text: "qdrant collection alias bootstrap runbook for memory forge",
    },
    { id: "weather", text: "random thoughts about weather patterns" },
    { id: "finance-minutes", text: "meeting minutes finance review" },
    { id: "blog-draft", text: "draft blog post about databases generally" },
  ];
  const denseScores = [0.91, 0.88, 0.68, 0.85, 0.83, 0.8];
  const queryTokens = tokenize("qdrant collection alias bootstrap");
  const docTokens = corpus.map((doc) => tokenize(doc.text));

  function rankBy(scores: number[]): string[] {
    return [...corpus.keys()]
      .sort((a, b) => scores[b] - scores[a])
      .map((i) => corpus[i].id);
  }

  it("pure dense leaves the keyword doc last (baseline)", () => {
    const rankedIds = rankBy(denseScores);
    expect(rankedIds[rankedIds.length - 1]).toBe("runbook");
  });

  it("hybrid ranking promotes the keyword doc to first", () => {
    const lexical = bm25Scores(queryTokens, docTokens);
    const fused = fuseHybrid(denseScores, lexical, 0.3);
    expect(rankBy(fused)[0]).toBe("runbook");
  });
});

function vec(...xs: number[]): number[] {
  const v = new Array(8).fill(0);
  xs.forEach((x, i) => (v[i] = x));
  return v;
}

describe("temporalDecay", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");

  it("returns 1 (no decay) when halfLifeDays is unset", () => {
    const old = new Date(now - 365 * 24 * 60 * 60 * 1000).toISOString();
    expect(temporalDecay(old, undefined, now)).toBe(1);
  });

  it("returns 1 (no decay) when halfLifeDays is non-positive", () => {
    const old = new Date(now - 365 * 24 * 60 * 60 * 1000).toISOString();
    expect(temporalDecay(old, 0, now)).toBe(1);
    expect(temporalDecay(old, -5, now)).toBe(1);
  });

  it("returns 1 for an unparseable updatedAt", () => {
    expect(temporalDecay("not-a-date", 30, now)).toBe(1);
  });

  it("halves at exactly one half-life", () => {
    const halfLifeAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
    expect(temporalDecay(halfLifeAgo, 30, now)).toBeCloseTo(0.5, 10);
  });

  it("decays monotonically with age", () => {
    const recent = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
    const older = new Date(now - 60 * 24 * 60 * 60 * 1000).toISOString();
    expect(temporalDecay(recent, 30, now)).toBeGreaterThan(temporalDecay(older, 30, now));
  });

  it("treats a future updatedAt as age zero (no bonus)", () => {
    const future = new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString();
    expect(temporalDecay(future, 30, now)).toBe(1);
  });
});

describe("mmrSelect", () => {
  const dupA = vec(1, 0);
  const dupB = vec(1, 0.01);
  const distinct = vec(0, 1);

  it("keeps relevance order when lambda = 1", () => {
    const order = mmrSelect([0.2, 1, 0.5], [dupA, distinct, dupB], 1, 3);
    expect(order).toEqual([1, 2, 0]);
  });

  it("demotes a near-duplicate when diversity matters", () => {
    // dupA and dupB are near-identical vectors with close relevance;
    // with a novelty-heavy lambda the distinct vector slots in second.
    const order = mmrSelect([1, 0.6, 0], [dupA, dupB, distinct], 0.3, 3);
    expect(order[0]).toBe(0);
    expect(order[1]).toBe(2);
  });

  it("respects the limit", () => {
    const order = mmrSelect([0.9, 0.8, 0.7], [dupA, dupB, distinct], 0.7, 2);
    expect(order).toHaveLength(2);
  });

  it("treats missing embeddings as fully distinct", () => {
    const order = mmrSelect([1, 0.9], [[], []], 0.5, 2);
    expect(order).toEqual([0, 1]);
  });
});
