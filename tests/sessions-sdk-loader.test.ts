import { describe, expect, it, vi } from "vitest";
import { createSessionsSdkLoader } from "../src/transcripts-sdk.js";

const sdk = {
  listSessionTranscriptCorpusEntriesForAgent: async () => [],
  buildSessionEntry: async () => null,
};

function harness(importSdk: () => Promise<unknown>) {
  let clock = 0;
  const logger = { warn: vi.fn(), info: vi.fn() };
  const importer = vi.fn(importSdk);
  // The fake SDK only carries the two functions the loader checks.
  const load = createSessionsSdkLoader(importer as never, { retryMs: 1000, now: () => clock, logger: () => logger });
  return { load, logger, importer, advance: (ms: number) => { clock += ms; } };
}

describe("host session SDK loader", () => {
  it("caches a successful load for the life of the process", async () => {
    const { load, importer, advance, logger } = harness(async () => sdk);
    expect(await load()).toBe(sdk);
    advance(1_000_000);
    expect(await load()).toBe(sdk);
    expect(importer).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns once, retries after the back-off, and logs recovery", async () => {
    let fail = true;
    const { load, importer, advance, logger } = harness(async () => {
      if (fail) throw new Error("Cannot find package 'openclaw'");
      return sdk;
    });

    expect(await load()).toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0][0]).toMatch(/host session SDK unavailable.*retrying every 1s.*Cannot find package 'openclaw'/);

    // Inside the back-off: the cached failure is reused, with no new import and no new warning.
    advance(999);
    expect(await load()).toBeNull();
    expect(importer).toHaveBeenCalledTimes(1);

    // After the back-off: retried; still failing, but the warning is not repeated.
    advance(1);
    expect(await load()).toBeNull();
    expect(importer).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledOnce();

    // Recovers on the next retry and stays loaded.
    fail = false;
    advance(1000);
    expect(await load()).toBe(sdk);
    expect(logger.info).toHaveBeenCalledWith("host session SDK available again; session recall restored");
    advance(1_000_000);
    expect(await load()).toBe(sdk);
    expect(importer).toHaveBeenCalledTimes(3);
  });

  it("treats an SDK missing the required functions as unavailable", async () => {
    const { load, logger } = harness(async () => ({ buildSessionEntry: sdk.buildSessionEntry }));
    expect(await load()).toBeNull();
    expect(logger.warn.mock.calls[0][0]).toMatch(/required session functions are missing/);
  });

  it("shares one in-flight import between concurrent callers", async () => {
    let release!: () => void;
    const { load, importer, advance } = harness(() => new Promise((resolve) => { release = () => resolve(sdk); }));
    const first = load();
    advance(5000);
    const second = load();
    release();
    expect(await first).toBe(sdk);
    expect(await second).toBe(sdk);
    expect(importer).toHaveBeenCalledOnce();
  });
});
