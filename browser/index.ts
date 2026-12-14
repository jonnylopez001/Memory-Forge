import type { ControlUiPlugin, ControlUiView } from "openclaw/plugin-sdk/control-ui";
import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";
import type { ProviderDiagnosticsResult } from "../src/status.js";
import "./style.css";

const pluginId = "memory-qdrant-forge";
const label = "Memory Forge";

type Runtime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type Provider = NonNullable<Awaited<ReturnType<Runtime["open"]>>["provider"]>;
type Search = Awaited<ReturnType<Provider["search"]>>;
type Hit = Search["hits"][number];
type GatewayResult = { version: 2; providerId: string; agentId: string };
type RecordResult = GatewayResult & Awaited<ReturnType<Provider["get"]>>;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function createDiagnostics(
  host: Parameters<ControlUiView>[1]["host"],
  signal: AbortSignal,
  lifetime: AbortSignal,
) {
  const section = element("section");
  section.className = "forge-memory-diagnostics";
  section.setAttribute("aria-label", "Provider diagnostics");
  const heading = element("h2", "Provider diagnostics");
  const actions = element("div");
  const refresh = element("button", "Check providers");
  const test = element("button", "Test embeddings");
  for (const button of [refresh, test]) {
    button.type = "button";
    button.className = "btn";
  }
  actions.append(refresh, test);
  const summary = element("dl");
  const qdrant = element("dd", "Not checked");
  const ollama = element("dd", "Not checked");
  const embedding = element("dd", "Not tested");
  summary.append(element("dt", "Qdrant"), qdrant, element("dt", "Ollama"), ollama,
    element("dt", "Embeddings"), embedding);
  const message = element("p");
  message.setAttribute("role", "status");
  section.append(heading, actions, summary, message);

  let available = false;
  let supported = true;
  let pending = false;
  let generation = 0;
  const canCheck = () => !signal.aborted && !lifetime.aborted &&
    host.connection.connected && host.connection.canRead;
  function update() {
    const nextAvailable = canCheck();
    if (!nextAvailable && available) {
      generation++;
      pending = false;
      supported = true;
      qdrant.textContent = ollama.textContent = "Not checked";
      embedding.textContent = "Not tested";
      message.textContent = "";
    }
    available = nextAvailable;
    refresh.disabled = test.disabled = !available || !supported || pending;
  }

  const describe = ({ reachable, latencyMs }: Extract<ProviderDiagnosticsResult, { operation: "status" }>["qdrant"]) =>
    reachable ? `Reachable (${latencyMs} ms)` : "Unavailable";

  async function check(operation: ProviderDiagnosticsResult["operation"]) {
    if (!canCheck() || !supported || pending) return;
    const current = ++generation;
    const stillCurrent = () => canCheck() && current === generation;
    pending = true;
    update();
    message.textContent = operation === "status" ? "Checking providers…" : "Generating a test embedding…";
    try {
      const result = await host.request<ProviderDiagnosticsResult | { code: string }>(
        `${pluginId}.diagnostics`, { operation },
      );
      if (!stillCurrent()) return;
      if ("code" in result && result.code === "access_unavailable") {
        supported = false;
        message.textContent = "Provider diagnostics aren’t available on this Gateway.";
      } else if ("operation" in result && result.operation === "status" && operation === "status") {
        qdrant.textContent = describe(result.qdrant);
        ollama.textContent = describe(result.ollama);
        message.textContent = "Provider status updated.";
      } else if ("operation" in result && result.operation === "embedding" && operation === "embedding") {
        embedding.textContent = result.ready
          ? `Ready (${result.dimensions} dimensions, ${result.latencyMs} ms)`
          : "Ollama couldn’t produce a valid embedding.";
        message.textContent = "Embedding test complete.";
      } else {
        message.textContent = "Couldn’t read the diagnostics response. Try again.";
      }
    } catch (error) {
      if (!stillCurrent()) return;
      supported = !(error instanceof Error && error.message === `unknown method: ${pluginId}.diagnostics`);
      message.textContent = supported
        ? "Couldn’t run diagnostics. Check your Gateway access and try again."
        : "Provider diagnostics aren’t available on this Gateway.";
    } finally {
      if (stillCurrent()) {
        pending = false;
        update();
      }
    }
  }

  refresh.addEventListener("click", () => void check("status"), { signal: lifetime });
  test.addEventListener("click", () => void check("embedding"), { signal: lifetime });
  return { section, update };
}

const mount: ControlUiView = (container, { host, signal }) => {
  const root = element("section");
  root.className = "forge-memory-page";
  const heading = element("h1", label);
  const form = element("form");
  form.setAttribute("role", "search");
  const agentLabel = element("label", "Agent");
  const agents = element("select");
  agentLabel.append(agents);
  const queryLabel = element("label", "Search memories");
  const query = element("input");
  query.type = "search";
  query.required = true;
  query.maxLength = 2000;
  queryLabel.append(query);
  const submit = element("button", "Search");
  submit.type = "submit";
  submit.className = "btn primary";
  form.append(agentLabel, queryLabel, submit);
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("ul");
  results.className = "forge-memory-results";
  results.setAttribute("aria-label", "Search results");
  const preview = element("section");
  preview.className = "forge-memory-preview";
  preview.setAttribute("aria-label", "Record preview");
  preview.hidden = true;
  const previewTitle = element("h2", "Record preview");
  previewTitle.tabIndex = -1;
  const close = element("button", "Close preview");
  close.type = "button";
  close.className = "btn";
  const previewStatus = element("p");
  previewStatus.setAttribute("role", "status");
  const previewText = element("pre");
  const previewHeader = element("div");
  previewHeader.append(previewTitle, close);
  preview.append(previewHeader, previewStatus, previewText);
  const body = element("div");
  body.className = "forge-memory-body";
  body.append(results, preview);
  const lifetime = new AbortController();
  const diagnostics = createDiagnostics(host, signal, lifetime.signal);
  root.append(heading, diagnostics.section, form, status, body);
  container.append(root);

  const events = { signal: lifetime.signal };
  let searchGeneration = 0;
  let previewGeneration = 0;
  let selectedResult: HTMLButtonElement | undefined;
  const resultRecords = new Map<HTMLButtonElement, Hit>();
  let available = false;
  let agentId = "";

  function clearPreview() {
    previewGeneration++;
    selectedResult?.setAttribute("aria-expanded", "false");
    selectedResult = undefined;
    preview.hidden = true;
    previewText.textContent = "";
    previewStatus.textContent = "";
  }

  function clearResults() {
    searchGeneration++;
    resultRecords.clear();
    results.replaceChildren();
    clearPreview();
  }

  function updateAccess() {
    if (signal.aborted || lifetime.signal.aborted) return;
    diagnostics.update();
    const previousAgent = agentId;
    const previouslyAvailable = available;
    const rows = host.agents.rows;
    const ids = new Set(rows.map((agent) => agent.id));
    const nextAgent = [agents.value, host.agents.selectedId, host.agents.defaultId]
      .find((id) => id && ids.has(id)) ?? rows[0]?.id ?? "";
    const options = rows.map((agent) => {
      const option = element("option", agent.name || agent.id);
      option.value = agent.id;
      return option;
    });
    const existing = Array.from(agents.options);
    if (options.length !== existing.length || options.some((item, i) =>
      item.value !== existing[i]?.value || item.text !== existing[i]?.text)) {
      agents.replaceChildren(...options);
    }
    agents.value = nextAgent;
    agentId = nextAgent;
    available = host.connection.connected && host.connection.canRead && Boolean(agentId);
    agents.disabled = !available;
    query.disabled = !available;
    submit.disabled = !available;
    if (!available || agentId !== previousAgent) clearResults();
    if (!available || !previouslyAvailable || agentId !== previousAgent) {
      status.textContent = !host.connection.connected
        ? "Waiting for the Gateway connection."
        : !host.connection.canRead
          ? "Memory search requires Gateway read access."
          : !agentId ? "No agent is available to search." : "";
    }
  }

  const current = (agent: string) =>
    !signal.aborted && !lifetime.signal.aborted && available && agentId === agent &&
    host.connection.connected && host.connection.canRead;

  async function openRecord(hit: Hit, button: HTMLButtonElement, agent: string) {
    if (!current(agent)) return;
    clearPreview();
    const generation = previewGeneration;
    selectedResult = button;
    button.setAttribute("aria-expanded", "true");
    preview.hidden = false;
    previewStatus.textContent = "Loading memory…";
    previewTitle.focus();
    try {
      const record = await host.request<RecordResult>("memory.get", { agentId: agent, reference: hit.reference });
      if (!current(agent) || previewGeneration !== generation) return;
      if (record.version !== 2 || record.providerId !== pluginId || record.agentId !== agent ||
          (record.status === "ok" && (record.reference.id !== hit.reference.id ||
           record.reference.providerId !== pluginId || record.reference.revision !== hit.reference.revision ||
           record.reference.fragment !== hit.reference.fragment))) {
        previewStatus.textContent = "Forge could not verify this record.";
        return;
      }
      if (record.status !== "ok") {
        previewStatus.textContent = "This memory is no longer available.";
        return;
      }
      previewText.textContent = record.text;
      previewStatus.textContent = record.truncated ? "This preview shows part of the memory." : "";
    } catch {
      if (current(agent) && previewGeneration === generation) {
        previewStatus.textContent = "Couldn’t open the memory. Select the result to retry.";
      }
    }
  }

  async function search() {
    const agent = agentId;
    const value = query.value.trim();
    if (!value || !current(agent)) return;
    clearResults();
    const generation = searchGeneration;
    status.textContent = "Searching…";
    try {
      const page = await host.request<GatewayResult & Search>("memory.search", {
        version: 2, agentId: agent, query: value, maxResults: 20,
      });
      if (!current(agent) || searchGeneration !== generation) return;
      if (page.version !== 2 || page.providerId !== pluginId || page.agentId !== agent) {
        status.textContent = "Select Memory Forge as the Gateway’s memory engine to search here.";
        return;
      }
      const hits = page.hits.filter((hit) => hit.reference.providerId === pluginId);
      for (const hit of hits) {
        const row = element("li");
        const button = element("button");
        button.type = "button";
        button.setAttribute("aria-expanded", "false");
        button.append(element("span", hit.excerpt || "Open memory record"));
        resultRecords.set(button, hit);
        row.append(button);
        results.append(row);
      }
      const count = hits.length;
      status.textContent = count ? `${count} ${count === 1 ? "result" : "results"}` : "No matching memories.";
      if (page.coverage === "partial" || page.warning) status.textContent += " Results may be incomplete.";
    } catch {
      if (current(agent) && searchGeneration === generation) {
        status.textContent = "Couldn’t search Forge for this agent. Check its memory namespace and try again.";
      }
    }
  }

  form.addEventListener("submit", (event) => { event.preventDefault(); void search(); }, events);
  results.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    const hit = button && resultRecords.get(button);
    if (button && hit) void openRecord(hit, button, agentId);
  }, events);
  agents.addEventListener("change", updateAccess, events);
  close.addEventListener("click", () => {
    const button = selectedResult;
    clearPreview();
    button?.focus();
  }, events);
  const unsubscribe = host.subscribe(updateAccess);
  updateAccess();
  return { dispose() {
    lifetime.abort();
    unsubscribe();
    root.remove();
  } };
};

export default {
  id: pluginId,
  activate(host) {
    const removePage = host.ui.registerPage({ id: "memories", label, mount });
    const removeNavigation = host.ui.registerNavigation({
      id: "memories", label, page: { id: "memories" }, icon: "bookOpenText",
    });
    return () => { removeNavigation(); removePage(); };
  },
} satisfies ControlUiPlugin;
