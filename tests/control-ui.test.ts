// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import plugin from "../browser/index.js";

const agentId = "main";
const providerId = "memory-qdrant-forge";
const reference = { providerId, id: "record-one" };
const envelope = { version: 2, providerId, agentId };
const hit = { reference, excerpt: "<img src=x onerror=alert(1)>" };

function setup() {
  const container = document.createElement("div");
  const abort = new AbortController();
  const request = vi.fn();
  const connection = { connected: true, canRead: true };
  let onChange = () => {};
  const registerPage = vi.fn();
  const registerNavigation = vi.fn();
  const host = {
    request,
    connection,
    agents: { rows: [{ id: agentId, name: "Main" }, { id: "other" }], selectedId: agentId },
    ui: { registerPage, registerNavigation },
    subscribe(callback: () => void) {
      onChange = callback;
      return () => {};
    },
  };
  plugin.activate(host as unknown as Parameters<typeof plugin.activate>[0]);
  expect(registerNavigation).toHaveBeenCalledWith(expect.objectContaining({ page: { id: "memories" } }));
  const mounted = registerPage.mock.calls[0][0].mount(container, { host, signal: abort.signal });
  const submit = () => {
    container.querySelector("input")!.value = "check memory";
    container.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { cancelable: true }));
  };
  return { container, request, connection, refresh: () => onChange(), submit, mounted, abort };
}

beforeEach(() => vi.restoreAllMocks());

it("searches Forge and opens a plain-text preview under the same agent", async () => {
  const { container, request, submit, mounted } = setup();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ ...envelope, hits: [hit] }).mockResolvedValueOnce({
    ...envelope, status: "ok", reference, text: "<script>private sample</script>",
  });
  submit();
  await vi.waitFor(() => expect(container.querySelector("li button")).not.toBeNull());
  expect(request.mock.calls[0]).toEqual(["memory.search", { version: 2, agentId, query: "check memory", maxResults: 20 }]);
  expect(container.querySelector("li")?.textContent).toBe(hit.excerpt);
  container.querySelector<HTMLButtonElement>("li button")!.click();
  await vi.waitFor(() => expect(container.querySelector("pre")?.textContent).toBe("<script>private sample</script>"));
  expect(request.mock.calls[1]).toEqual(["memory.get", { agentId, reference }]);
  expect(container.querySelector("img, script")).toBeNull();
  mounted.dispose();
});

it("does not display results from a different memory provider", async () => {
  const { container, request, submit, mounted } = setup();
  request.mockResolvedValueOnce({ ...envelope, providerId: "memory-core", hits: [hit] });
  submit();
  await vi.waitFor(() => expect(container.textContent).toContain("Select Memory Forge"));
  expect(container.querySelector("li")).toBeNull();
  mounted.dispose();
});

it("drops a pending preview when the selected agent changes", async () => {
  const { container, request, submit, mounted } = setup();
  const pending = Promise.withResolvers<unknown>();
  request.mockResolvedValueOnce({ ...envelope, hits: [hit] }).mockReturnValueOnce(pending.promise);
  submit();
  await vi.waitFor(() => expect(container.querySelector("li button")).not.toBeNull());
  container.querySelector<HTMLButtonElement>("li button")!.click();
  const select = container.querySelector("select")!;
  select.value = "other";
  select.dispatchEvent(new Event("change"));
  pending.resolve({ ...envelope, status: "ok", reference, text: "old private content" });
  await pending.promise;
  expect(container.querySelector("li")).toBeNull();
  expect(container.textContent).not.toContain("old private content");
  mounted.dispose();
});

it("never submits a search after read access is lost", () => {
  const { container, request, connection, refresh, submit, mounted } = setup();
  connection.canRead = false;
  refresh();
  submit();
  expect(request).not.toHaveBeenCalled();
  expect(container.textContent).toContain("requires Gateway read access");
  mounted.dispose();
});

function button(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).find((item) => item.textContent === label)!;
}

it("checks Qdrant and Ollama separately from the explicit embedding test", async () => {
  const { container, request, mounted } = setup();
  request.mockResolvedValueOnce({
    operation: "status",
    qdrant: { reachable: true, latencyMs: 2 },
    ollama: { reachable: true, latencyMs: 3 },
  }).mockResolvedValueOnce({ operation: "embedding", ready: false });
  button(container, "Check providers").click();
  await vi.waitFor(() => expect(container.textContent).toContain("Reachable (3 ms)"));
  expect(request.mock.calls).toEqual([[providerId + ".diagnostics", { operation: "status" }]]);
  expect(container.textContent).toContain("Not tested");
  button(container, "Test embeddings").click();
  await vi.waitFor(() => expect(container.textContent).toContain("couldn’t produce a valid embedding"));
  expect(request.mock.calls[1]).toEqual([providerId + ".diagnostics", { operation: "embedding" }]);
  mounted.dispose();
});

it("keeps search working when an older Gateway lacks the diagnostics RPC", async () => {
  const { container, request, submit, mounted } = setup();
  request.mockRejectedValueOnce(new Error("unknown method: " + providerId + ".diagnostics"))
    .mockResolvedValueOnce({ ...envelope, hits: [hit] });
  button(container, "Check providers").click();
  await vi.waitFor(() => expect(container.textContent).toContain("diagnostics aren’t available"));
  expect(button(container, "Test embeddings").disabled).toBe(true);
  submit();
  await vi.waitFor(() => expect(container.querySelector("li")?.textContent).toBe(hit.excerpt));
  mounted.dispose();
});

it("drops diagnostics results after read access is lost", async () => {
  const { container, request, connection, refresh, mounted } = setup();
  const pending = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(pending.promise);
  button(container, "Test embeddings").click();
  connection.canRead = false;
  refresh();
  pending.resolve({ operation: "embedding", ready: true, dimensions: 4096, latencyMs: 10 });
  await pending.promise;
  expect(button(container, "Check providers").disabled).toBe(true);
  expect(container.textContent).toContain("Not tested");
  expect(container.textContent).not.toContain("4096 dimensions");
  mounted.dispose();
});
