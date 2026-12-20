import { describe, expect, it, vi } from "vitest";
import type { SessionTranscriptCorpusEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { createSessionRecall, type RecallSdk } from "../src/sessions.js";

const anchorSessionKey = "agent:zatch:webchat:direct:anchor";
const privateKey = "agent:zatch:webchat:direct:earlier";
const scope = { agentId: "zatch", anchorSessionKey, sessionId: "helper", guard() {} };
const prior: SessionTranscriptCorpusEntry = {
  agentId: "zatch", sessionKey: privateKey, sessionId: "earlier", sessionFile: "sqlite:earlier",
  transcriptSource: "sqlite", artifactKind: "active-session", sessionKind: "interactive",
};

function setup() {
  const store = {
    [anchorSessionKey]: { sessionId: "anchor", chatType: "direct" },
    [privateKey]: { sessionId: "earlier", chatType: "direct" },
  };
  const sdk = {
    listSessionTranscriptCorpusEntriesForAgent: vi.fn<RecallSdk["listSessionTranscriptCorpusEntriesForAgent"]>().mockResolvedValue([prior]),
    loadMemorySearchSessionStore: vi.fn<RecallSdk["loadMemorySearchSessionStore"]>().mockResolvedValue({ store }),
    statSessionEntry: vi.fn<RecallSdk["statSessionEntry"]>().mockResolvedValue({ size: 500 }),
    buildSessionEntry: vi.fn<RecallSdk["buildSessionEntry"]>().mockResolvedValue({
      content: "User: The deployment runbook is in the ops repository.\nAssistant: Other runbook\nUser: runbook key AKIA1234567890ABCDEF",
      messageTimestampsMs: [1, 2, 3],
      lineProvenance: [
        { originClass: "owner", sessionKind: "interactive", observedAt: 1 },
        { originClass: "agent", sessionKind: "interactive", observedAt: 2 },
        { originClass: "owner", sessionKind: "interactive", observedAt: 3 },
      ],
    }),
  };
  return { sdk, store, recall: createSessionRecall({}, async () => sdk) };
}

describe("host SDK session recall", () => {
  it("searches SQLite owner lines and reopens the same evidence by reference", async () => {
    const { recall, sdk } = setup();
    const hits = await recall.search(scope, "deployment runbook", 5);
    expect(hits).toEqual([{
      id: expect.stringMatching(/^session:earlier:0:[a-f0-9]{64}$/),
      text: "The deployment runbook is in the ops repository.", score: 1,
    }]);
    expect(sdk.listSessionTranscriptCorpusEntriesForAgent).toHaveBeenCalledWith("zatch",
      expect.objectContaining({ readOnly: true, includeRetainedSqlite: false }));
    expect(sdk.buildSessionEntry).toHaveBeenCalledWith("sqlite:earlier",
      expect.objectContaining({ agentId: "zatch", sessionId: "earlier", sessionKey: privateKey }));
    expect(await recall.get(scope, hits[0].id)).toEqual({ text: hits[0].text });
    sdk.buildSessionEntry.mockResolvedValue(null);
    expect(await recall.get(scope, hits[0].id)).toBeNull();
  });

  it("ignores stop words and recall phrasing when scoring", async () => {
    const { recall, sdk } = setup();
    // Only "the" and "is" overlap with the owner line; that is not a match.
    expect(await recall.search(scope, "what is the weather", 5)).toEqual([]);
    // Scores count topic words only: both of them match here.
    const [hit] = await recall.search(scope, "do you remember what I said about the deployment runbook?", 5);
    expect(hit).toMatchObject({ text: "The deployment runbook is in the ops repository.", score: 1 });
    expect((await recall.search(scope, "ops weather", 5))[0]?.score).toBe(0.5);
    // A query with no topic words never reaches the host SDK.
    sdk.listSessionTranscriptCorpusEntriesForAgent.mockClear();
    expect(await recall.search(scope, "Do you remember what we said earlier? It's in there.", 5)).toEqual([]);
    expect(sdk.listSessionTranscriptCorpusEntriesForAgent).not.toHaveBeenCalled();
  });

  it.each([
    { agentId: "main" },
    { artifactKind: "retained-session" },
    { sessionKind: "subagent" },
    { generatedByCronRun: true },
    { generatedByDreamingNarrative: true },
    { sessionFile: "old.jsonl.reset.2026-12-17" },
    { sessionId: "helper" },
    { sessionId: "anchor" },
  ] satisfies Array<Partial<SessionTranscriptCorpusEntry>>)("skips an ineligible corpus entry %j", async (change) => {
    const { recall, sdk } = setup();
    sdk.listSessionTranscriptCorpusEntriesForAgent.mockResolvedValue([{ ...prior, ...change }]);
    expect(await recall.search(scope, "runbook", 5)).toEqual([]);
    expect(sdk.buildSessionEntry).not.toHaveBeenCalled();
  });

  it("rejects a private transcript that also has a group alias, including on get", async () => {
    const { recall, sdk, store } = setup();
    const [hit] = await recall.search(scope, "runbook", 5);
    sdk.buildSessionEntry.mockClear();
    sdk.loadMemorySearchSessionStore.mockResolvedValue({ store: {
      ...store, "agent:zatch:webchat:group:shared": { sessionId: "earlier", chatType: "group" },
    } });
    expect(await recall.search(scope, "runbook", 5)).toEqual([]);
    expect(await recall.get(scope, hit.id)).toBeNull();
    expect(sdk.buildSessionEntry).not.toHaveBeenCalled();
  });

  it("stops before building a transcript when authorization is revoked during inventory", async () => {
    const { recall, sdk, store } = setup();
    let revoked = false;
    sdk.loadMemorySearchSessionStore.mockImplementationOnce(async () => {
      revoked = true;
      return { store };
    });
    await expect(recall.search({ ...scope, guard() { if (revoked) throw new Error("revoked"); } }, "runbook", 5))
      .rejects.toThrow("revoked");
    expect(sdk.buildSessionEntry).not.toHaveBeenCalled();
  });

  it("skips oversized transcripts before reading their content", async () => {
    const { recall, sdk } = setup();
    sdk.statSessionEntry.mockResolvedValue({ size: 9 * 1024 * 1024 });
    expect(await recall.search(scope, "runbook", 5)).toEqual([]);
    expect(sdk.buildSessionEntry).not.toHaveBeenCalled();
  });

  it("returns no matches if the host SDK is absent", async () => {
    const recall = createSessionRecall({}, async () => null);
    expect(await recall.search(scope, "runbook", 5)).toEqual([]);
  });
});
