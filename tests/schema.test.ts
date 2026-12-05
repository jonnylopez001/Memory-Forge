import { describe, it, expect } from "vitest";

import { MemoryInputSchema, MemoryRecordSchema } from "../src/schema.js";

describe("MemoryInputSchema", () => {
  it("accepts a minimal valid input", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "the user prefers dark mode",
      category: "preference",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.importance).toBe(0.5);
      expect(result.data.confidence).toBe(0.7);
      expect(result.data.source).toBe("explicit");
      expect(result.data.tags).toEqual([]);
    }
  });

  it("rejects empty text", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "",
      category: "fact",
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown category", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "x",
      category: "bogus",
    });
    expect(result.success).toBe(false);
  });

  it("rejects importance outside [0, 1]", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "x",
      category: "fact",
      importance: 1.5,
    });
    expect(result.success).toBe(false);
  });

  it("rejects too many tags", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "x",
      category: "fact",
      tags: new Array(50).fill("tag"),
    });
    expect(result.success).toBe(false);
  });

  it("rejects extra fields", () => {
    const result = MemoryInputSchema.safeParse({
      namespace: "agent=main:user=jonathan",
      text: "x",
      category: "fact",
      evil: true,
    });
    expect(result.success).toBe(false);
  });
});

describe("MemoryRecordSchema", () => {
  it("accepts a fully-populated record", () => {
    const result = MemoryRecordSchema.safeParse({
      id: "11111111-2222-4333-8444-555555555555",
      namespace: "agent=main:user=jonathan",
      text: "x",
      contentHash: "sha256:abc",
      embedding: [0.1, 0.2, 0.3],
      category: "fact",
      tags: ["a"],
      importance: 0.5,
      confidence: 0.7,
      source: "explicit",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      safety: { redacted: false, injectionRisk: "low", reviewed: false },
    });
    expect(result.success).toBe(true);
  });

  it("rejects a record with bad UUID", () => {
    const result = MemoryRecordSchema.safeParse({
      id: "not-a-uuid",
      namespace: "agent=main:user=jonathan",
      text: "x",
      contentHash: "sha256:abc",
      embedding: [0.1],
      category: "fact",
      tags: [],
      importance: 0.5,
      confidence: 0.7,
      source: "explicit",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      safety: { redacted: false, injectionRisk: "low", reviewed: false },
    });
    expect(result.success).toBe(false);
  });
});
