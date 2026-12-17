import type { EmbeddingProvider } from "./embeddings.js";
import type { VectorOps } from "./vectors.js";

/** Wrap each I/O request so the live host grant is checked at dispatch. */
export function guardedVectors(vectors: VectorOps, namespace: string, guard: () => void, onWriteDispatch: () => void = () => {}): VectorOps {
  const check = (requested: string) => { guard(); if (requested !== namespace) throw new Error("Memory access denied"); };
  return {
    async upsert(record) { check(record.namespace); onWriteDispatch(); await vectors.upsert(record); },
    async softDelete(ns, id, at) { check(ns); onWriteDispatch(); await vectors.softDelete(ns, id, at); },
    async patchPayload(ns, id, patch) { check(ns); onWriteDispatch(); await vectors.patchPayload(ns, id, patch); },
    async findByContentHash(ns, hash, excludeId) { check(ns); const result = await vectors.findByContentHash(ns, hash, excludeId); guard(); return result; },
    async searchByVector(ns, vector, options) { check(ns); const result = await vectors.searchByVector(ns, vector, options); guard(); return result; },
    async getById(...args) {
      check(args[0]);
      const result = await vectors.getById(...args);
      guard();
      return result;
    },
    async findBySupersedesId(ns, id) { check(ns); const result = await vectors.findBySupersedesId(ns, id); guard(); return result; },
  };
}

export function guardedEmbedding(embedding: EmbeddingProvider, guard: () => void): EmbeddingProvider {
  return {
    name: embedding.name, model: embedding.model, dimensions: embedding.dimensions,
    async embed(request) { guard(); const result = await embedding.embed(request); guard(); return result; },
    async ping() { guard(); const result = await embedding.ping(); guard(); return result; },
  };
}
