# Memory Forge — Gitea playground

This repository is the **Gitea working mirror** of
`github.com/jonnylopez001/Memory-Forge`. It is where Forge development happens
and where every change gets captured as a commit.

## State at creation (2026-12-15)

Mirrored exactly from GitHub at commit `2cc059dc` ("Promote Memory Forge to
2026.12.11", tree `af5c0191…`, version 2026.12.11):

- 28 commits of history
- 13 branches — `main` plus `release/2026.12.7`, `release/2026.12.7-1`,
  `release/2026.12.7-alpha.1`, `release/2026.12.8`, `release/2026.12.8-alpha.1`,
  `release/2026.12.9`, `release/2026.12.9-alpha.1`, `release/2026.12.11`,
  `release/2026.12.11-alpha.1`, `release/2026.12.11-alpha.2`,
  `release/2026.12.11-alpha.3`
- 12 tags — `v2026.12.6` through `v2026.12.11-alpha.3`

Everything above `2cc059dc` is playground work.

## The other two Memory Forge repositories

| Repository | Role |
|---|---|
| `github.com/jonnylopez001/Memory-Forge` | Upstream / published source. The one ClawHub releases are cut from. |
| `openclaw_zatch/memory-forge-playground` (this repo) | **Working playground.** Development happens here. |
| `openclaw_zatch/memory-forge-beta` | **Consolidated archive.** Holds the canonical source plus the original 2026-08-01 planning documents recovered from the project's first repository. |

This playground deliberately does **not** contain the recovered planning
documents — those live only in the archive.

## Workflow

1. Work on a branch here: `git checkout -b <topic>`.
2. Commit as you go. This repository is the record of Forge's development.
3. When something is ready to ship, cut a release the same way the existing
   ones were:
   - bump the version in `package.json`, `openclaw.plugin.json` and
     `src/status.ts` (`PLUGIN_VERSION`)
   - update `openclaw.build.openclawVersion` / `pluginSdkVersion` to the
     target OpenClaw SDK version
   - run `npm ci && npm run build && npm test` (`.npmrc` sets `legacy-peer-deps`)
   - `npm run build:ui` rewrites the `controlUi` block in
     `openclaw.plugin.json` with the new content hash — commit that too
   - commit, tag `v<version>`, and push the branch and tag
4. Publish to ClawHub as `@jonnylopez001/memory-forge`
   (`clawhub package publish . --tags <channel>`; use `--tags alpha` for a
   pre-release, not the default `latest` — `--dry-run` first to confirm the
   resolved source/commit/version), then promote the branch to a
   `release/*` branch and push it to both remotes.
5. A pushed tag alone does **not** create a visible Release entry on either
   platform — that's a separate step, needed on both remotes:
   - GitHub: `gh release create v<version> --title "Memory Forge <version>" --prerelease --generate-notes` (drop `--prerelease` for a stable cut).
   - Gitea: no `tea` CLI is set up here; create it via the REST API using the
     `openclaw_zatch` publisher token (`GITEA_APP_KEY2_1` in
     `~/.openclaw/env.d/gitea.env`) — `POST /api/v1/repos/openclaw_zatch/memory-forge-playground/releases`
     with `tag_name`, `name`, `body`, and `"prerelease": true`. This is a
     different credential from the git-push credential helper below.

## Remotes and tracking

In the working clone (NAS: `JDLLXDSK00/Projects/openclaw-memory-qdrant-forge`):

| Remote | Points at | Role |
|---|---|---|
| `gitea` | this repo (HTTPS) | **The playground.** `main` tracks `gitea/main`, so a bare `git push` lands here — never on the public GitHub repo by accident. |
| `origin` | `github.com/jonnylopez001/Memory-Forge` | The published upstream. Push to it **explicitly**: `git push origin main`. |

Authentication for `gitea` uses a git credential helper that reads the Gitea
MCP token for the `openclaw_zatch` account from
`~/.openclaw/env.d/gitea-mcp-zatch.token` — no token is copied into any
credential file or URL.

## Remote

```bash
git remote add gitea https://gitea.jdlgraphix.net/openclaw_zatch/memory-forge-playground.git
```

Authentication uses the Gitea MCP token for the `openclaw_zatch` account. Note
that the Gitea API behind `gitea.jdlgraphix.net` sits behind Cloudflare and
rejects requests without a `User-Agent` header; the LAN base
`http://10.0.0.223:30008` bypasses it entirely.
