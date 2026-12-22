# Implementing Fleet

Read [README.md](README.md) and the contract that owns your change before writing code. The files in `docs/` are the contract: a change in behavior updates the file that describes it.

## Where decisions live

- Commands, flags, exit status, JSON, session presentation or scripted callers: [cli.md](docs/cli.md).
- EC2 capabilities, ownership, first boot, Tailscale, tmux and Rex behavior: [hosts.md](docs/hosts.md).
- Schema, file ownership, locking, operation recovery and module boundaries: [architecture.md](docs/architecture.md).
- AWS identity, Keychain access and delivering secrets to a process: [credentials.md](docs/credentials.md).
- Milestone gates, test fixtures, live checks, the backlog and observed tool versions: [delivery.md](docs/delivery.md).
- External tool behavior and vendor documentation: [references.md](docs/references.md).

## Working conventions

Keep implementation in this standalone repo. Use TypeScript, strict checking and a pinned Bun toolchain. One service operation serves both the interactive and the JSON invocation of a command. Test command behavior through an actual CLI process as well as isolated adapters.

Keep four identities distinct: the provider instance ID, the Fleet name, the session backend, and that backend's session ID. Name the backend in every session output, so a tmux session over SSH reads as tmux and a Rex session reads as Rex.

Automated tests use an isolated config directory, synthetic credentials and fake `aws`, `ssh`, `tmux` and `rex` executables. They run offline and without charges.

Scope is the milestones in delivery.md. Its backlog lists what the design review cut; build a backlog item only after the user moves it into a milestone.

## Live systems

Each live run needs the user's go-ahead for that run: SSH or Rex against a real host, any AWS call, and any billable action. Tailscale login and approval links are the user's to open: hand over the link and wait. Without a go-ahead, finish the offline work and record the live result as pending.

## Tickets and pull requests

Work is tracked in GitHub Issues. Take the next open `ready-for-agent` ticket whose blockers are all closed. A `ready-for-human` ticket needs the user at the keyboard.

One ticket, one branch, one pull request that closes it. The user merges; merging to `main`, publishing and releases are theirs.

Every pull request carries proof of implementation in its body: for each acceptance criterion, the command that was run and the output observed, including the full offline test run and the installed `fleet` binary exercising the new behavior. When the change fixes something, show the failing state before and the passing state after. Say plainly what was not run or is still pending. A pull request is ready for review once this proof is in it.

## Reporting

At each milestone gate report the command run, the observed result, the target platform, tool versions and any pending live check, and add them to the milestone record in delivery.md. When an accepted decision changes, update the contract that owns it.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `oswaldb22/fleet`, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root, created when first needed. See `docs/agents/domain.md`.
