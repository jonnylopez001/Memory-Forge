/**
 * Ambient declaration for the one host plugin-sdk helper this plugin
 * dynamically imports at runtime (see transcripts-sdk.ts). `openclaw` is a
 * peer dependency, resolved by the host process that loads this plugin — it
 * is never installed in this repo's own node_modules, so a real module
 * resolution here would break `tsc`/`vitest` in this dev environment.
 *
 * This file must have no top-level import/export of its own: that is what
 * makes TypeScript treat `declare module "..."` below as declaring a new
 * ambient module rather than augmenting an existing (and in this repo,
 * unresolvable) one.
 */
declare module "openclaw/plugin-sdk/memory-host-core" {
  export function resolveSessionTranscriptsDirForAgent(
    agentId: string,
    env?: NodeJS.ProcessEnv,
    homedir?: () => string,
  ): string;
}
