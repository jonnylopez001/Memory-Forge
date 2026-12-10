import type { PluginConfig } from "./config.js";
import type { EmbeddingProvider } from "./embeddings.js";
import { getCollectionSummary, probeQdrant, type QdrantHandle } from "./qdrant.js";
import type { VectorOps } from "./vectors.js";
import type { ProviderBackend } from "./provider.js";
import { isRecallable, rejectSecrets } from "./safety.js";

/** Read only Forge-owned records; legacy source collections are not exposed. */
export function createProviderBackend(config: PluginConfig, embedding: EmbeddingProvider, vectors: VectorOps, qdrant: QdrantHandle): ProviderBackend {
  return {
    async search(namespace, query, limit, minScore, guard) {
      rejectSecrets(query);
      guard();
      const embedded = await embedding.embed({ input: query });
      guard();
      const vector = embedded.vectors[0];
      if (!vector) throw new Error("Embedding unavailable");
      const candidateLimit = Math.min(100, Math.max(limit, config.retrieval.candidateLimit));
      const hits = await vectors.searchByVector(namespace, vector, { limit: candidateLimit, minimumScore: minScore });
      guard();

      const ids = new Set<string>();
      const texts = new Set<string>();
      const results: Array<{ id: string; text: string; score: number }> = [];
      for (const { record, score } of hits) {
        if (!Number.isFinite(score) || score < minScore ||
            record.namespace !== namespace || !isRecallable(record) ||
            ids.has(record.id) || texts.has(record.text)) continue;
        ids.add(record.id);
        texts.add(record.text);
        results.push({
          id: record.id,
          text: record.text.slice(0, config.retrieval.maxInjectedChars),
          score,
        });
        if (results.length === limit) break;
      }
      return results;
    },
    async get(namespace, id, guard) {
      guard();
      const record = await vectors.getById(namespace, id);
      guard();
      return record && record.id === id && record.namespace === namespace && isRecallable(record)
        ? { id: record.id, text: record.text } : null;
    },
    async health(guard) {
      guard();
      const qdrantHealth = await probeQdrant(qdrant);
      guard();
      if (!qdrantHealth.ok) return "unavailable";
      let collection;
      try {
        collection = await getCollectionSummary(qdrant);
      } catch {
        guard();
        return "unavailable";
      }
      guard();
      const embeddingHealth = await embedding.ping();
      guard();
      return embeddingHealth.ok && collection !== null && collection.vectorSize === config.embedding.dimensions && collection.distance.toLowerCase() === "cosine" ? "ready" : "unavailable";
    },
  };
}
