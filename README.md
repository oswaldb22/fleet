# Fleet

Fleet is a personal TypeScript CLI for managing named machines you own from any terminal. Bring an existing Linux host such as a Raspberry Pi, create EC2 instances or Azure virtual machines in your own account, and open persistent tmux or Rex sessions on them for any repo. Your laptop may disconnect while remote work continues.

## Status and requirements

Fleet is a personal tool, shared as is. It works for its author's setup and makes no promise beyond that.

- **Controller:** one Mac (developed on Apple Silicon). Secrets use the macOS Keychain.
- **Build:** [Bun](https://bun.com) at the exact version pinned in `package.json`.
- **Access:** OpenSSH. Created cloud machines are reached over [Tailscale](https://tailscale.com) SSH, so they need a tailnet and an auth key.
- **Hosts:** Linux with sshd and one session backend: tmux, or [Rex](https://www.superlogical.com/rex/docs/linux/remote-access), which is still a preview.
- **AWS (optional):** the AWS CLI v2 and a profile of your own. Instances and their volumes are billed to your account.
- **Azure (optional):** the Azure CLI (`az`) and a subscription of your own. Built and tested offline; not yet run against a real subscription.

## Quick start

After the [install](#install-upgrade-and-uninstall) below, register a machine you can already reach with `ssh`:

```sh
fleet add home-pi --ssh me@home-pi     # finds tmux or Rex on the host and records it
fleet doctor home-pi                   # checks SSH and the session backend
fleet open home-pi --session work      # creates the session if missing, then shows it
fleet list                             # every machine, its state and whether SSH answers
```

The name `home-pi` is yours to choose, and every other command takes it. Nothing is installed on the host.

## Examples

### Run a command and get its exit status

```sh
fleet exec home-pi --cwd projects/example -- bun test
```

Output streams to your terminal and `fleet exec` exits with the command's own status.

### Start a long job and close the laptop

```sh
fleet run home-pi --session build --cwd projects/example -- bun test
# Started bun in tmux session build (build) on home-pi, created.
# Wait for it with: fleet wait home-pi --session build

fleet read home-pi --session build --lines 20      # look at it while it runs
fleet wait home-pi --session build --timeout 600   # prints the last lines, exits with the job's status
fleet close home-pi --session build --yes
```

`run` returns at once. The job lives in the session on the host, so `wait` can come from another terminal, or the next day.

### Work in a session

```sh
fleet open home-pi --session review --cwd projects/example
fleet send home-pi --session review "git status"   # types the line and presses Enter
fleet read home-pi --session review
fleet sessions                                     # sessions on every host
```

On a tmux host `open` attaches in the terminal you are in. On a Rex host it asks the Rex app to switch to the session.

### Move files and reach a port

```sh
fleet copy ./.env.local home-pi:projects/example/.env.local
fleet copy home-pi:projects/example/report.json -          # to stdout
fleet sync ~/.claude/skills home-pi:~/.claude/skills --dry-run
fleet forward home-pi 3000                                 # localhost:3000 until Ctrl-C
```

### Give a command a secret

```sh
fleet secrets set github GH_TOKEN                  # hidden prompt, stored in the macOS Keychain
fleet exec home-pi --secrets github -- gh auth status
```

The value goes to the remote process over SSH's stdin. It is never put in an argument list or written to the host's disk.

### Run Claude Code in a session without logging in on the host

```sh
claude setup-token                                  # on the Mac: browser login, prints a long-lived token
fleet secrets set claude CLAUDE_CODE_OAUTH_TOKEN    # paste it at the hidden prompt
fleet open home-pi --session work --secrets claude
```

`claude` in that session is signed in to your Claude subscription. This needs a tmux host and a session that `open` creates: a Rex session cannot receive secrets, and an existing session gets nothing. Every process of that user on the host can read the token while the session lives, so use it on hosts you trust.

### Hand a ticket to a coding agent

```sh
fleet doctor home-pi --worker
fleet worker start home-pi --repo projects/example --branch fix-login --brief ./brief.md
fleet read home-pi --session fix-login
```

`worker start` makes a new branch and worktree in the host's clone, writes your brief there and starts Claude Code on it in a session named after the branch. `--agent codex` or `--agent pi` picks another agent.

### Create and remove a cloud machine

```sh
fleet create dev-1 --preset small --tailscale-auth-key-file ~/ts-dev-1.key --dry-run
fleet create dev-1 --preset small --tailscale-auth-key-file ~/ts-dev-1.key
fleet stop dev-1
fleet start dev-1
fleet destroy dev-1 --confirm dev-1
```

The preset holds the launch settings; `fleet init` or `fleet preset create small` writes one. `--dry-run` checks the account, image, subnet and security group and creates nothing. A running instance and its volume are billed to your AWS account until `destroy`.

Azure works the same way with `fleet account add cloud --provider azure --profile SUBSCRIPTION` and a preset file that holds an `[azure]` table; see [docs/hosts.md](docs/hosts.md#first-boot-on-azure).

### Call it from a script or an agent

```sh
fleet sessions --json
fleet open home-pi --session review --field data.sessionId
```

Every command takes `--json` and prints one document, and never prompts:

```json
{"schemaVersion":1,"ok":true,"data":{"host":"home-pi","backend":"tmux","sessionId":"review","label":"review","created":false}}
```

A failure has `"ok":false` and an `error` with a stable `code`. The JSON above is shortened; [docs/cli.md](docs/cli.md) is the full contract, and `fleet --help` lists every command.

## Install, upgrade and uninstall

```sh
curl -fsSL https://raw.githubusercontent.com/oswaldb22/fleet/main/install.sh | bash
fleet --version
```

The script needs `git`. It fetches the source into `~/.local/share/fleet`, compiles it and installs one binary at `~/.local/bin/fleet`. Fleet builds with [Bun](https://bun.com) at the exact version pinned in `package.json`: the script uses yours when it matches, and otherwise downloads that version into `~/.local/share/fleet/bun`, checks it against Bun's published checksums and leaves your own Bun alone. It never uses sudo. Read it first if you like: [install.sh](install.sh).

- **Upgrade:** run the same line again.
- **Uninstall:** `rm -r ~/.local/bin/fleet ~/.local/share/fleet ~/.config/fleet`. Fleet leaves nothing else behind, except the agent skill if `fleet init` installed it (`rm -r ~/.claude/skills/fleet`). Keychain items under the `fleet/` services, if you created any, are removed with Keychain Access.
- **Options:** `FLEET_INSTALL_DIR` installs somewhere other than `~/.local/bin`, and `FLEET_REF` builds a branch, tag or commit other than `main`. Put them on `bash`: `curl ... | FLEET_REF=my-branch bash`.

### From a checkout

```sh
git clone https://github.com/oswaldb22/fleet.git && cd fleet
bun install            # dev dependencies, from the lockfile
bun run install:bin    # compile for this machine and install ~/.local/bin/fleet
```

This needs the pinned Bun on your `PATH`; upgrade an older one with `bun upgrade` or `brew upgrade bun`. Pull and run `bun run install:bin` again to upgrade. The script is `install:bin` rather than `install` because Bun runs a root `install` script on every `bun install`.

## Set up

```sh
fleet init
```

`fleet init` shows every setup step as done or missing: local tools, an AWS account, a preset, the defaults, hosts, the Tailscale key file, a secret set and the agent skill. At a terminal it then offers each missing step with a yes/no question and does it: it picks an AWS profile, writes a preset, records the default backend, preset and key file in `config.toml`, adds hosts by name and `user@host`, stores a token in Keychain with hidden input, and installs the agent skill. Answer `n` to skip a step; nothing remembers the answer, and a later `fleet init` offers it again. Steps already done are left alone.

`fleet init --json` (or `--non-interactive`) prints the same checklist, asks nothing and changes nothing, so an agent can read what is left. Every step also has its own command (`fleet account add`, `fleet preset create`, `fleet add`, `fleet secrets set`); `init` runs the same operations.

## The agent skill

[skills/fleet/SKILL.md](skills/fleet/SKILL.md) teaches a coding agent on this Mac to reach every Fleet host: run a command, keep a long job in a session, move files, deliver secrets, and ask for more capacity. The file is embedded in the binary, and `fleet init` installs it for Claude Code at `~/.claude/skills/fleet/`. After an upgrade changes the skill, `fleet init` reports that the installed copy differs and asks before replacing it.

For any other agent (Codex, Pi, Cursor, OpenCode and more), install the same folder with the
open [skills](https://github.com/vercel-labs/skills) tool, from a clone of this repository:

```sh
DISABLE_TELEMETRY=1 npx skills add . -g --skill fleet -a codex pi
```

It needs Node 22.20 or newer. `npx skills check -g` says when that copy is behind; Fleet itself
only tracks the copy it installed for Claude Code.

## Development

```sh
bun run dev -- --help  # run from source
bun run format         # rewrite files with Biome
bun run check          # lint and format check
bun run typecheck      # tsc, strict
bun test               # offline: fake ssh, tmux, rex, aws, az and security; no network, no charges
bun run build          # dist/fleet for this machine
bun run build -- --target darwin-arm64 --outfile dist/fleet-darwin-arm64
```

`FLEET_TEST_BIN=$PWD/dist/fleet bun test` runs the CLI tests against a compiled binary instead of the source.

## How it fits together

```text
Human in any terminal, or a coding agent
          |
     local fleet binary (one Mac)
          +-- inventory, presets and secret references on the controller
          +-- local AWS profile -> EC2 lifecycle through the aws CLI
          +-- local Azure login -> virtual machine lifecycle through the az CLI
          +-- system SSH over Tailscale -> named Linux host
          |        exec, copy, port forwarding
          +-- session backend, one per host
                   tmux: attaches in the terminal you are in
                   Rex:  asks the Rex app to switch to the session
```

Each machine has one Fleet name and one session backend. A machine can hold many projects and sessions. The repo a session opens is optional. Infrastructure belongs to the user: Fleet runs on one Mac, talks to AWS with the user's own profile, and needs no control-plane service. A Linux host receives work with only sshd and its session backend installed.

What `fleet open` does depends on the backend. On a tmux host it attaches in the current terminal. On a Rex host it asks the Rex app to select the session, because Rex has no command that attaches a remote session inside the current tab.

## Documentation

The files in `docs/` are the contract the code is built to. Coding agents start with [AGENTS.md](AGENTS.md).

- [Command and agent contract](docs/cli.md)
- [Architecture, storage and recovery](docs/architecture.md)
- [Hosts, access, session backends and first boot](docs/hosts.md)
- [AWS identity, Keychain and process secrets](docs/credentials.md)
- [Build record: milestones, live checks, backlog and observed versions](docs/delivery.md)
- [Primary sources and prior art](docs/references.md)

## Contributing and licence

See [CONTRIBUTING.md](CONTRIBUTING.md). Fleet is released under the [MIT licence](LICENSE).
