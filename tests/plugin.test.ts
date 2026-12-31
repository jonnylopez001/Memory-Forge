import { describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";

const fixtures = vi.hoisted(() => ({ search: vi.fn(), get: vi.fn(), close: vi.fn(), store: vi.fn(), getById: vi.fn(), softDelete: vi.fn(), count: vi.fn(), scroll: vi.fn(), upsert: vi.fn(), embed: vi.fn(), ping: vi.fn(), qdrantProbe: vi.fn(), findBySupersedesId: vi.fn(), retrieve: vi.fn(), findByContentHash: vi.fn() }));
vi.mock("../src/qdrant.js", () => ({ createQdrantClient: () => ({ raw: { count: fixtures.count, scroll: fixtures.scroll, retrieve: fixtures.retrieve }, targetCollection: "owned" }), bootstrapCollection: async () => ({}), probeQdrant: fixtures.qdrantProbe }));
vi.mock("../src/vectors.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/vectors.js")>(),
  createVectorOps: () => ({
    getById: fixtures.getById,
    softDelete: fixtures.softDelete,
    upsert: fixtures.upsert,
    findBySupersedesId: fixtures.findBySupersedesId,
    findByContentHash: fixtures.findByContentHash,
  }),
}));
vi.mock("../src/embeddings.js", () => ({ OllamaEmbeddingProvider: class { embed = fixtures.embed; ping = fixtures.ping; dimensions = 4096; } }));
vi.mock("../src/provider-backend.js", () => ({ createProviderBackend: () => ({}) }));
vi.mock("../src/store.js", () => ({ executeStore: fixtures.store }));
vi.mock("../src/provider.js", () => ({ createProviderRuntime: () => ({ open: async ({ context }: any) => {
  if (context.authority.audience?.kind !== "owner-private" || context.authority.audience.agentId !== "zatch") throw new Error("denied");
  context.assertCurrent();
  return { provider: { search: fixtures.search, get: fixtures.get, close: fixtures.close } };
} }) }));

const namespace = "agent=zatch:user=owner:environment=lab";
const context = () => ({ agentId: "zatch", sessionKey: "agent:zatch:test", sandboxed: false,
  memoryAudience: { kind: "owner-private" as const, agentId: "zatch" },
  assertInvocationCurrent: vi.fn(), assertMemoryAudienceCurrent: vi.fn() });

function setup(
  automation = { autoRecall: true, autoCapture: true },
  ownerNamespace = namespace,
) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, unknown>();
  const hookOptions = new Map<string, unknown>();
  const descriptors = new Map<string, any>();
  const registerMemoryCapability = vi.fn();
  const registerGatewayMethod = vi.fn<NonNullable<Parameters<typeof plugin.register>[0]["registerGatewayMethod"]>>();
  plugin.register({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    pluginConfig: { qdrant: { url: "http://127.0.0.1:1" },
      embedding: { provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen3-embedding:8b", dimensions: 4096 },
      providerOwnerNamespaces: { zatch: ownerNamespace }, readOnlySources: ["legacy-source"], automation },
    registerMemoryCapability,
    registerGatewayMethod,
    registerTool: (factory: any, opts) => { expect(factory.contextVersion).toBe(2); tools.set(opts!.name!, factory.create);
      descriptors.set(opts!.name!, factory.create(context()).parameters); },
    on: (name: string, handler: unknown, options?: { requiresToolAuthority?: unknown }) => {
      hookOptions.set(options?.requiresToolAuthority ? `${name}:authorized` : name, options);
      hooks.set(options?.requiresToolAuthority ? `${name}:authorized` : name, handler);
    },
  });
  return { tools, hooks, hookOptions, registerMemoryCapability, descriptors, registerGatewayMethod };
}

describe("host tool authorization boundary", () => {
  it("registers the provider while suppressing unverified automation and mutations", async () => {
    const { tools, hooks, registerMemoryCapability } = setup();
    expect(registerMemoryCapability).toHaveBeenCalledWith(expect.objectContaining({
      recallToolNames: ["forge_memory_recall"],
      deterministicRecallToolName: "forge_memory_recall",
      supportsPrivateTranscriptRecall: true,
    }));
    expect(hooks.size).toBe(0);
    expect((await tools.get("forge_memory_status")(context()).execute("id", { namespace })).isError).toBe(true);
  });

  it("routes a host-granted Remember invocation to session search and formats Active Memory evidence", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [{ excerpt: "Earlier owner turn", score: 1 }] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const grant = { anchorSessionKey: "agent:zatch:webchat:direct:fixture",
      scope: "same-agent-private" as const, corpus: "sessions" as const };
    const tool = setup().tools.get("forge_memory_recall");
    const allowed = { ...context(), conversationRecall: grant };
    const result = await tool(allowed).execute("id", { query: "fixture" });
    expect(result.details).toEqual({ results: [{ snippet: "Earlier owner turn", score: 1 }] });
    expect(fixtures.search).toHaveBeenCalledExactlyOnceWith({
      query: "fixture", maxResults: 5, minScore: 0, sources: ["sessions"],
    });
    expect(allowed.assertMemoryAudienceCurrent).toHaveBeenCalled();
    fixtures.search.mockClear();
    // The host grants conversationRecall to any allowlisted direct chat, so a
    // non-owner audience with a valid grant must still be refused.
    const guest = { kind: "conversation" as const, agentId: "zatch",
      sessionKey: "agent:zatch:telegram:direct:guest", sessionId: "guest-id" };
    for (const denied of [
      { ...allowed, sandboxed: true },
      { ...allowed, assertInvocationCurrent: undefined },
      { ...allowed, memoryAudience: guest },
      { ...allowed, memoryAudience: undefined },
      { ...allowed, memoryAudience: { kind: "owner-private" as const, agentId: "other" } },
      { ...allowed, assertMemoryAudienceCurrent: undefined },
    ]) {
      expect((await tool(denied).execute("id", { query: "fixture" })).isError).toBe(true);
    }
    expect(fixtures.search).not.toHaveBeenCalled();
  });

  it("denies absent, foreign, sandboxed and revoked authority before backend access", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const tool = setup().tools.get("forge_memory_recall");
    for (const ctx of [ { ...context(), memoryAudience: undefined }, { ...context(), sandboxed: true },
      { ...context(), assertInvocationCurrent: undefined }, { ...context(), memoryAudience: { kind: "owner-private", agentId: "other" } },
      { ...context(), assertMemoryAudienceCurrent: () => { throw new Error("revoked"); } } ]) {
      expect((await tool(ctx).execute("id", { namespace, query: "hello" })).isError).toBe(true);
    }
    expect((await tool(context()).execute("id", { namespace: "agent=other:user=owner", query: "hello" })).isError).toBe(true);
    expect(fixtures.search).not.toHaveBeenCalled();
  });

  it.each(["assertMemoryAudienceCurrent", "assertInvocationCurrent"] as const)(
    "denies owner-scoped tool calls before backend access when %s is missing",
    async (callback) => {
      for (const mock of [fixtures.store, fixtures.getById, fixtures.search, fixtures.count,
        fixtures.scroll, fixtures.upsert, fixtures.softDelete]) mock.mockClear();
      const { tools } = setup();
      const ctx = { ...context(), [callback]: undefined };
      const id = "a070c513-551e-4f7a-b961-edf505331c2a";
      const calls = {
        forge_memory_store: { namespace, text: "fixture", category: "fact" },
        forge_memory_get: { namespace, id },
        forge_memory_recall: { query: "fixture" },
        forge_memory_list: { namespace },
        forge_memory_update: { namespace, id, text: "updated fixture" },
        forge_memory_forget: { namespace, ids: [id] },
        forge_memory_export: { namespace },
      };
      for (const [name, params] of Object.entries(calls)) {
        const result = await tools.get(name)(ctx).execute("id", params);
        expect(result, name).toMatchObject({
          isError: true, details: { error: "Memory access denied" },
        });
      }
      for (const mock of [fixtures.store, fixtures.getById, fixtures.search, fixtures.count,
        fixtures.scroll, fixtures.upsert, fixtures.softDelete]) expect(mock).not.toHaveBeenCalled();
    },
  );

  it("routes authorized reads through the provider and rechecks authority after the read", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [{ excerpt: "safe" }] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const ctx = context();
    const result = await setup().tools.get("forge_memory_recall")(ctx).execute("id", { query: "hello" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).hits[0].excerpt).toBe("safe");
    expect(ctx.assertMemoryAudienceCurrent).toHaveBeenCalled();
    fixtures.search.mockImplementationOnce(async () => { ctx.assertInvocationCurrent.mockImplementation(() => { throw new Error("revoked"); }); return { hits: [{ excerpt: "secret" }] }; });
    const revoked = await setup().tools.get("forge_memory_recall")(ctx).execute("id", { namespace, query: "hello" });
    expect(revoked.isError).toBe(true);
    expect(JSON.stringify(revoked)).not.toContain("secret");
  });

  it("uses the configured recall floor and preserves an explicit zero", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const recall = setup().tools.get("forge_memory_recall")(context());

    await recall.execute("id", { query: "fixture" });
    await recall.execute("id", { query: "fixture", minimumScore: 0 });
    expect(fixtures.search).toHaveBeenNthCalledWith(1, expect.objectContaining({ minScore: 0.65 }), expect.anything());
    expect(fixtures.search).toHaveBeenNthCalledWith(2, expect.objectContaining({ minScore: 0 }), expect.anything());
  });

  it("forwards includeReadOnly and reports each hit's origin", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [
      { reference: { providerId: "memory-qdrant-forge", id: "owned-1" }, excerpt: "owned", score: 0.9, origin: "forge" },
      { reference: { providerId: "memory-qdrant-forge", id: "ro:openclaw-memories:7" }, excerpt: "legacy", score: 0.8, origin: "read-only", collection: "openclaw-memories" },
      { reference: { providerId: "memory-qdrant-forge", id: "unmarked" }, excerpt: "unmarked", score: 0.7 },
    ] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const recall = setup().tools.get("forge_memory_recall")(context());

    const result = await recall.execute("id", { query: "fixture" });
    expect(fixtures.search).toHaveBeenLastCalledWith(expect.objectContaining({ query: "fixture" }), { includeReadOnly: true, withOrigin: true });
    expect(JSON.parse(result.content[0].text).hits).toEqual([
      { id: "owned-1", origin: "forge", excerpt: "owned", score: 0.9 },
      { id: "ro:openclaw-memories:7", origin: "read-only", collection: "openclaw-memories", excerpt: "legacy", score: 0.8 },
      // Fail closed: a hit not positively marked Forge-owned is labelled read-only.
      { id: "unmarked", origin: "read-only", excerpt: "unmarked", score: 0.7 },
    ]);

    await recall.execute("id", { query: "fixture", includeReadOnly: false });
    expect(fixtures.search).toHaveBeenLastCalledWith(expect.objectContaining({ query: "fixture" }), { includeReadOnly: false, withOrigin: true });

    fixtures.search.mockClear();
    const bad = await recall.execute("id", { query: "fixture", includeReadOnly: "no" });
    expect(bad.isError).toBe(true);
    expect(fixtures.search).not.toHaveBeenCalled();
  });

  it("stores only for a mapped owner and derives provenance from the trusted session", async () => {
    fixtures.store.mockReset().mockResolvedValue({ ok: true, record: { id: "fixture" } });
    const tool = setup().tools.get("forge_memory_store");
    const ctx = context();
    const result = await tool(ctx).execute("id", { namespace, text: "safe", category: "fact" });
    expect(result.isError).toBeUndefined();
    expect(fixtures.store).toHaveBeenCalledWith(expect.objectContaining({ namespace, source: "explicit", sourceSessionId: ctx.sessionKey }), expect.any(Object));
    const forged = await tool(ctx).execute("id", { namespace, text: "safe", category: "fact", sourceSessionId: "forged" });
    expect(forged.isError).toBe(true);
    expect(fixtures.store).toHaveBeenCalledTimes(1);
  });

  it("does not log raw store arguments before rejecting a caller", async () => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const store = setup().tools.get("forge_memory_store");
      const result = await store({ ...context(), memoryAudience: undefined }).execute("id", {
        namespace, text: "private store probe", category: "fact",
      });
      expect(result).toMatchObject({ isError: true });
      expect(diagnostic).not.toHaveBeenCalled();
    } finally {
      diagnostic.mockRestore();
    }
  });

  it("rejects bulk deletion and foreign authority before any deletion", async () => {
    const tool = setup().tools.get("forge_memory_forget");
    const ctx = context();
    expect((await tool(ctx).execute("id", { namespace, ids: ["a", "b"] })).isError).toBe(true);
    expect((await tool({ ...ctx, memoryAudience: undefined }).execute("id", { namespace, ids: ["a"] })).isError).toBe(true);
  });

  it("does not dispatch a store write when authority is revoked during embedding", async () => {
    const ctx = context();
    const { executeStore } = await vi.importActual<typeof import("../src/store.js")>("../src/store.js");
    fixtures.store.mockImplementationOnce(executeStore);
    fixtures.findByContentHash.mockReset().mockResolvedValue(null);
    fixtures.upsert.mockClear();
    fixtures.embed.mockReset().mockImplementation(async () => {
      ctx.assertMemoryAudienceCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return { vectors: [[1]] };
    });

    const store = setup().tools.get("forge_memory_store");
    const result = await store(ctx).execute("id", {
      namespace, text: "A valid memory that must not be written", category: "fact",
    });
    expect(result).toMatchObject({ isError: true, details: { code: "internal", error: "revoked" } });
    expect(fixtures.embed).toHaveBeenCalledOnce();
    expect(fixtures.upsert).not.toHaveBeenCalled();
  });

  it("distinguishes a dispatched store from a write blocked by the guard", async () => {
    const { executeStore } = await vi.importActual<typeof import("../src/store.js")>("../src/store.js");
    fixtures.store.mockImplementationOnce(executeStore);
    fixtures.findByContentHash.mockReset().mockResolvedValue(null);
    fixtures.embed.mockReset().mockResolvedValue({ vectors: [[1]] });
    fixtures.upsert.mockReset().mockRejectedValue(new Error("timeout"));

    const store = setup().tools.get("forge_memory_store");
    const result = await store(context()).execute("id", {
      namespace, text: "A memory with uncertain write outcome", category: "fact",
    });
    expect(result).toMatchObject({ isError: true, details: { code: "outcome_unknown" } });
    expect(fixtures.upsert).toHaveBeenCalledOnce();
  });

  it("does not dispatch a deletion when authority is revoked during the lookup", async () => {
    const id = "a070c513-551e-4f7a-b961-edf505331c2a";
    const ctx = context();
    fixtures.getById.mockReset().mockImplementationOnce(async () => {
      ctx.assertInvocationCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return { id, namespace };
    });
    fixtures.softDelete.mockClear();

    const forget = setup().tools.get("forge_memory_forget");
    const result = await forget(ctx).execute("id", { namespace, ids: [id] });
    expect(result).toMatchObject({ isError: true, details: { code: "internal", error: "revoked" } });
    expect(fixtures.getById).toHaveBeenCalledOnce();
    expect(fixtures.softDelete).not.toHaveBeenCalled();
  });

  it("reports uncertain outcome if a dispatched deletion times out", async () => {
    fixtures.getById.mockResolvedValue({ id: "a070c513-551e-4f7a-b961-edf505331c2a" });
    fixtures.softDelete.mockRejectedValue(new Error("timeout"));
    const tool = setup().tools.get("forge_memory_forget");
    const result = await tool(context()).execute("id", { namespace, ids: ["a070c513-551e-4f7a-b961-edf505331c2a"] });
    expect(result).toMatchObject({ isError: true, details: { code: "outcome_unknown" } });
    expect(fixtures.softDelete).toHaveBeenCalledOnce();
  });
});

describe("bound automatic memory", () => {
  const binding = {
    sessionKey: "agent:zatch:test",
    senderId: "owner",
    channelId: "discord",
    accountId: "zatch",
  };
  const automation = { namespace, binding, autoRecall: true, autoCapture: true };
  const message = "I prefer deployment announcements in the operations channel.";
  const turn = () => ({
    ...context(),
    ...binding,
    channel: "discord",
    channelId: "conversation-id",
    inputProvenance: { kind: "external_user" },
  });

  type Hook = (event: { currentUserMessage?: string; prompt?: string }, ctx: Record<string, unknown>) =>
    Promise<{ prependContext: string } | undefined>;
  const toolAuthority = (allowed = true) => ({
    allows: vi.fn(() => allowed),
    routeForPluginTool: vi.fn((pluginId: string, tool: string) =>
      allowed && pluginId === "memory-qdrant-forge" && tool === "forge_memory_recall" ? "direct" : undefined),
    assertActive: vi.fn(),
  });

  it.each([
    ["agent=zatch:user=owner", namespace],
    [namespace, "agent=zatch:user=owner"],
  ])("uses canonical authority for owner %s and binding %s", async (owner, boundNamespace) => {
    fixtures.search.mockReset().mockResolvedValue({
      hits: [{ reference: { id: "record" }, excerpt: "Existing preference", score: 0.8 }],
    });
    fixtures.store.mockReset().mockResolvedValue({ ok: true });
    const { hooks } = setup({ ...automation, namespace: boundNamespace }, owner);
    const recall = hooks.get("before_prompt_build:authorized") as Hook;
    const capture = hooks.get("before_prompt_build") as Hook;
    const authorized = () => ({ ...turn(), toolAuthority: toolAuthority() });
    for (const hook of [recall, capture]) {
      expect(await hook({ currentUserMessage: message }, { ...authorized(), senderId: "other" })).toBeUndefined();
      expect(await hook({ currentUserMessage: message }, { ...authorized(), sandboxed: true })).toBeUndefined();
      expect(await hook({ currentUserMessage: message }, {
        ...authorized(), inputProvenance: { kind: "internal_system" },
      })).toBeUndefined();
      expect(await hook({ prompt: message }, authorized())).toBeUndefined();
    }
    const foreign = setup({
      ...automation,
      namespace: "agent=zatch:user=other:environment=lab",
    }, owner).hooks;
    expect(await (foreign.get("before_prompt_build:authorized") as Hook)({ currentUserMessage: message }, authorized())).toBeUndefined();
    expect(await (foreign.get("before_prompt_build") as Hook)({ currentUserMessage: message }, authorized())).toBeUndefined();
    expect(fixtures.search).not.toHaveBeenCalled();
    expect(fixtures.store).not.toHaveBeenCalled();

    const result = await recall({ currentUserMessage: message }, authorized());
    expect(result?.prependContext).toContain("Existing preference");
    expect(fixtures.search).toHaveBeenCalledWith({ query: message });
    expect(await capture({ currentUserMessage: message }, turn())).toBeUndefined();
    expect(fixtures.store).toHaveBeenCalledWith(expect.objectContaining({
      namespace, text: message, source: "auto-capture", sourceSessionId: binding.sessionKey,
    }), expect.any(Object));
    await capture({ currentUserMessage: message }, turn());
    expect(fixtures.store).toHaveBeenCalledTimes(1);
  });

  it("registers recall as authorized prompt enrichment and capture as an ordinary hook", () => {
    const { hooks, hookOptions } = setup(automation);
    expect(hookOptions.get("before_prompt_build:authorized")).toEqual({ requiresToolAuthority: "after-prefilter" });
    expect(hooks.has("before_prompt_build")).toBe(true);
    const recallOnly = setup({ ...automation, autoCapture: false }).hooks;
    expect([...recallOnly.keys()]).toEqual(["before_prompt_build:authorized"]);
    const captureOnly = setup({ ...automation, autoRecall: false }).hooks;
    expect([...captureOnly.keys()]).toEqual(["before_prompt_build"]);
  });

  it("recalls only when the turn may call forge_memory_recall", async () => {
    fixtures.search.mockReset().mockResolvedValue({
      hits: [{ reference: { id: "record" }, excerpt: "Existing preference", score: 0.8 }],
    });
    const recall = setup(automation).hooks.get("before_prompt_build:authorized") as Hook;
    const { routeForPluginTool: _omit, ...noRoute } = toolAuthority();
    for (const authority of [undefined, noRoute, toolAuthority(false)]) {
      expect(await recall({ currentUserMessage: message }, { ...turn(), toolAuthority: authority })).toBeUndefined();
    }
    expect(fixtures.search).not.toHaveBeenCalled();
  });

  it("drops recalled context when the authority or invocation ends during the search", async () => {
    fixtures.search.mockReset().mockResolvedValue({
      hits: [{ reference: { id: "record" }, excerpt: "Existing preference", score: 0.8 }],
    });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const recall = setup(automation).hooks.get("before_prompt_build:authorized") as Hook;
    const ended = () => { throw new Error("inactive"); };

    const stale = toolAuthority();
    fixtures.search.mockImplementationOnce(async () => {
      stale.assertActive.mockImplementation(ended);
      return { hits: [{ reference: { id: "record" }, excerpt: "Existing preference", score: 0.8 }] };
    });
    expect(await recall({ currentUserMessage: message }, { ...turn(), toolAuthority: stale })).toBeUndefined();

    expect(await recall({ currentUserMessage: message }, {
      ...turn(), toolAuthority: toolAuthority(), hookInvocation: { assertActive: ended },
    })).toBeUndefined();

    const live = await recall({ currentUserMessage: message }, {
      ...turn(), toolAuthority: toolAuthority(), hookInvocation: { assertActive: vi.fn() },
    });
    expect(live?.prependContext).toContain("Existing preference");
  });

  it("skips capture once the hook invocation is no longer awaited", async () => {
    fixtures.store.mockReset().mockResolvedValue({ ok: true });
    const capture = setup({ ...automation, autoRecall: false }).hooks.get("before_prompt_build") as Hook;
    await capture({ currentUserMessage: message }, {
      ...turn(), hookInvocation: { assertActive: () => { throw new Error("inactive"); } },
    });
    expect(fixtures.store).not.toHaveBeenCalled();
  });
});

describe("Forge list authorization", () => {
  const foreign = "agent=other:user=owner:environment=lab";

  it("rejects foreign namespaces and missing owner authority before Qdrant access", async () => {
    fixtures.count.mockClear();
    fixtures.scroll.mockClear();
    const list = setup().tools.get("forge_memory_list");
    for (const [ctx, requested] of [
      [context(), foreign],
      [{ ...context(), memoryAudience: undefined }, namespace],
      [{ ...context(), sandboxed: true }, namespace],
    ] as const) {
      const result = await list(ctx).execute("id", { namespace: requested });
      expect(result).toMatchObject({ isError: true, details: { error: "Memory access denied" } });
    }
    expect(fixtures.count).not.toHaveBeenCalled();
    expect(fixtures.scroll).not.toHaveBeenCalled();
  });

  it("uses the canonical owner namespace and keeps foreign rows out of the response", async () => {
    fixtures.count.mockReset().mockResolvedValue({ count: 1 });
    fixtures.scroll.mockReset().mockResolvedValue({ points: [
      { id: "owned", payload: { namespace } },
      { id: "foreign", payload: { namespace: foreign } },
    ] });
    const list = setup().tools.get("forge_memory_list");
    const result = await list(context()).execute("id", { namespace: "agent=zatch:user=owner" });
    expect(result).toMatchObject({ details: { ok: true, items: [{ id: "owned", namespace }] } });
    expect(fixtures.scroll.mock.calls[0][1].filter.must).toContainEqual({
      key: "namespace", match: { value: namespace },
    });
  });

  it("stops before fetching records when authority is revoked during the count", async () => {
    const ctx = context();
    fixtures.scroll.mockClear();
    fixtures.count.mockReset().mockImplementation(async () => {
      ctx.assertMemoryAudienceCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return { count: 1 };
    });
    const list = setup().tools.get("forge_memory_list");
    const result = await list(ctx).execute("id", { namespace });
    expect(result).toMatchObject({ isError: true, details: { error: "revoked" } });
    expect(fixtures.scroll).not.toHaveBeenCalled();
  });
});

describe("Forge update authorization", () => {
  const id = "a070c513-551e-4f7a-b961-edf505331c2a";
  const foreign = "agent=other:user=owner:environment=lab";
  const record = { id, namespace, text: "Original decision", embedding: [1] };

  it("denies foreign namespaces and missing owner authority before Qdrant access", async () => {
    fixtures.getById.mockClear();
    fixtures.upsert.mockClear();
    const update = setup().tools.get("forge_memory_update");
    for (const [ctx, requested] of [
      [context(), foreign],
      [{ ...context(), memoryAudience: undefined }, namespace],
    ] as const) {
      const result = await update(ctx).execute("id", { namespace: requested, id, importance: 0.6 });
      expect(result).toMatchObject({ isError: true, details: { error: "Memory access denied" } });
    }
    expect(fixtures.getById).not.toHaveBeenCalled();
    expect(fixtures.upsert).not.toHaveBeenCalled();
  });

  it("rejects a foreign record returned by the backend and allows the canonical owner update", async () => {
    fixtures.getById.mockReset()
      .mockResolvedValueOnce({ ...record, namespace: foreign })
      .mockResolvedValueOnce(record);
    fixtures.findBySupersedesId.mockReset().mockResolvedValue(null);
    fixtures.upsert.mockReset().mockResolvedValue(undefined);
    const update = setup().tools.get("forge_memory_update");
    const params = { namespace: "agent=zatch:user=owner", id, importance: 0.6 };
    expect(await update(context()).execute("id", params))
      .toMatchObject({ isError: true, details: { code: "not_found" } });
    expect(fixtures.upsert).not.toHaveBeenCalled();

    expect(await update(context()).execute("id", params))
      .toMatchObject({ details: { ok: true, record: { id, namespace, importance: 0.6 } } });
    expect(fixtures.getById).toHaveBeenCalledWith(namespace, id);
    expect(fixtures.upsert).toHaveBeenCalledOnce();
  });

  it("stops before writing when authority is revoked during embedding", async () => {
    const ctx = context();
    fixtures.getById.mockReset().mockResolvedValue(record);
    fixtures.findBySupersedesId.mockReset().mockResolvedValue(null);
    fixtures.upsert.mockClear();
    fixtures.embed.mockReset().mockImplementation(async () => {
      ctx.assertMemoryAudienceCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return { vectors: [[1]] };
    });
    const update = setup().tools.get("forge_memory_update");
    const result = await update(ctx).execute("id", { namespace, id, text: "Updated decision" });
    expect(result).toMatchObject({ isError: true, details: { error: "revoked" } });
    expect(fixtures.upsert).not.toHaveBeenCalled();
  });

  it("does not retire the predecessor when authority is revoked during replacement", async () => {
    const ctx = context();
    fixtures.getById.mockReset().mockResolvedValue(record);
    fixtures.softDelete.mockClear();
    fixtures.upsert.mockReset().mockImplementation(async () => {
      ctx.assertInvocationCurrent.mockImplementation(() => { throw new Error("revoked"); });
    });
    const update = setup().tools.get("forge_memory_update");
    const result = await update(ctx).execute("id", { namespace, id, supersede: true });
    expect(result).toMatchObject({ isError: true, details: { code: "outcome_unknown" } });
    expect(fixtures.upsert).toHaveBeenCalledOnce();
    expect(fixtures.softDelete).not.toHaveBeenCalled();
  });
});

describe("Forge export authorization", () => {
  const foreignNamespace = "agent=other:user=owner:environment=lab";

  it("rejects foreign namespaces and missing owner authority before querying Qdrant", async () => {
    fixtures.count.mockClear();
    fixtures.scroll.mockClear();
    const exportMemory = setup().tools.get("forge_memory_export");
    for (const [ctx, requested] of [
      [context(), foreignNamespace],
      [{ ...context(), memoryAudience: undefined }, namespace],
      [{ ...context(), sandboxed: true }, namespace],
    ] as const) {
      const result = await exportMemory(ctx).execute("id", { namespace: requested });
      expect(result).toMatchObject({ isError: true, details: { error: "Memory access denied" } });
    }
    expect(fixtures.count).not.toHaveBeenCalled();
    expect(fixtures.scroll).not.toHaveBeenCalled();
  });

  it("supports the advertised pagination and returns only the owner's records", async () => {
    fixtures.count.mockReset().mockResolvedValue({ count: 2 });
    fixtures.scroll.mockReset().mockResolvedValue({ points: [
      { id: 4, payload: { namespace } },
      { id: 5, payload: { namespace: foreignNamespace } },
    ] });
    const { tools, descriptors } = setup();
    const descriptor = descriptors.get("forge_memory_export");
    expect(Object.keys(descriptor.properties).sort()).toEqual([
      "cursor", "includeDeleted", "maxPages", "namespace", "pageSize",
    ]);
    const result = await tools.get("forge_memory_export")(context()).execute("id", {
      namespace: "agent=zatch:user=owner", cursor: 4, pageSize: 2, maxPages: 1,
    });
    expect(result).toMatchObject({ details: {
      ok: true, items: [{ id: "4", namespace }], nextCursor: 5, truncated: true,
    } });
    expect(fixtures.scroll).toHaveBeenCalledOnce();
    expect(fixtures.scroll).toHaveBeenCalledWith("owned", expect.objectContaining({
      offset: 4, limit: 2, with_vector: false,
    }));
  });

  it("stops paging and withholds fetched records when authority is revoked", async () => {
    const ctx = context();
    fixtures.count.mockReset().mockResolvedValue({ count: 2 });
    fixtures.scroll.mockReset().mockImplementation(async () => {
      ctx.assertMemoryAudienceCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return { points: [{ id: 4, payload: { namespace, text: "withheld" } }], next_page_offset: 5 };
    });
    const exportMemory = setup().tools.get("forge_memory_export");
    const result = await exportMemory(ctx).execute("id", { namespace, pageSize: 1, maxPages: 2 });
    expect(result).toMatchObject({ isError: true, details: { error: "revoked" } });
    expect(JSON.stringify(result)).not.toContain("withheld");
    expect(fixtures.scroll).toHaveBeenCalledOnce();
  });
});

describe("Forge admin import", () => {
  const point = { id: 4, payload: { namespace, text: "Legacy decision" } };

  it("registers import as an admin Gateway method and fails closed without the host fence", async () => {
    const { tools, registerGatewayMethod } = setup();
    expect(tools.has("forge_memory_import")).toBe(false);
    expect(registerGatewayMethod).toHaveBeenCalledWith(
      "memory-qdrant-forge.import", expect.any(Function),
      { scope: "operator.admin", profileAccess: "required" },
    );
    fixtures.scroll.mockClear();
    const [, importMemory] = registerGatewayMethod.mock.calls[0];
    expect(await importMemory({ params: { dryRun: false } })).toMatchObject({
      ok: false, code: "access_denied",
    });
    expect(await importMemory({
      params: { source: "unconfigured", dryRun: false }, assertHandlerCurrent: vi.fn(),
    })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(fixtures.scroll).not.toHaveBeenCalled();
  });

  it("previews by default and only writes on an explicit apply", async () => {
    const [, importMemory] = setup().registerGatewayMethod.mock.calls[0];
    const assertHandlerCurrent = vi.fn();
    fixtures.scroll.mockReset().mockResolvedValue({ points: [point] });
    fixtures.upsert.mockReset().mockResolvedValue(undefined);
    fixtures.findByContentHash.mockReset().mockResolvedValue(null);
    fixtures.retrieve.mockReset().mockResolvedValue([{ ...point, vector: [1] }]);
    expect(await importMemory({ params: {}, assertHandlerCurrent }))
      .toMatchObject({ ok: true, dryRun: true, scanned: 1, imported: 1 });
    expect(fixtures.upsert).not.toHaveBeenCalled();

    expect(await importMemory({ params: { dryRun: false }, assertHandlerCurrent }))
      .toMatchObject({ ok: true, dryRun: false, scanned: 1, imported: 1 });
    expect(fixtures.upsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ namespace, text: point.payload.text }),
    );
  });

  it("stops before writing if the host revokes the request during retrieval", async () => {
    const [, importMemory] = setup().registerGatewayMethod.mock.calls[0];
    const assertHandlerCurrent = vi.fn();
    fixtures.scroll.mockReset().mockResolvedValue({ points: [point] });
    fixtures.findByContentHash.mockReset().mockResolvedValue(null);
    fixtures.upsert.mockClear();
    fixtures.retrieve.mockReset().mockImplementation(async () => {
      assertHandlerCurrent.mockImplementation(() => { throw new Error("revoked"); });
      return [{ ...point, vector: [1] }];
    });
    await expect(importMemory({ params: { dryRun: false }, assertHandlerCurrent }))
      .rejects.toThrow("revoked");
    expect(fixtures.upsert).not.toHaveBeenCalled();
  });
});

describe("Forge provider diagnostics", () => {
  function diagnostics() {
    const { registerGatewayMethod } = setup();
    const [, handler, options] = registerGatewayMethod.mock.calls.find(([name]) =>
      name === "memory-qdrant-forge.diagnostics")!;
    expect(options).toEqual({ scope: "operator.read", profileAccess: "required" });
    return handler;
  }

  it("checks both providers without embedding or returning raw service errors", async () => {
    fixtures.embed.mockClear();
    fixtures.qdrantProbe.mockResolvedValue({ ok: true, latencyMs: 2, version: "internal" });
    fixtures.ping.mockResolvedValue({ ok: false, latencyMs: 3, error: "private endpoint" });
    expect(await diagnostics()({ params: { operation: "status" }, assertHandlerCurrent: vi.fn() }))
      .toEqual({
        operation: "status",
        qdrant: { reachable: true, latencyMs: 2 },
        ollama: { reachable: false, latencyMs: 3 },
      });
    expect(fixtures.embed).not.toHaveBeenCalled();
  });

  it("only embeds fixed test text and rejects missing authority or caller-supplied data", async () => {
    fixtures.embed.mockReset().mockResolvedValue({ vectors: [[1, 2, 3]], latencyMs: 5 });
    const check = diagnostics();
    const assertHandlerCurrent = vi.fn();
    expect(await check({ params: { operation: "embedding" } })).toEqual({
      ok: false, code: "access_unavailable",
    });
    expect(await check({
      params: { operation: "embedding", input: "user data" }, assertHandlerCurrent,
    })).toEqual({ ok: false, code: "invalid_input" });
    expect(fixtures.embed).not.toHaveBeenCalled();
    expect(await check({ params: { operation: "embedding" }, assertHandlerCurrent }))
      .toEqual({ operation: "embedding", ready: true, dimensions: 4096, latencyMs: 5 });
    expect(fixtures.embed).toHaveBeenCalledExactlyOnceWith({ input: "Memory Forge readiness check" });
  });

  it("shares a pending embed while verifying authority separately for each caller", async () => {
    const pending = Promise.withResolvers<unknown>();
    fixtures.embed.mockReset().mockReturnValue(pending.promise);
    const check = diagnostics();
    const revoked = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => {
      throw new Error("revoked");
    });
    const params = { operation: "embedding" };
    const revokedResult = expect(check({ params, assertHandlerCurrent: revoked })).rejects.toThrow("revoked");
    const current = check({ params, assertHandlerCurrent: vi.fn() });
    pending.reject(new Error("private backend error"));
    await revokedResult;
    expect(await current).toEqual({ operation: "embedding", ready: false });
    expect(fixtures.embed).toHaveBeenCalledOnce();
  });
});
