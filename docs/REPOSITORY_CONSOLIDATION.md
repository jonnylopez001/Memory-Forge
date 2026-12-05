# Repository consolidation — 2026-09-07

## Canonical repository

The canonical source repository and working tree for Forge are:

- Gitea: `openclaw_zatch/openclaw-memory-qdrant-forge`
- Working tree: `/mnt/SharePool/openclaw/JDLLXDSK00/Projects/openclaw-memory-qdrant-forge`

This repository contains the TypeScript plugin, tests, import tooling, rollout
artifacts, and the current architecture.

## Legacy planning repository

`jonny/memory-qdrant-forge` is a planning-only predecessor. Its final commit
(`35e23268c50cf2f66931ef8fc6067cf380f2ad8a`) contains `Qdrant Plan.md`; it
has no shared code history with the canonical repository and no implementation
files.

The plan's enduring decisions are implemented here: a plugin-owned Qdrant
collection, strict namespace isolation, explicit memory tools, Ollama-first
embeddings, dry-run-first imports, rollback, and safety checks.

One historical decision is superseded: Forge was initially additive alongside
memory-core. The current approved architecture keeps Option C's isolated Qdrant
collection while Forge owns OpenClaw's exclusive memory slot via
`forge_memory_*` tools. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the
authoritative design.

The predecessor plan's full reference list and historical implementation note
are preserved in [legacy/LEGACY_PLAN_REFERENCES.md](legacy/LEGACY_PLAN_REFERENCES.md).

## Consolidation action

1. Preserve the legacy repository unchanged until its owner archives it.
2. Publish the complete NAS working-tree history to the canonical repository.
3. Treat this repository and its `docs/` directory as the single source of
   truth going forward.

The current agent has pull-only access to `jonny/memory-qdrant-forge`, so it
cannot archive or redirect that repository. After publication, the owner may
archive it with this file as the migration record.
