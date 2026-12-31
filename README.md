# Memory Forge for OpenClaw

Memory Forge gives OpenClaw agents long-term memory backed by Qdrant and Ollama.
It owns OpenClaw’s memory slot and stores new memories in a Forge-owned Qdrant
collection, one namespace per agent. Read adapters can also search existing
Qdrant collections in place without changing them. Each agent sees only its own
records, all recalled text is screened for secrets and prompt injection, and
results are ranked by meaning, keywords and variety.

Forge **2026.12.25-alpha.1** targets **OpenClaw 2026.12.25**; its plugin API
contract type-checks against OpenClaw 2026.12.23, 2026.12.24 and 2026.12.25.
Forge **2026.12.23** targets **OpenClaw 2026.12.23**. Forge **2026.12.22** was checked against **OpenClaw 2026.12.21** and
**2026.12.22**. On **OpenClaw 2026.12.23**, a disposable Gateway passed
[owner-authorized Remember](docs/FORGE_RECALL_TEST_2026-12-19.md) and a
[consolidation dry run](docs/NEXT_STEPS_2026-12-17.md) with simulated providers.
See the [releases page](https://github.com/jonnylopez001/Memory-Forge/releases)
for the history of each version.

## Install and configure

You’ll need an OpenClaw Gateway, a Qdrant endpoint, and an embedding model
installed in Ollama. Use the same model and vector dimensions as any existing
collection you want Forge to search.

Install the published package from ClawHub on the Gateway host:

```bash
openclaw plugins install clawhub:@jonnylopez001/memory-forge
```

To build from this checkout instead, you’ll need Node.js 24 or later. Build a
local tarball and install it:

```bash
npm ci
npm run build
npm pack
openclaw plugins install npm-pack:./jonnylopez001-memory-forge-<version>.tgz  # the file npm pack printed
```

Open **Memory Forge** from the Control UI’s **Pages** menu. Select an agent, search, and open a result to read the record. Use **Check providers** to check Qdrant and Ollama reachability and **Test embeddings** to verify that Ollama can generate a vector of the configured size. Forge must own the memory slot, and each agent you search needs a configured `providerOwnerNamespaces` entry. Open the Control UI from its Gateway over HTTPS or browser-trusted loopback.

Merge this example into your OpenClaw configuration. It selects Forge as the
memory provider and maps the `main` agent to a private namespace. Use the agent
IDs and namespaces from your installation.

```json
{
  "plugins": {
    "slots": {
      "memory": "memory-qdrant-forge"
    },
    "entries": {
      "memory-qdrant-forge": {
        "enabled": true,
        "config": {
          "qdrant": {
            "url": "https://qdrant.example.com",
            "apiKeyEnv": "QDRANT_API_KEY"
          },
          "embedding": {
            "provider": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "nomic-embed-text",
            "dimensions": 768
          },
          "providerOwnerNamespaces": {
            "main": "agent=main:user=owner:environment=prod"
          }
        }
      }
    }
  }
}
```

Use HTTPS for remote Qdrant and Ollama endpoints. Ollama accepts HTTP on loopback.
Supply the Qdrant API key in the Gateway’s environment.
Forge uses the `openclaw_memory_forge_active` collection alias by default. Add
collection names to `readOnlySources` to search existing data with matching
namespace tags. Unscoped legacy records need an explicit import mapping, or a
read adapter, before they can be recalled in a Forge namespace.

A read adapter searches a legacy collection in place, without copying it. A
point is visible only to the configured owner namespace of the agent named in
its `agentField`, and points whose `sourceField` starts with an excluded prefix
are skipped:

```json5
{
  readOnlySources: ["openclaw-memories"],
  readOnlyAdapters: {
    "openclaw-memories": { agentField: "agent", sourceField: "source", excludeSourcePrefixes: ["dreaming/"] },
  },
  providerOwnerNamespaces: { main: "agent=main:user=owner" },
}
```

## Verify the running Gateway

```bash
openclaw gateway call plugins.list --json
openclaw gateway call doctor.memory.status --params '{"agentId":"main"}' --json
openclaw gateway call memory.search --params '{"version":2,"agentId":"main","query":"a detail you have already stored","maxResults":3}' --json
```

Check that Forge is active, the memory provider reports `ready`, and a search for
a known memory returns it with `providerId` set to `memory-qdrant-forge`. For a
fresh collection, store a test memory through an authorized agent first.

If Forge is unloaded after an OpenClaw upgrade, check that the active Forge
install’s `node_modules/openclaw` link resolves to the release running the
Gateway. See [OpenClaw’s plugin repair docs](https://docs.openclaw.ai/gateway/doctor/state-and-sessions).
For a local tarball install, keep the archive handy for any reinstall.

## Who can read memory

Forge gives Gateway operators read access to agent memory **on purpose**. This
differs from the OpenClaw SDK's default rule that operator authority does not
reach an owner's private memory.

- **Agents** read only their own owner namespace, and only in turns OpenClaw
  attributes to the owner (an `owner-private` memory audience). Group,
  channel and other-sender conversations, and sandboxed sessions, are denied.
- **Operators** with `operator.read` or `operator.admin` can search and read any
  agent that has a `providerOwnerNamespaces` entry, through Gateway
  `memory.search` (v2) and `memory.get` and the Memory Forge page in the
  Control UI. This includes the agent’s records in configured read adapters.
  It is how you inspect and audit what each agent remembers.
- **Past conversations** are never available to operators. Session recall
  requires the owner’s own private direct chat with the agent.
- **Health** (`memory.status`, `openclaw doctor`) is available to any
  authenticated caller and reveals no record content.

Grant `operator.read` only to people who may read every configured agent’s
memory. An agent without a `providerOwnerNamespaces` entry is not readable by
anyone.

## Memory during ordinary turns

With OpenClaw Active Memory enabled, allow `forge_memory_recall` in the agent’s
tool policy to let Active Memory search Forge-owned records in that agent’s owner
namespace. If read adapters are configured, it also searches the agent’s records
in those collections; pass `includeReadOnly: false` to `forge_memory_recall` to
search Forge-owned records only. Forge’s own automatic recall and capture hooks are off by default.
Keep Forge’s `automation.autoRecall` off when Active Memory handles recall.
If you turn it on, it needs OpenClaw 2026.12.13 or later, and it recalls only on
turns whose tool policy allows `forge_memory_recall`.

### Remember across conversations

When Active Memory’s “Remember across conversations” is on, Forge can also
search the owner’s earlier private conversations with the same agent. Only the
agent’s owner can use this, and only from a private direct chat. Transcripts are
read live through the Gateway and are never copied into Qdrant.

This search matches **words, not meaning**: it finds earlier messages that used
the same words as the question, so a paraphrase (“car” vs “vehicle”) won’t
match. Text outside a–z and 0–9 isn’t matched, so accented words only partly
match and non-Latin scripts don’t match at all. Its scores aren’t comparable
with memory-search scores. See
[ARCHITECTURE.md](docs/ARCHITECTURE.md#cross-conversation-recall-sessions-source)
for details.

To pilot automatic capture, add `automation` under the Forge plugin config. Use
the real runtime binding for one private owner route. Forge skips automation when
the turn is sandboxed, the audience lacks owner authority, or the route fields
don’t match.

```json
{
  "autoCapture": true,
  "namespace": "agent=main:user=owner:environment=prod",
  "binding": {
    "sessionKey": "agent:main:discord:direct:EXAMPLE_USER_ID",
    "senderId": "EXAMPLE_USER_ID",
    "channelId": "discord",
    "accountId": "EXAMPLE_ACCOUNT_ID"
  }
}
```

## Tools and legacy import

| Tool | Purpose |
| --- | --- |
| `forge_memory_store` | Store a memory in the authorized namespace. |
| `forge_memory_recall` | Search for relevant memories. |
| `forge_memory_list` | Page through records using `nextCursor`. |
| `forge_memory_get` | Retrieve a record by ID. |
| `forge_memory_update` | Edit or supersede a record. |
| `forge_memory_forget` | Soft-delete a record. |
| `forge_memory_export` | Export records from an authorized namespace. |
| `forge_memory_status` | Check Forge, Qdrant, and embedding status. |

For listing, pass `nextCursor` back as `cursor` with the same filters until the
response returns `null`. Inserts and deletes can affect traversal between pages.

Authenticated Gateway administrators can preview a legacy import from configured
read-only sources. Forge reports records that fail text screening as
`unsafe-text` in previews and imports. Set `dryRun: false` to write the
accepted records to Forge’s collection. Forge removes unsafe tags and source
references when importing records and rechecks metadata when returning stored records.

```bash
openclaw gateway call memory-qdrant-forge.import --params '{"maxRecords":10}'
```

## Development

```bash
npm ci
npm test -- --no-file-parallelism
npm run typecheck
npm run build
npm run manifest:check
npm run check:sdk
```

Set `FORGE_OPENCLAW_PACKAGE_ROOT` to check a specific installed OpenClaw SDK.
After changing the config schema, run `npm run manifest:generate` and commit the
updated manifest. To run the Qdrant regression with fresh loopback storage, use
`npm run test:qdrant -- /absolute/path/to/qdrant`.

See [architecture](docs/ARCHITECTURE.md) for storage and retrieval internals,
[verification history](docs/STATUS.md) for release checks, and [LICENSE](LICENSE)
for the MIT license.
