import { describe, expect, it, vi } from "vitest";
import { createProviderRuntime } from "../src/provider.js";
import { PluginConfigSchema } from "../src/config.js";

const namespace = "agent=zatch:user=owner:environment=lab";
const owner = { kind: "session" as const, sandboxed: false, audience: { kind: "owner-private" as const, agentId: "zatch" } };
const backend = () => ({ search: vi.fn().mockResolvedValue([{ id: "a", text: "one\ntwo\nthree", score: 0.8 }, { id: "b", text: "low", score: 0.1 }]), get: vi.fn().mockResolvedValue({ id: "a", text: "one\ntwo\nthree" }), health: vi.fn().mockResolvedValue({ status: "ready" as const }) });
const config = PluginConfigSchema.parse({ qdrant: { url: "https://qdrant.example" }, embedding: { provider: "ollama", baseUrl: "http://ollama.example", model: "qwen3-embedding:8b", dimensions: 4096 }, scoping: { requireNamespace: true, defaultEnvironment: "lab" } });

describe("provider runtime", () => {
  it("scopes reads to the mapped owner and honors score and line bounds", async () => {
    const service = backend();
    const { provider } = await createProviderRuntime(service, { zatch: namespace }).open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    const result = await provider.search({ query: "hello", minScore: 0.5 });
    expect(result.hits).toHaveLength(1);
    expect(service.search).toHaveBeenCalledWith(namespace, "hello", 5, 0.5, expect.any(Function), { includeReadOnly: true });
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
    service.health.mockResolvedValueOnce({ status: "ready", message: "Qdrant ok" });
    expect(await denied.provider.health()).toEqual({ status: "ready", message: "Qdrant ok" });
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
    expect(service.search).toHaveBeenCalledWith(namespace, "hello", 5, 0, expect.any(Function), { includeReadOnly: true });
  });

  it("drops an operator namespace that cannot be canonicalized", async () => {
    const service = backend();
    const runtime = createProviderRuntime(service, { zatch: "not-a-namespace" }, config);
    const { provider } = await runtime.open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    await expect(provider.search({ query: "hello" })).rejects.toThrow("denied");
  });
});

describe("sessions source (cross-conversation recall)", () => {
  const grantedAuthority = (anchorSessionId?: string) => ({
    kind: "session" as const,
    sandboxed: false,
    audience: { kind: "owner-private" as const, agentId: "zatch" },
    sessionId: anchorSessionId,
    conversationRecall: { anchorSessionKey: "anchor-key", scope: "same-agent-private" as const, corpus: "sessions" as const },
  });

  it("advertises the sessions capability", async () => {
    const service = backend();
    const { provider } = await createProviderRuntime(service, { zatch: namespace }).open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    expect(provider.capabilities.sources).toEqual(["memory", "sessions"]);
  });

  const mockRecall = () => ({
    search: vi.fn().mockResolvedValue([{ id: "session:prior:0:hash", score: 1, text: "the deploy runbook lives in the ops repo" }]),
    get: vi.fn().mockResolvedValue({ text: "the deploy runbook lives in the ops repo" }),
  });

  it("routes protected sessions search and get through the host-backed reader", async () => {
    const recall = mockRecall();
    const service = backend();
    const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, recall)
      .open({ agentId: "zatch", context: { authority: grantedAuthority("helper-id"), assertCurrent() {} } });
    const { hits } = await provider.search({ query: "deploy runbook", sources: ["sessions"] });
    expect(recall.search).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "zatch", sessionId: "helper-id", anchorSessionKey: "anchor-key",
    }), "deploy runbook", 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].source).toBe("session");
    expect(await provider.get({ reference: hits[0].reference }))
      .toMatchObject({ status: "ok", text: "the deploy runbook lives in the ops repo" });
    expect(recall.get).toHaveBeenCalledOnce();
    expect(service.search).not.toHaveBeenCalled();
    expect(service.get).not.toHaveBeenCalled();
  });

  it.each([
    owner,
    { ...grantedAuthority(), sandboxed: true },
    { ...grantedAuthority(), conversationRecall: {
      anchorSessionKey: "anchor-key", scope: "same-agent-private" as const, corpus: "configured" as const,
    } },
    { kind: "operator" as const, scopes: ["operator.admin"] },
    // A granted pass from a non-owner direct chat must not reach the owner's sessions.
    { ...grantedAuthority(), audience: { kind: "conversation" as const, agentId: "zatch",
      sessionKey: "agent:zatch:telegram:direct:guest", sessionId: "guest-id" } },
    { ...grantedAuthority(), audience: undefined },
    { ...grantedAuthority(), audience: { kind: "owner-private" as const, agentId: "other" } },
  ])("does not read session history without the appropriate host grant", async (authority) => {
    const recall = mockRecall();
    const { provider } = await createProviderRuntime(backend(), { zatch: namespace }, undefined, recall)
      .open({ agentId: "zatch", context: { authority, assertCurrent() {} } });
    expect(await provider.search({ query: "fixture", sources: ["sessions"] })).toEqual({ hits: [] });
    expect(await provider.get({ reference: { providerId: "memory-qdrant-forge", id: "session:prior:0:hash" } }))
      .toEqual({ status: "not_found" });
    expect(recall.search).not.toHaveBeenCalled();
    expect(recall.get).not.toHaveBeenCalled();
  });

  it("combines memory and session hits using the existing score order", async () => {
    const { provider } = await createProviderRuntime(backend(), { zatch: namespace }, undefined, mockRecall())
      .open({ agentId: "zatch", context: { authority: grantedAuthority(), assertCurrent() {} } });
    const result = await provider.search({ query: "deploy", sources: ["memory", "sessions"] });
    expect(result.hits.map((hit) => hit.source)).toEqual(["session", "memory", "memory"]);
  });

  it("keeps the backend's ranked order within memory hits when merging sources", async () => {
    // Hybrid ranking can put a lower-cosine record first; the merge must not re-sort it away.
    const ranked = { ...backend(), search: vi.fn().mockResolvedValue([
      { id: "keyword", text: "exact keyword match", score: 0.6 },
      { id: "dense", text: "dense neighbour", score: 0.7 },
      { id: "tail", text: "tail", score: 0.5 },
    ]) };
    const recall = { ...mockRecall(), search: vi.fn().mockResolvedValue([
      { id: "session:prior:0:hash", score: 0.65, text: "session line" },
      { id: "session:prior:1:hash", score: 0.4, text: "older session line" },
    ]) };
    const { provider } = await createProviderRuntime(ranked, { zatch: namespace }, undefined, recall)
      .open({ agentId: "zatch", context: { authority: grantedAuthority(), assertCurrent() {} } });
    const result = await provider.search({ query: "keyword", sources: ["memory", "sessions"], maxResults: 4 });
    expect(result.hits.map((hit) => hit.reference.id)).toEqual(["session:prior:0:hash", "keyword", "dense", "tail"]);
    const memoryOnly = await provider.search({ query: "keyword", sources: ["memory"] });
    expect(memoryOnly.hits.map((hit) => hit.reference.id)).toEqual(["keyword", "dense", "tail"]);
  });

  describe("read-only source selection and provenance", () => {
    const rows = [
      { id: "owned", text: "owned", score: 0.9, origin: "forge" as const },
      { id: "ro:openclaw-memories:7", text: "legacy", score: 0.8, origin: "read-only" as const, collection: "openclaw-memories" },
      { id: "unmarked", text: "unmarked", score: 0.7 },
    ];
    const open = async (service: ReturnType<typeof backend>) => (await createProviderRuntime(service, { zatch: namespace })
      .open({ agentId: "zatch", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } })).provider;

    it("keeps the host-visible hit shape unchanged when no Forge options are passed", async () => {
      const service = backend();
      service.search.mockResolvedValueOnce(rows);
      const result = await (await open(service)).search({ query: "q", maxResults: 10 });
      expect(service.search).toHaveBeenCalledWith(namespace, "q", 10, 0, expect.any(Function), { includeReadOnly: true });
      for (const hit of result.hits) {
        expect(hit).not.toHaveProperty("origin");
        expect(hit).not.toHaveProperty("collection");
      }
      expect(result.hits).toHaveLength(3);
    });

    it("forwards includeReadOnly=false and drops anything not positively Forge-owned", async () => {
      const service = backend();
      service.search.mockResolvedValueOnce(rows);
      const result = await (await open(service)).search({ query: "q", maxResults: 10 }, { includeReadOnly: false, withOrigin: true });
      expect(service.search).toHaveBeenCalledWith(namespace, "q", 10, 0, expect.any(Function), { includeReadOnly: false });
      expect(result.hits).toEqual([{ reference: { providerId: "memory-qdrant-forge", id: "owned" }, excerpt: "owned", score: 0.9, source: "memory", origin: "forge" }]);
    });

    it("attaches origin and collection when asked", async () => {
      const service = backend();
      service.search.mockResolvedValueOnce(rows);
      const result = await (await open(service)).search({ query: "q", maxResults: 10 }, { withOrigin: true });
      expect(result.hits.map((h) => [h.reference.id, (h as { origin?: string }).origin, (h as { collection?: string }).collection])).toEqual([
        ["owned", "forge", undefined],
        ["ro:openclaw-memories:7", "read-only", "openclaw-memories"],
        ["unmarked", "read-only", undefined],
      ]);
    });

    it("rejects a non-boolean includeReadOnly before reading", async () => {
      const service = backend();
      await expect((await open(service)).search({ query: "q" }, { includeReadOnly: "no" as never })).rejects.toThrow("Unsupported");
      expect(service.search).not.toHaveBeenCalled();
    });
  });
});
