# Memory Forge — findings and next steps

**Status:** open for work · **Verified:** 2026-12-17 08:00–08:20 EST (live, not from notes)
**Scope:** the `memory-qdrant-forge` plugin, its repos, and its integration with the OpenClaw host.
**Lives in:** `/mnt/SharePool/openclaw/JDLLXDSK00/Projects/openclaw-memory-qdrant-forge/docs/NEXT_STEPS_2026-12-17.md` (NAS project tree — the agent workspace is not the home for deliverable docs).
**Owner of this doc:** shared — an outside source edits it alongside Zatch. Keep the section structure;
append to the changelog at the bottom rather than rewriting history.

---

## 0. TL;DR

- The plugin is **healthy and current** (2026.12.13 = upstream stable). Nothing is broken.
- **One substantive gap:** cross-conversation "Remember" does not work with Forge as the memory
  provider. Cause is known and narrow. This is the only item that needs engineering.
- **One cosmetic warning** (`provenance-invalid`): expected for a community ClawHub package.
  Not a stale registry, not a broken install. No action required unless trust-gated capabilities
  are ever needed.
- **Four small repo-hygiene items** left open on the canonical GitHub repo (stale tool count,
  two uncommitted audit docs, a stray `TEST_FILE.txt`, a redundant Gitea repo).

---

## 1. Live state (verified 2026-12-17)

| Item | Value |
|---|---|
| Plugin id / version | `memory-qdrant-forge` **2026.12.13** |
| Upstream ref it matches | tag `v2026.12.13` → commit `103b1b9` ("Promote 2026.12.13-alpha.3 to stable") |
| Install source | `clawhub:@jonnylopez001/memory-forge` (ClawHub, community channel) |
| Installed at | 2026-12-16T20:16 EST (reinstall) |
| Load result | clean — `registered 8 agent tools`, `collection bootstrap complete` |
| Qdrant | reachable, 27 ms (`https://qdrant.jdlgraphix.net:30417`) |
| Embeddings | Ollama `qwen3-embedding:8b`, 4096-dim, 108 ms |
| Owned collection | `openclaw_memory_forge_active` — 4,036 points, 6 segments |
| Read-only sources | `openclaw-memories`, `openclaw-knowledge`, `openclaw-memories-dev` — all ok |
| Memory slot | owned by Forge: `plugins.slots.memory = memory-qdrant-forge` |
| `memory-core` | disabled by the slot, but its **dreaming config still applies** (02:00 daily, separate reports) — do not delete `plugins.entries.memory-core` blindly |
| Control UI bundle | manifest `controlUi` hash `846eccd8…` matches `dist/control-ui/` |

**Repos**

- Canonical source: `github.com/jonnylopez001/Memory-Forge` (sha256, `main` at `103b1b9`).
- Gitea working mirror: `openclaw_zatch/memory-forge-playground` (repo id 22), synced at `103b1b9`.
- Gitea frozen archive: `openclaw_zatch/memory-forge-beta` (repo id 21).
- Local working clone (NAS): `/mnt/SharePool/openclaw/JDLLXDSK00/Projects/openclaw-memory-qdrant-forge`
  — `origin` → GitHub, `gitea` → playground.

**Upstream commits since the 2026.12.11 baseline** (`2cc059dc`):

- `1025e45` remove dead openai enum; add quantization and recency decay; scope candidates
- `f423980` fix mutex memory leak and unbounded export (from the ClawHub scan findings)
- `b506cfb` bump the OpenClaw build SDK version to match the live host (2026.12.13)
- `d4dcad4` docs: stale identity/provider facts, session changelog, release process
- `103b1b9` promote 2026.12.13-alpha.3 to stable 2026.12.13

**How to re-verify (read-only):**

```bash
openclaw plugins inspect memory-qdrant-forge
openclaw plugins registry                       # expect: State: fresh
openclaw plugins doctor | grep -i forge
openclaw config get plugins.slots
```

---

## 2. Open item A — cross-conversation "Remember" does not work (the real gap)

**Symptom.** The gateway log repeats, every few minutes:

```
[plugins] active-memory: the current memory provider does not support protected
private transcript recall; skipping Remember across conversations
```

The host's bundled `active-memory` plugin implements "Remember across conversations" for eligible
private conversations. With Forge as the memory provider, that path is skipped, so the assistant does
**not** automatically recall things you told it in an earlier conversation unless they were stored
explicitly via `forge_memory_store`.

**Cause (narrow, in the Forge source).** `src/provider.ts`:

```ts
capabilities: { sources: ["memory"] as const, pagination: false, candidates: [] as const, projectFilter: false }
...
if (... || request.sources?.some(s => s !== "memory")) throw new Error("Unsupported memory search request");
```

The host's provider contract accepts `sources?: ("memory" | "sessions")[]`. `sessions` is the source
that carries protected private transcript recall. Forge advertises only `memory` and actively rejects
`sessions`, so the host correctly concludes the provider cannot serve that capability.

**Options.**

- **A1 — implement the `sessions` source** in the provider: read the host's session/transcript store
  under the host's own private-transcript protections and return those hits through `memory.search`.
  This is the only path that makes Forge a full replacement for memory-core's recall. Real dev work on
  the canonical repo, plus a decision about how transcript-derived memories are namespaced, embedded,
  and expired.
- **A2 — accept explicit-only memory**: document that Forge is a deliberate memory *tool* (8 tools +
  Control UI) and not an automatic memory layer, and stop treating the host log line as a defect.

**Acceptance criteria for A1:** the gateway log no longer prints the "does not support protected
private transcript recall" line, and a fact stated in an eligible private conversation in session 1 is
surfaced in session 2 without an explicit store call.

---

## 3. Open item B — `provenance-invalid` trust warning (expected; no action)

**Correction to earlier notes.** The Dec-15 notes recorded this verdict as a stale registry that
needed a gateway stop to clear. That is wrong: `openclaw plugins registry` reports **fresh**
(persisted 25/88 = current 25/88), and the registry was reinstalled from ClawHub with npm integrity
and ClawPack sha256 recorded.

**What the docs say** (`docs/tools/plugin.md`): `provenance-invalid` → "Reinstall from the official
source; conflicting or partial provenance is not automatically trusted." A **community** ClawHub
listing cannot reach `trusted-official`, and the same table states that reinstalling the same package
cannot grant trust-gated capabilities.

**Practical impact:** none for current use. The plugin loads, registers its 8 tools, serves the
Control UI, and owns the memory slot. The warning is noise in `plugins doctor` / `plugins inspect`.

**Only act if** a trust-gated capability is needed later — then the fix is to publish Forge as an
official package (npm under an official scope, or an official ClawHub listing), not another reinstall.
`openclaw doctor --fix` is the remaining repair path if a legacy install record is the real cause; it
may want a gateway stop, and the gateway is never restarted without the owner's explicit OK.

---

## 4. Open item C — repo hygiene (canonical GitHub repo)

Safe, mechanical, no gateway involvement.

- [x] **C1** `docs/ARCHITECTURE.md` line 14 still states the manifest declares "**nine**
      `forge_memory_*` tools". The manifest declares **eight**: `forge_memory_store`, `_recall`,
      `_get`, `_update`, `_forget`, `_list`, `_status`, `_export`. *(Fixed and shipped in `2026.12.17-alpha.1`.)*
- [x] **C2** `docs/ISSUES-2026-12-08.md` and `docs/TOOL_TEST_REPORT-2026-12-08.md` are **untracked**
      in the working clone — the Dec-8 audit never reached the canonical repo. Commit them.
      *(Committed in `2026.12.17-alpha.1`.)*
- [x] **C3** `TEST_FILE.txt` (content: "test content") is still tracked in a **public** repo. Remove it.
      *(Removed in `2026.12.17-alpha.1`.)*
- [ ] **C4** The redundant Gitea repo `openclaw_zatch/openclaw-memory-qdrant-forge` (pre-consolidation
      lineage, sha1) still exists and would mislead a reader. Delete it.
- [ ] **C5** `memory-forge-beta` and `memory-forge-playground` still live under `openclaw_zatch`.
      Moving them under `jonnylopez001` has to be done in the Gitea UI — the MCP `repoWrite` ignores
      the `owner` parameter and always creates under the authenticated account.

---

## 5. Open item D — smaller items

- [ ] **D1** **Ranking asymmetry.** `forge_memory_recall` ranks with BM25 + MMR fusion
      (`src/recall.ts` / `src/ranking.ts`); the Control UI path (`src/provider-backend.ts`) is
      dense-cosine only. The page and the tool rank differently, which makes recall quality hard to
      reason about from the UI. Unify on one ranking path.
- [ ] **D2** **No retention/purge.** `isRecallable` (`src/safety.ts`) filters expired records at recall
      time only; nothing deletes them from Qdrant. Fine at 4k points; it needs a policy before the
      collection is large.
- [ ] **D3** **Control UI visual check.** The bundle hash matches the manifest and Forge owns the
      memory slot, so the page should now render without the old "Select Memory Forge as the
      Gateway's memory engine" message. One look in the UI would confirm it.

---

## 6. Out of scope for this document

- The MCP servers that were timing out against `10.0.0.224` are a **separate** issue (host
  reachability), unrelated to Forge. Not tracked here.

---

## 7. Changelog

| Date (EST) | Author | Change |
|---|---|---|
| 2026-12-17 | Zatch | Initial document: live-state verification, item A (transcript recall) with root cause, item B (trust warning) with the correction to the earlier stale-registry note, item C (repo hygiene), item D (smaller items). |
| 2026-12-17 | Claude (session) | Item A decided and implemented as **A1**: `src/provider.ts` now advertises `sources: ["memory", "sessions"]` and serves session hits via a new ephemeral, budget-bounded transcript scan (`src/sessions.ts`, `src/transcripts-sdk.ts`, `src/host-sdk-ambient.d.ts`), gated on a granted `conversationRecall: { scope: "same-agent-private", corpus: "sessions" }` pass. See [ARCHITECTURE.md](ARCHITECTURE.md)'s new "Cross-conversation recall" section and [STATUS.md](STATUS.md)'s 2026-12-17 entry for the full design and test coverage (297/297 passing). Not yet released — version bump, rebuild, commit, tag, and ClawHub publish are pending (git/tsx sandbox write-restriction on this checkout; commands prepared for the owner to run). C1–C3 repo-hygiene fixes also prepared as commands, not yet confirmed landed. |
| 2026-12-17 | Claude (session) | **Released**: item A (sessions source) and the C1–C3 repo-hygiene fixes shipped together as `2026.12.17-alpha.1`, commit [`963df4c`](https://github.com/jonnylopez001/Memory-Forge/commit/963df4c) — `TEST_FILE.txt` removed (C3), the Dec-8 audit docs committed (C2; C1's doc fix was already in the prior commit's content). Tagged and pushed to both `origin` and `gitea`, `release/2026.12.17-alpha.1` branch cut on both, GitHub + Gitea pre-releases created, and published to ClawHub under the `alpha` dist-tag. A.I.G scan: 0 findings (clean); ClawScan verdict: benign (high confidence). C4/C5 (Gitea repo admin items) remain untouched, pending the owner's own action per the doc's existing guidance. |
| 2026-12-17 | Zatch (review) | Read-only review of `963df4c` + `2b0823d`: 297/297 tests and a clean typecheck reproduced, no changes made. Verdict — ship as alpha, with **R1** blocking I/O on the event loop, **R2** mixed score scales across sources, **R3** sessions path skips namespace/owner authorization, **R4** lexical-only matching, **R5** publish asserted but not independently verifiable and install-by-name still resolving to the stable; plus **M1** two untracked orphans and **M2** C5 still open. |
| 2026-12-17 | Claude (session) | Verified all five findings against the code independently (confirmed R1–R4 as described; clarified R5 — `tags.alpha`/`tags.latest` split is intentional, not a gap, since the publish was deliberately tagged `alpha` rather than `latest`). Fixed **R1**: `src/sessions.ts` converted to `fs/promises` + promisified `zlib.zstdDecompress`, no longer blocking the event loop during recall. Shipped as `2026.12.17-alpha.2` (297/297 tests, typecheck clean). R2–R5 and M1/M2 intentionally left open per the user's explicit choice to fix R1 only in this pass. |
| 2026-12-17 | Claude (session) | **Consolidation pass implemented (unreleased, uncommitted):** scheduled distillation of episodes + owner transcript lines into durable records, supersede of stale ones, managed cron job, admin `memory-qdrant-forge.consolidate` method (preview by default). Off by default. 324/324 tests, typecheck clean. **New finding:** live transcripts on this host are not stored as `<uuid>.jsonl` files (0 live of 2,969 files across main/zatch/axl/zeke), so the shipped `sessions` recall source's file scan finds no live conversations here; consolidation reads via the host memory session SDK instead. Details in STATUS.md / ARCHITECTURE.md "Consolidation". |

---

## 8. Independent review — `963df4c` + `2b0823d` (Zatch, 2026-12-17 12:45)

Read-only review of the two commits that implemented item A. **The reviewer changed nothing**:
the working tree was clean before and after (`vitest run` → 297/297 passing across 27 files;
`tsc --noEmit` → clean). These findings are additions to items A–D, not replacements.

**Verdict:** ship as alpha. Fix **R1** before stable, decide **R3** explicitly, document **R2** and
**R4**. The core design choice — ephemeral scan, never persisted, host-granted only — is the right one.

### Verified good (checked against the host SDK, not assumed)

- The plugin's `ConversationRecallContext` matches the host's type **field-for-field**
  (`anchorSessionKey` / `scope` / `corpus`), and `resolveSessionTranscriptsDirForAgent` genuinely
  exists in `openclaw/plugin-sdk/memory-host-core` — so the dynamic import resolves in the real host.
- The gate is tight: session authority + `sandboxed === false` + host-granted
  `scope: "same-agent-private"` + `corpus: "sessions"`. `corpus: "configured"` does **not** unlock
  transcripts, and an unauthorized caller gets zero hits with the transcript directory never even
  resolved — no filesystem or host-SDK touch on the denied path.
- Privacy discipline: nothing persisted, embedded or cached; `.deleted.` and `.reset.` transcripts
  excluded; the caller's own session excluded; every candidate re-screened through
  `isSafeRecallText`; bounded to 20 files / 8 MiB / 2000 messages; SDK missing → zero hits, no throw,
  no lying capability.
- Tests: 297/297 pass, typecheck clean. New cases cover "no sessions without a granted pass",
  "`configured` does not unlock", "`not_found` without a grant", "degrades to zero when the
  resolver is unavailable", zstd transcripts, `.deleted`/`.reset`, and secret screening.
- Hygiene: C1 (tool count now "eight"), C2 (audit docs committed), C3 (`TEST_FILE.txt` removed) —
  and **C4 confirmed done**: the redundant `openclaw_zatch/openclaw-memory-qdrant-forge` repo no
  longer exists.
- Release plumbing: tag `v2026.12.17-alpha.1` and `main` are pushed to **both** `origin` (GitHub)
  and `gitea`; local HEAD matches `gitea/main`.

### Findings

**R1 — Blocking I/O on the gateway event loop (medium-high).**
`src/sessions.ts` uses `readFileSync` + `zstdDecompressSync` synchronously inside the async provider
`search()`. The host calls that on the request path, so one cross-conversation recall stalls the whole
event loop — up to 20 files × 8 MiB with zstd decompression. It is bounded, so this is a latency spike
rather than a runaway, but it is the same class of defect as the blocking-HTTP-in-async-handler bug
fixed in the NerveHub backend on 2026-12-16. *Fix:* read and decompress off the main thread, or budget
by bytes read with an early abort.

**R2 — Two score scales merged in one result list (medium).**
Memory hits (dense cosine / BM25+MMR) and session hits (plain lexical overlap ratio) are pushed into
the same array and sorted by `score` across sources. A 0.5 lexical overlap and a 0.5 cosine are not
comparable, so the interleaved ordering between the two sources is arbitrary; the host-supplied
`minScore` is applied to both scales. *Fix:* normalize per source or define a documented precedence,
and say so in the user-facing description.

**R3 — The sessions path skips namespace / owner authorization (medium).**
`authorize()` — owner audience plus namespace canonicalization (e.g. `environment=lab`) — runs only
in the memory branch. Transcript hits are gated solely by the host's recall grant. Defensible
(transcripts are per-agent and host-granted), but it is an inconsistency in a plugin whose security
story is namespace-scoped access, and it is currently undocumented. *Fix:* an explicit decision plus a
line in ARCHITECTURE.md.

**R4 — Lexical-only matching (low-medium).**
Plain `[a-z0-9]+` token overlap — no stemming, no BM25, no embeddings — so paraphrases will not
match and cross-conversation recall will be weaker than `forge_memory_recall`. Keeping transcripts
out of the embedding store is a fair trade, but the description should not imply semantic recall.

**R5 — "Shipped" is asserted, not independently verifiable (low).**
The changelog below records a ClawHub publish under the `alpha` dist-tag, and the tag, branches and
commits are verifiably pushed to GitHub and Gitea. From outside, ClawHub's package API is not readable
anonymously (406 / HTML-only), and the public plugin page still surfaces the **2026.12.13** README
and install snippet — i.e. install-by-name resolves to the stable, so the new `sessions` capability
is not what `openclaw plugins install clawhub:@jonnylopez001/memory-forge` fetches until the stable
is bumped. Worth confirming the publish from a session that can read the registry, and stating which
dist-tag a plain install resolves to.

### Minor

- **M1** — `docs/SDK-REVIEW-2026-12-11.md` and `scripts/_probe.ts` are still untracked in the clone
  (the same class of leftover as C2). `scripts/_probe.ts` looks like scratch and should probably be
  deleted rather than committed.
- **M2** — **C5 is still open**: both Gitea repos remain under `openclaw_zatch`, and
  `memory-forge-beta` (the frozen archive) is now two commits plus a tag behind `playground`.

### Acceptance criteria before stable

- **R1** fixed and measured: a recall over the full file budget completes without a measurable
  event-loop stall.
- **R3** decided and documented in ARCHITECTURE.md.
- **R2** and **R4** reflected in ARCHITECTURE.md and in the ClawHub description.
- ClawHub publish confirmed, and the dist-tag that a plain install resolves to stated.
- This host upgraded to the new version and the gateway restarted — the "does not support protected
  private transcript recall" line should then disappear. **That needs the owner's explicit OK** (gateway
  restart) and is not part of this review.
