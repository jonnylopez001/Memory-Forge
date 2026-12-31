# Architecture — openclaw-memory-qdrant-forge

## Decision: Option C (lean on existing data, owned writes)

Date locked: **2026-08-12**.

The plugin **reads** from selected existing memory-core collections but **never writes** to them. All writes go to a plugin-owned Qdrant collection at our own alias. Side-by-side operation was a testing phase; the intended end state is Forge as the sole OpenClaw memory-slot owner. OpenClaw allows only one plugin per `plugins.slots.memory` slot, and cutover requires a verified host capability and migration plan.

## Plugin identity

- **Package:** `@jonnylopez001/memory-forge`
- **Plugin ID (runtimeId):** `memory-qdrant-forge`
- **Kind:** manifest declares the exclusive `memory` kind. The runtime registers a preliminary read-only provider; do not select it for `plugins.slots.memory` until authorization, gateway integration, and migration are verified end to end.
- **Manifest:** `openclaw.plugin.json` declares the eight `forge_memory_*` tools (`store`, `recall`, `get`, `update`, `forget`, `list`, `status`, `export`) and a generated config schema. `package.json` declares `openclaw.extensions` plus the tested OpenClaw compatibility metadata. Tool names are prefixed to coexist with memory-core.

## Vector store

- **Backend:** Qdrant (`http://10.0.0.238:30413` since the host move; `QDRANT_URL` overrides this fallback)
- **Own collection:** `openclaw_memory_forge_v1` (versioned)
- **Live alias:** `openclaw_memory_forge_active` (all normal vector operations use this alias; bootstrap manages the concrete versioned collection). Restored on the moved server 2026-09-30 after read-only verification of the 4,027-point collection.
- **Migration strategy:** create new versioned collection → re-embed / import → validate → swap alias → keep the old collection until the rollback window expires.
- **Quantization:** `qdrant.quantization` (`"none"` default, `"scalar"`, or `"binary"`) is applied only when the owned collection is first created by `bootstrapCollection`. `"scalar"` (int8) is the recommended default for high-dimensional embeddings (~4x memory reduction, minimal accuracy loss); `"binary"` trades more accuracy for ~32x reduction. Changing this setting after the collection exists has no effect — it requires the migration strategy above.

## Embeddings

- **Provider:** Ollama (local) with `qwen3-embedding:8b`, 4096-dim Cosine. This is the only implemented provider — `embedding.provider` is a single-value `"ollama"` enum; no OpenAI (or other) adapter is wired up or configurable.
- **Compatibility:** matches existing memory-core data exactly. Cross-collection queries have meaningful vector alignment.
- **Adapter:** `EmbeddingProvider` interface; a second provider would need its own implementation plus a config-schema/manifest regeneration before it could be selected.

## Read-only sources (Option C)

The plugin may query these collections for additional recall context. Every result carries a `source: "external-readonly"` provenance flag plus the source collection name.

| Collection      | Why included                                                          |
|-----------------|-----------------------------------------------------------------------|
| openclaw-memories     | memory-core active working set                                    |
| openclaw-knowledge     | memory-core compiled / wiki layer                                |
| openclaw-memories-dev | full memory-core schema, 4 pts — cheap and a useful reference    |

**Excluded:**

- `openclaw-sessions`  — Qdrant collection, live session pipe; signal/noise does not justify the fan-out cost. Unrelated to the provider's `sessions` search source below, which reads host transcript files directly, not this collection.
- `session-archive`    — excluded by direction
- `openclaw_memories`  — empty underscore variant
- `shared-knowledge`   — 768-dim (different embedder); including it would force a second embedding provider for read-only

List is operator-configurable through `readOnlySources`. External queries now enforce
the same canonical namespace and deletion predicate as owned reads. Legacy records
without compatible namespace payloads are excluded until an explicit import/adapter
maps them; compatible embeddings alone do not establish access scope.

**Read adapters (`readOnlyAdapters`).** A collection listed in both `readOnlySources` and
`readOnlyAdapters` is searched in place by the memory provider (`src/provider-backend.ts`),
which serves `forge_memory_recall`, Active Memory and the Gateway `memory.search` v2 method.
Access rules:

- Adapted points are read only when the requested namespace is exactly the agent's configured
  owner namespace (`providerOwnerNamespaces`). Project and other sub-namespaces see none.
- The Qdrant query filters on `agentField` = that agent. The payload is checked again on read.
- Points whose `sourceField` starts with an `excludeSourcePrefixes` entry are dropped after the
  query (Qdrant keyword indexes cannot match a prefix). Excluded points can fill most of the top
  results, so the adapter pages through results without vectors (up to 5 pages) until 3× the
  candidate limit is admitted. It then fetches vectors for only the admitted points, for MMR.
  A point missing the source field is dropped when any prefix is configured.
- Text passes the same secret and injection screening as owned records (`isSafeRecallText`).
- Hits use the reference `ro:<collection>:<pointId>`, and `get` re-applies every rule above.
- A failing legacy collection yields no adapted hits. It never fails owned recall.
- Nothing is copied into the owned collection, so the legacy pipeline stays the source of truth
  for those points. Adapted and owned hits are merged by raw cosine score (same embedder).

Live configuration (2026-12-22): `openclaw-memories` is adapted with `agentField: "agent"` and
`excludeSourcePrefixes: ["dreaming/"]`. 39% of that collection is memory-core dreaming staging
text indexed by the custom reconcile pipeline.

## Namespace policy

Every memory record (in our own collection) carries a namespace string.

```
agent=<agent-id>:user=<user-id>[:project=<project-id>[:environment=<env>]]
```

Examples:

- `agent=main:user=owner`
- `agent=main:user=owner:project=openclaw-memory-forge`
- `agent=ops:user=owner:environment=lab`

**Enforcement:** every Qdrant operation on the plugin-owned collection carries a namespace filter BEFORE ranking. Missing namespace on input → fail-closed, no global fallback. Cross-namespace queries are not supported by design.

**Operator access (deliberate deviation from the SDK default).** The SDK's memory
provider rules say operator authority does not give access to an owner's private
memory. Forge's `providerRuntime` lets a caller with `operator.read` or
`operator.admin` search and read the configured owner namespace of an agent
(including adapted read-only collections), so operators can inspect and audit
agent memory from the Gateway and the Control UI. Operators never get session
(transcript) recall, which requires an `owner-private` session authority, and
`health()` reveals no record content. Decided 2026-12-31; see the README section
"Who can read memory".

## Memory record schema (v1)

```ts
type MemoryRecord = {
  id: string;             // UUID
  namespace: string;      // see namespace policy
  text: string;
  contentHash: string;
  embedding: number[];    // 4096-dim Cosine
  category: "fact" | "preference" | "decision" | "project" | "episode" | "runbook";
  tags: string[];
  importance: number;     // 0.0–1.0
  confidence: number;     // 0.0–1.0
  source: "explicit" | "auto-capture" | "import";
  sourceSessionId?: string;
  sourceRef?: string;
  supersedesId?: string;
  createdAt: string;      // ISO 8601
  updatedAt: string;
  expiresAt?: string;
  deletedAt?: string;
  safety: {
    redacted: boolean;
    injectionRisk: "low" | "medium" | "high";
    reviewed: boolean;
  };
};
```

## Tool surface

| Tool             | Purpose                                                              |
|------------------|----------------------------------------------------------------------|
| `forge_memory_store`   | Validate, redact, dedupe, embed, persist, return ID + provenance     |
| `forge_memory_recall`  | Fan-out: own collection + read-only sources; results tagged          |
| `forge_memory_list`    | Paginated scoped listing                                             |
| `forge_memory_get`     | Read a record, following supersede aliases by default                |
| `forge_memory_update`  | Update by ID or supersede                                             |
| `forge_memory_forget`  | ID-based soft delete; query-based delete requires disambiguation     |
| `forge_memory_export`  | Authorized namespace export; vectors excluded by default. Capped at `maxPages`×`pageSize` (default up to 1,000,000 records) and an 8MB accumulated-response byte budget, whichever is hit first; either sets `truncated: true` and returns a resume `nextCursor`. |
| `forge_memory_status`  | Plugin / Qdrant / embedding health, counts, last error                |

The `memory-qdrant-forge.import` Gateway method requires `operator.admin` and
a verified profile. It previews by default and imports only configured sources.

## Ranking pipeline (Phase 4)

> **Where it runs.** `forge_memory_recall`, Active Memory and Gateway `memory.search` go through
> the memory provider (`src/provider-backend.ts`). Between `1e59c1f` and 2026.12.22-alpha.3 that
> path ordered by raw cosine only. It now applies the same `rankHybrid` (`src/ranking.ts`) as
> `executeRecall`, over one pool of owned and adapted read-only candidates; see "Provider path"
> below. `executeRecall` (`src/recall.ts`) is not called by any shipped code path.

`executeRecall` orders results per bucket (owned / external-readonly) in
four steps (`src/ranking.ts`):

1. **Dense** — Qdrant cosine similarity over the namespace-filtered search
   (`minimumScore` threshold applied at the database).
2. **Hybrid fusion** — a client-side BM25 score over the fetched
   candidates' texts, min-max normalised within the bucket, added to the
   raw dense cosine at `retrieval.lexicalWeight` (default `0.3`).
   Recovers exact-keyword matches that dense embeddings underscore
   without needing sparse-vector infrastructure in Qdrant.
3. **Recency decay** — opt-in exponential decay of the fused score based
   on each record's `updatedAt` age (`retrieval.temporalHalfLifeDays`,
   unset/disabled by default). When set, a record's contribution to
   ranking halves every `temporalHalfLifeDays`, so stale memories stop
   outranking fresher ones with similar relevance.
4. **MMR** — maximal marginal relevance over the record embeddings
   (`retrieval.mmrLambda`, default `0.7`) so near-duplicates don't crowd
   out distinct records. Missing embeddings count as fully distinct.

The owned-first merge policy is unchanged; truncation to
`maxInjectedChars` happens after selection so the lexical scorer sees
full text.

### Provider path

`createProviderBackend().search` gathers owned hits and adapted read-only hits (`readOnlyAdapters`)
into one pool. It drops unrecallable, below-`minScore` and duplicate (ID or exact text) candidates,
then orders the pool with `rankHybrid`: dense cosine + BM25 at `lexicalWeight`, opt-in recency
decay, then MMR at `mmrLambda`. It returns the top `maxResults`. Each hit's `score` stays the raw
cosine, so `minScore` keeps its meaning, and scores are no longer monotonic in rank order.
Adapted points carry no `updatedAt`, so recency decay does not apply to them.

**Tuning note (live eval, 2026-12-22).** Cosine scores from `qwen3-embedding:8b` cluster tightly
(relevant and unrelated hits both land around 0.55–0.80). Because the lexical score is min-max
normalized over the pool, a `lexicalWeight` of 0.3 can outweigh the dense signal on common query
words. On a 10-question set, `lexicalWeight` 0.1–0.15 gave the best results (9/10 found in the top 5,
8/10 at rank 1, minScore 0), 0.3 did worse (8/10, 7/10), and 0 gave 8/10, 5/10. This was tuned on
one small set, so treat it as directional.

## Cross-conversation recall (`sessions` source)

The host's memory-search contract (`MemorySearchSource`) defines two
sources: `"memory"` (this provider's own Qdrant-backed store, described
above) and `"sessions"` (the host's own session transcripts, scanned
live — not ingested). Forge advertises both in `capabilities.sources`.

**Authorization.** Forge requires an unsandboxed session with the host’s
`conversationRecall` grant for `same-agent-private` and corpus `sessions`,
and the caller's memory audience must be the agent's own `owner-private`
audience, re-checked throughout the call. The host grants recall to any
allowlisted direct chat, so the grant alone does not establish the owner.
Before reading transcript content, Forge checks the host’s session metadata
for a private anchor and private candidate sessions belonging to the same
agent. A candidate with a group or channel alias is excluded along with the
anchor, its aliases, and the active recall session.

**Active Memory integration.** Forge registers `forge_memory_recall` as its
deterministic recall tool. With the host’s protected sessions grant, the tool
looks up prior conversations and returns evidence in Active Memory’s result
format. Ordinary calls continue to search the caller’s Forge namespace.

**Transcript access.** Forge uses the host session SDK to list live sessions
in read-only mode and read their transcripts, including SQLite-backed
sessions. It considers up to 20 recent sessions, skips transcripts over
8 MiB, and scores up to 2,000 lines per query. Archived, deleted, reset,
checkpoint, cron, and dreaming transcripts are excluded. A missing or
incompatible session SDK yields zero transcript hits; Forge logs one warning
with the reason and retries the load at most once a minute, logging again when it
recovers.

**Search and lookup.** Search scores lexical overlap on owner-authored
lines that pass Forge’s safety screening. A record lookup rechecks
visibility and verifies the referenced line against its content digest.
Transcript text is processed in memory for the request and never written
to Qdrant.

**Session matching is word-based, not semantic.** Transcripts are never
embedded, by design, so a session hit's score is the fraction of the query's
distinct *topic words* that appear in the line (`src/sessions.ts`). Words are
lowercased runs of `a-z0-9`. Before scoring, the query drops single
characters and a fixed stop-word list: common English function words,
contraction fragments, and recall phrasing such as "remember", "said" and
"earlier". There is no stemming, no synonyms and no BM25 weighting. In
practice:

- A paraphrase does not match. "car" will not find "vehicle", and "deploying"
  will not find "deploy".
- Sharing only common words is not a match. "What is the weather" does not
  hit a line about "the runbook", and a query with no topic words (such as
  "do you remember what we said?") returns nothing without reading any
  session. Every remaining topic word counts equally, and the protected
  recall path still uses `minScore` 0, so one shared topic word is a hit.
- Text outside `a-z0-9` is not tokenized. Accented letters split words
  (`café` → `caf`), and a query written entirely in a non-Latin script finds
  no session hits.

This makes session recall weaker than `forge_memory_recall`'s memory search.
It finds earlier conversations that used the same words, not ones that
discussed the same idea.

**Mixed sources share one result list.** When a caller asks the provider for
both `memory` and `sessions`, each source keeps its own order (memory hits in
hybrid-ranked order). The lists are merged by comparing the head `score` of each
source and cut to `maxResults`. The two scales are not comparable:

| Source | `score` |
|---|---|
| `memory` (provider path) | Raw Qdrant cosine similarity of the query embedding. Order within memory hits comes from the hybrid ranking, not from this score. |
| `session` | Word-overlap fraction, 0–1, as described above. |

The same `minScore` filters both. As a result, the interleaving between
sources is not a relevance judgment: a line that shares every query word
scores 1.0 and will outrank almost any memory hit. Each hit carries a
`source` field (`"memory"` or `"session"`), and callers that need a
meaningful order should rank or threshold each source separately. Active
Memory's protected recall requests `sessions` only, so it is not affected.

## Controlled automation (Phase 5)

Opt-in hooks (`src/lifecycle.ts`), both **off by default** via
`automation.autoRecall` / `automation.autoCapture`. Enabling either also
requires pinning `automation.namespace` and an exact `automation.binding`
(session key, sender ID, channel ID, account ID) — the plugin refuses to wire an
automation that would guess where memories live or get written.

- **Auto-recall** — `before_prompt_build` registered as authorized prompt
  enrichment (`requiresToolAuthority: "after-prefilter"`), so it runs after the
  turn's tool policy settles. It recalls only when
  `ctx.toolAuthority.routeForPluginTool("memory-qdrant-forge", "forge_memory_recall")`
  returns a route, i.e. the turn could call the recall tool itself. It embeds
  the host-provided current user message as the recall query and returns
  matching memories as `prependContext`. After the search it calls
  `toolAuthority.assertActive()`, `hookInvocation.assertActive()` and the
  audience guard, and drops the context if any of them throws. If the host
  supplies no `toolAuthority`, or one without `routeForPluginTool` (hosts older
  than 2026.12.13, or a runtime without the authorized phase), auto-recall does
  nothing.
  Failures never break the turn (logged, hook returns void).
- **Auto-capture** — a separate, ordinary `before_prompt_build` hook: stores
  qualifying current user messages as `episode` records with
  `source=auto-capture`, low importance/confidence. It checks
  `hookInvocation.assertActive()` before writing.

Both require a host-confirmed external user turn, an unsandboxed owner-private audience,
and the agent’s configured owner namespace. Both pass through gates in addition to the store/recall pipelines’ own
validation: secret rejection + injection quarantine (`src/safety.ts`),
length bounds (`captureMinChars`/`captureMaxChars`), exact-duplicate
suppression for the process lifetime, and an hourly rate limit
(`maxCapturesPerHour`).

## Consolidation

Forge's vector-native counterpart to memory-core's dreaming (`src/consolidation.ts`,
`src/consolidation-schedule.ts`). **Off by default** (`consolidation.enabled`).

**Decision (2026-12-17):** transcript-derived content may now be persisted, reversing
the "never persisted" stance of the `sessions` recall source — but only as distilled,
safety-screened records that cite their evidence. Raw transcript text is still never
written to Qdrant, embedded, or cached.

**Evidence.** Per run and per agent (`consolidation.agents`, default: every agent in
`providerOwnerNamespaces`), within the agent's owner namespace:

- live `episode` records not yet tagged `forge:consolidated` (auto-capture output);
- new owner-authored lines from the agent's interactive sessions, read through the
  host's memory session SDK (`openclaw/plugin-sdk/memory-core-host-engine-sessions`,
  the same API memory-core's dreaming uses — it reads the host's live store, which a
  file scan cannot). Cron, heartbeat, subagent and dreaming transcripts are skipped,
  and so is every line the host does not attribute to the owner (assistant, tool
  output, other senders in group chats). Lines carrying injected
  `<memory-recall-context>` or the trigger token are dropped so recalled memories are
  never re-learned. Per-session checkpoints live in the plugin state dir. The SDK is
  a host-private subpath: a refused or changed import degrades to "transcripts
  unavailable" and the run continues on episodes alone.

**Pipeline.** Two tool-free completions (`runtime.subagent.complete`, agent default
model unless `consolidation.model` is set):

1. **Extract** — evidence snippets (keys `E1..`) → candidate durable statements, each
   citing the keys that support it. Candidates citing unknown keys, or failing secret
   rejection / injection quarantine, are dropped.
2. **Reconcile** — each candidate plus its nearest live, non-episode records in the
   namespace (`neighborLimit`, `neighborMinScore`) → one operation: `add`,
   `supersede` one related record (keys `M1..`), or `skip`. An optional merged text
   is re-screened.

**Guards (enforced in code, not by the prompt).** A supersede target must be in that
candidate's own related set; human-reviewed records (`safety.reviewed`) are never
retired; one target is retired at most once; writes per run are capped
(`maxWritesPerRun`) and retirements are capped at `maxSupersedeFraction` of the
related pool (minimum 1). Every write goes through `executeStore` (secret rejection,
injection quarantine, exact-hash dedupe), carries `source: "consolidation"`, the
`forge:consolidated` tag and `sourceRef: consolidation:<runId>;evidence=…`, and a
supersede persists the replacement before soft-deleting the target — so every change
is reversible.

**After a successful apply**, consumed episodes are tagged `forge:consolidated` and
expire after `episodeRetentionDays`; transcript checkpoints advance. A failed model
call, a dry run, or a failed state load changes nothing. Runs for the same agent never
overlap.

**Triggers.** The host only authorizes `runtime.subagent.complete` inside a
Gateway-bound invocation, so scheduling mirrors memory-core: a service reconciles one
managed host cron job (`memory-qdrant-forge:consolidation`, isolated session, no
delivery, `consolidation.schedule`), and the `before_agent_reply` hook recognizes its
trigger token on a `cron` turn and runs consolidation instead of a model reply.
Operators can preview or run one agent through the `memory-qdrant-forge.consolidate`
Gateway method (`operator.admin`, `dryRun: true` by default). `forge_memory_status`
reports the schedule, cron reconciliation state and each agent's last run.

## Safety controls (initial set)

- **Reject before embedding** — passwords, API keys, tokens, private keys, certificate key material, full connection strings. Detection runs before the embedding call, on the text and on every persisted metadata string: tags, `sourceRef` and `sourceSessionId` on store, and new tags on update. The error names the field and the matched pattern, never the value. Import already screens metadata.
- **Prompt-injection scan** — on every `forge_memory_store` input and every recall output. High-risk content is quarantined, not auto-stored.
- **No secret material in vectors** — the vector representation itself can leak semantic info; secret-like text is never allowed to reach the embedder.
- **Namespace isolation** — enforced in the Qdrant query predicate, not as a post-filter.
- **Read-only source marking** — results from `readOnlySources` carry `source: "external-readonly"` plus the source name so downstream consumers can apply their own trust policy.

## Build phases

Per the original plan (`openclaw-independent-qdrant-memory-plugin-plan.md`):

| Phase | Scope |
|-------|-------|
| **0** | Discovery + inventory + sensitivity classification |
| **1** | Foundation (scaffold, config, Qdrant client, embeddings, `forge_memory_status`) |
| **2** | Explicit memory MVP (`forge_memory_store`, `forge_memory_recall`, `forge_memory_list`, `forge_memory_forget`, `forge_memory_update`, `forge_memory_export`) |
| **3** | Existing data import (optional, controlled, dry-run first, batch IDs, rollback). **See brain-dump:** when the wiki layer is author-side, install `obsidian-markdown` + `obsidian-bases` skills from `kepano/obsidian-skills` so the agent writes Obsidian-Flavored Markdown properly. Reference: [`memory/2026-08-15-2230-obsidian-repos-braindump.md`](../../../memory/2026-08-15-2230-obsidian-repos-braindump.md). **Decision (2026-08-15):** do NOT capture the write pipeline as a skill — the plugin's `forge_memory_store` tool IS the write abstraction. A skill would duplicate what the tool already enforces. |
| **4** | Retrieval quality (hybrid ranking, MMR, eval corpus, thresholds) |
| **5** | Controlled automation (auto-recall, candidate-based auto-capture, opt-in only) |
| **6** | Optional Active Memory integration (recall-tool allowlist, no dependency) |
| **7** | Wiki layer — Qdrant/Forge records remain the authoritative, namespaced and auditable memory store; the Markdown vault is a human-readable **derived** surface, never a competing write path. Build tiered compilation from records into linked project/decision/runbook notes, with stable Forge record IDs/provenance on every generated note. Adopt `obsidian-markdown` and `obsidian-bases` from [`kepano/obsidian-skills`](https://github.com/kepano/obsidian-skills) for Obsidian-Flavored Markdown and Bases authoring. Lift the session-start context-loading pattern from [`breferrari/obsidian-mind`](https://github.com/breferrari/obsidian-mind) only after the Forge pilot proves recall quality. Lift the `timeless` / `dated` / `pointer` freshness taxonomy and scheduled consolidation/reconciliation patterns from [`eugeniughelbur/obsidian-second-brain`](https://github.com/eugeniughelbur/obsidian-second-brain). Do **not** adopt their vault-as-source-of-truth, separate local embedding stack, or large command taxonomy. |

## Local working tree

`/mnt/SharePool/openclaw/JDLLXDSK00/Projects/openclaw-memory-qdrant-forge/`

NAS-backed via SharePool. `node_modules/` is not committed.

## Remotes

See [PLAYGROUND.md](PLAYGROUND.md) for the full remote/branch/release workflow. In short:

- `gitea` → `https://gitea.jdlgraphix.net/openclaw_zatch/memory-forge-playground.git` — the playground; `main` tracks `gitea/main`, so a bare `git push` lands here.
- `origin` → `https://github.com/jonnylopez001/Memory-Forge.git` — published upstream, the source ClawHub releases are cut from. Push explicitly only.
- A release gets a `v<version>` tag, a `release/<version>` branch, and a matching pre-release entry on both GitHub and Gitea, pushed/created on both remotes.

## Correctness review (2026-09-06)

See [STATUS.md](./STATUS.md) for the fixes, current verification, compatibility changes,
and remaining limitations. Recall rechecks secrets/injection risk before truncation,
excludes expired/tombstoned records, and emits bounded escaped untrusted-reference
context. Supersede persists first, then retires; partial retirement failure returns
`supersede_incomplete` with both IDs. Exact hash deduplication is a database lookup,
not a distributed uniqueness transaction.
