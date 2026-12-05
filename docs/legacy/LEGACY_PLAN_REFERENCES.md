# Legacy plan references

_Preserved 2026-09-07 from `jonny/memory-qdrant-forge` commit
`35e23268c50cf2f66931ef8fc6067cf380f2ad8a`, `Qdrant Plan.md`._

The list below is retained verbatim as the predecessor plan's research trail.
It is not the authoritative architecture: Forge deliberately runs as an
additive tool plugin alongside memory-core. See
[ARCHITECTURE.md](../ARCHITECTURE.md).

## References

- https://docs.openclaw.ai/plugins/sdk-overview
- https://docs.openclaw.ai/plugins/building-plugins
- https://docs.openclaw.ai/plugins/manifest/
- https://docs.openclaw.ai/concepts/active-memory
- https://docs.openclaw.ai/reference/memory-config
- https://docs.openclaw.ai/plugins/memory-lancedb
- https://qdrant.tech/documentation/

## Historical implementation note

> OpenClaw’s current preferred API for a standalone exclusive memory backend is
> `registerMemoryCapability`; your manifest or exported entry must declare
> `kind: "memory"`, and newer reusable embedding integrations should use
> `registerEmbeddingProvider` rather than the deprecated memory-specific
> embedding API.

The predecessor cited these additional pages for that note:

- https://docs.openclaw.ai/plugins/sdk-overview
- https://docs.openclaw.ai/plugins/sdk-testing
- https://docs.openclaw.ai/plugins/sdk-migration
- https://docs.openclaw.ai/plugins/compatibility

## Current review — 2026-09-07

The sources still support Forge's overall direction:

- The Plugin SDK and plugin-building docs support a standalone ESM tool plugin
  with a manifest, explicit tool contracts, and host-version compatibility
  checks. Forge implements that shape and compiles against its installed SDK.
- OpenClaw's Active Memory and memory-config docs reinforce strict same-agent,
  private-conversation boundaries. Forge's agent/user/environment namespaces
  and route-bound automation are intentionally narrower than broad shared
  transcript recall.
- The LanceDB guide is useful contrast: it is an **exclusive** memory-slot
  plugin and disables the current slot owner on installation. Forge must not
  copy that deployment shape because its approved Option C role is to coexist
  with memory-core.
- Qdrant's collection, payload-filtering, scrolling, and hybrid-search
  guidance matches Forge's owned collection, namespace filters, cursor-based
  import/export, and hybrid recall design.

### Reference maintenance

The legacy URL `https://docs.openclaw.ai/plugins/plugin-manifest` returned 404
during the first review. Its current replacement,
`https://docs.openclaw.ai/plugins/manifest/`, resolves and is the authoritative
manifest reference. Use it alongside the current Plugin SDK, Building Plugins
pages, and installed SDK types when changing manifests.
