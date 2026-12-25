# Runtime and state

## Controller

Ship a standalone TypeScript CLI compiled with Bun for Apple Silicon macOS. Fleet has one user and one controller, this Mac. Pin an exact Bun version and lock dependencies. Install the compiled binary to `~/.local/bin/fleet` from a package script, unsigned and without a package manager. Uninstalling is deleting that binary and the config directory. Linux x86-64 and ARM64 are first-class remote hosts.

Organize code around command parsing/presentation, host operations, provider adapters, session backend adapters, SSH transport, local state, and secret resolution. Keep Keychain code behind a secret resolver interface. Inject the process runner, filesystem root, clock and adapters in tests. Keep core operations independent of the picker and of Keychain.

A host's `provider` is `ssh` or the name of a provider with a lifecycle. `ssh` covers adopted hosts: nothing stands behind it, and `start`, `stop` and `destroy` exit 7. A provider with a lifecycle implements the `Provider` interface in `src/providers/provider.ts` and is listed in the registry in `src/providers/index.ts`. The operations in `src/ops` reach a cloud only through that interface: account identity, inspect, find by tag, start, stop and terminate, the disk, launch, the console output, the read-only checks of a create plan, and the validation of an imported machine's ID and region. An adapter reports machine states in one vocabulary (`pending`, `running`, `stopping`, `stopped`, `shutting-down`, `terminated`), because those words appear in Fleet's output.

There are two providers. `aws` calls the installed `aws` CLI with an explicit profile, region and JSON output, and `doctor` enforces a minimum CLI version. `azure` calls the installed `az` with an explicit subscription and JSON output; `fleet doctor` lists `az` once an azure account is recorded. Both use the same preset field names and the same create plan: for azure, `region` is a location, `instance_type` a VM size, `security_group` a network security group, and `resource_group` is added. Two things are still AWS only: the guided `preset create` with its account lookups, and the wording of some messages that name the instance, the root volume or the EC2 console. Error codes carry their provider (`aws_login_expired`, `azure_login_expired`). There are two session backend adapters, `tmux` and `rex`, each exposing list, ensure and present; see [hosts.md](hosts.md). Ensure accepts an optional secret environment, which only the tmux adapter delivers.

The shared operations coordinate waits and record outcomes. Unsupported capabilities are explicit. SSH reachability, provider power state, backend readiness and session activity are independent fields. Listing a host must never start it. Use bounded concurrency, deadlines and timestamps. An offline SSH peer can be an otherwise healthy powered-on VM.

## Config files

Default controller directory is `~/.config/fleet/`. Config is local, human-readable TOML, schema-versioned. Fleet rewrites a file whole when it changes one, so hand-written comments are lost. Presets are the files meant for hand editing, and Fleet writes them only on `preset create` and `preset save`.

```text
hosts.toml               # machine bindings
accounts.toml            # references to existing AWS profiles
config.toml              # settings: defaults for create and add
presets/browser.toml     # launch settings
secrets.toml             # named sets of Keychain references
state/operations/        # create and destroy journal, keyed by operation ID
state/locks/             # per-name locks and the config-write lock
state/ssh/               # control sockets of kept SSH connections, owner-only
```

### Settings file

`config.toml` holds one `[defaults]` table. A missing file means no defaults. `fleet init` writes it at a terminal, and the user may edit it by hand; there is no `fleet config` command. A write merges the new values into `[defaults]` and replaces the file whole under the config-write lock, so comments in the file are not kept.

```toml
schema_version = 1
[defaults]
sessions = "tmux"
preset = "browser"
tailscale_auth_key_file = "~/.config/fleet-ts.key"
```

- `sessions` is `tmux` or `rex`. `create` and `add` use it when `--sessions` is absent. `add` uses it only for a new binding, so repeating an `add` stays idempotent.
- `preset` is a preset name. `create` uses it when `--preset` is absent.
- `tailscale_auth_key_file` is an absolute path or one starting with `~/`. `create` uses it when `--tailscale-auth-key-file` is absent. Fleet records the path only; the file is opened by a real `create` and by nothing else.

Every key is optional. Any other key, at the top level or in `[defaults]`, and any value outside these rules exits 2 with `settings_invalid`, naming the file and the key. The default account stays in `accounts.toml`. The module is `src/state/settings.ts`; `fleet init` (`src/ops/init.ts`) reports the file and reads the key file's metadata without opening it. The acting half of `init` is `src/ops/setup.ts`: it asks, then calls the operation of each step's own command (`addAccount`, `createPreset`, `addHost`, `setSecret`, `saveDefaults`) and holds no second implementation of them. The agent skill is embedded from the files in `skills/fleet/` (`SKILL.md` and the pages it points to) as text by `src/ops/skill.ts` and written to `~/.claude/skills/fleet/`, outside the config directory.

Every question of a run reads stdin through one reader (`src/cli/prompt.ts`), which also serves the no-echo read of `secrets set`, so a visible answer and a hidden one never sit in two buffers.

Example account reference:

```toml
schema_version = 1
[accounts.work]
provider = "aws"
profile = "work"
```

Example bindings (IDs and hostnames are illustrative):

```toml
schema_version = 1
[hosts.home-pi]
provider = "ssh"
ownership = "adopted"
ssh_target = "me@home-pi"
sessions = "tmux"

[hosts.dev-1]
provider = "aws"
ownership = "created"
account = "work"
region = "eu-west-3"
resource_id = "i-0123456789abcdef0"
ssh_target = "ubuntu@dev-1"
sessions = "rex"
rex_host = "dev-1"
```

Example preset. Populate real, region-compatible values from the user's account during setup.

```toml
schema_version = 1
[aws]
region = "eu-west-3"
instance_type = "t4g.small"
image = "ami-REPLACE"
subnet = "subnet-REPLACE"
security_group = "sg-REPLACE"
disk_gib = 50
ssh_user = "ubuntu"
ssh_public_key = "~/.ssh/id_ed25519.pub"
setup_script = "browser-setup.sh"
```

Validate before writing. Reject malformed TOML and newer schema versions with the filename and recovery instructions. Preserve valid existing entries when updating. Use owner-only config directories/files, atomic same-directory temp-file replacement and serialized updates. Never persist cloud tokens, Tailscale auth keys, private keys, secret values or child environments in config, operation records, or fixtures. Backing up inventory records machine bindings. Back up projects and recordings separately.

## Concurrency and recovery

Only `create` and `destroy` are journaled. `start`, `stop` and `open` rely on being safe to repeat.

1. Take the per-name lock. A lock is a file holding the owner's process ID and start time, and is stale when that process is gone. One further lock serializes config writes, so parallel creates retain both entries.
2. Persist a create intent before issuing a billable request, including the resolved account identity, region, immutable request fingerprint and a unique operation ID.
3. Tag the instance with Fleet ownership, the Fleet name and the operation ID at creation. Use the operation ID as the EC2 client token. Save the returned instance ID as soon as possible.
4. After a timeout or interruption, reconcile by recorded ID or by tags in the recorded account and region. A matching existing intent resumes. A conflicting request, multiple matches or an ambiguous response returns an actionable conflict. Wait for provider visibility or require reconciliation before retrying an uncertain creation.
5. Persist distinct states for allocated, bootstrapping and ready. If boot succeeds but enrollment, host-key verification or the backend fails, show the allocated machine, ID, costs and retry path. Reuse it during repair. A setup failure must not silently create or destroy another machine.
6. Journal a destroy the same way: record the intent, delete the instance, confirm the root volume is gone, then remove local metadata. Recheck live state and account identity before every mutation.
7. Resolve concurrent opens of one label under the same host lock, and list existing sessions before retrying after an uncertain result.

As built in ticket 2a.2: a journal entry is `state/operations/<operation-id>.json`. It holds the operation ID (`fleet-<uuid>`, also the client token), the account alias and resolved ID, the region, a SHA-256 fingerprint of the request, the request without any secret, the state (`intent`, `allocated`, `bootstrapping`, `ready`), the instance ID and the last error. The binding in `hosts.toml` carries `state` for a created machine. The instance and its root volume are tagged `fleet:owner=fleet`, `fleet:name=NAME`, `fleet:operation-id=ID` and `Name=NAME`.

`state/history.jsonl` is an append-only log of every run of `create`, `start`, `stop`, `destroy` and `sync`, one JSON object per line: `schema_version` (1), `command`, `name`, `started_at`, `duration_ms`, `ok`, `error_code` when it failed, and `steps` (`[{ step, ms, ok }]`). A duration is the time of that one run, so a create resumed three times is three lines. It holds no secret and nothing reads it back; it is for the user and for scripts.

Ownership decides destruction. A `created` binding is one whose instance carries Fleet's ownership tag with the same name, whether Fleet recorded it at creation or the user re-added it by ID after a `remove`. Every other binding is `adopted` and has no destroy.

## Remote work

The SSH user owns its checkout, recordings and sessions. Project bootstraps manage dependencies. Fleet opens an optional cwd, exposes exit status, forwards ports and transfers files. Changing host does not move uncommitted changes or live processes.

`exec` needs no Fleet software on the host: each argument is single-quote-escaped into a fixed wrapper that changes directory and execs the program through the login shell. A remote helper is introduced only if delivering secrets requires one; see [credentials.md](credentials.md).

`sync` needs rsync on both sides and nothing else. The local rsync is given `ssh` with the options from the SSH transport module as its remote shell, so whatever that module adds to every call applies to a sync too. See [cli.md](cli.md) for how the host path reaches the host's rsync.

**Connection reuse.** The SSH transport module is the one place that builds ssh options, and it adds OpenSSH connection multiplexing there: `ControlMaster=auto`, `ControlPersist=600`, `ControlPath=<config dir>/state/ssh/%C`, `ServerAliveInterval=15` and `ServerAliveCountMax=3`. The first call to a host opens a connection and keeps it for ten idle minutes; later calls (`exec`, `sessions`, `open` and the attach Fleet runs, `copy`, `doctor NAME`, probes) share it and skip connection setup. `-a -x` stay on every call, so a kept connection never forwards the agent or X11. Host-key handling, approval links and deadlines are unchanged.

- **Sockets.** Fleet creates `state/ssh/` with mode 0700. `%C` is ssh's 40-character hash of the local host, remote host, port and user.
- **Switches.** `FLEET_SSH_REUSE=0` turns reuse off: each call opens its own connection, as before. `FLEET_SSH_PERSIST` sets the idle seconds.
- **Fallback.** A call skips reuse when the socket path would not fit in a Unix socket address or the directory cannot be made. The limit Fleet applies is 86 bytes for `<config dir>/state/ssh/` plus the hash, because ssh first listens on that path plus a 17-byte temporary suffix and macOS allows 103 bytes. A limit of 100 would let ssh itself fail for a path between the two. The default `~/.config/fleet` fits for a home directory path of up to 21 bytes. A config directory whose path holds a space or a double quote also skips reuse.
- **Forward.** `fleet forward` passes `ControlPath=none`. A forward asked of a shared connection would outlive the command.
- **Closing.** `stop`, `destroy` and `remove` send `ssh -O exit` for the host's target, and `start` does so before its first probe when it started the machine. `start` on a machine that is already running leaves the connection alone, because other commands may be using it. The call has a 2 s deadline and its result is ignored: "no master running" is the usual answer.
- **A dead connection.** ssh replaces a socket whose process is gone. One whose network path died (laptop slept, host rebooted outside Fleet) is noticed by the keepalive within 45 s; a call made in that window can time out once.
- **Trade-off.** A kept connection stays usable for its idle window without a new Tailscale SSH check; see [hosts.md](hosts.md).
- **Attach.** The `attach` argv that `open --json` reports stays a plain `ssh` command that works in any terminal.

Work that must outlive the laptop connection runs inside a session. Fleet has no detached job runner and no automatic stop, so `fleet list` shows running state and uptime prominently.
