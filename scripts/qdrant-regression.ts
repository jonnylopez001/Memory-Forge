/** Disposable real-server regression. Never connects to an existing database. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PluginConfigSchema } from "../src/config.js";
import { bootstrapCollection, createQdrantClient } from "../src/qdrant.js";
import { createVectorOps } from "../src/vectors.js";
import { executeStore } from "../src/store.js";
import { executeRecall } from "../src/recall.js";
import { executeExport, executeForget, executeList, executeUpdate } from "../src/ops.js";
import type { EmbeddingProvider } from "../src/embeddings.js";
import { createProviderBackend } from "../src/provider-backend.js";
import { createProviderRuntime } from "../src/provider.js";
import plugin from "../src/index.js";

const binary = process.argv[2];
if (!binary) throw new Error("Usage: npm run test:qdrant -- /absolute/path/to/qdrant");
const scratch = await mkdtemp(join(tmpdir(), "forge-qdrant-regression-"));
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const address = probe.address();
assert(address && typeof address !== "string");
const port = address.port;
await new Promise<void>(done => probe.close(() => done()));
const configPath = join(scratch, "config.yaml");
await writeFile(configPath, JSON.stringify({
  log_level: "WARN", storage: { storage_path: join(scratch, "storage") },
  service: { host: "127.0.0.1", http_port: port, grpc_port: null },
  cluster: { enabled: false },
}));
const child = spawn(resolve(binary), ["--config-path", configPath, "--disable-telemetry"], {
  cwd: scratch, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", QDRANT__SERVICE__HOST: "127.0.0.1", QDRANT__SERVICE__HTTP_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", chunk => { log = (log + chunk).slice(-8000); });
child.stderr.on("data", chunk => { log = (log + chunk).slice(-8000); });
const exited = once(child, "exit");
const url = `http://127.0.0.1:${port}`;
try {
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) throw new Error(`Disposable Qdrant exited: ${log}`);
    try { ready = (await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(250) })).ok; } catch { /* startup */ }
    if (ready) break;
    await delay(100);
  }
  assert(ready, `Disposable Qdrant did not start: ${log}`);
  const config = PluginConfigSchema.parse({ qdrant: { url, collectionAlias: "forge_fixture_active" },
    embedding: { provider: "ollama", dimensions: 4 }, readOnlySources: [] });
  const qdrant = createQdrantClient(config, { qdrantApiKey: null });
  await bootstrapCollection(qdrant, 4);
  const vectors = createVectorOps(qdrant);
  const embedding = { embed: async () => ({ vectors: [[1, 0, 0, 0]], latencyMs: 0 }) } as unknown as EmbeddingProvider;
  const storeDeps = { config, vectors, embedding };
  const readDeps = { config, qdrantClient: qdrant.raw, ownedCollection: qdrant.targetCollection };
  const recallDeps = { ...storeDeps, ...readDeps };
  const namespace = "agent=zatch:user=fixture:environment=lab";
  const input = { namespace, text: "A durable fixture preference", category: "preference" };
  const first = await executeStore(input, storeDeps);
  assert(first.ok);
  let revoked = false;
  const providerRuntime = createProviderRuntime(createProviderBackend(config, embedding, vectors, qdrant), { zatch: namespace });
  const opened = await providerRuntime.open({ agentId: "zatch", context: {
    authority: { kind: "session", sandboxed: false, audience: { kind: "owner-private", agentId: "zatch" } },
    assertCurrent() { if (revoked) throw new Error("fixture authority revoked"); },
  } });
  const providerSearch = await opened.provider.search({ query: "fixture", minScore: 0.5, sources: ["memory"] });
  assert.equal(providerSearch.hits.length, 1);
  assert.equal(providerSearch.hits[0].reference.id, first.record.id);
  const providerGet = await opened.provider.get({ reference: providerSearch.hits[0].reference });
  assert(providerGet.status === "ok" && providerGet.text === input.text);
  revoked = true;
  await assert.rejects(() => opened.provider.search({ query: "fixture" }), /revoked/);
  await opened.provider.close();
  const denied = await providerRuntime.open({ agentId: "zatch", context: {
    authority: { kind: "session", sandboxed: false, audience: { kind: "owner-private", agentId: "other" } }, assertCurrent() {},
  } });
  await assert.rejects(() => denied.provider.search({ query: "fixture" }), /denied/);
  await denied.provider.close();
  const operator = await providerRuntime.open({ agentId: "zatch", context: {
    authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {},
  } });
  const operatorSearch = await operator.provider.search({ query: "fixture", minScore: 0.5 });
  assert.equal(operatorSearch.hits[0]?.reference.id, first.record.id);
  const operatorGet = await operator.provider.get({ reference: operatorSearch.hits[0].reference });
  assert(operatorGet.status === "ok" && operatorGet.text === input.text);
  await operator.provider.close();
  const duplicate = await executeStore(input, { ...storeDeps, vectors: createVectorOps(qdrant) });
  assert(!duplicate.ok && duplicate.code === "duplicate");
  const other = await executeStore({ ...input, namespace: "agent=other:user=fixture:environment=lab" }, storeDeps);
  assert(other.ok);
  let recalled = await executeRecall({ namespace, query: "fixture" }, recallDeps);
  assert(recalled.ok && recalled.hits.length === 1 && recalled.hits[0].record.id === first.record.id);
  assert((await executeForget({ namespace, ids: [first.record.id] }, { config, vectors })).ok);
  recalled = await executeRecall({ namespace, query: "fixture" }, recallDeps);
  assert(recalled.ok && recalled.hits.length === 0);
  const listed = await executeList({ namespace }, readDeps);
  assert(listed.ok && listed.total === 0 && listed.items.length === 0);
  const exported = await executeExport({ namespace }, readDeps);
  assert(exported.ok && exported.items.length === 0);
  const audit = await executeExport({ namespace, includeDeleted: true }, readDeps);
  assert(audit.ok && audit.items.length === 1 && audit.items[0].deletedAt);
  assert(!(await vectors.getById(other.record.namespace, other.record.id))?.deletedAt);
  const restored = await executeStore(input, storeDeps);
  assert(restored.ok);
  const superseded = await executeUpdate({ namespace, id: restored.record.id, text: "Updated fixture preference", supersede: true }, storeDeps);
  assert(superseded.ok);
  recalled = await executeRecall({ namespace, query: "fixture" }, recallDeps);
  assert(recalled.ok && recalled.hits.length === 1 && recalled.hits[0].record.id === superseded.record.id);
  // Multi-page UUID traversal with an interspersed tombstone and other namespaces.
  const pageNamespace = "agent=zatch:user=pagination:environment=test";
  const pageIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const stored = await executeStore({ ...input, namespace: pageNamespace, text: `Pagination fixture ${i}` }, storeDeps);
    assert(stored.ok);
    pageIds.push(stored.record.id);
  }
  const deletedPageId = pageIds.pop()!;
  assert((await executeForget({ namespace: pageNamespace, ids: [deletedPageId] }, { config, vectors })).ok);
  const seenIds: string[] = [];
  let listCursor: string | number | undefined;
  let listComplete = false;
  for (let page = 0; page < 10; page++) {
    const result = await executeList({ namespace: pageNamespace, limit: 2, cursor: listCursor }, readDeps);
    assert(result.ok);
    assert.equal(result.total, 5);
    assert(result.items.length <= 2);
    for (const record of result.items) {
      assert(!seenIds.includes(record.id));
      seenIds.push(record.id);
    }
    if (result.nextCursor === null) { listComplete = true; break; }
    assert.equal(typeof result.nextCursor, "string");
    listCursor = result.nextCursor;
  }
  assert(listComplete, "listing must terminate");
  assert.deepEqual([...seenIds].sort(), [...pageIds].sort());
  // Exercise the registered tool factories, not just the underlying operations.
  const toolNamespace = "agent=zatch:user=tool-fixture:environment=lab";
  let revokeOnEmbed = false;
  let toolRevoked = false;
  const ollama = createHttpServer((request, response) => {
    assert.equal(request.url, "/api/embeddings");
    request.resume();
    request.on("end", () => {
      if (revokeOnEmbed) toolRevoked = true;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ embedding: [1, 0, 0, 0] }));
    });
  });
  ollama.listen(0, "127.0.0.1");
  await once(ollama, "listening");
  try {
    const endpoint = ollama.address();
    assert(endpoint && typeof endpoint !== "string");
    type Registration = Parameters<NonNullable<Parameters<typeof plugin.register>[0]["registerTool"]>>[0];
    type ToolFactory = Extract<Registration, { contextVersion: 2 }>;
    const tools = new Map<string, ToolFactory>();
    plugin.register({
      logger: {},
      pluginConfig: {
        ...config,
        qdrant: { ...config.qdrant, apiKeyEnv: "FORGE_FIXTURE_QDRANT_API_KEY" },
        embedding: { ...config.embedding, baseUrl: `http://127.0.0.1:${endpoint.port}` },
        providerOwnerNamespaces: { zatch: toolNamespace },
      },
      registerTool(tool, options) {
        assert("contextVersion" in tool && options?.name);
        tools.set(options.name, tool);
      },
    });
    const invoke = (operation: string, params: Record<string, unknown>) => {
      const factory = tools.get(`forge_memory_${operation}`);
      assert(factory, `missing ${operation} registration`);
      return factory.create({
        agentId: "zatch",
        sessionKey: "agent:zatch:fixture",
        sandboxed: false,
        memoryAudience: { kind: "owner-private", agentId: "zatch" },
        assertInvocationCurrent() {},
        assertMemoryAudienceCurrent() { if (toolRevoked) throw new Error("fixture audience revoked"); },
      }).execute("fixture", { namespace: toolNamespace, ...params });
    };
    const stored = await invoke("store", { text: "A tool fixture preference", category: "preference" });
    assert(!stored.isError, stored.content[0].text);
    const record = (stored.details as { record: { id: string; text: string } }).record;
    assert.equal((await vectors.getById(toolNamespace, record.id))?.sourceSessionId, "agent:zatch:fixture");
    const search = await invoke("recall", { query: "fixture" });
    assert.deepEqual((search.details as { hits: { reference: { id: string } }[] }).hits.map(hit => hit.reference.id), [record.id]);
    const get = await invoke("get", { id: record.id });
    assert.equal((get.details as { text: string }).text, record.text);
    const foreign = await invoke("get", { namespace: other.record.namespace, id: other.record.id });
    assert.equal((foreign.details as { code: string }).code, "denied");
    const forgotten = await invoke("forget", { ids: [record.id] });
    assert(!forgotten.isError, forgotten.content[0].text);
    assert((await vectors.getById(toolNamespace, record.id))?.deletedAt);

    revokeOnEmbed = true;
    const blocked = await invoke("store", { text: "Revoked tool fixture", category: "preference" });
    assert(toolRevoked && blocked.isError);
    const afterRevocation = await executeList({ namespace: toolNamespace, includeDeleted: true }, readDeps);
    assert(afterRevocation.ok);
    assert.deepEqual(afterRevocation.items.map(item => item.id), [record.id]);
    console.log("Registered tool regression passed: store/recall/get/forget, foreign-namespace denial, and no write after revocation during embedding.");
  } finally {
    ollama.close();
    await once(ollama, "close");
  }
  console.log("Real Qdrant regression passed: owner-scoped provider search/get and revocation, durable dedupe, namespace isolation, forget/recall/list/export, audit tombstones, re-store, supersede, and UUID pagination.");
} finally {
  child.kill("SIGTERM");
  await exited;
}
