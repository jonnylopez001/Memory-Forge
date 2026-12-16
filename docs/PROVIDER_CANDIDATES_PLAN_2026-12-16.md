# Plan: provider `candidates` support — 2026-12-16

**Status:** planning only. Nothing in this document is implemented.

## Why

`src/provider.ts` currently declares `candidates: []`, so Forge cannot serve the
host's candidate-recall surface (the mechanism behind cross-conversation
"Remember" — see the reference implementation in `docs/plugins/knowledge/
memory-provider.md` from the installed OpenClaw SDK, which documents the
contract a `candidates`-capable provider must meet). This was flagged as a
known gap (ISSUES-2026-12-08.md §4.8/item 10, "Forge provider cannot serve the
host's cross-conversation Remember") but never scoped. This document scopes it
so it can be picked up as its own task.

**`sessions` is explicitly out of scope.** `ARCHITECTURE.md`'s read-only-source
exclusion list already rules out `openclaw-sessions` by design ("live session
pipe; signal/noise does not justify the fan-out cost"). Adding `sources:
["sessions"]` to the provider would reverse that decision, not fill a gap.
This plan only covers `candidates`.

## What the host contract actually requires (from the reference provider)

- An explicit **approval step**: a tool that sets or clears a `recall` block
  (`summary` 1–500 chars, up to 20 `triggers`, an importance rank, up to 20
  `projects` keys) on one record at a time. Only records with an
  `assertion_origin`/`source` of explicit, owner-authored content may be
  approved — not auto-captured or imported ones.
- **Audience gating**: approval requires writes enabled and a current
  owner-private audience, or a conversation audience the owner has explicitly
  granted read-and-save access to. Approval always stamps `approvedBy` /
  `approvedAt` server-side; callers cannot set them.
- **Corrections don't inherit approval** — a superseding record starts
  unapproved; the operator must re-approve.
- A **candidates query**: trigger candidates need >=1 trigger match, project
  candidates need >=1 project-key match; sorted by descending importance then
  record ID; default limit 48, max 200. Each candidate's excerpt is *only* the
  approved `summary` — never the record body or embedding.
- Candidates are visible only to an owner-private audience or a granted
  conversation audience; an ungranted conversation gets nothing.

## Gaps against Forge's current code

1. **No "granted conversation" audience model.** `src/authority.ts`'s
   `ForgeAudience` only has `owner-private` and `conversation` kinds, and
   `createProviderRuntime`'s `authorize()` in `src/provider.ts` only accepts
   `session` authority when `audience.kind === "owner-private"` — there is no
   concept of an owner granting a specific conversation read/save access. This
   is the single largest gap: candidates cannot be scoped correctly without it.
2. **No approval state in the schema.** `MemoryRecord` (`src/schema.ts`) has no
   `recall` block. Note the naming collision risk: the existing top-level
   `importance`/`confidence` fields are 0–1 floats for a different purpose
   (store-time weighting); a new candidate-ranking field needs its own name
   (e.g. `recall.rank`), not reuse of `importance`.
3. **No approval tool.** Would need a new `forge_memory_recall_approve` (name
   TBD) tool following the existing `ops.ts` pattern: validate → namespace →
   authority → explicit-source-only guard → set/clear `recall` → persist.
4. **No candidates query path.** `createProviderRuntime`'s returned provider
   object would need a `candidates(request)` method alongside `search`/`get`,
   querying the owned collection filtered on namespace + `recall.triggers`/
   `recall.projects` overlap, sorted by `recall.rank` then id, capped at the
   contract's limit/max.
5. **Supersede must strip approval.** `executeUpdate`'s `supersede: true` path
   (`src/ops.ts`) builds the new record from the old one's fields; it would
   need to explicitly drop any `recall` block on the new record so corrections
   don't inherit approval, matching the reference contract.
6. **Config toggle.** Needs an explicit opt-in (e.g.
   `candidates.enabled`), consistent with how `automation.autoRecall`/
   `autoCapture` are gated — this is a capability expansion, not a bug fix, and
   should not change behavior for existing installs by default.

## Suggested shape (for whoever picks this up)

- `src/schema.ts`: add `recall?: { summary: string; triggers: string[]; rank: number; projects: string[]; approvedBy: "owner-private"; approvedAt: string }` to `MemoryRecord`, with zod bounds matching the contract (summary 1–500 chars, triggers/projects arrays ≤20, rank bounded e.g. 1–10).
- `src/authority.ts`: extend `ForgeAudience` with a granted-conversation variant and the policy data needed to check a grant, before anything else — every other gap depends on this.
- `src/ops.ts` + `src/index.ts`: new tool for approve/clear, reusing the existing validate → namespace → authority → persist pipeline shape.
- `src/provider.ts`: new `candidates()` method on the returned provider, plus flipping `capabilities.candidates` from `[]` to the advertised kinds (`["trigger", "project"]` or whatever the host's type union calls them — check the actual `MemoryProviderCapabilities` type in the installed SDK, not just this doc, before implementing).
- `src/vectors.ts`: a new namespace+recall-filter query (likely `scroll` with a compound filter), not a new Qdrant collection.
- Tests: schema bounds, approve/clear/supersede-strips-approval, audience gating (owner-private vs. ungranted vs. granted conversation), candidates sort/limit/excerpt-only.

## Explicitly not scoped here

- Any UI for approving records (the reference implementation's approval tool
  is presumably called by the agent, not a human directly — confirm against
  the live SDK type before assuming).
- `sources: ["sessions"]` — out of scope per above.
- Migrating existing records — approval is opt-in per record going forward.
