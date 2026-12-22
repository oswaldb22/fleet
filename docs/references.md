# Primary references

Check the installed tool versions before implementing command parsing or relying on a particular GUI action. These links document underlying behavior.

## Sessions and connectivity

- [tmux manual](https://man.openbsd.org/tmux) covers session creation, exact-match targets, formats for listing, the start directory, control mode, and the session and global environments.
- [Rex remote access](https://www.superlogical.com/rex/docs/linux/remote-access) covers SSH URIs, discovery/autostart of a personal server, Tailscale alternatives, and the CLI and GUI host lists.
- [Rex CLI](https://www.superlogical.com/rex/docs/reference/cli) documents session creation, server selectors, client actions and exit statuses. The installed `rex --help` and `rex skill show` are the authority for the version in use.
- [Rex server installation](https://www.superlogical.com/rex/docs/linux/installation) and [Mac actions](https://www.superlogical.com/rex/docs/reference/mac-actions) describe server platforms, user services and GUI actions.
- [Ordinary SSH over Tailscale](https://tailscale.com/docs/reference/ssh-over-tailscale), [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh) including check mode, [device enrollment keys](https://tailscale.com/docs/features/access-control/auth-keys) and [MagicDNS](https://tailscale.com/docs/features/magicdns) cover distinct connection and identity choices.
- [Orca SSH worktrees](https://orca.dev/docs/ssh) and [Herdr remote access](https://herdr.dev/tui/docs/persistence-remote/) are companion clients for the same machines and candidates for later backends.

## AWS

- [EC2 stop/start](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Stop_Start.html), [client-token idempotency](https://docs.aws.amazon.com/ec2/latest/devguide/ec2-api-idempotency.html) and [instance metadata options](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html).
- [`aws ec2 run-instances`](https://docs.aws.amazon.com/cli/latest/reference/ec2/run-instances.html) and [`aws ec2 get-console-output`](https://docs.aws.amazon.com/cli/latest/reference/ec2/get-console-output.html), the source of a new host's SSH host key.
- [AWS CLI authentication](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-authentication.html).
- [cloud-init documentation](https://cloudinit.readthedocs.io/) for user-data, SSH keys and the host-key lines written to the console.

## TypeScript and secrets

- [Bun compiler](https://bun.com/docs/compiler) and [Bun secrets](https://bun.com/docs/runtime/secrets) for standalone distribution and the native secret-store API.
- [Apple Keychain access](https://support.apple.com/guide/mac-help/kychn002/mac) for the local secret store.
- [Sharing credentials between the controller and hosts](research/credential-sharing.md), the research note behind session secrets: the options compared, with their sources, and which narrow credential to create per purpose.

## Prior art

Fleet is standalone by decision; these informed the command shape.

- [Coder templates](https://registry.coder.com/templates/digitalocean) and [external workspaces](https://coder.com/docs/admin/templates/managing-templates/external-workspaces), a self-hosted alternative with a control plane.
- [DevPod machine commands](https://devpod.sh/docs/managing-machines/manage-machines) and [providers](https://devpod.sh/docs/managing-providers/add-provider), the closest existing tool.
- [Hostctl](https://gliderlabs.github.io/hostctl/latest/) for named hosts and presets. [Orca per-workspace environments](https://orca.dev/docs/ways-to-run) for a recipe-based lifecycle.
