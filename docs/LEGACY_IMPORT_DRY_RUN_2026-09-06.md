# Legacy Import Dry Run — 2026-09-06

## Scope and safety boundary

This was a read-only dry run against the compatible 4096-dimensional source
collections. `dryRun: true` and `unscopedPolicy: "skip"` were used. No Forge
collection points, source points, aliases, plugin configuration, or gateway
state were modified.

## Results

| Source collection | Scanned | Would import | Skipped: no mapping | Skipped: no text | Decision |
| --- | ---: | ---: | ---: | ---: | --- |
| `openclaw-memories` | 6,028 | 0 | 4,516 | 1,512 | Map only approved agent-owned slices |
| `openclaw-knowledge` | 467 | 0 | 467 | 0 | Keep read-only; general reference corpus |
| `openclaw-memories-dev` | 4 | 0 | 4 | 0 | Keep out of production import |
| **Total** | **6,499** | **0** | **4,987** | **1,512** | **No writes** |

All source records lack Forge's canonical `namespace` payload. The safe default
therefore behaved as designed: it skipped every otherwise-readable record.

## Payload inventory

`openclaw-memories` has 4,516 text-bearing `daily_memory` records, keyed by
legacy `agent`: `main` 1,253; `zeke` 1,135; `zatch` 889; `axl` 714; `self` 525.
The remaining 1,512 points contain no importable text. `openclaw-knowledge`
contains 467 `reference` records with no agent owner. The 4 dev records belong
to `main` and are tagged with `deploy` or `auth` scope.

## Approved namespace proposal

The only mapping justified from current ownership evidence is:

```json
{
  "source": "openclaw-memories",
  "payloadFilter": { "agent": "zatch" },
  "namespace": "agent=zatch:user=jonathan:environment=lab"
}
```

Do **not** use a source-wide mapping. It would mix private memory from multiple
agents. `main`, `zeke`, `axl`, and `self` each require an explicit owner and
destination namespace before they can be imported. Keep `openclaw-knowledge`
and `openclaw-memories-dev` read-only for this rollout.

## Expanded named-agent dry run

Jonny approved a second dry run for the known agents. It used four narrow,
ephemeral mappings against `openclaw-memories`; this did **not** change the
plugin configuration or write data:

| Legacy agent | Proposed namespace |
| --- | --- |
| `zatch` | `agent=zatch:user=jonathan:environment=lab` |
| `main` | `agent=main:user=jonathan:environment=lab` |
| `zeke` | `agent=zeke:user=jonathan:environment=lab` |
| `axl` | `agent=axl:user=jonathan:environment=lab` |

Result: **6,028 scanned; 3,991 would import; 1,512 skipped for no text; 525
`self` records skipped for no mapping; 0 writes.** `self` remains ambiguous and
must not be mapped until its ownership is explicitly decided.

## Fresh staged dry run and rollback export

After review, two source-specific `self` groups were approved as `main`: the
18 records from `2026-07-23.md` and 7 records from
`2026-07-23-qdrant-auth.md`. Both contain an embedded
`agent:main:discord:direct:...` session key. The remaining 500 `self` records
are still excluded because their dreaming-source paths are shared across agents.

The fresh, fully paged, read-only dry run used the four named-agent mappings
above plus those two narrow `self` rules:

| Result | Count |
| --- | ---: |
| Source records scanned | 6,039 |
| Eligible for import | 4,027 |
| Skipped: no text | 1,512 |
| Skipped: ambiguous `self` / no mapping | 500 |
| Forge or source writes | 0 |

Before any import, a full vector-and-payload rollback export was written to
[`rollback/2026-09-06-pre-import.json`](rollback/2026-09-06-pre-import.json).
It covers the four target namespaces and contains **0 existing records**: the
Forge collection is empty for all proposed import destinations.

## Importer correction found during the dry run

Qdrant returns legacy numeric point IDs as JavaScript `bigint` values. The
importer initially stopped after its first 100-point page because it rejected
that cursor type. It now preserves bigint cursors exactly; regression coverage
includes full-page cursor omission and 64-bit numeric IDs.

## Next live step

The mappings, fresh dry-run count/sample, and rollback export are now staged.
The next action is a live import of the 4,027 approved records only, followed
by namespace counts and sample reads. It requires explicit approval because it
will write to Forge's owned collection. The 500 ambiguous `self` records,
knowledge, and dev collections remain out of scope.
