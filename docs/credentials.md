# Credentials

Treat infrastructure access, host login, enrollment and workload environment variables as separate grants.

| Purpose | Owner | How Fleet uses it |
|---|---|---|
| Provision and power EC2 hosts | Controller's named AWS profile | Scope each `aws` call to the selected profile. Accept whatever the profile resolves to, and verify the account identity before every mutation. `doctor` notes a profile that uses long-lived keys. Leave the user's default profile unchanged. |
| Reach a host | User's SSH configuration/agent and Tailscale policy | Use system SSH host verification. Disable agent forwarding for exec transport. Keep private keys local. |
| Join a new host to the tailnet | One-off auth key the user generates per create | Read the key file at create time, deliver it once through user-data, store it nowhere. |
| Run a test or application through `exec` | Explicit per-invocation secret sets | Resolve only the requested values and inject them into that process. |
| Work in a session, such as an agent or a dev server | Explicit secret sets named when `open` creates the session | Resolve only the requested values and place them in that one tmux session's environment, in memory. An existing session receives nothing. |

## Session work

```sh
fleet open dev-1 --session myapp --secrets myapp --secrets github
```

When this call creates the session, Fleet reads the named sets from Keychain and places their variables in that session's environment. The session's first shell and every window opened in it later start with them. Sets are merged; a variable defined by two sets is refused (exit 2) before any remote work, and so is an unknown set (exit 3). Names follow the rules under [Process-level delivery](#process-level-delivery).

**What is delivered where.**

- The values are held by the tmux server, in memory, as the session environment of that one session.
- Other sessions on the host do not have them, and neither does tmux's global environment, so a session created later by hand inherits nothing.
- Nothing is written to the host's disk, and no value is in a process argument list on the controller or on the host.

**Any process running as the same user on the host can read a session's environment.** `tmux show-environment -t =LABEL` prints it to any client of that user's tmux server, and `/proc/PID/environ` shows it for every program started in the session. An agent in the session, or in another session of the same user, can read every value. Session delivery keeps secrets off the disk and out of other sessions' defaults; it is not a boundary between programs of one user. So deliver narrow credentials: see the table below.

**Lifetime.** The values are gone when the session ends, when the tmux server ends and when the host stops or reboots. The next `open --secrets` that creates the session reads Keychain again, so a value rotated in Keychain takes effect in the next session. A running program keeps the environment it started with.

**An existing session receives nothing.** Fleet reads Keychain only after the listing shows that the session must be created. When the session already exists, `open --secrets` sends nothing, opens it as usual, prints `Session myapp already exists; secrets were not sent.` and exits 0. Reattaching needs no `--secrets`. To change a session's secrets, end the session and open it again.

**Order and failures.** A missing item, a locked Keychain or a denied read fails before the session is created (exit 5). If delivery fails, Fleet removes the session it just created and exits 1 with `secret_delivery_failed`, so no session exists that looks ready and is not. A Rex host refuses `--secrets` with exit 7 and `secrets_unsupported_backend` before any remote work: Rex delivery is not proven.

**How it is delivered (tmux).**

1. Fleet writes the same frame as `exec --secrets` to the SSH channel's stdin. Each value is one line, already quoted for tmux's command language by the controller: wrapped in single quotes, with an embedded single quote written as `'\''`. Quoting on the controller keeps the remote script to joining text. A value that spans lines is refused before creation.
2. In the login shell, the prelude reads the frame with `read` into shell variables that are **not exported**. This matters: a client that starts the tmux server hands the server its own environment, which becomes the global environment of every later session.
3. The shell writes commands with the `printf` builtin into a control-mode client that creates the session, `tmux -C new-session -s LABEL [-c DIR]`: one `set-environment -t =LABEL NAME 'value'` per variable, then `respawn-pane -k -t =LABEL:` so the first pane's shell starts again with the variables, then `detach`. No external command receives a value as an argument. The first pane's shell is therefore started twice.
4. A `%error` line from the control client, a malformed frame or a non-zero exit is a failure: the script runs `tmux kill-session -t =LABEL` and reports a fixed marker. The control client's output stays on the host, because tmux's reply to a command may quote it.

**Experiment (2026-12-06).** Run with the script Fleet sends, against an isolated tmux 3.6a server on macOS, from `/bin/sh` (bash in POSIX mode), `dash` and `bash`, the first run also starting the server. Synthetic values with leading and trailing spaces, both quote kinds, `$`, backticks, `$(…)`, backslashes, `;`, `#`, `~`, `%`, a leading `-` and a lone single quote arrived exactly in the session environment, in the first pane's shell and in a new window. Another session, a window of another session and `show-environment -g` had none of them. A frame value that was not quoted, a truncated frame and a tmux `%error` each exited 125 and left no session; a label that already existed was left untouched. A run on a host's own tmux (Ubuntu 24.04 ships 3.4), with a process listing taken during creation, is pending the user's go-ahead.

**Which credential to deliver.** Since a same-user process can read the session, what protects you is how little each credential can do. Create one narrow credential per host and purpose, store it in Keychain with `fleet secrets set`, and name its set at `open`. From the [credential-sharing research note](research/credential-sharing.md), section 3:

| Purpose | Create | Deliver as | Avoid |
|---|---|---|---|
| GitHub | One fine-grained personal access token per host, limited to the repos that host works on, with Contents and Pull requests permissions and an expiry. `gh auth setup-git` makes git use it. | `GH_TOKEN` | `gh auth login` on the host, which stores a broad token in a plain file. SSH agent forwarding for agents. |
| Claude Code | Subscription: the token from `claude setup-token`, run on the Mac. API billing: a key scoped to one workspace with a spend limit. | `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | `/login` on the host, which writes a credentials file there. |
| AWS | No keys: an instance role with the least privilege that host needs. For occasional access, a session minted on the Mac with `sts:AssumeRole` (15 minutes to 12 hours). | Nothing with a role; otherwise the three variables of the temporary session | Copying the Mac's AWS profile to the host. `aws sso login` on the host. |
| npm | A granular token: read-only, limited to the needed packages or scopes, with an expiry. | `NPM_TOKEN` | Publishing from an agent host. |
| Project values | One secret set per project, holding development-only values. | The project's own variable names | Production values on a host where an agent runs: its tests need the values, so it can read them. |

A tool that reads only a file still needs one. That file is the user's to manage: owner-only, development values, placed with `fleet copy`, and never part of an image. Fleet writes no secret to a host in any form.

## Define a secret

```sh
fleet secrets set app-preview CLERK_SECRET_KEY
```

The command prompts without echo, then creates or updates a generic password entry in Keychain. Model its service as `fleet/app-preview` and account as `CLERK_SECRET_KEY`. Treat the `keychain://` scheme below as a Fleet reference. Rotation changes the Keychain value; the next `exec`, and the next session that `open --secrets` creates, resolves it afresh.

```toml
schema_version = 1
[sets.app-preview]
CLERK_SECRET_KEY = "keychain://fleet/app-preview/CLERK_SECRET_KEY"
```

Use explicit mappings for every required environment name. Validate names against portable environment identifier rules. Reject duplicate/conflicting definitions and reserved runner control variables. Other repos define independent sets. A preset describes a machine and has no embedded secret values.

## Keychain access

Trust model: any process running as the user can read the items Fleet stores, without a prompt. That is what lets agents and scripts use `--secrets`, and it means a flag or a local path is not an authorization boundary.

Milestone 0 picks the mechanism by test, between `/usr/bin/security` and Bun's secrets API. The winner reads silently from the compiled binary after a rebuild and never places a value in a process argument list. A missing item, denied access or locked Keychain fails before the workload starts, returning the reference name and the remedy and never the value.

## Process-level delivery

Resolve requested references on the controller just before launch. Send the environment to the remote process through the encrypted SSH channel on stdin, never in the SSH command line. If the shell wrapper used by plain `exec` cannot carry values safely, add a small versioned remote helper at this milestone, decide its language then, and document its install and version check. Never interpolate values into SSH commands, process arguments, cloud bootstrap, shell rc files or temporary env files.

Decision (ticket 2b.1): **no remote helper is needed.** The plain `exec` wrapper carries the values itself:

- **Frame.** Fleet writes a frame to the SSH channel's stdin, before the program's own input. The frame is a count line; then, for each variable, its name, its line count and its lines.
- **Reading the frame.** Inside the login shell, a prelude reads the frame with `read` builtins only, `export`s each value, then `exec`s the program. Session delivery reads the same frame and exports nothing; see [Session work](#session-work). POSIX `read` takes one byte at a time from a pipe, so every byte after the frame stays on stdin for the program. No value enters an argument list, a file or a startup script.
- **Experiment.** Run on `build-pi` with `/bin/sh`, `/bin/bash` and `/bin/dash`. Synthetic values with leading and trailing spaces, quotes, backslashes, `$`, backticks, embedded and trailing newlines, and an empty value all arrived exactly. A 70,000-byte binary stdin that followed the frame arrived byte-identical. zsh was not installed and is untested.
- **Shell requirement.** The host's login shell must be POSIX-compatible, and its profile must not read stdin. If the frame is malformed the prelude exits 125 with `fleet: environment delivery failed`, which Fleet reports as `secret_delivery_failed`.
- **Writing values.** `secrets set` passes the value to `security -i` on stdin (`add-generic-password -U …`), so it never appears in an argument list either. Keychain values are single-line, and a multi-line value exits 2.
- **Names.** Uppercase letters, digits and `_`, not starting with a digit. These are reserved: `PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`, `PWD`, `OLDPWD`, `IFS`, `ENV`, `BASH_ENV`, `CDPATH`, `PS1`–`PS4`, `SHLVL`, `TERM`, `TMPDIR`, `MAIL`, `_`, and the prefixes `FLEET_`, `SSH_`, `LD_`, `DYLD_` and `BASH_FUNC_`. A reference that is not its own name's, or two names sharing one item, is rejected with exit 2.
- **Several sets.** `--secrets` may be repeated on `exec` and on `open`. The sets are merged, and a variable defined by two of them is refused with `secret_sets_conflict` before Keychain is read or `ssh` starts.

Local config, plans, operation records, crash reports and errors must exclude resolved secrets. Child programs and same-user processes can access injected values. Protect outputs according to that trust model; string redaction cannot guarantee secrecy for arbitrary child output. Test with synthetic sentinel values and inspect controller argv, state and logs, remote process listings and cloud payloads.

Agent CLI subscriptions, login flows and developer git identities are configured per host; never bake them into reusable images.
