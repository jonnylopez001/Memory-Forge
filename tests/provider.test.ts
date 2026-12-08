import { describe, expect, it, vi } from "vitest";
import { createProviderRuntime } from "../src/provider.js";
import { PluginConfigSchema } from "../src/config.js";

const namespace = "agent=zatch:user=owner:environment=lab";
const owner = { kind: "session" as const, sandboxed: false, audience: { kind: "owner-private" as const, agentId: "zatch" } };
const backend = () => ({ search: vi.fn().mockResolvedValue([{ id: "a", text: "one\ntwo\nthree", score: 0.8 }, { id: "b", text: "low", score: 0.1 }]), get: vi.fn().mockResolvedValue({ id: "a", text: "one\ntwo\nthree" }), health: vi.fn().mockResolvedValue("ready" as const) });
const config = PluginConfigSchema.parse({ qdrant: { url: "https://qdrant.example" }, embedding: { provider: "ollama", baseUrl: "http://ollama.example", model: "qwen3-embedding:8b", dimensions: 4096 }, scoping: { requireNamespace: true, defaultEnvironment: "lab" } });

describe("provider runtime", () => {
  it("scopes reads to the mapped owner and honors score and line bounds", async () => {
    const service = backend();
    const { provider } = await createProviderRuntime(service, { zatch: namespace }).open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    const result = await provider.search({ query: "hello", minScore: 0.5 });
    expect(result.hits).toHaveLength(1);
    expect(service.search).toHaveBeenCalledWith(namespace, "hello", 5, 0.5, expect.any(Function));
    expect(await provider.get({ reference: result.hits[0].reference, from: 2, lines: 1 })).toMatchObject({ status: "ok", text: "two", nextFrom: 3 });
    expect(await provider.get({ reference: { providerId: "other", id: "a" } })).toEqual({ status: "not_found" });
    await provider.close();
    await expect(provider.search({ query: "hello" })).rejects.toThrow();
  });

  it("denies untrusted audiences and checks revocation after backend reads", async () => {
    const service = backend();
    const runtime = createProviderRuntime(service, { zatch: namespace });
    const denied = await runtime.open({ agentId: "zatch", context: { authority: { kind: "host", operation: "status" }, assertCurrent() {} } });
    expect(await denied.provider.health()).toEqual({ status: "ready" });
    await expect(denied.provider.search({ query: "secret" })).rejects.toThrow("denied");
    let revoked = false;
    service.search.mockImplementationOnce(async () => { revoked = true; return [{ id: "a", text: "secret", score: 1 }]; });
    const { provider } = await runtime.open({ agentId: "zatch", context: { authority: owner, assertCurrent() { if (revoked) throw new Error("revoked"); } } });
    await expect(provider.search({ query: "secret" })).rejects.toThrow("revoked");
  });

  it("limits operator reads to a mapped namespace and host-granted read scope", async () => {
    const service = backend();
    const runtime = createProviderRuntime(service, { zatch: namespace, other: "agent=wrong:user=owner:environment=lab" });
    for (const scopes of [["operator.read"], ["operator.admin"]]) {
      const { provider } = await runtime.open({ agentId: "zatch", context: { authority: { kind: "operator", scopes }, assertCurrent() {} } });
      expect((await provider.search({ query: "fixture" })).hits.length).toBeGreaterThan(0);
      expect((await provider.get({ reference: { providerId: "memory-qdrant-forge", id: "a" } })).status).toBe("ok");
    }
    const unscoped = await runtime.open({ agentId: "zatch", context: { authority: { kind: "operator", scopes: [] }, assertCurrent() {} } });
    await expect(unscoped.provider.search({ query: "fixture" })).rejects.toThrow("denied");
    const missing = await runtime.open({ agentId: "unknown", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } });
    await expect(missing.provider.search({ query: "fixture" })).rejects.toThrow("denied");
    const foreign = await runtime.open({ agentId: "other", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } });
    await expect(foreign.provider.search({ query: "fixture" })).rejects.toThrow("denied");
  });

  it("withholds operator results if authority is revoked during a read", async () => {
    const service = backend();
    let revoked = false;
    service.get.mockImplementationOnce(async () => { revoked = true; return { id: "a", text: "private" }; });
    const { provider } = await createProviderRuntime(service, { zatch: namespace }).open({ agentId: "zatch", context: {
      authority: { kind: "operator", scopes: ["operator.read"] },
      assertCurrent() { if (revoked) throw new Error("revoked"); },
    } });
    await expect(provider.get({ reference: { providerId: "memory-qdrant-forge", id: "a" } })).rejects.toThrow("revoked");
  });

  it("canonicalizes an operator namespace that omits the policy environment", async () => {
    const service = backend();
    // The write path stores under the canonical namespace (environment=lab).
    // A configured namespace without the environment must resolve to the same
    // string, or the read filter matches nothing.
    const { provider } = await createProviderRuntime(service, { zatch: "agent=zatch:user=owner" }, config).open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    await provider.search({ query: "hello" });
    expect(service.search).toHaveBeenCalledWith(namespace, "hello", 5, 0, expect.any(Function));
  });

  it("drops an operator namespace that cannot be canonicalized", async () => {
    const service = backend();
    const runtime = createProviderRuntime(service, { zatch: "not-a-namespace" }, config);
    const { provider } = await runtime.open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    await expect(provider.search({ query: "hello" })).rejects.toThrow("denied");
  });
});
