# STATUS — memory-qdrant-forge

## 2026-12-17 — Fix: consolidation re-checks authorization (`2026.12.17-alpha.5`)

- ClawHub's A.I.G scan marked `2026.12.17-alpha.4` **suspicious** (MCP07,
  CWE-863/CWE-367): the admin `memory-qdrant-forge.consolidate` method
  checked `assertHandlerCurrent` only at the start and end, so a run of
  several minutes kept writing after the operator's grant was revoked. The
  same code was in alpha.3, which scanned clean. alpha.4 was not installed.
- **Fix:** `runConsolidation` takes `assertCurrent` and checks it around every
  Qdrant, embedding, model, episode-listing, transcript and state dispatch
  (Qdrant access also locked to the run's namespace via `guardedVectors`),
  plus before each write and before marking episodes. A revoked run aborts
  with `consolidation_failed` and persists nothing further. The admin method
  passes its live `assertHandlerCurrent`; the cron path is a host-authored
  turn with no revocable grant.
- Tests: 327/327 passing (2 new revocation tests); typecheck clean.

## 2026-12-17 — Consolidation prompt tightening (`2026.12.17-alpha.4`)

- **Live check of alpha.3:** installed from ClawHub on the gateway (hot
  reload, no restart). A `dryRun` preview for `zatch` worked end to end: the
  host session SDK returned 195 owner lines and `runtime.subagent.complete`
  was authorized from the admin method. It proposed 26 memories, but several
  were transient progress notes or stale "current version / repo" claims.
- **Extraction:** each evidence item now carries its date; the newest
  evidence fills the `maxInputChars` budget first and is presented oldest to
  newest; the prompt forbids progress/status notes, completed actions and
  "what is current" claims, says newer evidence wins conflicts, and requires
  `project` statements to begin "As of <date>,". New report field
  `evidenceDropped`.
- **Reconcile:** a merged text must still state one fact; duplicate evidence
  references are removed.
- A preview with the date + status rules (before the one-fact rule) gave 16
  candidates, none transient, the project memory dated. Known gap: transcript
  lines past `maxInputChars` are already behind the checkpoint, so they are
  dropped for good; `evidenceDropped` makes that visible.
- Tests: 325/325 passing; typecheck clean.

## 2026-12-17 — Consolidation pass (`2026.12.17-alpha.3`)

- **New:** scheduled consolidation, Forge's vector-native counterpart to
  memory-core's dreaming. Distills unconsolidated `episode` records and
  owner-authored transcript lines into durable `fact`/`preference`/
  `decision`/`project`/`runbook` records, and supersedes stale ones. Off by
  default (`consolidation.enabled`). Design and guards: ARCHITECTURE.md
  "Consolidation".
- **New files:** `src/consolidation.ts` (engine: evidence → extract →
  neighbors → reconcile → validate → apply), `src/consolidation-schedule.ts`
  (managed host cron job, trigger detection, per-agent state file).
  `src/transcripts-sdk.ts` gains `loadOwnerTranscriptLines()` over the host's
  memory session SDK; `VectorOps` gains `patchPayload()`; the record
  `source` enum gains `"consolidation"`.
- **Surfaces:** admin Gateway method `memory-qdrant-forge.consolidate`
  (`operator.admin`, previews by default), a `consolidation` block in
  `forge_memory_status`, and the managed cron job
  `memory-qdrant-forge:consolidation` (default `30 3 * * *`).
- **Decision reversed:** transcript-derived content may now be persisted, but
  only as distilled, safety-screened records with evidence provenance — raw
  transcript text is still never written to Qdrant.
- **Finding (affects the shipped `sessions` source):** on this host every
  agent's `sessions/` directory holds only `.deleted.*`/`.reset.*` files
  (2,969 files, 0 live); live transcripts are stored by the host, not as
  `<uuid>.jsonl`. `src/sessions.ts`'s file scan therefore finds no live
  conversations here. Consolidation reads through the host SDK instead;
  migrating the `sessions` recall source the same way is open work.
- **Not verified live:** no gateway restart or live run was done. The host
  session SDK is a private-local subpath and `runtime.subagent.complete`
  authorization from a cron turn / admin method is only verified against
  host source, not a running gateway. A `dryRun: true` admin call is the
  first live check.
- Tests: 324/324 passing (27 new in `tests/consolidation.test.ts`);
  typecheck clean; manifest schema regenerated.

## 2026-12-17 — Fix: non-blocking transcript I/O (R1, `2026.12.17-alpha.2`)

- **Fixed R1** from Zatch's independent review of `963df4c`/`2b0823d`
  (see [NEXT_STEPS_2026-12-17.md](NEXT_STEPS_2026-12-17.md) §8): `src/sessions.ts`
  used `readFileSync`/`zstdDecompressSync` inside the async provider
  `search()`, so one cross-conversation recall could stall the gateway's
  event loop for the duration of reading and decompressing up to 20
  transcript files. Switched to `fs/promises` (`readdir`/`stat`/`readFile`)
  and a promisified `zlib.zstdDecompress`; `searchSessionTranscripts()` and
  `getSessionTranscriptMessage()` are now `async` and awaited from
  `src/provider.ts`. No behavior change — same budgets, same exclusions,
  same safety screening — purely a blocking → non-blocking conversion.
- Reviewer's other findings (R2 mixed score scales, R3 sessions path
  skipping namespace authorization, R4 lexical-only matching, R5 dist-tag
  clarification) are accurate but left as documentation debt for now, not
  addressed in this pass.
- Tests: 297/297 still passing; typecheck clean.

## 2026-12-17 — Cross-conversation recall: `sessions` memory-search source

- **Implemented item A from [NEXT_STEPS_2026-12-17.md](NEXT_STEPS_2026-12-17.md):**
  the host's `MemorySearchSource` now includes `"sessions"` alongside
  `"memory"` in `capabilities.sources` — closing the cross-conversation
  "Remember" gap (previously `search()` rejected any `sources` entry other
  than `"memory"`, so a caller could never recall anything from a different
  conversation).
- **New files:** `src/sessions.ts` (ephemeral lexical scan over live
  transcript files — zstd-aware, budget-bounded, re-screened through
  `isSafeRecallText`), `src/transcripts-sdk.ts` (the sole guarded
  dynamic-import boundary onto the host's `openclaw` package at runtime),
  `src/host-sdk-ambient.d.ts` (ambient type declaration satisfying `tsc`
  for that dynamic import without requiring the peer package to be
  physically installed in this repo).
- **`src/provider.ts`:** widened `capabilities.sources`; added
  `canRecallSessions()` gating on a granted
  `conversationRecall: { scope: "same-agent-private", corpus: "sessions" }`
  pass; `search()`/`get()` now merge session hits with memory hits (sorted
  by score) when the source is requested and granted, and fail closed
  (zero hits, resolver never called) otherwise. See
  [ARCHITECTURE.md](ARCHITECTURE.md)'s new "Cross-conversation recall"
  section for the full design (ephemeral/never-persisted, budget
  constants, deleted/reset-file exclusion, host-SDK boundary pattern).
- **Design decision:** an ephemeral per-query scan, not Qdrant ingestion —
  chosen explicitly over bringing transcripts into the existing collection
  to avoid namespacing/TTL/sync-job complexity and to keep protected
  transcript content inside the host's own trust boundary.
- **Tests:** 15 new cases (`tests/sessions.test.ts` + a new `describe`
  block in `tests/provider.test.ts`), full suite now 297/297 passing (up
  from 282); `npm run typecheck` and `scripts/check-sdk.mjs` both clean
  against the installed `openclaw@2026.12.13` host SDK.
- **Released:** shipped as `2026.12.17-alpha.1`, commit `963df4c` — version
  bumped, rebuilt, committed (bundling the C1–C3 repo-hygiene fixes), tagged
  and pushed to `origin`/`gitea`, `release/2026.12.17-alpha.1` branch cut on
  both, GitHub + Gitea pre-releases created, and published to ClawHub under
  the `alpha` dist-tag. A.I.G scan: 0 findings (clean); ClawScan verdict:
  benign (high confidence). See [PLAYGROUND.md](PLAYGROUND.md) for the
  standing release checklist this followed.

## 2026-12-16 — Bug fixes, retrieval/storage optimizations, ClawHub publish (v2026.12.13-alpha.1 → alpha.3)

- **Correctness fixes:** `findBySupersedesId` now includes soft-deleted
  successors so multi-hop `memory_get` chain walks can't silently stop at a
  tombstoned link; post-upsert dedup lookup excludes the just-inserted
  record's own ID so it can no longer match itself; `memory_get`'s chain-walk
  now always surfaces truncation at `MAX_CHAIN_DEPTH` as `not_found` instead
  of sometimes swallowing it.
- **Optimizations:** read-only source fan-out in `recall.ts` and the
  per-ID loop in `forget` now run in parallel (`Promise.all`) instead of
  sequentially; removed an unused dead `withTimeout` helper in `qdrant.ts`.
- **Retrieval:** added optional recency decay (`retrieval.temporalHalfLifeDays`,
  disabled by default) applied between hybrid fusion and MMR — see
  [ARCHITECTURE.md](ARCHITECTURE.md)'s ranking pipeline.
- **Storage:** added optional Qdrant vector quantization
  (`qdrant.quantization`: `none`/`scalar`/`binary`), applied only at
  collection-creation time.
- **Removed** the unimplemented `openai` embedding-provider enum value —
  only `ollama` was ever wired up; the config schema now reflects that.
- **Provider `candidates` capability:** scoped but not implemented — see
  [PROVIDER_CANDIDATES_PLAN_2026-12-16.md](PROVIDER_CANDIDATES_PLAN_2026-12-16.md).
  It requires a new owner-approval subsystem, not a quick capability flip,
  and serving `openclaw-sessions` would reverse the existing Option C
  read-only-sources exclusion decision.
- **SDK/build metadata:** `openclaw.build.openclawVersion`/`pluginSdkVersion`
  bumped `2026.12.11` → `2026.12.13` to match the live OpenClaw host; the
  global npm `openclaw` SDK package used by `scripts/check-sdk.mjs` was
  likewise updated from a stale `2026.12.5` to `2026.12.13` so the contract
  check reflects the current host, not an old reference.
- **ClawHub security-scan fixes (alpha.2 → alpha.3):** ClawHub's A.I.G scanner
  marked `2026.12.13-alpha.2` "suspicious" over two resource-exhaustion
  findings (no malicious intent, no privilege/credential issue):
  - `KeyedMutex` (`store.ts`) never removed a key's chain-entry map slot
    once its holder released, so every distinct namespace/contentHash pair
    ever stored leaked permanently for the gateway process's lifetime.
    Fixed: the release closure now deletes its own map entry, guarded by
    an identity check so a queued waiter's entry is never dropped out from
    under it.
  - `memory_forge_export` (`ops.ts`) could accumulate up to `maxPages`(1000)
    × `pageSize`(1000) records in memory with no aggregate size budget.
    Fixed: an 8MB cumulative byte budget, independent of `maxPages`/
    `pageSize`, stops mid-page and returns a resume cursor once exceeded.
  Both fixes landed in `2026.12.13-alpha.3`.
- **Release process:** every alpha version now gets a `v<version>` git tag,
  a `release/<version>` branch, and a matching GitHub + Gitea pre-release
  entry — pushed to both `gitea` and `origin` — in addition to the ClawHub
  publish (tagged `alpha`, not `latest`). See [PLAYGROUND.md](PLAYGROUND.md).
- Test suite grew 257 → 282 across this work; typecheck, manifest:check,
  and full `npm test` all green at each step.

## 2026-12-10 — OpenClaw 2026.12.7 compatibility

- Forge 2026.12.6 passes the SDK contract check against OpenClaw 2026.12.7.
- The running OpenClaw 2026.12.7 Gateway loaded Forge 2026.12.6, reported the
  memory provider ready, and completed a read-only memory search.
- A managed host upgrade can leave Forge’s peer symlink pointing at the previous
  release. If Forge is unloaded, check the active install’s host link against the
  running Gateway version before reloading the plugin.

## 2026-12-08 — OpenClaw 2026.12.5 SDK compatibility (v2026.12.5)

- **SDK contract verified against three OpenClaw releases.** `npm run check:sdk` passes
  against the real SDK packages for **2026.12.3**, **2026.12.4** (running host) and
  **2026.12.5** (upstream `latest`): "Plugin API contract matches installed OpenClaw".
  The memory-provider contracts (`MemoryPluginCapability`, `MemoryProviderRuntime`,
  `MemoryProviderOpenParams/Result`, `MemoryProviderHandle`, `MemoryProviderCapabilities`,
  `MemoryCallerContext/Authority`) are byte-identical across 2026.12.3 → 2026.12.5.
  `OpenClawPluginApi` exposes the same 52 members on 12.4 and 12.5 — 0 removed, 0 added.
- **Compatibility floor moved to the field the host actually reads.** `openclaw.compat.minGatewayVersion`
  was dead metadata — the host reads the host-version floor from `package.json` →
  `openclaw.install.minHostVersion`. The floor now lives at `openclaw.install.minHostVersion`
  (`>=2026.12.3`), and `openclaw.compat.pluginApi` keeps its semver-floor form
  (`>=2026.12.3`, not the bare `2026.12.3` that the host parses as an exact match).
  Verified with the host's own `checkOpenClawPackageCompatibility` /
  `validateOpenClawPackageInstallCompatibility`: both return ok on 2026.12.3, 12.4 and 12.5.
- **Build metadata** `openclaw.build.openclawVersion` / `pluginSdkVersion` → `2026.12.5`.
- **Plugin version → 2026.12.5**, matching the OpenClaw release (repo convention: the
  plugin version tracks the OpenClaw release it is cut against).
- TypeScript build, typecheck and manifest schema parity all clean.
- Test suite: **201 pass / 12 fail** — the same 12 pre-existing failures
  (`config.test.ts`, `guarded-io.test.ts`, `plugin.test.ts`, `provider-backend.test.ts`);
  no new failures.
- No runtime source changes were required for the 2026.12.5 SDK.

## 2026-12-05 — Security fix: CWE-319 Cleartext Transport (v2026.12.3)

- **Fixed CWE-319: Cleartext Transmission of Sensitive Information** reported by AIG scanner.
- **Root cause**: Hardcoded HTTP default (`http://10.0.0.238:30413`) in `src/config.ts` allowed API key and memory data to be transmitted in plaintext.
- **Fixes applied**:
  - `src/config.ts`: Changed hardcoded default from HTTP to HTTPS (`https://qdrant.jdlgraphix.net:30417`)
  - `src/qdrant.ts`: Added transport validation — rejects non-HTTPS URLs for non-loopback destinations with clear error message
  - `tests/security.test.ts`: Added 13 security regression tests (12 transport validation + 1 config default)
  - `tests/qdrant.test.ts`: Updated existing tests to use HTTPS/loopback URLs
- **All 208 tests pass** including 13 new security tests
- **New artifact**: `jonnylopez001-openclaw-memory-qdrant-forge-2026.12.3.tgz` (SHA-256: `caadb2b05fa0df4bc1106e4b4835006a8154c262`)

## 2026-12-05 — OpenClaw 2026.12.3 SDK compatibility

- Updated peer dependency, pluginApi, minGatewayVersion, and build metadata to 2026.12.3.
- SDK contract check passes against installed OpenClaw 2026.12.3.
- All 195 tests pass. TypeScript build, typecheck, manifest schema parity verified.
- Plugin version bumped to 2026.12.3 (matching OpenClaw version).
- New artifact: `jonnylopez-openclaw-memory-qdrant-forge-2026.12.3.tgz` (SHA-256: `1e85f3cf03f1b548b55fe91416fb420fe1cd3c0c`).
- No runtime source changes required. The earlier `UNKNOWN: unknown error, write` load failure remains unrooted.

## 2026-12-05 — OpenClaw 2026.12.3 SDK compatibility

- Updated peer dependency, pluginApi, minGatewayVersion, and build metadata to 2026.12.3.
- SDK contract check passes against installed OpenClaw 2026.12.3.
- All 195 tests pass. TypeScript build, typecheck, manifest schema parity verified.
- New artifact: `jonnylopez-openclaw-memory-qdrant-forge-0.1.0.tgz` (SHA-256: `a120725b1f14a9dd4741c6e24bef1a0b38600f33`).
- No runtime source changes required. The earlier `UNKNOWN: unknown error, write` load failure remains unrooted.

## 2026-12-04 — OpenClaw 2026.12.2 SDK compatibility

- Updated peer dependency, pluginApi, minGatewayVersion, and build metadata to 2026.12.2.
- SDK contract check passes against installed OpenClaw 2026.12.2.
- All 195 tests pass. TypeScript build, typecheck, manifest schema parity verified.
- New artifact: `jonnylopez-openclaw-memory-qdrant-forge-0.1.0.tgz` (SHA-256: `4b95d7142f60901e1be924550d1b5e0da377ff1f`).
- No runtime source changes required. The earlier `UNKNOWN: unknown error, write` load failure remains unrooted.

## 2026-11-29 — OpenClaw 2026.11.12 SDK compatibility

- Pinned the OpenClaw peer, API compatibility, minimum Gateway and build metadata
  to 2026.11.12. The installed SDK contract passed without runtime source changes.
- Manifest parity, typecheck, build, package creation and all 195 tests passed
  from a local staging copy. An isolated CLI inspection loaded the packed plugin
  as the selected memory slot, registered all nine tools and returned no diagnostics.
- Loader inspection used unreachable loopback endpoints. It does not verify real
  gateway turns, Qdrant/Ollama access, the earlier NAS-path loader failure, or
  production readiness. No live configuration, Gateway restart or data changes.

## 2026-11-18 registered tool regression (UTC)

- `npm run test:qdrant -- /absolute/path/to/qdrant` now invokes the registered
  context-v2 store, recall, get and single-record forget tools against a
  disposable Qdrant 1.19.1 server and a loopback Ollama-compatible fixture.
  It verifies session-derived provenance, foreign-namespace denial, and that
  revoking audience authority during embedding prevents the store from writing.
- The fixture supplies the tool context directly. A real OpenClaw agent turn
  still needs to verify that the gateway supplies the expected authority and
  exposes the tools. No production services or collections were changed.

## 2026-11-11 local compatibility work (not production-ready)

- Fixed the operator read gap: provider reads allow host-supplied
  `operator.read` or `operator.admin` only for the requested agent's explicit,
  agent-matching namespace mapping, with live authority checks. An isolated
  OpenClaw 2026.11.2 gateway, disposable Qdrant 1.19.1, and deterministic
  local mock embeddings returned the seeded fixture through `memory.search`
  v2 and `memory.get`, and reported `memory.status: ready`. Host role/agent
  authorization remains the gateway's responsibility. Agent-turn tools and
  production embeddings/data are not tested.
- Disposable integration: official Qdrant 1.19.1 binary verified against the
  release SHA-256; local-only isolated collection. `npm run test:qdrant` passed
  owner-session provider search/get and revoked/foreign-audience denial, plus
  the existing direct-operation regression. The latter exercises implementation
  functions, not necessarily the restricted tools exposed by the host.
- The initial isolated Gateway test returned `UNAVAILABLE: Memory access denied`
  for operator search/get; the follow-up above fixed and retested this. All
  fixture services were stopped; no production gateway or Qdrant state changed.
- Tool registrations use OpenClaw's version 2 context descriptor. Recall and
  get route through the owner-private provider. Store uses the same explicit
  mapping and both host currency guards, checked at each embedding and Qdrant
  dispatch; provenance is derived from the trusted session. An in-flight write
  cannot be retracted if authority is revoked after dispatch; callers may see an
  uncertain result despite a committed write, so reconciliation remains necessary.
  Single-record forget now uses the same guarded dispatch; multi-record forget
  remains disabled. When a write was dispatched and its outcome cannot be
  confirmed, store and forget return `outcome_unknown` rather than implying
  a clean failure. Operators must reconcile before retrying.
  Other legacy tools return unavailable and automation hooks are disabled.
  This is temporary, not feature parity. Re-enable each path only after
  effect-level authorization and tests.
- Isolated OpenClaw 2026.11.2 inspection loads all nine tool registrations
  without diagnostics, using staged compatibility metadata and an unreachable
  loopback backend. This does not verify execution from a real host turn.
- Registered a read-only provider adapter with explicit per-agent
  `providerOwnerNamespaces` configuration (empty by default), owner-private
  session authorization, caller-lifetime checks, score/bounds enforcement and
  non-sensitive health. Its Forge-owned Qdrant backend screens records and
  guards between I/O steps; external sources are excluded. Its type is checked
  against the installed host SDK. The restricted read tools use this provider.
  Authorized operator callers can search; host callers can only check health. Conversation,
  sandboxed, session-source, automatic-recall and pagination support are not
  implemented. Complete and verify these limitations before cutover.
- Began a fail-closed owner-private namespace authorization primitive and
  regression tests. It requires an explicit per-agent namespace mapping, a
  matching host audience, a non-sandboxed invocation and a live currency
  guard; conversation and unscoped access are denied. The legacy mutations and
  hooks are disabled rather than relying on this check at entry. Their effect
  guards, host integration, and migration semantics remain unimplemented.
- Updated Qdrant client, Vitest/Vite, and Zod; use Zod 4's input JSON Schema
  generator and `prefault` for nested config defaults. An undici override
  addresses current transitive advisories. Production npm audit reports zero
  known vulnerabilities at this point in time.
- OpenClaw 2026.11.2 SDK narrow type contract passes when
  `FORGE_OPENCLAW_PACKAGE_ROOT` identifies the installed package. This is not
  proof of runtime or hook compatibility.
- Isolated `plugins inspect --runtime` imported a staged copy and registered
  nine tools. Its package compatibility metadata was temporarily changed to
  2026.11.2 in the fixture only; Qdrant and Ollama were pointed to an
  unreachable loopback port. This did not test data access or a gateway.
- `plugins inspect` reports `capabilityMode: none`, but inspection source
  confirms this summary does not enumerate memory registrations; it is not
  evidence that the memory capability is absent. Unit tests verify the
  registrar invocation; a real host memory API call is still unverified.
  Forge is intended eventually to replace memory-core as the exclusive
  memory-slot owner after integration and a safe migration.
- The earlier `UNKNOWN: unknown error, write` remains unexplained. Original NAS
  path discovery failed in the isolated inspection; the staged local copy was
  discovered. The reason for that difference is not established.
- At that point package compatibility metadata was pinned to 2026.11.10. No live
  gateway configuration, restart, or Qdrant write occurred in this pass.
- Before production: test against disposable current Qdrant and embeddings,
  verify host loader and hooks, implement the memory slot contract, establish a
  safe startup/bootstrap policy and deployment/rollback plan, and verify the
  actual installed package on the target host.

_Last verified: 2026-09-30; local repository, SDK, manifest, and read-only Qdrant review._

## Implemented

- Foundation: configuration, Qdrant/Ollama clients, collection bootstrap, status.
- Explicit tools: store, recall, list, update, forget, export.
- Retrieval: dense candidates, BM25 reranking, MMR diversification.
- Automation: opt-in auto-recall and auto-capture, bound to one explicit runtime route.
- Phase 3 controlled import is implemented and the approved legacy records are
  present in Forge. The markdown/wiki bridge remains unimplemented.

## Sequential correctness fixes

1. `adfe071` — deletion predicate applied before ranking/count/pagination;
   `deletedAt` survives payload conversion; forget waits for the scoped ID update.
2. `ff7069d` — exact namespace/contentHash lookup against persisted data;
   lookup failures stop the write; forgotten memories can be explicitly re-stored.
3. `32f8fbe` — persist replacement before retiring old record; partial retirement
   failure returns `supersede_incomplete` with both IDs; update cannot resurrect tombstones.
4. `cdfd704` — strict shared namespace parsing; namespace-filtered external reads;
   safety checks before truncation; expired/deleted/unsafe hits excluded; escaped,
   bounded untrusted-reference context; automation checks trusted route/identity;
   text updates cannot bypass injection screening; SDK content-block tool results.
5. Integration follow-through — installed-SDK contract checker, generated manifest
   config schema, package entry declaration, exact OpenClaw 2026.11.10 compatibility
   metadata, and unique `forge_memory_*` names.
6. Alias follow-through — all normal Qdrant operations target the live collection
   alias; bootstrap alone owns the concrete `_v1` collection. An approved alias
   swap now redirects subsequent Forge operations without code changes.

## Verification

- 185 tests across 20 files; TypeScript build/typecheck.
- Compile-time plugin contract against installed OpenClaw **2026.11.10**.
- Manifest-schema parity and tool-registration/manifest name parity.
- Real disposable **Qdrant 1.15.5** regression: fresh-adapter dedupe, namespace
  isolation, forget/recall/list/export, audit tombstones, re-store, supersede.
  The installed JS client (1.19.0) emits its version-gap warning against this
  older test server; the exercised operations passed.
- NAS/source collections untouched; no gateway install, configuration change,
  or restart. Live gateway hook behavior and Ollama end-to-end operation were
  **not** tested in this pass.

## 2026-09-30 review

- OpenClaw 2026.11.10 SDK contract, manifest parity, typecheck, build, and package
  dry-run pass. The 185 tests pass. The package metadata now pins this tested host.
- Fixed the absent-config path: `loadConfig(undefined/null)` now uses
  `DEFAULT_CONFIG`, matching its documented behavior and manifest validation.
- Read-only live Qdrant check: server 1.19.1; the three configured source
  collections and Forge's 4,027-point collection are green, 4096-dim Cosine.
  The initial check found no aliases, including Forge's expected
  `openclaw_memory_forge_active`; see the restoration below.
- The owner confirmed Qdrant moved from `.223` to `.238`. The host-managed
  `QDRANT_URL` already points to `.238`; the former `.223:30413` endpoint is
  unreachable. Forge's fallback URL and architecture docs were updated to `.238`.
- Forge is absent from active OpenClaw config. No live Qdrant writes, Gateway
  config changes, plugin install, or restart were made. The earlier compiled
  load error (`UNKNOWN: unknown error, write`) remains unrooted.
- At that time the manifest declared `kind: "memory"` but Forge did not call
  `registerMemoryCapability`. It now registers a provider, but do not select
  Forge for `plugins.slots.memory` until its SDK contract is verified end to end. The CLI plugin
  validator's tool/feature-authoring metadata check does not validate this
  legacy custom entry shape; installed-SDK contract and tests pass.

## 2026-09-30 alias restoration

- With the owner's approval, created only
  `openclaw_memory_forge_active` → `openclaw_memory_forge_v1` on the moved `.238`
  server. Qdrant read-back confirmed the mapping; resolving through the alias
  returned the green 4096-dim collection with 4,027 points.
- No records or other aliases were changed. Forge remains disabled pending the
  earlier load-error diagnosis.

## Compatibility changes

- Public tools are now `forge_memory_*`, not `memory_*`, to avoid coexistence collisions.
- `kind: "memory"`; Forge is eligible to own OpenClaw's exclusive memory slot.
- Automation requires `automation.namespace` plus `automation.binding` with the
  exact session key, sender ID, channel ID, and account ID. Unbound events skip.
- External source records must carry the same canonical namespace as the query.
  Legacy unscoped records are no longer automatically surfaced; Phase 3 must
  define an explicit ownership mapping instead of assuming embedding compatibility
  implies shared access.

## Live legacy import (2026-09-09)

- Imported **4,027** approved records from `openclaw-memories` into Forge's
  owned collection using the staged, per-agent mappings. Source collections
  were read-only throughout.
- Final namespace counts: `zatch` 889, `main` 1,278 (including 25 approved
  `self → main` records), `zeke` 1,146, and `axl` 714.
- The 1,512 records without text and 500 ambiguous `self` records remain
  excluded. The rollback export remains available at
  `rollback/2026-09-06-pre-import.json`.
- Two importer fixes discovered during the live run are committed: native
  numeric Qdrant IDs are preserved for vector re-fetch, and an existing
  namespace/content-hash pair is skipped so interrupted imports can resume
  without duplicates.

## Recall safety audit (2026-09-09)

- A read-only audit found 32 records that the recall path refuses to inject:
  25 secret-pattern matches and 7 encoded-instruction matches. Details are in
  [RECALL_SAFETY_AUDIT_2026-09-09.md](RECALL_SAFETY_AUDIT_2026-09-09.md).
- With the owner's explicit approval, all 32 flagged records were soft-deleted;
  post-quarantine verification found zero flagged live records.

## Remaining limitations / next work

- Enable a single-session observe-only auto-recall pilot before any injection
  mode.
- Real gateway installation and hook smoke test (restart requires the owner's OK).
- Hash lookup plus upsert is not a distributed uniqueness transaction across
  separate plugin processes. Same-process concurrent stores are serialized.
- Supersede is explicitly non-transactional with recoverable partial failure,
  not atomic replacement.
- Capture-cadence parity. (Temporal ranking decay shipped 2026-12-16 — see above.)
- Phase 7 markdown/wiki bridge: Forge/Qdrant remains authoritative; the Obsidian
  vault will be a derived, provenance-linked view. The adopted design references
  are `obsidian-markdown`/`obsidian-bases` from
  [`kepano/obsidian-skills`](https://github.com/kepano/obsidian-skills),
  session-start context loading from
  [`breferrari/obsidian-mind`](https://github.com/breferrari/obsidian-mind), and
  `timeless`/`dated`/`pointer` freshness plus scheduled consolidation from
  [`eugeniughelbur/obsidian-second-brain`](https://github.com/eugeniughelbur/obsidian-second-brain).
  Their vault-as-source-of-truth model, separate local embedding stack, and
  large command taxonomies are explicitly out of scope.
- Dependency audit reports existing Vitest/Vite/esbuild development-tool advisories;
  a test-toolchain major-version update is separate from this correctness pass.

## References used

- [Architecture](ARCHITECTURE.md) and prior status/parallel-run plan.
- Scoped SOLID reference: `../../shared/reference/SOLID.md` from the repository root.
- Workspace skill: `skills/karpathy-coding-guidelines/SKILL.md`.
- [Qdrant filtering: is_empty](https://qdrant.tech/documentation/search/filtering/#is-empty)
  explicitly matches missing/null/empty-array payload values.
- Installed OpenClaw `docs/plugins/building-plugins.md`, `docs/plugins/tool-plugins.md`,
  `dist/plugin-sdk/plugin-entry.d.ts` and its referenced hook/tool types.
- [OpenClaw plugin development](https://docs.openclaw.ai/plugins/building-plugins).

## Follow-up: list pagination (2026-09-06)

List now accepts `cursor` and returns `nextCursor` (null at the end). UUID and
safe integer point-ID cursors round-trip unchanged; the old row-offset API and
invalid cursors fail validation before queries. Namespace, category, and deletion
filters remain server-side on every page. Regression covers multi-page UUID
traversal with no duplicate/missing fixture IDs and exclusion of deleted/foreign
records against disposable Qdrant.
Reference: https://api.qdrant.tech/api-reference/points/scroll-points
