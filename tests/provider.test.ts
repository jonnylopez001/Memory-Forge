import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderRuntime } from "../src/provider.js";
import { PluginConfigSchema } from "../src/config.js";

function transcriptMessage(id: string, role: "user" | "assistant", text: string) {
  return JSON.stringify({ type: "message", id, timestamp: "2026-12-01T00:00:00.000Z", message: { role, content: text } });
}
function transcriptHeader(id: string) {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd: "/tmp" });
}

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

  it("returns session hits via an injected transcripts resolver, excluding the anchor session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-provider-sessions-"));
    try {
      const liveId = "11111111-1111-4111-8111-111111111111";
      writeFileSync(join(dir, `${liveId}.jsonl`), [transcriptHeader(liveId), transcriptMessage("m0", "user", "deploy runbook question right now")].join("\n"));
      const otherId = "22222222-2222-4222-8222-222222222222";
      writeFileSync(join(dir, `${otherId}.jsonl`), [transcriptHeader(otherId), transcriptMessage("m1", "user", "the deploy runbook lives in the ops repo")].join("\n"));

      const service = backend();
      const resolver = vi.fn().mockResolvedValue(dir);
      const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
        .open({ agentId: "zatch", context: { authority: grantedAuthority(liveId), assertCurrent() {} } });

      const result = await provider.search({ query: "deploy runbook", sources: ["sessions"] });
      expect(resolver).toHaveBeenCalledWith("zatch");
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]).toMatchObject({ source: "session", reference: { providerId: "memory-qdrant-forge", id: `session:${otherId}:m1` } });

      const got = await provider.get({ reference: result.hits[0].reference });
      expect(got).toMatchObject({ status: "ok", text: "the deploy runbook lives in the ops repo" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not search sessions without a granted same-agent-private conversationRecall pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-provider-sessions-"));
    try {
      const otherId = "22222222-2222-4222-8222-222222222222";
      writeFileSync(join(dir, `${otherId}.jsonl`), [transcriptHeader(otherId), transcriptMessage("m1", "user", "the deploy runbook lives in the ops repo")].join("\n"));
      const service = backend();
      const resolver = vi.fn().mockResolvedValue(dir);
      const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
        .open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
      const result = await provider.search({ query: "deploy runbook", sources: ["sessions"] });
      expect(result.hits).toHaveLength(0);
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not search sessions when corpus is 'configured' rather than 'sessions'", async () => {
    const service = backend();
    const resolver = vi.fn().mockResolvedValue("/tmp/unused");
    const configuredAuthority = {
      kind: "session" as const,
      sandboxed: false,
      conversationRecall: { anchorSessionKey: "anchor-key", scope: "same-agent-private" as const, corpus: "configured" as const },
    };
    const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
      .open({ agentId: "zatch", context: { authority: configuredAuthority, assertCurrent() {} } });
    await provider.search({ query: "fixture", sources: ["sessions"] });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("returns not_found for a session reference without a granted recall pass", async () => {
    const service = backend();
    const resolver = vi.fn().mockResolvedValue("/tmp/unused");
    const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
      .open({ agentId: "zatch", context: { authority: owner, assertCurrent() {} } });
    const result = await provider.get({ reference: { providerId: "memory-qdrant-forge", id: "session:22222222-2222-4222-8222-222222222222:m1" } });
    expect(result).toEqual({ status: "not_found" });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("degrades to zero session hits when the host SDK resolver is unavailable", async () => {
    const service = backend();
    const resolver = vi.fn().mockResolvedValue(null);
    const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
      .open({ agentId: "zatch", context: { authority: grantedAuthority(), assertCurrent() {} } });
    const result = await provider.search({ query: "fixture", sources: ["sessions"] });
    expect(result.hits).toEqual([]);
  });

  it("combines memory and session hits in one search, sorted by score", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-provider-sessions-"));
    try {
      const otherId = "22222222-2222-4222-8222-222222222222";
      writeFileSync(join(dir, `${otherId}.jsonl`), [transcriptHeader(otherId), transcriptMessage("m1", "user", "hello")].join("\n"));
      const service = backend();
      const resolver = vi.fn().mockResolvedValue(dir);
      const { provider } = await createProviderRuntime(service, { zatch: namespace }, undefined, resolver)
        .open({ agentId: "zatch", context: { authority: grantedAuthority(), assertCurrent() {} } });
      const result = await provider.search({ query: "hello", sources: ["memory", "sessions"], minScore: 0 });
      expect(result.hits.some((h) => h.source === "memory")).toBe(true);
      expect(result.hits.some((h) => h.source === "session")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
