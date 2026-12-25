# Hosts, access and sessions

## Supported targets

| Host | Identity | Fleet operations | Stop behavior |
|---|---|---|---|
| AWS EC2, EBS-backed On-Demand Linux | Account identity, region, instance ID | Create, start, inspect, stop, and destroy when Fleet created it | Compute stops. EBS persists and incurs storage charges. |
| Azure virtual machine, managed OS disk | Subscription, location, the machine's resource ID | Create, start, inspect, stop, and destroy when Fleet created it | `stop` deallocates, so compute stops. The OS disk persists and incurs storage charges. |
| Bring-your-own Linux host or Pi | SSH user, hostname/alias, verified host key | Register, inspect reachability, execute, copy, forward, manage sessions | Access-only. If offline, diagnose it. Fleet has no physical wake mechanism. |

An EC2 instance or an Azure machine may be adopted in access-only mode when the user supplies only SSH. Binding a provider identity is an explicit import. Each create, plan, stop or destroy shows the actual account, region, host and provider action. Fetch current provider metadata for image and instance-type validation. Avoid hardcoded prices. An estimate must label its region, resources and time assumptions.

## Access

System SSH is the one transport for exec, copy, forwarding and tmux sessions on every host. Hosts are reached over the user's tailnet. Network access and cloud power management remain separate.

An adopted host keeps whatever SSH arrangement it has, including Tailscale SSH. Tailscale SSH in check mode demands a browser approval at intervals; [cli.md](cli.md) defines how Fleet reports that. Tailnet policy is the user's: Fleet reads its effects and never changes it.

Fleet keeps one SSH connection per host open for ten idle minutes and reuses it for later commands (OpenSSH multiplexing; [architecture.md](architecture.md) has the options). The control sockets live in `state/ssh/` under the config directory, which only the user can open. Agent and X11 forwarding stay off on the kept connection. `fleet forward` always uses a connection of its own. `stop`, `destroy` and `remove` close the kept connection, and `start` closes a leftover one before it probes a machine it started. `FLEET_SSH_REUSE=0` turns reuse off, and `FLEET_SSH_PERSIST` sets the idle seconds.

The trade-off: a kept connection outlives a Tailscale SSH check for its idle window. While it is open, Fleet commands to that host run without a new approval, even past the check period the tailnet policy sets. The window restarts with each command, so a steady run of commands keeps the connection open. Set `FLEET_SSH_REUSE=0`, or a short `FLEET_SSH_PERSIST`, where every login must be checked.

## Session backends

A backend adapter has five operations: list, ensure, present, send and capture. Send types literal text (carried on stdin) or one named key; capture returns the screen and scrollback as plain text with wrapped lines joined. A sixth, close, is optional: the tmux adapter has it and the Rex adapter does not yet, so `fleet close` on a Rex host is refused. Ensure takes an optional resolved environment for a session it creates: the tmux adapter delivers it (see [credentials.md](credentials.md#session-work)) and the Rex adapter refuses it. Two more, startJob and waitJob, serve `fleet run` and `fleet wait`: each adapter starts the job's wrapper in its own way (a tmux window, or `rex run`), and both keep and read the same record in `~/.fleet/jobs/ID/` over SSH. Each host uses one backend. Other multiplexers (zellij, Herdr, Orca) fit the same interface and are backlog items until the user runs one on a Fleet host.

### tmux

All tmux operations run over SSH. The session name is the label and the identity. Create detached, then attach with an exact-name target so `review` never matches `review-2`. A tmux server and its programs end when the host stops or reboots; after a restart `open` creates a fresh session. On a host where the user's processes are killed at logout, sessions do not survive disconnect, so the live check disconnects and reconnects for real.

### Rex

Use the installed Rex CLI, always with an explicit `-S` server selector, and test each host for the server features Fleet needs instead of comparing version numbers: create a session, list sessions and list clients. When one is missing, `doctor` names it and the update command. Showing a session is an action of the Rex app on the controller, not a server feature; without it `open` prints the manual steps. Fleet never updates a host or the app.

Known from the installed help of CLI preview.19 on 2026-11-29, before any live test:

- No command attaches a remote session inside the current pane. Presenting means asking a connected Rex app: look up the client with `rex -S HOST client ls`, then `rex -S HOST -C CLIENT do session.select session_id=ID`. Client IDs change on reconnect, so look one up each time.
- Presenting needs the app open, connected to that host, and its Remote Control preference on. That preference is off by default and is the user's to change.
- `rex -S HOST new LABEL -c DIR --json` returns `session_id` in the form `session:<uuid>`. There is no create-if-missing. Labels are mutable, not unique, and matched ignoring case.
- A `-c` directory that does not exist silently becomes the home directory, so Fleet checks the directory over SSH first.
- `-S` takes a saved host label from `rex hosts` or an address such as `ssh://USER@HOST`. The Rex CLI's own exit codes 1–4 overlap with program codes; map them explicitly.
- Sessions survive client disconnect. Programs do not survive a server stop or host reboot; the session structure is restored with fresh shells.
- `rex server install ssh://USER@HOST` installs Rex for that user on a Linux host, enables its systemd user unit and lingering, and saves the host in `rex hosts`.

As built in ticket 1b.1:

- **Selector.** Fleet passes `-S` to every call that reaches a server. It is `rex_host` when the record has one, and otherwise `ssh://SSH_TARGET`. `add` runs `rex -S SELECTOR api list -q` before it records a Rex host. When the `ssh://` address does not answer, it reads the stored labels with `rex hosts list --json` (`{"hosts":[{"label"}]}`) and records the one label that equals the SSH host name, or starts with it and a dot, if that server answers; see [cli.md](cli.md#inventory-and-access).
- **Server features.** Fleet checks for them with `rex -S HOST api list -q` and looks for the method names `session.create`, `session.list`, `client.list` and `session.destroy` (which `rex kill` calls, for `close`). A missing one makes the dependent command exit 7 with `rex_feature_missing`, and `doctor` names the feature and `rex server install ssh://USER@HOST` as the update command. Seen on 2026-12-04 on the controller (preview.19) and on `home-pi` (snapshot of 2026-10-30): both list the first three; `session.destroy` was added to the check for `close` and has not been confirmed on a live server.
- **The app's action.** `session.select` ("Go to Session") is offered by the app client and never appears in a server's `api list`. `rex -S HOST -C CLIENT actions --json` lists a client's actions as `{"actions":[{"name",...}]}`. `doctor` reports whether a connected app offers it and passes either way. An app that does not offer it makes `rex do` exit 1 with "does not offer", which `open` reports as manual steps with the advice to update the app.
- **Parsing.** Sessions come from `rex ls --json` (`{"sessions":[{"session_id","label"}]}`). App clients come from `rex client ls --json` (`{"clients":[{"client_id","info":{"kind","label"},"connection_state"}]}`): a client whose `info.kind` is `app` and whose state is `connected`. A client that sent no details has no `info` and is passed over. Both shapes were read from the real CLI on 2026-12-04.
- **Rex CLI exit statuses.** As documented: 1 failed, 2 invalid command line, 3 target not found or ambiguous, 4 server unreachable. Fleet maps them to exit 1 (`rex_failed`), 1 (`rex_invalid_command`, a Fleet bug), 3 (`rex_target_not_found`) and 6 (`rex_server_unreachable`).
- **Presenting.** A refused or failed select (exit 1 or 3) becomes `presentation: "manual"`, not an error.
- **Jobs (#99).** `fleet run` checks for `session.new_window` and then runs `rex -S HOST run -s ID [-c DIR] --label run --json -- /bin/sh WRAPPER`. The flags are from the installed help of CLI 1.0.1, read on 2026-12-19; the help says `run` places its block in a new window and reads the login shell's environment. Checked live on two Rex hosts on 2026-12-20: both servers list `session.new_window`, and `run`, `wait` and `close` behaved as on tmux (see [delivery.md](delivery.md)).

A host record's `rex_host` is the saved label when the host is already in `rex hosts`, and the label Fleet passed to `rex server install` for a host it created.

## First boot on EC2

A Fleet-created instance is reachable only over the tailnet: its security group has no inbound rule and it has no public SSH. Fleet creates the instance and its root volume and nothing else. The preset names a subnet and a security group the user prepared once. Fleet sets an encrypted root volume, delete-on-termination and IMDSv2, and uses no key pair and no instance role.

The image is a stock Ubuntu LTS for the instance architecture. A cloud-init script versioned in this repo installs the base: Tailscale, tmux and the user's SSH public key for the ordinary SSH user. A preset may name one extra setup script, which runs once as the SSH user after the base. Project tooling such as Node, pnpm, Playwright dependencies or FFmpeg lives in that script, outside Fleet. A preset may later point at an image the user baked by hand; Fleet has no image-build feature.

Enrollment uses a one-off Tailscale auth key that the user generates in the admin console and passes as `--tailscale-auth-key-file`. Fleet delivers it once through user-data and stores it nowhere. The machine joins the tailnet once, at host level, under its Fleet name. `create` is therefore a human-attended command.

Before first use Fleet reads the instance's SSH host key from the EC2 console output through the AWS API and appends it to the user's `~/.ssh/known_hosts`, so Rex, scp and other tools trust the host too. Fleet never accepts an unseen key. A mismatch, including the name resolving to an older machine, is an error. JSON mode reports host verification required and accepts nothing.

For `--sessions rex`, once SSH is verified Fleet runs `rex server install ssh://USER@NAME` from the controller. Rex reaches the host through that SSH address; the host gets no second tailnet node.

## First boot on Azure

Built against a fake `az` and not yet run against a real subscription; see [delivery.md](delivery.md).

The same first-boot script, tailnet enrollment and host-key rule apply. What differs:

- **Account.** `fleet account add ALIAS --provider azure --profile SUBSCRIPTION` records a subscription by ID or name. Fleet runs the installed `az` with `--subscription`, and `az login` is the user's to run.
- **Preset.** An `[azure]` table, written as a file and imported with `fleet preset create NAME --from-file PATH`. The guided questions are for AWS only.

  ```toml
  schema_version = 1
  [azure]
  region = "westeurope"
  resource_group = "fleet-rg"
  instance_type = "Standard_B2pls_v2"
  image = "Canonical:ubuntu-24_04-lts:server-arm64:latest"
  subnet = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/net-rg/providers/Microsoft.Network/virtualNetworks/fleet-vnet/subnets/private"
  security_group = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/net-rg/providers/Microsoft.Network/networkSecurityGroups/fleet-no-inbound"
  disk_gib = 64
  ssh_user = "ubuntu"
  ssh_public_key = "~/.ssh/id_ed25519.pub"
  ```

- **What the user prepares once.** The resource group, a subnet and a network security group that has no inbound allow rule and one rule that denies all inbound traffic. Azure's default rules let the rest of the virtual network reach a machine, so an empty group is not closed; `create` refuses one (`security_group_allows_vnet`) and prints the `az network nsg rule create` command that adds the rule. The subnet needs a way out to the internet (a NAT gateway, for example), because the machine has no public address and first boot downloads Tailscale.
- **What Fleet creates.** One `az vm create`: the machine, its managed OS disk and one network interface, with no public address, SSH-key login only and no managed identity. The disk and the interface are set to be deleted with the machine. The first-boot script is the custom data, read from stdin, so the auth key is never in an argument.
- **Identity.** The machine's ID is its full resource ID, which carries the resource group. `fleet add NAME --account A --id ID --region LOCATION --ssh TARGET` imports one.
- **Host keys.** Azure has no console output Fleet can rely on from the first second, so Fleet asks the VM agent (`az vm run-command invoke`) for the host's public keys and the first-boot marks, which first boot keeps in the root-only `/var/lib/fleet/console`. It goes through Azure's control plane, as the EC2 console read goes through the AWS API, and not over the SSH path being verified.
- **Stop.** `fleet stop` deallocates the machine, which ends the compute charge. A machine that was stopped inside the guest, and is still billed, reads as `stopped` too; `fleet start` starts either.
- **Destroy.** `az vm delete`, then a wait until the OS disk is gone.
- **Not there yet.** `preset save --from` exits 7 (`preset_save_unsupported`), `fleet list` shows no uptime, and `fleet init` does not offer Azure accounts.

As built in ticket 2a.2:

- **Base script.** The base is `src/provision/cloud-init.sh`, embedded in the binary. It is a shell script run once by cloud-init as root.
- **Order.** It sets the hostname, writes the user's public key to the SSH user's `authorized_keys`, installs tmux and Tailscale, then runs `tailscale up --auth-key=file:… --hostname=NAME`. The key sits in a root-only file in `/run` for that one command and is then deleted, along with cloud-init's cached copy of the script.
- **Progress markers.** Progress goes to `~USER/.fleet/boot/` as `base-done`, `base-failed`, `setup-done` and `setup-failed`. `fleet create` polls these over SSH once the host key is recorded.
- **Console markers.** The script also prints `fleet-boot:` lines to the console: `base-done`, `base-failed line N`, `tailscale-key-rejected`, `tailscale-failed`, `setup-done` and `setup-failed`. `fleet create` reads them while the machine is not reachable over SSH, because a machine that failed to join the tailnet can report nothing else. Tailscale's own error output names the key, so it goes to a root-only `tailscale.log` and never to the console.
- **A rejected auth key.** Nobody can reach that machine: it has no inbound rule and no tailnet. `fleet create` terminates the instance it just made, waits for `terminated`, drops the binding and the recorded host keys, closes the operation as `abandoned`, and exits 5 with `tailscale_key_rejected`. If the deletion fails, the error names the instance and the destroy command. Any other failure to join (`tailscale_up_failed`) and a base failure seen on the console leave the instance in place and name the destroy command.
- **Key file check.** Before allocation the file must hold one line starting `tskey-auth-` or `tskey-client-`. An API access token (`tskey-api-`) or anything else exits 2. Whether a well-formed key is spent or expired is known only to Tailscale, at `tailscale up`.
- **Console reads.** `get-console-output --latest`, falling back to the buffered output where the instance type has no `--latest`. The buffered output lagged a real boot by minutes.
- **Logs.** `setup.log` and `base-failed.log` belong to the SSH user.
- **Setup script.** The preset's setup script runs once as the SSH user, with a log in `setup.log`. If it fails, a retried create runs it once more over SSH.
- **Host keys.** They are taken from cloud-init's `BEGIN SSH HOST KEY KEYS` block in `get-console-output`. A `known_hosts` entry for the name, hashed or plain, that differs from them is `host_key_mismatch` (exit 4). Fleet never edits an existing entry.
- **Rex.** For `--sessions rex`, Fleet runs `rex server install --yes --label NAME ssh://USER@NAME` and records `rex_host = NAME`. The Rex CLI on this controller (0.1.0-preview) has no `server install` yet, so the command and the label it registers are pending the live check (#21).

Keep runtime credentials, registered Tailscale state, user SSH private keys, project env files and agent login caches out of any reusable image.

## Forwarding a browser app

`fleet forward` maps a local port to the host's loopback port on demand. A web app's dev server commonly uses port 3000 on both sides. Preserve origin requirements for interactive sign-in. On-host Playwright uses that host's own loopback independently of laptop forwards.

## Presets and lifecycle

A saved preset records reproducible launch settings. An image must be valid for its architecture and region. A running VM can have installed changes absent from its source image. Scope destruction to exactly the resources listed in its confirmation and persist enough state to recover from and report partial success.

Record timings for image launch, SSH reachable, backend ready, and first browser artifact. Cold boot, package downloads and first project builds vary separately. A stopped instance retains files, not process memory. On resume validate the host key and disk data before locating or recreating sessions.
