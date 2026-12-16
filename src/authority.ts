/** Fail-closed building block for mapping a host-minted audience to Forge data.
 * Wired into the provider runtime's session-authority branch (see provider.ts). */
import { parseNamespace } from "./namespace.js";

export type ForgeAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };

export type OwnerNamespacePolicy = Readonly<Record<string, readonly string[]>>;

/** Return a reusable guard. Call it immediately before every effect and output. */
export function authorizeOwnerNamespace(
  agentId: string,
  audience: ForgeAudience | undefined,
  namespace: string,
  policy: OwnerNamespacePolicy,
  assertCurrent: (() => void) | undefined,
  sandboxed: boolean | undefined,
): () => void {
  if (!assertCurrent || sandboxed !== false || !audience || audience.kind !== "owner-private" ||
      audience.agentId !== agentId || !Object.hasOwn(policy, agentId) ||
      !policy[agentId]?.includes(namespace)) {
    throw new Error("Memory access denied");
  }
  try {
    if (parseNamespace(namespace).agent !== agentId) throw new Error();
  } catch {
    throw new Error("Memory access denied");
  }
  assertCurrent();
  return assertCurrent;
}
