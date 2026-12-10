# openclaw-memory-qdrant-forge

Independent OpenClaw memory tools and opt-in hooks backed by Qdrant + Ollama.
**Option C:** read selected source collections; write only to Forge's owned collection.
Can own OpenClaw's exclusive memory slot while keeping Qdrant data isolated in
Forge's own collection.

## Status

Explicit memory operations, dense/BM25 reranking, MMR, and opt-in automation are
implemented. The September 6 correctness pass fixes deletion visibility, durable
exact deduplication, supersede ordering, recall safety, and automation binding.
Forge **2026.12.6** has been verified on **OpenClaw 2026.12.7**. The SDK
contract check, Gateway plugin load, provider health, and read-only memory
search passed.

See [STATUS](docs/STATUS.md) and [ARCHITECTURE](docs/ARCHITECTURE.md).

## Tools

`forge_memory_store`, `forge_memory_recall`, `forge_memory_list`,
`forge_memory_get`, `forge_memory_update`, `forge_memory_forget`,
`forge_memory_export`, `forge_memory_status`.
The `forge_` prefix avoids collisions with memory-core.

Legacy import is available to authenticated Gateway administrators through
`memory-qdrant-forge.import`. It accepts only configured read-only sources and
previews by default. Use `dryRun: false` explicitly to write imported records.

```bash
openclaw gateway call memory-qdrant-forge.import --params '{"maxRecords": 10}'
```

## Development

Node 24+ and TypeScript ESM. The SDK contract was checked against OpenClaw
**2026.12.7**.

```bash
npm ci --legacy-peer-deps
npm test -- --no-file-parallelism
npm run typecheck
npm run build
npm run manifest:check
npm run check:sdk
```

`check:sdk` locates the global OpenClaw package by default. Set
`FORGE_OPENCLAW_PACKAGE_ROOT` to a different installed package root if needed.
Forge uses the host SDK for the compatibility check, not a locally installed peer.
After config-schema changes, run `npm run manifest:generate` and commit the manifest.

For a real, isolated Qdrant regression:

```bash
npm run test:qdrant -- /absolute/path/to/qdrant
```

This starts a disposable server with fresh temporary storage, loopback binding,
telemetry disabled, and fixture vectors. It stops the server afterward and never
connects to the NAS database. Tested with Qdrant 1.15.5; no Ollama/Gateway required.

## Configuration

Explicit runtime config requires `qdrant.url` and `embedding.provider` (`ollama` is the
implemented provider). The manifest's config schema is generated from the runtime
Zod schema. Credentials remain host-managed; never put them into plugin examples.
When plugin config is absent, Forge defaults to `QDRANT_URL` or the current
`http://10.0.0.238:30413` endpoint.

Ollama requests use `embedding.timeoutMs` (default 15,000 ms). Increase it if
the embedding model takes longer to load after idle. Qdrant uses its own
`qdrant.timeoutMs` setting (default 5,000 ms).

Namespaces use `agent=zatch:user=jonny:environment=lab` syntax. External sources
must carry a matching canonical namespace; unscoped legacy payloads need an
explicit mapping/import before they can participate in recall.

Forge declares `forge_memory_recall` for OpenClaw Active Memory deep recall.
That path uses Forge-owned records and the current agent’s owner namespace.
The agent’s tool policy must allow the recall tool.

Forge’s own automatic capture and recall are **off by default**. A private,
unsandboxed owner turn must match the configured namespace and exact runtime
binding. Use `autoCapture: true` to pilot capture, and keep `autoRecall: false`
when Active Memory supplies recall. The binding has this shape:

```json
{
  "autoRecall": true,
  "autoCapture": false,
  "namespace": "agent=zatch:user=jonny:environment=lab",
  "binding": {
    "sessionKey": "agent:zatch:discord:direct:EXAMPLE_USER_ID",
    "senderId": "EXAMPLE_USER_ID",
    "channelId": "discord",
    "accountId": "zatch"
  }
}
```

These are illustrative IDs, not a deployment configuration. Use the canonical
runtime route, not message text or a guessed session key. Missing/mismatched
identity fields skip automation. One binding supports one route; fleet-wide
routing is not implemented by repeating one global namespace.

## License

MIT — see [LICENSE](LICENSE).

## Listing pages

`forge_memory_list` returns `items`, the matching `total`, and `nextCursor`.
Omit `cursor` for page one; pass the returned `nextCursor` unchanged to continue.
Stop when it is `null`. Keep namespace/category/tag/includeDeleted unchanged.
Cursors are point IDs (UUIDs or safe nonnegative integer IDs), **not row offsets**;
the old `offset` argument is rejected. Pagination is not a database snapshot:
concurrent writes/deletes can change the matching total and traversal.
