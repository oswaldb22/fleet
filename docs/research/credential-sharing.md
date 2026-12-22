# Sharing credentials between the controller and hosts

Research note, 2026-12-06. Web reading only; nothing was run against a live system. Sources are vendor documentation, man pages and source repositories, linked next to each claim. Anything marked **not verified** was not confirmed on a primary source. The tmux and systemd man pages were read from their source repositories and are linked at their rendered pages. No latency was measured: the latency column counts network round trips, which the sources do support.

## 1. Answer

Keep macOS Keychain on the controller as the one store, and do not add a vault. Extend what `exec --secrets` already does to sessions: push a secret set into the session's environment when `fleet open` creates it, over the SSH channel, with nothing written to the host's disk. This is also the fastest option, because the values arrive on the connection `open` already makes and every later command in the session costs nothing extra.

No store solves the hard problem here. An agent running as the same Unix user as the session can read whatever that session can read: its environment, its files, the instance role, and the token that unlocks any vault. So the protection that counts is the size of each credential, not where it is kept. Give each host its own narrow, expiring credentials: a fine-grained GitHub token limited to the repos that host works on, a `claude setup-token` token or a workspace-scoped API key, a least-privilege instance role in place of AWS keys, a read-only npm token, and development-only `.env` values.

A store on AWS (Parameter Store read through an instance role) becomes worth it in one case only: sessions that must restart without the Mac. A vault server (Vault, OpenBao) is not proportionate for one user. The only things that actually stop a same-user agent from reading a secret are keeping the secret off the host (a short-lived token minted on the Mac, or a proxy that injects it), or running the agent as a different Unix user.

## 2. Comparison

Threats: (a) disk, snapshot or AMI copied; (b) same-user agent; (c) another session on the host; (d) Mac lost or compromised; (e) leak: revocation speed and blast radius. "Yes" means the option addresses the threat, "No" means it does not.

| Option | (a) disk copy | (b) same-user agent reads it | (c) other session | (d) Mac lost | (e) revoke / blast radius | Added latency | Setup and upkeep | Money | Works without AWS APIs |
|---|---|---|---|---|---|---|---|---|---|
| 1. Keychain to session environment | Yes (memory only; see swap and logs caveats) | No | No (one tmux server per user) | No (Mac holds all) | Depends on the credential, not the transport | None after session start | Low; Fleet has the pieces | 0 | Yes |
| 2. Files on host, 0600 | No | No | No | Partly (host keeps working) | Same as 1; also must delete the file | None | Lowest | 0 | Yes |
| 2b. Files on tmpfs | Yes (tmpfs may swap) | No | No | Partly | Same | None | Low | 0 | Yes |
| 3. Secrets Manager / Parameter Store via instance role | Yes if fetched to memory | No (any process gets the role) | No (one role per instance) | Yes for stored secrets; Mac AWS profile still exposed | Good: IAM policy change, per-instance scope | One HTTPS call per fetch | Medium: role, policy, paths per host | Parameter Store standard: 0. Secrets Manager: $0.40 per secret per month | No |
| 4. Vault / OpenBao | Yes if fetched to memory | No (login material is on the host) | No | Yes for stored secrets | Best: leases, dynamic secrets | One or two calls per fetch | High: a server to run, unseal, back up | Managed: from $0.616 per hour | Self-hosted: yes |
| 5. 1Password service account + `op run` | Partly (token must live on host) | No (token reads the whole granted vault) | No | Partly | Good: rotate or revoke one token | Network call per `op run` | Medium | Subscription | Yes |
| 6. SOPS + age | Only if the age key is not on the host | No | No | No if key is on the Mac | Poor: a leaked key decrypts all history | Local decrypt only | Medium | 0 | Yes |
| 7. Short-lived, narrow credentials | Partly (expire) | Reading: No. Damage: limited | Limited the same way | Limited the same way | Best: small scope, minutes to days | Minting call at session start or hourly | Medium, per provider | 0 | Mostly |
| 8. SSH agent forwarding | Yes (key never on host) | No: the agent can use the key while forwarded | No | No | Poor: key is your full identity | None | Low | 0 | Yes |
| 9. systemd credentials / kernel keyring | Partly | No | No | No | No change | None | Medium; poor fit for tmux | 0 | Yes |

Option 7 is not an alternative to the others. It is the choice of what to carry; options 1 to 6 are how to carry it.

## 3. Recommendation per credential

**GitHub.** One fine-grained personal access token per host, limited to the repos that host works on, with Contents and Pull requests permissions and an expiry. Push it as `GH_TOKEN` in the session's secret set. `gh` reads `GH_TOKEN` and is the documented route for fine-grained tokens ([gh auth login](https://cli.github.com/manual/gh_auth_login)); `gh auth setup-git` makes git use `gh` as its credential helper ([manual](https://cli.github.com/manual/gh_auth_setup-git)). Avoid `gh auth login` on the host: it yields a token with at least `repo`, `read:org` and `gist` over every repo, and on a host with no credential store it lands in a plain text file (same page). Avoid agent forwarding for agents (section 4.8). The stronger variant is a GitHub App installation token minted on the Mac: one hour, scoped to named repos and permissions; it needs an App and a refresh every hour.

**Claude Code and other agents.** Two documented choices ([authentication](https://code.claude.com/docs/en/authentication)). Subscription: run `claude setup-token` on the Mac, store the result in Keychain, push it as `CLAUDE_CODE_OAUTH_TOKEN`. API billing: a key scoped to one workspace with a spend limit, pushed as `ANTHROPIC_API_KEY`. Both stay off the host's disk, unlike `/login`, which writes `~/.claude/.credentials.json` on Linux. Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` in agent sessions (section 4.7). pi and other agents: **not verified**.

**Project `.env`.** A secret set per project holding development-only values, pushed into the session environment. Keep the documented file route (`fleet copy` of an owner-only env file) for tools that only read a file, and prefer a tmpfs path for it. Never put production values on a host where an agent runs: the agent's tests need the values, so the agent can read them.

**AWS.** No keys on the host. Attach an instance role with the least privilege that host needs; role credentials are temporary and rotate automatically. Never copy the Mac's AWS profile or run `aws sso login` on the host. For occasional access, mint a session on the Mac with `sts:AssumeRole` (15 minutes to 12 hours) and push the three variables in a secret set.

**npm.** A granular token: read-only, limited to the needed packages or scopes, with an expiry and optionally a CIDR range ([npm](https://docs.npmjs.com/about-access-tokens)). Push it as `NPM_TOKEN`. Do not publish from agent hosts.

## 4. Options, with the cited facts

### 4.1 Keychain to session environment

- tmux: `new-session -e VARIABLE=value` "sets an environment variable for the newly created session". Each session has a session environment, merged over the server's global environment when a window is created ([tmux(1)](https://man.openbsd.org/tmux)).
- `-e` puts the value in an argument list, which Fleet forbids ([credentials.md](../credentials.md)). The `update-environment` option copies named variables from the client's environment into the session environment at creation ([tmux(1)](https://man.openbsd.org/tmux)); the names go in the option and the values can arrive through Fleet's existing stdin frame. This combination is **not verified** by experiment.
- "When the server is started, tmux copies the environment into the global environment" (same page). A secret present when the first session starts the server would reach every later session.
- `show-environment` prints a session's environment to any client of the server (same page). The server socket is restricted to its owner by file permissions, so that means any same-user process.
- `/proc/PID/environ` holds the initial environment of a process. Reading it needs a `PTRACE_MODE_READ_FSCREDS` check ([proc_pid_environ(5)](https://man7.org/linux/man-pages/man5/proc_pid_environ.5.html)), which a caller with the same user IDs passes when the target is dumpable ([ptrace(2)](https://man7.org/linux/man-pages/man2/ptrace.2.html)). Yama's `ptrace_scope` is documented as restricting attach checks; the page does not list read checks.
- A running process keeps the environment it started with. A rotated value reaches new panes only.
- Does not address (b), (c), (d). Addresses (a) with two caveats: swap, and anything a program prints into a log or an agent transcript on disk. Whether the stock Ubuntu image has swap: **not verified**. Rex session environments: **not verified**.
- sshd's `AcceptEnv` accepts no variables by default ([sshd_config(5)](https://man.openbsd.org/sshd_config)), so `SendEnv`/`SetEnv` would need host configuration. The stdin frame avoids that.

### 4.2 Files on the host

- Claude Code on Linux stores a login in `~/.claude/.credentials.json`, mode 0600 ([authentication](https://code.claude.com/docs/en/authentication)). `gh` falls back to a plain text file when no credential store exists ([gh auth login](https://cli.github.com/manual/gh_auth_login)). git's `store` helper keeps credentials "indefinitely on disk" and the docs label it discouraged; `cache` keeps them in memory for a short period ([gitcredentials](https://git-scm.com/docs/gitcredentials)).
- Mode 0600 protects against other Unix users only. Does not address (a), (b), (c).
- An EBS snapshot is a point-in-time copy of the volume ([EBS](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-snapshots.html)), so it carries every file. Fleet already encrypts the root volume and deletes it on termination ([hosts.md](../hosts.md)); that covers the orphaned-volume case and not a snapshot or AMI the user makes.
- tmpfs "keeps all of its files in virtual memory"; nothing reaches the disk, but pages can go to swap unless mounted `noswap` ([kernel docs](https://docs.kernel.org/filesystems/tmpfs.html)). This fixes (a) and nothing else. Behaviour of `/run/user/UID` at logout and with lingering: **not verified**.

### 4.3 AWS Secrets Manager and Parameter Store via an instance role

- Secrets Manager: $0.40 per secret per month and $0.05 per 10,000 API calls ([pricing](https://aws.amazon.com/secrets-manager/pricing/)). Parameter Store: standard parameters and standard-throughput calls are free; advanced parameters cost $0.05 each per month ([pricing](https://aws.amazon.com/systems-manager/pricing/)). `SecureString` values are encrypted with a KMS key, by default the AWS managed key `aws/ssm`; standard parameters hold up to 4096 bytes ([docs](https://docs.aws.amazon.com/systems-manager/latest/userguide/secure-string-parameter-kms-encryption.html)).
- Role credentials come from instance metadata, are temporary and are rotated automatically ([docs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-metadata-security-credentials.html)). An instance takes one role ([docs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html)), so scoping is per instance, never per session.
- IMDSv2 needs a token from a `PUT`, whose response has a hop limit of 1 by default ([docs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html)). That blocks forwarded requests, not local processes. AWS documents `iptables --match owner --uid-owner` to limit which local users reach the metadata address ([docs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-metadata-limiting-access.html)). That helps only when the agent runs as a different user.
- The same page that gives the retrieval command notes the credentials can be used from outside the instance. A same-user agent can therefore read every secret the role can read, and copy the role credentials out until they expire.
- Latency: one in-region HTTPS call per fetch, plus the start-up time of the client. AWS publishes no figure: **not verified**.
- Addresses (a) when values go to memory, and (d) for the stored secrets. Does not address (b) or (c). Unavailable on adopted hosts such as a Pi.
- Revoking a role: replace the instance profile; removing a role from a profile can take up to an hour to apply ([docs](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html)).

### 4.4 Vault and OpenBao

- A Vault server "starts in a sealed state". Shamir unsealing is manual after every restart; auto-unseal adds a dependency on a cloud key whose loss makes the cluster unrecoverable ([seal](https://developer.hashicorp.com/vault/docs/concepts/seal)).
- AWS auth: the client signs an `sts:GetCallerIdentity` request with the instance's credentials. For the `ec2` type the docs say the identity document is "available to every process and user that gains access to an EC2 instance" ([aws auth](https://developer.hashicorp.com/vault/docs/auth/aws)). So Vault inherits the limit of 4.3 for (b).
- Dynamic AWS credentials (`assumed_role`, `iam_user` and others, [aws secrets](https://developer.hashicorp.com/vault/docs/secrets/aws)) duplicate what an instance role or `sts:AssumeRole` already gives one user.
- Managed pricing starts at $0.61644 per hour for a development cluster ([IBM](https://www.ibm.com/products/hashicorp/pricing)), about $450 a month. OpenBao is the Linux Foundation project with the same model ([OpenBao](https://openbao.org/docs/what-is-openbao/)); self-hosting it means one more always-on server on the tailnet.
- Verdict: the benefits (leases, audit, many clients) are for teams. For one user it adds latency, cost and an availability dependency, and leaves (b) open.

### 4.5 1Password, Doppler, Infisical

- `op run` runs a command "with the secrets made available as environment variables only for the duration of the process", and the same page warns that same-user processes can read another process's environment ([1Password](https://www.1password.dev/cli/secrets-environment-variables/)).
- On a host it needs a service account token. "It's up to you to save and protect the service account token", and vault access cannot be added after creation ([security](https://www.1password.dev/service-accounts/security/)). The token reads every item in its vaults, so an agent that reads the token gets more than one secret set. Rate limits: 1,000 reads per hour per token on individual plans ([limits](https://www.1password.dev/service-accounts/rate-limits/)).
- 1Password SSH agent forwarding: the key stays in the local app and the first use of each key is approved locally; after that "any process running under that OS user is also authorized" for the session ([1Password](https://www.1password.dev/ssh/agent/forwarding/)).
- On the Mac, 1Password could replace Keychain behind Fleet's secret resolver (already a backlog item). Whether that adds a per-read approval for a CLI caller: **not verified**.
- Doppler service tokens are read-only on one config and can expire; the CLI keeps an encrypted fallback file on disk ([Doppler](https://docs.doppler.com/docs/service-tokens)). Infisical offers an AWS auth login like Vault's ([Infisical](https://infisical.com/docs/documentation/platform/identities/aws-auth)). Same shape, same limits: a bootstrap token on the host.

### 4.6 SOPS + age

- SOPS encrypts values and leaves keys in cleartext ([security](https://getsops.io/docs/security/)). On Linux it looks for the age key in `$XDG_CONFIG_HOME/sops/age/keys.txt` or `~/.config/sops/age/keys.txt`, overridable with `SOPS_AGE_KEY_FILE`, `SOPS_AGE_KEY` or `SOPS_AGE_KEY_CMD` ([age identities](https://getsops.io/docs/usage/identities/age/)).
- Key on the host: ciphertext and key sit on the same disk, so (a) and (b) are both open.
- Key on the Mac only: decrypt on the Mac and push. SOPS is then a second store beside Keychain. It adds versioned secret sets in git, and one long-lived key that decrypts every past version if it leaks.
- Key in KMS through the instance role: this is 4.3 with more parts.
- `sops exec-env`: documentation page not located, **not verified**.

### 4.7 Short-lived and narrow credentials

GitHub:

- Fine-grained tokens are limited to one owner, chosen repos and chosen permissions; GitHub recommends them over classic tokens and says to set an expiry. They cannot contribute to public repos where you are not a member. A token is revoked by deleting it in settings ([GitHub](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).
- An installation access token "will expire after 1 hour" and can be limited to named repos and permissions ([GitHub](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)). It works for git over HTTPS with the user name `x-access-token` ([GitHub](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)). The App's private key can stay in Keychain. Commits and pull requests then come from the App, not the user: **not verified**.
- Deploy keys reach one repo, are read-only by default, do not expire and are usually stored without a passphrase ([GitHub](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)). They cover clone and push, not `gh` API calls.
- Branch protection as the limit on what a leaked push token can do: **not verified** here.

Claude Code ([authentication](https://code.claude.com/docs/en/authentication), read 2026-12-06):

- Precedence: cloud provider variables, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `apiKeyHelper`, `CLAUDE_CODE_OAUTH_TOKEN`, profiles, then the `/login` credentials.
- `claude setup-token` produces a one-year OAuth token for "environments where interactive browser login isn't available". It prints the token and saves it nowhere. It needs a paid plan, cannot open Remote Control sessions or fetch claude.ai connectors, and is not read in bare mode. How to revoke one: **not verified**.
- `ANTHROPIC_API_KEY` overrides a subscription; interactive mode asks once to approve it, `-p` always uses it. Keys can be scoped to one workspace with a spend limit ([workspaces](https://platform.claude.com/docs/en/manage-claude/workspaces)).
- `apiKeyHelper` runs a shell command and caches the result for five minutes by default (`CLAUDE_CODE_API_KEY_HELPER_TTL_MS`), re-running on a 401 or 403 ([settings](https://code.claude.com/docs/en/settings-reference)). It suits a vault; here it would need a callback to the Mac.
- A `/login` on a host with no browser works by copying the URL and pasting the code back. Using Claude Code does not extend a stored login; `claude auth status --text` shows when it ends.
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` strips credentials from the subprocesses Claude Code starts and, on Linux, runs Bash in an isolated PID namespace "so they can't read host process environments through `/proc`". It leaves `GH_TOKEN` and `GITHUB_TOKEN` in place, and the docs call it one layer, not the only control ([env vars](https://code.claude.com/docs/en/env-vars)). `sandbox.credentials` can deny or mask named files and variables; a masked value is replaced by a placeholder and a proxy substitutes the real one on allowed hosts ([sandboxing](https://code.claude.com/docs/en/sandboxing)). These are the only documented controls found that keep a secret from the agent's own commands, and they apply to Claude Code only.

AWS:

- `sts:AssumeRole` sessions last 900 seconds to 12 hours, one hour by default ([STS](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html)).
- `aws sso login` caches its token on disk under `~/.aws/sso/cache` and renews role credentials from it ([CLI](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html)). On a host that is the human's identity in a file.

What this option does not do: it does not stop reading (b). It decides how much a read is worth.

### 4.8 SSH agent forwarding and Tailscale SSH

- `ForwardAgent` defaults to `no`. The man page: "Agent forwarding should be enabled with caution": someone who can reach the agent socket on the remote host cannot extract the key but can use the loaded identities ([ssh_config(5)](https://man.openbsd.org/ssh_config)). A same-user agent is exactly that.
- Mitigations: `ssh-add -c` asks for confirmation on each use and `-t` sets a lifetime ([ssh-add(1)](https://man.openbsd.org/ssh-add)). Destination constraints (`ssh-add -h`, OpenSSH 8.9) limit where a forwarded key may be used, are described as experimental, and "any forwarding path is only as strong as its weakest link" ([OpenSSH](https://www.openssh.org/agent-restrict.html)).
- GitHub lists as a drawback that users must be connected over SSH, so unattended work cannot use it ([GitHub](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)). A detached session loses the socket when the Mac disconnects. Fleet's credentials contract already disables forwarding for `exec`.
- `ProxyJump` forwards TCP through a jump host and exposes no agent ([ssh_config(5)](https://man.openbsd.org/ssh_config)). It solves reaching a second host from the Mac, not git on the host.
- A git credential helper is any command ([gitcredentials](https://git-scm.com/docs/gitcredentials)), so one could call back to the Mac over the tailnet. That keeps the secret off the host but needs a listener on the Mac and the Mac awake. No primary source describes this design: **not verified**.
- Tailscale SSH changes how the host authenticates the connection: no SSH keys, optional check mode with a 12-hour default period, and `acceptEnv` to allow forwarded variables from v1.76 ([Tailscale](https://tailscale.com/docs/features/tailscale-ssh)). It changes nothing about credentials used on the host. Whether it supports agent forwarding: **not verified**.

### 4.9 systemd credentials and the kernel keyring

- `LoadCredential=` passes data to a unit at a read-only path backed, where possible, by non-swappable memory, "only accessible to the user associated with the unit". The per-user manager reads from `$XDG_CONFIG_HOME/credstore/` and related paths ([systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)). Credentials are not inherited down the process tree the way environment variables are ([systemd.io](https://systemd.io/CREDENTIALS/)).
- `systemd-creds --user` encrypts a credential bound to the user's UID and the machine ID ([systemd-creds](https://www.freedesktop.org/software/systemd/man/latest/systemd-creds.html)), with a key from a TPM2 chip or `/var/lib/systemd/credential.secret`. Without a TPM that key is on the same disk, so a full disk copy carries it. TPM on these instance types: **not verified**.
- A tmux session is not a unit. It could be started through `systemd-run --user`, but the credential is readable by the unit's user, which is the agent's user. No gain on (b).
- Kernel keyring: "user" keys live in kernel memory that cannot be swapped; a session keyring is inherited by children; a "logon" key cannot be read from user space at all ([keyrings(7)](https://man7.org/linux/man-pages/man7/keyrings.7.html)). Programs want environment variables or files, so a keyring needs a wrapper that reads the key and exports it, which lands back at 4.1. Whether another same-user process outside the session can read the key depends on its permission bits: **not verified**.
- Verdict: neither fits the session model better than the tmux session environment.

## 5. What this would mean for Fleet

Smallest first. Each is a candidate, not a decision.

1. **Guidance in credentials.md.** A per-credential table: which narrow credential to create for a host, and what never to put there (Mac AWS profile, `gh auth login`, production `.env`).
2. **`fleet open --secrets SET`.** Push a secret set into the session environment when the session is created, through the existing stdin frame. No value in an argument list, and none in the tmux global environment. This changes the "`open` injects nothing" rule.
3. **Re-push into a live session.** Refresh a set in an existing session for expiring tokens. New panes see the new value; running processes do not.
4. **A default set per host or session label** in the host binding, so `open` stays one command.
5. **`doctor` findings on the host.** Report long-lived credential files (`~/.aws/credentials`, a `gh` token file, `~/.claude/.credentials.json`, a token in `.npmrc`), a forwarded agent, and an attached instance role.
6. **Command-backed references.** A secret reference resolved by running a command on the Mac. One mechanism covers a GitHub App installation token, an `sts:AssumeRole` session and a 1Password read, without Fleet knowing each provider.
7. **Opt-in instance profile in a preset.** Default stays "no instance role". `create --dry-run` shows the role.
8. **Scrub by default for agent sessions.** Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` in sessions that receive a secret set.
9. **A tmpfs env file** for tools that only read a file. This relaxes the "no temporary env files" rule and needs its own decision.
10. **A separate Unix user for agents**, with the metadata address blocked for it. The only candidate that addresses (b) and (c) at the operating-system level, and the largest change.
11. **Parameter Store as a second resolver**, only if sessions must restart without the Mac.

## 6. Open questions and things not verified

Open questions:

- Must a session get its secrets back after a host reboot without the Mac? If yes, candidate 11 or a file is needed. If no, candidate 2 is enough.
- Subscription or API billing for Claude Code on hosts? It decides between `CLAUDE_CODE_OAUTH_TOKEN` and a workspace key.
- Is a GitHub App acceptable, given that work would appear under the App's identity?
- Does the agent need the `.env` values at all, or only the dev server in another session? If only the dev server, separate users (candidate 10) pay off.

Not verified:

- Any latency figure. Keychain read time, `aws` and `op` start-up time and AWS API latency were not measured and are not published.
- That `update-environment` plus the stdin frame places a value in a tmux session environment with nothing in an argument list. Needs an experiment on tmux 3.4.
- How Rex sessions receive or expose environment variables.
- Whether the stock Ubuntu image has swap enabled.
- `/run/user/UID` lifetime with lingering.
- How to revoke a `claude setup-token` token, and its exact scope.
- How pi and other agents store logins.
- Authorship of commits and pull requests made with an installation token; branch protection as a limit on a leaked push token.
- `sops exec-env` behaviour.
- Whether 1Password prompts per read for a CLI caller on the Mac; which 1Password plans include service accounts.
- Whether Tailscale SSH supports agent forwarding.
- Kernel keyring read access for a same-user process outside the session; TPM availability on these instances.
- Yama `ptrace_scope` leaving `/proc/PID/environ` reads alone: inferred from ptrace(2), not stated outright.
- `.npmrc` environment-variable substitution for `NPM_TOKEN`.
- HCP Vault Secrets status. The IBM pricing page lists "Vault Dedicated" only.
- Infisical's default token lifetime: its page gives two different values.
