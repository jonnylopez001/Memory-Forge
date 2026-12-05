# Recall Safety Audit — 2026-09-09

## Scope

Read-only scan of all 4,027 records in Forge's owned collection before any
auto-recall pilot. The scan re-ran the same secret and prompt-injection checks
used by `isSafeRecallText`; it did not output or copy record text.

## Result

- 3,995 records passed.
- 25 records matched a secret-detection pattern.
- 7 records matched the encoded-instruction pattern.
- No hook was enabled and no records were modified by this audit.

The recall path independently applies this check, so all 32 flagged records
were already withheld from auto-recall. With explicit operator approval, they
were then soft-deleted from Forge's owned collection. The vectors and payloads
remain as auditable tombstones; source collections were not changed.

Post-quarantine verification: 32 tombstones, zero flagged live records, and
3,995 recall-eligible records across the four approved namespaces.

## Hardening delivered with the audit

- The auto-recall hook now passes the configured `retrieval.maxInjectedChars`
  limit into its context formatter.
- `automation.autoRecallMode: "observe"` performs the exact bound recall but
  withholds context; logs contain only namespace, hit count, record IDs, and
  character count.
- The explicit `forge_memory_recall` tool no longer serializes embeddings.
