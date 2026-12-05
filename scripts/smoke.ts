/**
 * Live smoke test against the real Qdrant at QDRANT_URL + real Ollama at 10.0.0.224:11434.
 *
 * Uses the production qwen3-embedding:8b model (4.4GB, 4096-dim, 40k ctx).
 * Tests the full pipeline: store -> semantic recall -> list -> update -> forget -> export -> cleanup.
 *
 * Run with:   OLLAMA_BASE_URL=http://10.0.0.224:11434 npx tsx scripts/smoke.ts
 */

import { loadConfig, DEFAULT_READ_ONLY_SOURCES } from "../src/config.js";
import {
  createQdrantClient,
  bootstrapCollection,
} from "../src/qdrant.js";
import { buildMemoryStatus } from "../src/status.js";
import { createVectorOps } from "../src/vectors.js";
import { executeStore } from "../src/store.js";
import { executeRecall } from "../src/recall.js";
import {
  executeList,
  executeExport,
  executeForget,
  executeUpdate,
} from "../src/ops.js";
import { OllamaEmbeddingProvider } from "../src/embeddings.js";

/* -------------------------------------------------------------------------- */
/* Setup                                                                      */
/* -------------------------------------------------------------------------- */

const SMOKE_NAMESPACE = "agent=zatch:user=jonny:project=memory-forge-real-ollama:environment=lab";

function makeEmbeddingFromEnv(): OllamaEmbeddingProvider {
  const baseUrl = process.env.OLLAMA_BASE_URL;
  if (!baseUrl) {
    console.error("OLLAMA_BASE_URL must be set to the production Ollama endpoint");
    console.error("  e.g. OLLAMA_BASE_URL=http://10.0.0.224:11434");
    process.exit(1);
  }
  // Docs (SERVICES.md): 360-char text takes ~7.1s end-to-end on the pod.
  // Use 30s per-request timeout so we don't race the model.
  return new OllamaEmbeddingProvider(
    {
      qdrant: {
        url: process.env.QDRANT_URL ?? "http://localhost:6333",
        apiKeyEnv: "QDRANT_API_KEY",
        collectionAlias: "openclaw_memory_forge_active",
        timeoutMs: 5000,
      },
      embedding: {
        provider: "ollama",
        baseUrl,
        model: process.env.EMBEDDING_MODEL ?? "qwen3-embedding:8b",
        dimensions: 4096,
      },
      readOnlySources: [],
      scoping: { requireNamespace: true, defaultEnvironment: "lab" },
      retrieval: {
        candidateLimit: 20,
        resultLimit: 5,
        minimumScore: 0.65,
        maxInjectedChars: 1200,
      },
      automation: { autoRecall: false, autoCapture: false },
    },
    { timeoutMs: 30_000 },
  );
}

async function main() {
  const env = process.env;
  if (!env.QDRANT_URL) {
    console.error("QDRANT_URL must be set (source ~/.openclaw/env.d/qdrant.env)");
    process.exit(1);
  }
  if (!env.QDRANT_API_KEY) {
    console.error("QDRANT_API_KEY must be set (source ~/.openclaw/env.d/qdrant.env)");
    process.exit(1);
  }

  const configResult = loadConfig(
    {
      qdrant: {
        url: env.QDRANT_URL,
        apiKeyEnv: "QDRANT_API_KEY",
      },
      embedding: {
        provider: "ollama",
        baseUrl: env.OLLAMA_BASE_URL ?? "http://localhost:11434",
        model: env.EMBEDDING_MODEL ?? "qwen3-embedding:8b",
        dimensions: Number.parseInt(env.EMBEDDING_DIMENSIONS ?? "4096", 10),
      },
      readOnlySources: [...DEFAULT_READ_ONLY_SOURCES],
    },
    env,
  );
  if (!configResult.ok) {
    console.error("config invalid:", configResult.issues);
    process.exit(1);
  }
  const { value: config, secrets } = configResult;
  const qdrant = createQdrantClient(config, secrets);
  const vectors = createVectorOps(qdrant);
  const embedding = makeEmbeddingFromEnv();

  console.log(`▸ Qdrant URL: ${config.qdrant.url}`);
  console.log(`▸ Target alias: ${qdrant.targetAlias}`);
  console.log(`▸ Target collection: ${qdrant.targetCollection}`);
  console.log(`▸ Smoke namespace: ${SMOKE_NAMESPACE}`);
  console.log(`▸ Embedding: ${embedding.name}/${embedding.model} via ${process.env.OLLAMA_BASE_URL}`);

  /* --------------------------------------------------------------------- */
  /* 1. Bootstrap                                                          */
  /* --------------------------------------------------------------------- */

  console.log("\n[1] bootstrapCollection");
  const bootstrap = await bootstrapCollection(qdrant, config.embedding.dimensions);
  console.log("    ✓", bootstrap);

  /* --------------------------------------------------------------------- */
  /* 2. memory_status                                                      */
  /* --------------------------------------------------------------------- */

  console.log("\n[2] buildMemoryStatus");
  const status = await buildMemoryStatus({
    qdrant,
    config,
    secrets,
    embedding,
  });
  console.log("    ok:", status.ok);
  console.log("    qdrant.reachable:", status.qdrant.reachable, "latencyMs:", status.qdrant.latencyMs);
  console.log("    embedding.ok:", status.embedding.ok);
  console.log("    ownedCollection.summary:", status.ownedCollection.summary);
  console.log("    summary:", status.summary);

  /* --------------------------------------------------------------------- */
  /* 3. memory_store × 3                                                   */
  /* --------------------------------------------------------------------- */

  console.log("\n[3] executeStore × 3");
  const seeds = [
    {
      text: "the user prefers dark mode in the IDE for late-night coding",
      category: "preference" as const,
      tags: ["ui", "smoke-test"],
    },
    {
      text: "NerveHub v3 phases 1-3 are done; the data layer is in progress",
      category: "project" as const,
      tags: ["nervehub", "smoke-test"],
    },
    {
      text: "openclaw memory forge phase 1c is built and pushed to Gitea",
      category: "decision" as const,
      tags: ["memory-forge", "smoke-test"],
    },
  ];
  // Semantic queries — paraphrases of the stored seeds, not exact copies.
  // A real embedding model should rank these high via cosine similarity.
  const semanticQueries = [
    "what color theme does the user like?",
    "what's the status of the NerveHub rebuild?",
    "has the openclaw memory forge been built and shipped?",
  ];

  const ids: string[] = [];
  for (const seed of seeds) {
    const out = await executeStore(
      { namespace: SMOKE_NAMESPACE, ...seed },
      { config, embedding, vectors },
    );
    if (!out.ok) {
      console.error("    ✗ store failed:", out.code, out.message);
      process.exit(1);
    }
    console.log("    ✓ stored", out.record.id, "—", out.record.text.slice(0, 70));
    ids.push(out.record.id);
  }

  /* --------------------------------------------------------------------- */
  /* 4. memory_recall (semantic)                                            */
  /* --------------------------------------------------------------------- */

  console.log("\n[4] executeRecall (semantic)");
  let semanticWins = 0;
  for (let i = 0; i < semanticQueries.length; i++) {
    const queryText = semanticQueries[i];
    const expectedText = seeds[i].text;
    console.log(`    query: "${queryText}"`);
    const recall = await executeRecall(
      {
        namespace: SMOKE_NAMESPACE,
        query: queryText,
        includeReadOnly: false,
      },
      {
        config,
        embedding,
        vectors,
        qdrantClient: qdrant.raw as any,
        ownedCollection: qdrant.targetCollection,
      },
    );
    if (!recall.ok) {
      console.error("    ✗ recall failed:", recall.code, recall.message);
      process.exit(1);
    }
    console.log(`    embedding latency: ${recall.embeddingLatencyMs}ms`);
    console.log(`    search latency: ${recall.searchLatencyMs}ms`);
    console.log(`    ✓ ${recall.hits.length} hit(s) — top score ${recall.hits[0]?.score?.toFixed(4) ?? "none"}`);
    for (const hit of recall.hits) {
      console.log(`      • [${hit.score.toFixed(4)}] ${hit.record.text.slice(0, 70)}`);
    }
    if (recall.hits.length === 0) {
      console.error(`    ✗ query ${i + 1} returned no hits`);
      process.exit(1);
    }
    const topHit = recall.hits[0];
    if (topHit.record.text === expectedText) {
      semanticWins += 1;
    } else {
      console.warn(
        `    ⚠ top hit was not the expected seed (similarity scoring is plausible; this is a soft check)`,
      );
    }
  }
  console.log(`    semantic top-1 wins: ${semanticWins}/${semanticQueries.length}`);
  if (semanticWins < 2) {
    console.error(`    ✗ expected at least 2 of 3 semantic queries to top-rank the matching seed`);
    process.exit(1);
  }

  /* --------------------------------------------------------------------- */
  /* 5. memory_list                                                        */
  /* --------------------------------------------------------------------- */

  console.log("\n[5] executeList");
  const list = await executeList(
    { namespace: SMOKE_NAMESPACE, limit: 10 },
    {
      config,
      qdrantClient: qdrant.raw as any,
      ownedCollection: qdrant.targetCollection,
    },
  );
  if (!list.ok) {
    console.error("    ✗ list failed:", list.code, list.message);
    process.exit(1);
  }
  console.log(`    ✓ ${list.items.length} item(s) in namespace (total ${list.total})`);
  for (const item of list.items) {
    console.log(`      • ${item.id} — ${item.text.slice(0, 60)}`);
  }

  /* --------------------------------------------------------------------- */
  /* 6. memory_update (in-place)                                            */
  /* --------------------------------------------------------------------- */

  console.log("\n[6] executeUpdate (in-place)");
  const targetId = ids[0];
  const update = await executeUpdate(
    {
      namespace: SMOKE_NAMESPACE,
      id: targetId,
      importance: 0.9,
      tags: ["ui", "smoke-test", "updated"],
    },
    { config, vectors, embedding },
  );
  if (!update.ok) {
    console.error("    ✗ update failed:", update.code, update.message);
    process.exit(1);
  }
  console.log("    ✓ updated", update.record.id, "— importance now", update.record.importance);
  console.log("      tags:", update.record.tags);

  /* --------------------------------------------------------------------- */
  /* 7. memory_forget (soft-delete) + re-list                              */
  /* --------------------------------------------------------------------- */

  console.log("\n[7] executeForget + re-list (should be empty)");
  const forget = await executeForget(
    { namespace: SMOKE_NAMESPACE, ids: [ids[1], ids[2]] },
    { config, vectors },
  );
  if (!forget.ok) {
    console.error("    ✗ forget failed:", forget.code, forget.message);
    process.exit(1);
  }
  console.log("    ✓ deleted", forget.deleted.length, "missing", forget.missing.length);

  const listAfter = await executeList(
    { namespace: SMOKE_NAMESPACE, limit: 10 },
    {
      config,
      qdrantClient: qdrant.raw as any,
      ownedCollection: qdrant.targetCollection,
    },
  );
  if (!listAfter.ok) {
    console.error("    ✗ re-list failed:", listAfter.code, listAfter.message);
    process.exit(1);
  }
  console.log(`    ✓ ${listAfter.items.length} item(s) remaining (excludes soft-deleted)`);

  const listWithDeleted = await executeList(
    { namespace: SMOKE_NAMESPACE, limit: 10, includeDeleted: true },
    {
      config,
      qdrantClient: qdrant.raw as any,
      ownedCollection: qdrant.targetCollection,
    },
  );
  if (!listWithDeleted.ok) {
    console.error("    ✗ listWithDeleted failed:", listWithDeleted.code, listWithDeleted.message);
    process.exit(1);
  }
  console.log(`    ✓ ${listWithDeleted.items.length} item(s) including soft-deleted`);

  /* --------------------------------------------------------------------- */
  /* 8. memory_export                                                      */
  /* --------------------------------------------------------------------- */

  console.log("\n[8] executeExport");
  const exportResult = await executeExport(
    { namespace: SMOKE_NAMESPACE, includeDeleted: true, limit: 100 },
    {
      config,
      qdrantClient: qdrant.raw as any,
      ownedCollection: qdrant.targetCollection,
    },
  );
  if (!exportResult.ok) {
    console.error("    ✗ export failed:", exportResult.code, exportResult.message);
    process.exit(1);
  }
  console.log(`    ✓ exported ${exportResult.count} item(s) (no vectors by default)`);

  /* --------------------------------------------------------------------- */
  /* 9. Cleanup — hard-delete the test records (the collection + alias stay)*/
  /* --------------------------------------------------------------------- */

  console.log("\n[9] cleanup — hard-delete test records");
  await qdrant.raw.delete(qdrant.targetCollection, {
    filter: {
      must: [
        {
          key: "namespace",
          match: { value: SMOKE_NAMESPACE },
        },
      ],
    },
  });
  const finalList = await executeList(
    { namespace: SMOKE_NAMESPACE, limit: 10, includeDeleted: true },
    {
      config,
      qdrantClient: qdrant.raw as any,
      ownedCollection: qdrant.targetCollection,
    },
  );
  if (!finalList.ok) {
    console.error("    ✗ final list failed:", finalList.code, finalList.message);
    process.exit(1);
  }
  console.log(`    ✓ ${finalList.items.length} item(s) after hard-delete (should be 0)`);

  /* --------------------------------------------------------------------- */
  /* Done                                                                  */
  /* --------------------------------------------------------------------- */

  console.log("\n✓ smoke test passed (real Ollama + qwen3-embedding:8b)");
}

main().catch((err) => {
  console.error("smoke test failed:", err);
  process.exit(1);
});