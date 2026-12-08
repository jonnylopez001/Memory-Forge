import { describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";

const fixtures = vi.hoisted(() => ({ search: vi.fn(), get: vi.fn(), close: vi.fn(), store: vi.fn(), getById: vi.fn(), softDelete: vi.fn() }));
vi.mock("../src/qdrant.js", () => ({ createQdrantClient: () => ({ raw: {}, targetCollection: "owned" }), bootstrapCollection: async () => ({}) }));
vi.mock("../src/vectors.js", () => ({ createVectorOps: () => ({ getById: fixtures.getById, softDelete: fixtures.softDelete }) }));
vi.mock("../src/embeddings.js", () => ({ OllamaEmbeddingProvider: class {} }));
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

function setup() {
  const tools = new Map<string, any>();
  const hooks = new Map<string, unknown>();
  const registerMemoryCapability = vi.fn();
  plugin.register({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    pluginConfig: { qdrant: { url: "http://127.0.0.1:1" },
      embedding: { provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen3-embedding:8b", dimensions: 4096 },
      providerOwnerNamespaces: { zatch: namespace }, automation: { autoRecall: true, autoCapture: true } },
    registerMemoryCapability,
    registerTool: (factory: any, opts) => { expect(factory.contextVersion).toBe(2); tools.set(opts!.name!, factory.create); },
    on: (name, handler) => { hooks.set(name, handler); },
  });
  return { tools, hooks, registerMemoryCapability };
}

describe("host tool authorization boundary", () => {
  it("registers the provider while suppressing unverified automation and mutations", async () => {
    const { tools, hooks, registerMemoryCapability } = setup();
    expect(registerMemoryCapability).toHaveBeenCalledOnce();
    expect(hooks.size).toBe(0);
    for (const name of ["forge_memory_update", "forge_memory_import", "forge_memory_export", "forge_memory_list", "forge_memory_status"]) {
      expect((await tools.get(name)(context()).execute("id", { namespace })).isError).toBe(true);
    }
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

  it("routes authorized reads through the provider and rechecks authority after the read", async () => {
    fixtures.search.mockReset().mockResolvedValue({ hits: [{ excerpt: "safe" }] });
    fixtures.close.mockReset().mockResolvedValue(undefined);
    const ctx = context();
    const result = await setup().tools.get("forge_memory_recall")(ctx).execute("id", { namespace, query: "hello" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).hits[0].excerpt).toBe("safe");
    expect(ctx.assertMemoryAudienceCurrent).toHaveBeenCalled();
    fixtures.search.mockImplementationOnce(async () => { ctx.assertInvocationCurrent.mockImplementation(() => { throw new Error("revoked"); }); return { hits: [{ excerpt: "secret" }] }; });
    const revoked = await setup().tools.get("forge_memory_recall")(ctx).execute("id", { namespace, query: "hello" });
    expect(revoked.isError).toBe(true);
    expect(JSON.stringify(revoked)).not.toContain("secret");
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

  it("rejects bulk deletion and foreign authority before any deletion", async () => {
    const tool = setup().tools.get("forge_memory_forget");
    const ctx = context();
    expect((await tool(ctx).execute("id", { namespace, ids: ["a", "b"] })).isError).toBe(true);
    expect((await tool({ ...ctx, memoryAudience: undefined }).execute("id", { namespace, ids: ["a"] })).isError).toBe(true);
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
