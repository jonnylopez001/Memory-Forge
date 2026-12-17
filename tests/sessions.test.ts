import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { searchSessionTranscripts, getSessionTranscriptMessage } from "../src/sessions.js";

function message(id: string, role: "user" | "assistant", text: string, parentId: string | null = null) {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-01T00:00:00.000Z",
    message: { role, content: text },
  });
}

function sessionHeader(id: string) {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd: "/tmp" });
}

describe("session transcript search", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    dir = mkdtempSync(join(tmpdir(), "forge-sessions-test-"));

    const liveId = "11111111-1111-4111-8111-111111111111";
    writeFileSync(
      join(dir, `${liveId}.jsonl`),
      [sessionHeader(liveId), message("m1", "user", "what did we decide about the deploy pipeline")].join("\n"),
    );

    const otherId = "22222222-2222-4222-8222-222222222222";
    writeFileSync(
      join(dir, `${otherId}.jsonl`),
      [
        sessionHeader(otherId),
        message("m2", "user", "let's get pizza for the team lunch"),
        message("m3", "assistant", "sounds good, I'll order pizza from the usual place"),
      ].join("\n"),
    );

    const compressedId = "33333333-3333-4333-8333-333333333333";
    const compressedBody = [sessionHeader(compressedId), message("m4", "user", "remember the pizza toppings everyone likes")].join("\n");
    writeFileSync(join(dir, `${compressedId}.jsonl.zst`), zstdCompressSync(Buffer.from(compressedBody, "utf8")));

    const deletedId = "44444444-4444-4444-8444-444444444444";
    writeFileSync(
      join(dir, `${deletedId}.jsonl.deleted.2026-12-06T02-14-24.448Z`),
      [sessionHeader(deletedId), message("m5", "user", "pizza secret that was deleted")].join("\n"),
    );

    const resetId = "55555555-5555-4555-8555-555555555555";
    writeFileSync(
      join(dir, `${resetId}.jsonl.reset.2026-08-08T12-18-38.226Z`),
      [sessionHeader(resetId), message("m6", "user", "pizza before the reset")].join("\n"),
    );

    const secretId = "66666666-6666-4666-8666-666666666666";
    writeFileSync(
      join(dir, `${secretId}.jsonl`),
      [sessionHeader(secretId), message("m7", "user", "my pizza order key is AKIA1234567890ABCDEF")].join("\n"),
    );

    return { liveId, otherId, compressedId, deletedId, resetId, secretId };
  }

  it("finds a matching message in another session and excludes the anchor session", async () => {
    const { liveId, otherId } = setup();
    const hits = await searchSessionTranscripts(dir, "pizza lunch", liveId, 10);
    expect(hits.some((h) => h.sessionId === otherId)).toBe(true);
    expect(hits.some((h) => h.sessionId === liveId)).toBe(false);
  });

  it("decompresses .jsonl.zst transcripts", async () => {
    const { compressedId } = setup();
    const hits = await searchSessionTranscripts(dir, "pizza toppings", undefined, 10);
    expect(hits.some((h) => h.sessionId === compressedId)).toBe(true);
  });

  it("excludes .deleted and .reset transcript files", async () => {
    const { deletedId, resetId } = setup();
    const hits = await searchSessionTranscripts(dir, "pizza", undefined, 50);
    expect(hits.some((h) => h.sessionId === deletedId)).toBe(false);
    expect(hits.some((h) => h.sessionId === resetId)).toBe(false);
  });

  it("screens out secret-bearing text before it can be returned", async () => {
    const { secretId } = setup();
    const hits = await searchSessionTranscripts(dir, "pizza order key", undefined, 50);
    expect(hits.some((h) => h.sessionId === secretId)).toBe(false);
  });

  it("returns nothing for an empty or whitespace query", async () => {
    setup();
    expect(await searchSessionTranscripts(dir, "   ", undefined, 10)).toEqual([]);
  });

  it("resolves a specific session message by id via getSessionTranscriptMessage", async () => {
    const { otherId } = setup();
    const result = await getSessionTranscriptMessage(dir, otherId, "m2");
    expect(result?.text).toBe("let's get pizza for the team lunch");
  });

  it("returns null for an unknown session or message id", async () => {
    setup();
    expect(await getSessionTranscriptMessage(dir, "00000000-0000-4000-8000-000000000000", "m1")).toBeNull();
    const { otherId } = setup();
    expect(await getSessionTranscriptMessage(dir, otherId, "does-not-exist")).toBeNull();
  });

  it("returns an empty array when the directory doesn't exist", async () => {
    expect(await searchSessionTranscripts("/nonexistent/forge-test-dir", "pizza", undefined, 10)).toEqual([]);
  });
});
