/**
 * The only place this plugin touches the host's `openclaw` package at
 * runtime. Resolved lazily via a dynamic import, guarded, and cached: when
 * the real host package is present (the only place this plugin actually
 * runs), it resolves; in any other environment (notably this repo's own
 * tests) it fails safely and session recall just returns no hits instead
 * of crashing or lying about the capability.
 *
 * `openclaw` is a peer dependency, resolved by the host process that loads
 * this plugin — it is never installed in this repo's own node_modules, so a
 * real static import here would break `tsc`/`vitest` in this dev
 * environment. See host-sdk-ambient.d.ts for the ambient module declaration
 * that satisfies the type-checker for the dynamic import below without
 * making the module resolvable at runtime outside the real host.
 */
type Resolver = (agentId: string) => string;

let cachedResolver: Resolver | null | undefined;

async function loadResolver(): Promise<Resolver | null> {
  if (cachedResolver !== undefined) return cachedResolver;
  let resolved: Resolver | null;
  try {
    const mod = await import("openclaw/plugin-sdk/memory-host-core");
    resolved = mod.resolveSessionTranscriptsDirForAgent;
  } catch {
    resolved = null;
  }
  cachedResolver = resolved;
  return resolved;
}

/** Null when the host SDK isn't resolvable or the agent id is invalid — never throws. */
export async function resolveTranscriptsDir(agentId: string): Promise<string | null> {
  const resolver = await loadResolver();
  if (!resolver) return null;
  try {
    return resolver(agentId);
  } catch {
    return null;
  }
}
