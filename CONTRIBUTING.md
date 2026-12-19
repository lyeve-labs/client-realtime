# Contributing to `@lyeve-labs/client-realtime`

## Quick start

```bash
git clone https://github.com/lyeve-labs/client-realtime.git
cd client-realtime
pnpm install
pnpm test         # verify everything works
```

You'll need:

- **Node 26.12.1**, the version `mise.toml` pins
- **pnpm 11.25.0** (the `packageManager` field pins it)

pnpm is the only package manager for working on this repository. The published
package still supports Node 24 or newer, installed with any package manager.

## Repository layout

```
src/
  index.ts           # public API
  sse.ts             # Server-Sent Events client
  ws.ts              # WebSocket client
tests/               # vitest test suite
```

## Coding conventions

- TypeScript everywhere. No plain `.js` files.
- One export entry point via `src/index.ts`. Don't deep-import internals.
- Tests live in `tests/`, named `*.test.ts`.
- Run `pnpm format` before committing. `pnpm format:check` fails on an
  unformatted file.

## Verifying changes

Before pushing:

```bash
pnpm check          # type-check
pnpm test           # vitest
pnpm format:check   # prettier
pnpm build          # ensure tsup + publint pass
```

Run all four before you open a pull request, and say in it that they pass.

## Branches

Two permanent branches, which take merge commits only, never a squash or
rebase merge:

- **`dev`** is integration and always deployable to staging. Every change starts
  here: branch off `dev`, open a PR back into `dev`.
- **`main`** is production and carries the release tags.

Branch names are `<type>/<slug>`, where type is one of `feat` `fix` `hotfix`
`chore` `docs` `refactor` `perf` `test` `ci`. Rebase onto `dev` rather than
merging `dev` into your branch. Only a hotfix branches off `main`, and it must
be merged back into `dev` afterwards.

One logical change per branch.

## Commits

We use Conventional Commits:

- `feat: add X method`
- `fix: handle null response in Y`
- `chore: bump dependencies`
- `docs: update README example`

One logical change per commit. Tidy a noisy branch into clean commits before
review, because the merge keeps every commit.

## Releases

A maintainer cuts each release from `main`. The changelog section leaves
`[Unreleased]`, `package.json` takes the new version, and the commit is tagged
`v<version>`. The maintainer then publishes that version to npm by hand.

## Questions

Open an issue with the bug report or feature request form. Send a security
problem to security@lyeve.com instead, as [`SECURITY.md`](SECURITY.md)
describes.
