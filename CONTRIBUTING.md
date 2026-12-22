# Contributing

Fleet is a personal tool, shared as is. Issues and small pull requests are welcome; large changes are best discussed in an issue first.

## Set up

Install [Bun](https://bun.com) at the version pinned in `package.json`, then:

```sh
bun install
```

## Before you open a pull request

```sh
bun run check       # format and lint
bun run typecheck
bun test
```

All three run in CI on Linux and macOS.

- **Tests are offline.** They run Fleet against fake `ssh`, `tmux`, `rex`, `aws` and `security` programs in `test/fakes/`. A test never contacts a real host, AWS account or Keychain; keep it that way.
- **Keep private details out.** Use placeholder host names, account IDs and resource IDs in code, tests, issues and pull requests.
- **Docs are the contract.** A change in behavior updates the file in `docs/` that describes it, and `skills/fleet/` when an agent would use it differently.

[AGENTS.md](AGENTS.md) holds the working rules for coding agents; they are a good guide for people too.
