# OpenClaw documentation review — 2026-11-11 UTC

Reviewed the installed OpenClaw 2026.11.2 documentation and the public docs.
The installed SDK is the authority for the target host; public docs can be
newer. This is a requirements review, not proof of production readiness.

## Required before cutover

1. Register `MemoryPluginCapability` with a caller-bound `providerRuntime`.
   Implement declared capabilities and search, get, health, and close. Honor
   `minScore`, scoped references, bounds, errors, and any advertised optional
   capabilities. Test Gateway `memory.search` v2, `memory.get`, and
   `memory.status`; native providers do not implement legacy v1 search by
   default. Do not advertise session or candidate support until implemented.
2. Authorize every tool and provider operation using host-minted caller
   authority and audience, with `assertCurrent()` before effects and before
   releasing data. Forge's tools currently accept a namespace from tool input
   and register plain objects, so namespace filtering alone does not establish
   caller authorization. Use a trusted-context tool factory and enforce
   agent, private/conversation, sandbox, and operator policy; reject missing,
   foreign, or revoked authority. Define explicit mappings for imported legacy
   data before exposing it through audience-aware paths.
3. Design pre-compaction persistence. If equivalent durable flush behavior is
   required, implement `providerFlushPlanResolver` using the tools arm, with
   owned persistence tools, delegated audience, retry/idempotency semantics,
   and tests. The neutral read provider does not automatically replace Memory
   Core's pre-compaction saving, reset capture, or other maintenance behavior.
4. Review automation. Non-bundled `before_prompt_build` needs explicit
   conversation access and prompt injection policy on the installed host;
   test typed-hook registration and actual runtime fields across supported
   runners. Do not assume the current exact route binding is a host-minted
   audience. Keep recall and capture off pending those tests.
5. Reassess tool exposure. Current registrations are required tools, including
   mutation/import/export. OpenClaw recommends optional exposure for side-effect
   tools; align any optional registration with `toolMetadata` and explicit
   operator allowlists, while verifying flush tools remain available.
6. Validate version metadata against the actual target, and run a real loader
   smoke test, hook tests, and gateway-level integration. The manifest already
   declares all nine tool names and startup activation; inspect actual runtime
   registrations, not only mock tests or manifest metadata.
7. Plan the cutover and rollback across data, settings and dependent consumers.
   A selected alternate memory provider can still leave Memory Core active as a
   dreaming sidecar unless explicitly disabled. Audit what that changes before
   pursuing the requested sole-provider end state.

## Version drift

Public docs and installed 2026.11.2 docs differ in some details, including the
pre-compaction model-selection description and the prompt-modification policy
key. Verify against the installed SDK and host configuration instead of copying
the newer web wording into the target deployment.

## Sources

- https://docs.openclaw.ai/plugins/sdk-overview/memory-and-context
- https://docs.openclaw.ai/plugins/building-plugins
- https://docs.openclaw.ai/plugins/hooks
- https://docs.openclaw.ai/plugins/sdk-testing
- Installed OpenClaw 2026.11.2 docs: `plugins/sdk-overview/memory-and-context.md`,
  `plugins/hooks.md`, `plugins/building-plugins.md`, `plugins/sdk-testing.md`.
