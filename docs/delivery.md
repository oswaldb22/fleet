# Implementation sequence and verification

## Scope and settled decisions

Fleet is a standalone TypeScript CLI for one user on one Mac: named machines, user-owned AWS account, no control-plane service, a small JSON contract for agents, and tmux or Rex as the per-host session backend. Providers are adopted SSH hosts and EC2. The reasons for building it standalone are those three: user-owned accounts with no control plane, the agent contract, and Rex as a supported backend.

Bun, TOML paths, JSON envelopes and command spellings are implementation defaults fixed by the contracts in this directory. Real subnet, security group and image IDs come from the user at live setup. Example IDs and paths are placeholders.

## Live checks

A live check runs only when the user is present and has given the go-ahead for that run. Otherwise the milestone's offline tests pass and the live result is recorded as pending. Tailscale approval links are the user's to open. Before a billable run, list the account, region, charge categories, resource ownership and cleanup plan; afterwards verify the cloud inventory.

- Pilot host: `home-pi`, a 64-bit ARM Linux Pi. Its SSH uses Tailscale check mode. `build-pi` is a second Pi with Rex, used for the later Rex checks.
- AWS: profile `work`, region `eu-west-3`, instance type `t4g.small` for the lifecycle check.

## 0. Scaffold

- Add a TypeScript entry point, strict tsconfig, package scripts and lockfile. Upgrade to the current stable Bun and pin that exact version. Expose dev, format/check, typecheck, offline tests (`bun test`), a compiled binary build and an install script for `~/.local/bin/fleet`. Document install, upgrade and uninstall.
- Compile a minimal binary and invoke system `ssh`, `tmux`, `rex` and `aws` from it.
- Test Keychain set and get with a synthetic item from the installed binary, including denial, a locked Keychain and a rebuild, for both `/usr/bin/security` and Bun's secrets API. Pick the mechanism by the rule in [credentials.md](credentials.md).
- Gate: the installed binary runs, the Keychain mechanism is chosen with recorded evidence, and the pinned Bun version is in the milestone record.

## 1. Existing hosts and agent contract

Build the tmux adapter first, then the Rex adapter.

**1a. SSH and tmux.** Implement add, list, open/picker, sessions, exec, copy, forward and doctor for SSH hosts, then package the binary. Cover multiple concurrent opens, missing and ambiguous targets, a duplicate label, a missing `--cwd`, disconnected hosts, an SSH approval prompt, a mixed-success host listing, remote exit codes, exit 125 and JSON with no TTY.

Gate: the installed CLI registers `home-pi` once with the tmux backend, opens two sessions, reuses their IDs across retries, attaches in the current terminal, returns a deliberate exit 42 to a script, and copies a file each way with matching bytes. A marker process started in a session keeps writing after the client disconnects. Test spaces, quotes, shell metacharacters, Unicode, literal dollar signs, newlines and empty arguments. `--cwd` applies only when the session is created.

**1b. Rex.** Probe the host for the four Rex features. Implement list, ensure and present.

Gate: `home-pi`, removed and re-added with the Rex backend, passes the same session checks. Record whether `session.select` brings the session forward in the Rex app with no dialog (`app`) or whether the manual steps are needed (`manual`); either result passes. If the Pi's Rex lacks a feature, `doctor` says so, the user updates it, and the gate reruns.

## 2a. Accounts, presets and EC2

Implement account selection, preset create/show/save, validated dry-run, the create and destroy journal, EC2 create/start/stop/destroy, tailnet enrollment from a key file, host-key verification from console output, the cloud-init base, and remove with ownership recovery on re-add.

Gate: without credentials, dry-run emits a validated local plan with provider checks marked unresolved and zero cloud mutations. Offline fixtures cover two identical creates, a crash before saving the returned ID, delayed tag visibility, wrong account, an expired login, a security group with an inbound rule, a host-key mismatch, a partial first boot, a concurrent conflicting create, a partial destroy, and destroy refused on an adopted binding. The live run shows exactly one instance for a repeated create, a working SSH address over the tailnet only, the same instance ID, files and host key after stop/start, and an empty inventory after destroy. Record the leftover tailnet node and the agreed end state.

## 2b. Secrets

Implement named secret sets with Keychain and `exec --secrets`. Decide here whether delivery needs a remote helper.

Gate: a synthetic sentinel reaches the remote process and appears in no controller argv, state file, log, remote process listing or cloud payload. A missing item and a locked Keychain fail before the workload starts. A non-interactive caller never blocks on a prompt.

## 2c. Pilot workload

A workload check outside Fleet core. Clone a disposable branch on the VM, use the repo's pinned Node and pnpm, install matching browser binaries and OS libraries plus FFmpeg through the preset's setup script, and supply dev-only configuration. Run the existing unit tests and a signed-in screenshot/MP4 against the configured local server or preview, using the project's supported test identity. Validate the file format, playback and retrieval. A video alone does not prove product behavior; record the first asserted E2E flow if the repo provides one. Time launch to backend-ready and launch to the first signed-in artifact separately. Repo details and the test identity come from the user when this milestone starts.

## Backlog

Cut by the design review. Each returns only when the user moves it into a milestone.

- DigitalOcean and any provider other than AWS and Azure.
- Stop-after-idle.
- Minting Tailscale auth keys through the API, which would make `create` unattended and let `destroy` remove the tailnet node.
- 1Password references.
- Cloud discovery, `create --like`, image capture and snapshots.
- Further session backends: zellij, Herdr, Orca.
- A Linux controller, several controllers, or several users.

## Test harness and evidence

Use temporary config/home directories, an isolated `known_hosts`, a fake clock, fake secrets and child executables returning deterministic payloads. Include concurrency and interrupted subprocess tests. Contract-test each adapter's capability matrix. Run packaging smoke tests on the supported OS and CPU. Test that noninteractive callers never block waiting for input and that JSON remains parseable during failures. Unit tests, CLI help, the list of local presets and offline plans need no cloud account.

## Milestone record

Concise entries with versions, environment, expected and observed outcomes and remaining gaps. Never include tokens. Host, account and profile names are placeholders. Issue numbers such as #21 refer to the private tracker used before the repository was published.

### Before milestone 0 (2026-11-29 to 2026-12-01)

Read-only observation during the design review. Nothing was created on any host or in any account.

- Controller: macOS on Apple Silicon. Bun 1.2.19, to be upgraded and pinned in milestone 0. OpenSSH 10.5p1. tmux 3.6a. The Tailscale CLI exists only inside the app bundle.
- AWS: CLI 2.42.7. One profile, `work`, region `eu-west-3`, using a login session. No AWS call was made.
- Rex on the controller: CLI and running server 0.1.0-preview.19 (API revision 14), app 0.1.0-preview.37, and an unused 0.1.0-preview.25 binary. Capabilities read from the installed help are listed in [hosts.md](hosts.md).
- `home-pi`: Linux ARM64, reachable through its saved Rex host entry. Rex server is a snapshot build of 2026-10-30, API revision 8. The Rex app was connected to it as a client. SSH stopped at the Tailscale check prompt every time.
- Pending: whether `home-pi` has tmux and lingering, and whether its Rex has the four features.

### Milestone 0, ticket 0.1: scaffold (2026-12-01)

Built and tested on `build-pi` (Linux ARM64, Raspberry Pi), not on the Mac controller. The build also cross-compiles `bun-darwin-arm64` (Mach-O arm64), which has not yet been run on the Mac.

- Bun: 1.3.14 was installed with the official installer in `~/.bun` (not Homebrew, unlike the Mac). Upgraded with `bun upgrade` to 1.4.5, the current stable release, and pinned in `package.json` (`packageManager`, `engines`). `scripts/build.ts` refuses any other Bun. Lockfile `bun.lock` committed. Dev dependencies pinned exactly: Biome 2.6.9, TypeScript 7.0.2, @types/bun 1.4.5.
- `process.execve`: present in Bun 1.4.5 (and already in 1.3.14), so interactive `open` can replace Fleet with `ssh`.
- Tools started by the installed binary through `fleet doctor`: OpenSSH 10.0p2 (Debian), tmux 3.5a, Rex `0.0.1793384741-g0642f8` (snapshot of 2026-10-30; it has no `--version` flag, so the probe is `rex version`). `aws` is not installed on `build-pi` and is reported missing.
- Offline suite: 35 tests pass against the source and against the compiled binary (`FLEET_TEST_BIN`).
- Package script `install:bin` installs `~/.local/bin/fleet`; `fleet --version` from `/` prints `fleet 0.1.0`.
- Pending: install and run on the Mac controller; the Keychain decision (ticket 0.2) needs the user on the Mac.

### Milestone 1a: SSH and tmux (offline, 2026-12-01)

Built on `build-pi` with Bun 1.4.5 against the fake `ssh` and `tmux`; no real host was contacted.

- 1a.1 host registry: `add`, `list` and `remove` for SSH hosts, `hosts.toml`, owner-only atomic writes, per-name and config-write locks, and the SSH transport with deadlines and approval-prompt detection. Offline suite: 57 pass.
- 1a.2 exec: login-shell wrapper with single-quote escaping, exit-code passthrough, exit 125 for Fleet failures, 1 MiB capture per stream in JSON mode, `--max-output`. Arguments with spaces, quotes, metacharacters, `$`, Unicode, newlines and empty strings round-trip through a real bash. Offline suite: 77 pass.
- 1a.3 tmux sessions: the session backend interface (list, ensure, present), the tmux adapter, `open` (with JSON, picker and `execve` attach) and `sessions`. Ten concurrent opens of one label leave one session. The interactive attach is tested in a real pseudo-terminal through `script`. Offline suite: 94 pass, from source and from the compiled binary.
- 1a.4 copy and forward: a tar stream over SSH into a temporary sibling, renamed into place, with `--overwrite` restoring the original on failure; byte-identical round trips of a file and a tree; forward on `127.0.0.1` with a busy-port check. Offline suite: 109 pass.
- 1a.5 doctor: ordered, read-only checks (resolution with the local Tailscale state, SSH login and check mode, login-shell tool paths, tmux version, persistence across logout), reporting the first failure with the command that fixes it. Offline suite: 119 pass.
- 1b.1 Rex backend: the Rex adapter behind the same interface, held to one contract suite with tmux (create once, default label, `--cwd`, case and prefix matching, ten concurrent opens, listing). It probes features through `api list`, presents through a connected app client or reports manual steps, and maps the Rex CLI's exit statuses. Built against the fake `rex` only; no Rex server was contacted. Offline suite: 146 pass. Pending at the live gate (#17): the real method names, the `client ls --json` shape, and whether `session.select` needs a dialog.
- Pending live gate (#15): `home-pi` registration, two sessions, attach, exit 42, copy each way, a marker process surviving disconnect, the argument cases over real SSH, and the exact Tailscale check-mode text. This needs the user.

### Milestone 2a: accounts, presets and EC2 (offline, 2026-12-01)

Built on `build-pi` with Bun 1.4.5 against the fake `aws`. No AWS account was called, and nothing billable ran.

- 2a.1 accounts, presets, `create --dry-run`:
  - **Accounts:** `account add` and `account list` work with `accounts.toml`. It stores the profile name and the account ID it resolved to once (through `sts get-caller-identity`). No credentials are stored.
  - **Presets:** a preset can be created by the guided prompt or imported from a file, and `preset show` prints it. Validation is per field, unknown fields are refused, and newer schemas are refused.
  - **Dry run:** `create --dry-run` resolves the plan using read-only `describe-*` calls only. It checks the image and instance-type architectures, refuses any security group with an inbound rule (naming the rule), and marks provider checks it could not run as unresolved. An expired login exits 5 with `aws sso login` or `aws login`.
  - **Not yet built:** `create` without `--dry-run` exits 7.
  - Offline suite: 170 pass.
- 2a.2 create:
  - **Operation:** a journaled `fleet create` against the fake EC2 inventory. It ends with a ready binding.
  - **One instance only:** a repeat, a crash before the instance ID was saved, and delayed tag visibility each leave exactly one instance.
  - **Refusals:** a different concurrent request exits 4. A wrong account exits 5 before any mutation.
  - **Host keys:** they come from the console output, go into the isolated `known_hosts`, time out cleanly when the console shows none, and are refused on mismatch. JSON mode reports that verification is required.
  - **Failures and interrupts:** a failed first boot or setup is resumable on the same instance. An interrupt exits 130 and the next run resumes.
  - **Auth key:** it appears only in the user-data payload.
  - **Rex:** `--sessions rex` runs `rex server install`.
  - Offline suite: 189 pass. The create tests also pass against the compiled binary.
  - Pending live (#21): the real console host-key block, `file:///dev/stdin` user-data with the real AWS CLI, `rex server install` and its label, and a real Tailscale enrollment.
- 2a.3 lifecycle:
  - **Start and stop:** `start` and `stop` (with confirmation and the volume-billing note); `open --start`, with exit 6 for a stopped machine; `list` with provider state and uptime. Exec, copy, forward, sessions and list never start a machine.
  - **Destroy:** journaled. It terminates the instance, waits for the volume, then removes the binding, the `known_hosts` lines and the Rex host. It resumes after an interrupt, keeps the binding while the volume lingers, and refuses adopted or mismatched bindings.
  - **Remove and import:** `remove` with confirmation; import by ID with created/adopted ownership.
  - **Presets and doctor:** `preset save --from`, and doctor's account and provider checks.
  - Offline suite: 207 pass. The lifecycle and create tests also pass against the installed binary.
  - Pending live (#21): stop/start preserving the instance ID, files and host key; `rex hosts remove`.

### Milestone 2b: secrets (offline, 2026-12-01)

- 2b.1 secret sets:
  - **Commands:** `secrets set` (piped stdin, or hidden input at a terminal; the value is stored with `security -i` on stdin) and `secrets list` (names and references only), with `secrets.toml` holding references.
  - **Validation:** names must be portable and unreserved, and duplicate or conflicting references are refused.
  - **`exec --secrets SET`:** values are resolved on the controller first. A missing item, a locked Keychain, a denied read or an unknown set exits 125 before `ssh` starts. Values are delivered by a stdin frame read with shell builtins, so no remote helper is needed (see credentials.md for the experiment). Piped stdin still reaches the program intact.
  - **Sentinel check:** the synthetic sentinel was searched for in every recorded argument list, the remote command line, every config and state file, the fake remote host's files, and stdout and stderr. It was found only on the SSH channel's stdin.
  - Offline suite: 220 pass, including a real pseudo-terminal check that typed input is not echoed. The secrets and exec tests also pass against the installed binary.
  - Pending with the user (#9, #22): the real Keychain round trip with a synthetic item, then its removal. This includes `security -i` behavior and whether a locked or denied Keychain prompts.

### Live runs on the Mac controller (2026-12-04)

First live use, by the user with an agent, with the user's go-ahead for each run. These runs do not close a gate: #15, #17 and #21 stay open with the items listed as pending.

- Controller: macOS 27.2 on Apple Silicon. Installed `fleet 0.1.0` built with Bun 1.4.5. OpenSSH 10.5p1, tmux 3.6a, Rex CLI 0.1.0-preview.19, AWS CLI 2.42.7. Offline suite on the Mac: 220 pass before the fixes below and 226 after, from source and from the compiled binary.
- `home-pi` over SSH (#15):
  - **Approval:** `fleet doctor home-pi` and `fleet exec --json` stopped at the Tailscale check with the approval link; after the user approved, the login passed.
  - **Passed:** `exec` returned a deliberate exit 42; arguments with spaces, both quote kinds, a literal `$HOME`, `;|&`, Unicode and an empty argument arrived unchanged; a 28-byte file with NUL bytes copied there and back compared equal; a second copy to the same path exited 4.
  - **Found:** the Pi has Rex at `/usr/bin/rex` and no tmux; lingering is on.
  - **Pending:** every tmux item (the Pi needs tmux, which is the user's to install), `forward`, and saving the exact check-mode text as a fixture.
- `home-pi` with the Rex backend (#17):
  - **Selector:** with no `rex_host`, the `ssh://USER@HOST` selector failed with "failed to send handshake request ... EOF" from the Rex CLI itself, although the server was running. The label saved in `rex hosts` worked. Filed as #37.
  - **Passed with the saved label:** `sessions` listed the existing session and named the backend as Rex; `open --json` created a session and a second call returned the same `session:<uuid>`. The test session was removed with `rex kill`.
  - **Defects fixed here:** Fleet required `session.select` in the server's method list, where no Rex has it, so `doctor` and interactive `open` exited 7 on every server; and it read a client's kind from the top level of `client ls --json`, where Rex nests it under `info`. See [hosts.md](hosts.md).
  - **Pending:** interactive `open` through the Rex app (`app` or `manual`), a marker process across a disconnect, `--cwd`, and `exec`, `copy` and `forward` under the Rex backend. Reading the app's actions through the Pi's older server is untested.
- EC2 on profile `work` in `eu-west-3` (#21):
  - **Prepared with the user's go-ahead:** a security group with no inbound rule in the default VPC; the account reference and a preset (`t4g.small`, stock Ubuntu 24.04 arm64, 20 GiB).
  - **Dry run:** every check passed and the plan matched what was created.
  - **Create:** run by the user. The instance reached running and its three host keys were recorded from the console output. It then stopped with "SSH login was refused": the user's SSH config offers another key for every host than the one the preset installs. Filed as #38. After the user added a `Host` entry, the same create resumed the same instance.
  - **Defect fixed here:** with Tailscale stopped on the Mac, the resumed create printed "waiting for first boot" although the machine was enrolled and ready. It now stops at once and names the local Tailscale state.
  - **Passed:** one instance in the account; encrypted gp3 root volume with delete on termination; IMDSv2 required; no key pair; no instance role; the no-inbound security group. `doctor` passed all six checks (Ubuntu 24.04.5, tmux 3.4). `exec` with exit 42, `copy` both ways with equal bytes, `open --json` twice returning one tmux session, `sessions`, and `list` with state and uptime.
  - **Pending:** timings (the run was interrupted, so none are meaningful), stop and start, destroy with the inventory check, and the leftover tailnet node.

### Spec 3, ticket 3.2: `fleet sync` (offline, 2026-12-06)

- **Built:** `fleet sync SRC DST [--delete] [--dry-run] [--exclude PATTERN]...`, in both directions, as [cli.md](cli.md) describes it. `fleet copy` is unchanged.
- **Controller:** macOS 27.2 on Apple Silicon, Bun 1.4.5. The Mac's `/usr/bin/rsync` is openrsync, protocol 29, "rsync version 2.6.9 compatible".
- **rsync flags:** `-a -i --stats`, with `-n`, `--delete`, `--exclude=PATTERN`, `-e` and `--rsync-path` as needed. All are in openrsync's manual and in rsync 3's.
- **Checked against the real openrsync, on this Mac only:** Fleet's own argument list, between two temporary directories, with a local script standing in for `ssh`, and with bash, dash and zsh reading the remote command. A push, a pull, a single file each way, `--delete`, `--exclude`, a dry run to a missing destination, and paths holding spaces, both quote kinds, `$`, `*` and Unicode all gave the expected files.
- **Found:** openrsync splits `--rsync-path` into words and drops its quotes, and prints items as 9 characters and sizes as `15 B`; rsync 3 passes `--rsync-path` whole and prints 11 characters and `1,234 bytes`. Fleet therefore sends a quote-free `--rsync-path` and reads both output forms.
- **Offline suite:** 268 pass from source and from the compiled binary, 24 of them for sync with a new fake `rsync` that syncs real directories and starts the fake `ssh` as rsync does.
- **Not verified:** anything against rsync 3. The fake prints rsync 3's output form from its documentation. That rsync 3 as the local program passes `--rsync-path` unescaped, and that a host's rsync 3 accepts the server arguments openrsync sends, are both untested.
- **Pending with the user:** a sync of a real folder to a host each way, and the measurement that decides whether to compress. Compression is off until then.

### Spec 3, ticket 3.3: session secrets (offline, 2026-12-06)

- **Built:** `fleet open --secrets SET`, repeatable, places the sets in the environment of a tmux session it creates; `fleet exec --secrets` is repeatable too. The contract is in [credentials.md](credentials.md#session-work) and [cli.md](cli.md#sessions).
- **Quoting:** done on the controller. The stdin frame carries each value already quoted for tmux, so the remote script only joins text with shell builtins.
- **Local experiment:** the script Fleet sends, run against an isolated tmux 3.6a server (`tmux -L`, `-f /dev/null`) on macOS 27.2 from `/bin/sh`, `dash` and `bash`, with synthetic values. The results are in credentials.md.
- **Marker check:** the synthetic markers were searched for in every recorded argument list on the controller and the fake host, the remote command line, Fleet's output, and every config, state and remote file. They were found only on the SSH channel's stdin and in the fake tmux server's session environment.
- **A conflict between sets under `exec`:** `open` exits 2. `exec` exits 125, like every other failure of Fleet's own under `exec`, with the code `secret_sets_conflict`.
- Offline suite: 266 pass, from source and from the compiled binary (Bun 1.4.5).
- Pending live, with the user's go-ahead: delivery on a host's own tmux (Ubuntu 24.04 ships 3.4), with a process listing taken during creation.

### Spec 4, ticket 4.1: settings file and `fleet init` checklist (offline, 2026-12-10)

- **Built:** `config.toml` with `[defaults]` (`sessions`, `preset`, `tailscale_auth_key_file`), read by `create` and `add`; `fleet init` as a read-only checklist of eight steps, with `--json`. The contract is in [cli.md](cli.md#setup) and [architecture.md](architecture.md#settings-file).
- **Decisions:** `tailscale_auth_key_file` must be absolute or start with `~/`. `create` keeps `tmux` as the backend when neither flag nor default names one. In `add`, the default fills a new binding only. `init` lists all eight steps even without `ssh`; stopping at `tools` belongs to the acting ticket. A step with no Fleet command yet carries the edit to make as `command`, and `skill` carries `null`.
- **Never opened:** the key file step uses `stat` only; a test with a mode 000 file still reports the step.
- Offline suite: 329 pass, from source and from the compiled binary (Bun 1.4.5, Linux aarch64).
- Pending: nothing live. `init` makes no SSH or AWS call.

### Spec 4, ticket 4.2: `fleet init` acts on the missing steps (offline, 2026-12-10)

- **Built:** at a terminal `fleet init` offers each missing step with `[Y/n]` and acts through the step's own operation: `account add` after a numbered pick of the local AWS profiles, the guided `preset create`, the defaults written to `config.toml` under the config-write lock, `add` in a loop, the Tailscale key file path, `secrets set` with hidden input, and the agent skill embedded in the binary and installed at `~/.claude/skills/fleet/SKILL.md`. `--json` and `--non-interactive` stay read-only. The contract is in [cli.md](cli.md#setup).
- **Decisions:** the alias suggested for an account is the profile name. An expired AWS login stays the warning `account add` gives, with the re-login command, and the reference is saved. `Add another host?` defaults to no. A key file that does not exist fails the step and records nothing. The variable name defaults to `GH_TOKEN`. A differing skill copy is one question, worded as a replacement. Recording a key file creates `config.toml`, which makes `defaults` read `done`. When stdin ends, the remaining steps are left alone and the exit status is 0. Writing `config.toml` drops comments a person put in it.
- **One stdin reader:** every question and the no-echo read of `secrets set` now share one buffer in `src/cli/prompt.ts`, so answers typed ahead survive the switch to raw mode.
- **Harness:** `runInTerminal` takes `typed`, a list of prompt and answer turns, so a secret is typed only once the terminal has stopped echoing. The fake `aws` answers `configure list-profiles`.
- Offline suite: 342 pass, from source and from the compiled binary (Bun 1.4.5, Linux aarch64).
- Pending: nothing live. The preset lookups are the next ticket.

### Spec 4, ticket 4.3: account lookups in the guided preset (offline, 2026-12-10)

- **Built:** the guided `preset create`, and the preset step of `fleet init` that runs it, look up the current Ubuntu LTS image for the instance type's architecture, the subnets of the region, and the security groups with no inbound rule. The image is the default answer; subnets and groups are numbered picks ending in `Type it myself`. A failed lookup prints its reason in one line and the field is typed; an empty list says so. The contract is in [cli.md](cli.md#preset-lookups).
- **Decisions:** `preset create` gains `--account A`; without it the account is the one `create` would choose. The architecture comes from the instance family name, so the lookups stay at three calls. The image is chosen among Canonical's `ubuntu/images/hvm-ssd*/ubuntu-*-server-*` names: the April release of an even year with the highest version, then the latest build serial. After a subnet is picked from the list, only groups of its VPC are offered. A reason shared by several lookups is printed in full once. Each lookup has 30 seconds.
- **Fake `aws`:** `describe-subnets` and `describe-security-groups` without IDs list a scripted inventory, and `describe-images` without IDs answers the name and architecture filters. Every ID is a placeholder.
- **Read-only:** the recorded calls of a guided run are `ec2 describe-images`, `ec2 describe-subnets` and `ec2 describe-security-groups`, and the fake's instance inventory stays empty.
- Offline suite: 352 pass, from source and from the compiled binary (Bun 1.4.5, Linux aarch64).
- **Not verified:** the image name pattern and the owner filter against a real region. They follow the naming of Canonical's stock images as recalled, not as read from vendor documentation in this ticket.
- **Pending with the user's go-ahead:** one run of the guided `preset create` on the controller Mac against the real account (profile and region as in [Live checks](#live-checks)), read-only and without charges. Its record is to carry no account or resource ID.

### Spec 5, ticket 5.1: `fleet send` and `fleet read` (offline, 2026-12-15)

- **Built:** `fleet send NAME --session LABEL TEXT [--no-enter]`, `--key KEY` and TEXT of `-` for stdin; `fleet read NAME --session LABEL [--lines N]`. Both go through two new operations of the session backend interface, `send` and `capture`, with a tmux and a Rex implementation, and resolve host and session as `close` does. The contract is in [cli.md](cli.md#sessions); the Fleet skill's session table uses them for Type, Key and Read.
- **Decisions:** TEXT travels on the stdin of the `ssh` or `rex` call and never in an argument list: on tmux a fixed remote script reads it into a variable and runs `send-keys -l --`; on Rex `rex send` with no TEXT reads stdin. Keys: `enter`, `escape`, `tab`, `up`, `down`, `left`, `right`, `backspace`, `space`, `ctrl-c`, `ctrl-d`. `read` on tmux captures from `-S -N` and on Rex with `--trim --unwrap`; Fleet then drops trailing spaces and blank lines and keeps the last N. Human `read` prints the text alone on stdout and the backend, label and ID on stderr. Neither command takes the host lock.
- **Fakes:** the fake `tmux` answers `send-keys` and `capture-pane` (with `=NAME:` targets, a 24-row screen and wrapping without `-J`); the fake `rex` answers `send`, `send-key` and `capture`.
- Offline suite: 375 pass (Bun 1.4.5, Linux aarch64); the send, read and close tests also pass against the compiled binary.
- **Pending live, with the user's go-ahead:** Rex's key names for `escape`, `backspace` and `space` (taken from `rex send-key --help`'s syntax, not observed), and both commands on a real tmux host and Rex server.

### Issue #99: `fleet run` and `fleet wait` on a Rex host (offline, 2026-12-19)

- **Built:** the Rex adapter's `startJob` and `waitJob`, so both commands behave on a Rex host as on a tmux host; `jobs_unsupported_backend` is gone. The job record and its wait moved to `src/sessions/jobs.ts`, shared by both adapters. The contract is in [cli.md](cli.md#jobs).
- **Decisions:** Rex starts the job (`rex run -s ID`, a new window of the session) and Fleet records it, because `rex run --wait` holds the caller until the job ends and `rex wait` answers only while the block exists, with no end time and no output afterwards. The wrapper writes its own process ID, since `rex run` does not report one, and `run` waits up to 10 s for it (`job_not_started` otherwise). `run` requires `session.new_window`; `doctor` lists it with the other features. `close` on Rex removes the record over SSH and succeeds without it when SSH does not answer.
- **Fakes:** the fake `rex` answers `run` by starting the command for real in the fake SSH host's home; `kill` hangs it up and `capture` shows its output while it runs.
- Offline suite: 515 pass (Bun 1.4.5, Linux aarch64); the run and wait tests also pass against the compiled binary.
- **Live, 2026-12-20, `home-pi` (Rex), with the user's go-ahead:** `doctor` passed and its server lists `session.destroy` and `session.new_window`. `run` created a session and started `sh -c` printing two lines and exiting 7; `wait` returned both lines, exit status 7 and a 3 s duration, and a second `wait` gave the same; `close` ended the session and left no record in `~/.fleet/jobs`. The host's other session was untouched.
- **Live, 2026-12-20, `build-pi` (Rex), with the user's go-ahead:** the same pass with the same results: `doctor` passed with both methods listed, `run` created a session, `wait` returned both lines and exit status 7 twice, and `close` left no record. The host's other sessions were untouched.
- **Live, 2026-12-20, `home-pi` (Rex), with the user's go-ahead:** a `run` without `--cwd` started in the remote home and `--cwd .config` in that directory; a missing `--cwd` exited 2 with `remote_cwd_missing` and started nothing. A `run` while a job still ran exited 4 with `job_running` and the first job ended normally. `fleet read` showed the job's output while it ran, and `wait --timeout 2` on it exited 6 with `job_wait_timeout`. `close` left no session and no record.
- Pending: nothing live.

### Azure provider (offline, 2026-12-25)

- **Built:** a second provider behind the `Provider` interface. `fleet account add --provider azure`, presets with an `[azure]` table, and `create`, `start`, `stop`, `destroy`, `remove`, `add --id`, `list` and `doctor` on Azure virtual machines through the installed `az`. The contract is in [hosts.md](hosts.md#first-boot-on-azure).
- **Decisions:** no public address; `stop` deallocates; the OS disk and network interface are deleted with the machine; the host keys and first-boot marks are read through the VM agent, because `az vm create` cannot switch on boot diagnostics from the first second; presets are files, not guided questions; the network security group must hold a rule that denies all inbound traffic, because Azure's default rules admit the virtual network.
- **Checked locally, no login and no network:** the flags of every `az` call against the help of azure-cli 2.94.0, and in its source that `--custom-data /dev/stdin` reads stdin and that `vm show --show-details` reports `powerState`.
- **Fakes:** a fake `az` with an inventory of machines and disks, the VM agent's answer, and scripted login, permission and first-boot failures.
- Offline suite: 543 pass (Bun 1.4.5, macOS arm64).
- **Pending live, each needing the user's go-ahead and a subscription:** `create --dry-run` (the six read-only checks and what `az` really prints for each); a billable `create` on a small size, to confirm custom data from stdin, the VM agent read of the host keys, the tailnet join and the tags; `stop`, `start` and `destroy`, with the resource group inventory checked afterwards; the error texts `az` prints for an expired login and a denied call.
