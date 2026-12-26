import type { PluginConfig } from "./config.js";
import type { EmbeddingProvider } from "./embeddings.js";
import { getCollectionSummary, probeQdrant, type QdrantHandle } from "./qdrant.js";
import type { VectorOps } from "./vectors.js";
import type { ProviderBackend } from "./provider.js";
import { isRecallable, isSafeRecallText, rejectSecrets } from "./safety.js";
import { canonicalizeNamespace, parseNamespace } from "./namespace.js";
import { rankHybrid } from "./ranking.js";

/** Reference prefix for hits read in place from an adapted legacy collection. */
export const READONLY_REFERENCE_PREFIX = "ro:";

type Adapter = {
  collection: string;
  agentField: string;
  sourceField: string;
  excludeSourcePrefixes: readonly string[];
};

type Candidate = { id: string; text: string; score: number; embedding?: readonly number[]; updatedAt?: string; origin: "forge" | "read-only"; collection?: string };

/**
 * Read Forge-owned records, plus legacy collections that have a configured
 * read adapter. Adapted points are visible only to the agent's own configured
 * owner namespace and are never copied into the owned collection.
 */
export function createProviderBackend(config: PluginConfig, embedding: EmbeddingProvider, vectors: VectorOps, qdrant: QdrantHandle): ProviderBackend {
  const adapters: Adapter[] = Object.entries(config.readOnlyAdapters ?? {})
    .filter(([collection]) => (config.readOnlySources ?? []).includes(collection))
    .map(([collection, a]) => ({ collection, ...a }));

  /** The agent whose configured owner namespace is exactly `namespace`, else null. */
  const ownerAgentFor = (namespace: string): string | null => {
    try {
      const agent = parseNamespace(namespace).agent;
      const owners = config.providerOwnerNamespaces ?? {};
      if (!agent || !Object.hasOwn(owners, agent)) return null;
      return canonicalizeNamespace(owners[agent], config) === namespace ? agent : null;
    } catch {
      return null;
    }
  };

  /** Screened text of an adapted point, or null when it must not be exposed. */
  const admit = (adapter: Adapter, agent: string, payload: Record<string, unknown> | null | undefined): string | null => {
    if (!payload || payload[adapter.agentField] !== agent) return null;
    const source = payload[adapter.sourceField];
    if (adapter.excludeSourcePrefixes.length > 0 &&
        (typeof source !== "string" || adapter.excludeSourcePrefixes.some((prefix) => source.startsWith(prefix)))) return null;
    const text = payload.text;
    return isSafeRecallText(text) ? text : null;
  };

  /**
   * Excluded sources (for example `dreaming/`) can only be dropped after the
   * query, and they can fill most of the top results. Page through results
   * without vectors until `want` points are admitted (bounded), then fetch
   * vectors for the admitted points only, for MMR.
   */
  const ADAPTED_MAX_PAGES = 5;
  const searchAdapted = async (agent: string, vector: number[], candidateLimit: number, minScore: number): Promise<Candidate[]> => {
    const want = Math.min(100, candidateLimit * 3);
    const perSource = await Promise.all(adapters.map(async (adapter) => {
      try {
        const out: Array<Candidate & { pointId: string | number }> = [];
        for (let page = 0; page < ADAPTED_MAX_PAGES && out.length < want; page++) {
          const response = await qdrant.raw.query(adapter.collection, {
            query: vector,
            limit: want,
            offset: page * want,
            score_threshold: minScore,
            filter: { must: [{ key: adapter.agentField, match: { value: agent } }] },
            with_payload: true,
            with_vector: false,
          });
          for (const point of response.points) {
            const text = admit(adapter, agent, point.payload as Record<string, unknown> | null | undefined);
            if (text === null) continue;
            out.push({ id: `${READONLY_REFERENCE_PREFIX}${adapter.collection}:${String(point.id)}`, text, score: Number(point.score), pointId: point.id, origin: "read-only", collection: adapter.collection });
            if (out.length >= want) break;
          }
          if (response.points.length < want) break;
        }
        if (out.length > 0) {
          try {
            // Vectors feed MMR diversification; recall still works without them.
            const withVectors = await qdrant.raw.retrieve(adapter.collection, { ids: out.map((c) => c.pointId), with_payload: false, with_vector: true });
            const byId = new Map((withVectors ?? []).map((p) => [String(p.id), p.vector]));
            for (const c of out) {
              const v = byId.get(String(c.pointId));
              if (Array.isArray(v) && v.every((x) => typeof x === "number")) c.embedding = v as number[];
            }
          } catch {
            // Keep the candidates without vectors.
          }
        }
        return out.map(({ pointId: _pointId, ...candidate }) => candidate);
      } catch {
        // A failing legacy collection must not break recall of owned records.
        return [];
      }
    }));
    return perSource.flat();
  };

  return {
    async search(namespace, query, limit, minScore, guard, options) {
      const includeReadOnly = options?.includeReadOnly ?? true;
      rejectSecrets(query);
      guard();
      const embedded = await embedding.embed({ input: query });
      guard();
      const vector = embedded.vectors[0];
      if (!vector) throw new Error("Embedding unavailable");
      const candidateLimit = Math.min(100, Math.max(limit, config.retrieval.candidateLimit));
      const hits = await vectors.searchByVector(namespace, vector, { limit: candidateLimit, minimumScore: minScore });
      guard();

      const candidates: Candidate[] = [];
      for (const { record, score } of hits) {
        if (record.namespace === namespace && isRecallable(record)) {
          candidates.push({ id: record.id, text: record.text, score, embedding: record.embedding, updatedAt: record.updatedAt, origin: "forge" });
        }
      }
      // Read-only legacy collections are skipped entirely (no query) when excluded.
      const agent = includeReadOnly && adapters.length > 0 ? ownerAgentFor(namespace) : null;
      if (agent) {
        candidates.push(...await searchAdapted(agent, vector, candidateLimit, minScore));
        guard();
      }
      // Stable: on equal scores, owned records come first and are the ones kept.
      candidates.sort((a, b) => b.score - a.score);

      const ids = new Set<string>();
      const texts = new Set<string>();
      const pool: Candidate[] = [];
      for (const candidate of candidates) {
        const { id, text, score } = candidate;
        if (!Number.isFinite(score) || score < minScore || ids.has(id) || texts.has(text)) continue;
        ids.add(id);
        texts.add(text);
        pool.push(candidate);
      }
      // Hybrid order over the full pool (full text, before truncation). The
      // returned score stays the dense cosine, so minScore keeps its meaning.
      return rankHybrid(pool, query, config.retrieval).slice(0, limit).map((i) => ({
        id: pool[i].id,
        text: pool[i].text.slice(0, config.retrieval.maxInjectedChars),
        score: pool[i].score,
        origin: pool[i].origin,
        ...(pool[i].collection ? { collection: pool[i].collection } : {}),
      }));
    },
    async get(namespace, id, guard) {
      guard();
      if (id.startsWith(READONLY_REFERENCE_PREFIX)) {
        const rest = id.slice(READONLY_REFERENCE_PREFIX.length);
        const split = rest.lastIndexOf(":");
        const adapter = split > 0 ? adapters.find((a) => a.collection === rest.slice(0, split)) : undefined;
        const agent = ownerAgentFor(namespace);
        const rawPointId = split > 0 ? rest.slice(split + 1) : "";
        if (!adapter || !agent || !rawPointId) return null;
        // Integer point IDs can exceed 2^53; the Qdrant client returns and accepts them as BigInt.
        const pointId = /^\d+$/.test(rawPointId) ? BigInt(rawPointId) : rawPointId;
        let points;
        try {
          // The client's types say number, but it serializes BigInt IDs exactly (verified against live Qdrant).
          points = await qdrant.raw.retrieve(adapter.collection, { ids: [pointId as unknown as number], with_payload: true, with_vector: false });
        } catch {
          return null;
        }
        guard();
        const point = points.find((p) => String(p.id) === rawPointId);
        const text = point ? admit(adapter, agent, point.payload as Record<string, unknown> | null | undefined) : null;
        return text === null ? null : { id, text };
      }
      const record = await vectors.getById(namespace, id);
      guard();
      return record && record.id === id && record.namespace === namespace && isRecallable(record)
        ? { id: record.id, text: record.text } : null;
    },
    // The message is visible to any caller that can open the provider, so it
    // names only operator-configured identifiers and probe outcomes: no raw
    // error text (may carry URLs or hosts) and no point counts (span agents).
    async health(guard) {
      guard();
      const qdrantHealth = await probeQdrant(qdrant);
      guard();
      if (!qdrantHealth.ok) return { status: "unavailable", message: "Qdrant unreachable" };
      const qdrantPart = `Qdrant${qdrantHealth.version ? ` ${qdrantHealth.version}` : ""} ok (${qdrantHealth.latencyMs}ms)`;
      const target = qdrant.targetCollection;
      let collection;
      try {
        collection = await getCollectionSummary(qdrant);
      } catch {
        guard();
        return { status: "unavailable", message: `${qdrantPart}; collection ${target} unreadable` };
      }
      guard();
      const embeddingHealth = await embedding.ping();
      guard();
      const model = config.embedding.model;
      const embeddingPart = embeddingHealth.ok
        ? `embeddings ${model} ok (${embeddingHealth.latencyMs}ms)`
        : `embeddings ${model} unreachable`;
      let collectionPart: string;
      let collectionOk = false;
      if (collection === null) {
        collectionPart = `collection ${target} missing`;
      } else if (collection.vectorSize !== config.embedding.dimensions) {
        collectionPart = `collection ${collection.name} is ${collection.vectorSize}-d, config expects ${config.embedding.dimensions}-d`;
      } else if (collection.distance.toLowerCase() !== "cosine") {
        collectionPart = `collection ${collection.name} uses ${collection.distance} distance, expected Cosine`;
      } else {
        collectionPart = `collection ${collection.name} ${collection.vectorSize}-d cosine`;
        collectionOk = true;
      }
      const status = embeddingHealth.ok && collectionOk ? "ready" : "unavailable";
      return { status, message: `${qdrantPart}; ${collectionPart}; ${embeddingPart}` };
    },
  };
}
