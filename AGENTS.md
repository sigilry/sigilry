# Sigilry — Contributor Guide

Sigilry provides chain/transport-agnostic dApp infrastructure for Canton Network. This is the public guidance for contributors and coding agents. Start with [README.md](README.md), then the owning package's README and SPEC.

## Package ownership

| Package                    | Surface and contract                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@sigilry/dapp`            | RPC schemas, provider/client/server, transports, discovery; [SPEC](packages/dapp/SPEC.md)                             |
| `@sigilry/react`           | Connection state, context and hooks; [SPEC](packages/react/SPEC.md)                                                   |
| `@sigilry/cli`             | DAR-to-TypeScript wrapper around dpm's alpha generator; [SPEC](packages/cli/SPEC.md)                                  |
| `@sigilry/canton-json-api` | Generated JSON Ledger API v2 types and Zod schemas, without an HTTP runtime; [SPEC](packages/canton-json-api/SPEC.md) |
| `@sigilry/splice-dars`     | Splice DAR artifacts and provenance; [SPEC](packages/splice-dars/SPEC.md)                                             |

Sigilry stays scoped to the dApp-facing wrapper and schema contracts above; lower-level Canton/Splice protocol clients, LF metadata generators, and HTTP/gRPC runtimes have different contracts, so adopting one is an explicit migration. Wallet consumers own approvals, credential storage, signing authorization, and orchestration, and verify their installed package versions.

## Development and generation

Use Yarn 4 workspaces and the checked-in lockfile. The manifests define package commands and exports.

```bash
yarn install --immutable
yarn build
yarn test
yarn typecheck
yarn lint
yarn check
```

`yarn check` runs dependency, type, lint, format, knip, package build, and test checks. Root build/test exclude the docs site and demo app. For docs-site changes, run `yarn build` then `yarn --cwd docs build`. Run relevant package tests while iterating; commit hooks must pass.

Edit generator inputs rather than generated output:

- dApp RPC: edit `packages/dapp/api-specs/*.json`, then run `yarn workspace @sigilry/dapp codegen`; update the matching server handlers and tests.
- Canton JSON API: use the vendored specification and generator configuration in `packages/canton-json-api`; `yarn workspace @sigilry/canton-json-api codegen` regenerates it and `codegen:check` checks committed output. `regen` also fetches upstream inputs, so use it only for an intended upstream update.
- DAR bindings: consult the CLI README/SPEC for dpm prerequisites and configuration. Do not substitute another generator without reviewing its output contract.
- Splice DARs: follow the package README/SPEC for extraction and packaging checks. Package semver is changeset-managed; exported `SPLICE_VERSION` identifies upstream provenance separately.

Review generated diffs alongside their sources. Public API changes include a changeset and matching docs-site usage, concept, or migration documentation. Package versions do not prove compatibility with a deployed wallet; consumer lockfiles and real transport verification establish that.

## Public contribution boundary

The public repository is a managed mirror. Prepare contributions for review through the repository's contributor process; do not write directly to its managed `main` branch. Maintainers apply accepted changes in the canonical repository and manage export and publication.

Keep public guidance self-contained. Safe content includes package contracts, public source/spec links, generators, local checks, and non-secret examples. Do not include private Send infrastructure, internal hosts or runbooks, credentials, personal checkout paths, or links to excluded private instructions. `SPEC.md` contracts are public; private quality briefs and maintainer/release instructions are not public contributor dependencies.

Changes to export rules and release automation require their own maintainer review. A contribution does not authorize a release or public export.
