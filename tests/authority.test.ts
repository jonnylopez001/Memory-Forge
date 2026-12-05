import { describe, expect, it, vi } from "vitest";
import { authorizeOwnerNamespace } from "../src/authority.js";

const namespace = "agent=zatch:user=owner:environment=lab";
const policy = { zatch: [namespace] };
const owner = { kind: "owner-private" as const, agentId: "zatch" };

describe("owner namespace authority", () => {
  it("requires an explicit mapping, matching host audience and a current non-sandboxed invocation", () => {
    const current = vi.fn();
    const guard = authorizeOwnerNamespace("zatch", owner, namespace, policy, current, false);
    guard();
    expect(current).toHaveBeenCalledTimes(2);
    expect(() => authorizeOwnerNamespace("zatch", owner, namespace, {}, current, false)).toThrow();
    expect(() => authorizeOwnerNamespace("other", owner, namespace, policy, current, false)).toThrow();
    expect(() => authorizeOwnerNamespace("zatch", undefined, namespace, policy, current, false)).toThrow();
    expect(() => authorizeOwnerNamespace("zatch", owner, namespace, policy, undefined, false)).toThrow();
    expect(() => authorizeOwnerNamespace("zatch", owner, namespace, policy, current, true)).toThrow();
    expect(() => authorizeOwnerNamespace("zatch", owner, namespace, policy, current, undefined)).toThrow();
    expect(() => authorizeOwnerNamespace("zatch", { kind: "conversation", agentId: "zatch", sessionKey: "s", sessionId: "i" }, namespace, policy, current, false)).toThrow();
  });

  it("rejects foreign namespaces even when incorrectly mapped and honors later revocation", () => {
    const current = vi.fn();
    const foreign = "agent=other:user=owner:environment=lab";
    expect(() => authorizeOwnerNamespace("zatch", owner, foreign, { zatch: [foreign] }, current, false)).toThrow();
    const guard = authorizeOwnerNamespace("zatch", owner, namespace, policy, current, false);
    current.mockImplementation(() => { throw new Error("revoked"); });
    expect(() => guard()).toThrow("revoked");
  });
});
