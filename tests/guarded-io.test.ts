import { describe, expect, it, vi } from "vitest";
import { guardedEmbedding, guardedVectors } from "../src/guarded-io.js";
import { executeStore } from "../src/store.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { executeForget } from "../src/ops.js";

const namespace = "agent=zatch:user=owner:environment=lab";

describe("guarded storage I/O", () => {
  it("does not dispatch a write after authority is revoked during embedding", async () => {
    let revoked = false;
    const guard = () => { if (revoked) throw new Error("revoked"); };
    const vectors = { findByContentHash: vi.fn().mockResolvedValue(null), upsert: vi.fn(), softDelete: vi.fn() };
    const embedding = { name: "fixture", model: "fixture", dimensions: 2,
      embed: vi.fn().mockImplementation(async () => { revoked = true; return { vectors: [[1, 0]] }; }), ping: vi.fn() };
    await expect(executeStore({ namespace, text: "A safe memory", category: "fact" }, {
      config: DEFAULT_CONFIG, vectors: guardedVectors(vectors as never, namespace, guard), embedding: guardedEmbedding(embedding, guard),
    })).rejects.toThrow("revoked");
    expect(vectors.upsert).not.toHaveBeenCalled();
  });

  it("rejects foreign namespaces at the final effect guard", async () => {
    const upsert = vi.fn();
    const safe = guardedVectors({ upsert } as never, namespace, () => {});
    await expect(safe.upsert({ namespace: "agent=other:user=owner:environment=lab" } as never)).rejects.toThrow("denied");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("does not dispatch deletion when authority expires during the prior read", async () => {
    let revoked = false;
    const guard = () => { if (revoked) throw new Error("revoked"); };
    const vectors = { getById: vi.fn().mockImplementation(async () => { revoked = true; return { id: "fixture" }; }), softDelete: vi.fn() };
    await expect(executeForget({ namespace, ids: ["a070c513-551e-4f7a-b961-edf505331c2a"] }, {
      config: DEFAULT_CONFIG, vectors: guardedVectors(vectors as never, namespace, guard),
    })).rejects.toThrow("revoked");
    expect(vectors.softDelete).not.toHaveBeenCalled();
  });

  it("marks uncertain dispatch before a write even if the network fails", async () => {
    const dispatched = vi.fn();
    const vectors = guardedVectors({ softDelete: vi.fn().mockRejectedValue(new Error("timeout")) } as never, namespace, () => {}, dispatched);
    await expect(vectors.softDelete(namespace, "id", "now")).rejects.toThrow("timeout");
    expect(dispatched).toHaveBeenCalledOnce();
  });
});
