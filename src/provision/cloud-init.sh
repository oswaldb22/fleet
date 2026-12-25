#!/bin/bash
# Fleet first boot. Cloud-init runs this once, as root, on a stock Ubuntu LTS image.
# fleet-hostname: __FLEET_NAME__
# fleet-ssh-user: __FLEET_USER__
# fleet-setup: __FLEET_HAS_SETUP__
#
# It installs tmux and Tailscale, authorizes the user's SSH public key for the SSH user,
# joins the tailnet under the Fleet name, then runs the preset's setup script once as the
# SSH user. Progress markers go to ~USER/.fleet/boot/, which `fleet create` polls over SSH,
# and to the console as `fleet-boot:` lines, which it reads while the machine is off the tailnet.
# The same lines are kept in /var/lib/fleet/console, which only root can read or write.
set -euo pipefail

NAME='__FLEET_NAME__'
USER_NAME='__FLEET_USER__'

if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$USER_NAME"
fi
HOME_DIR=$(getent passwd "$USER_NAME" | cut -d: -f6)
BOOT="$HOME_DIR/.fleet/boot"
install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" "$HOME_DIR/.fleet" "$BOOT"
mark() { install -m 600 -o "$USER_NAME" -g "$USER_NAME" /dev/null "$BOOT/$1"; }
# The same line goes to a root-only file, for a provider whose console Fleet cannot read.
# It stays out of the SSH user's home, where that user could swap it for a link.
install -d -m 700 -o root -g root /var/lib/fleet
say() { echo "fleet-boot:$1"; echo "fleet-boot:$1" >> /var/lib/fleet/console; }
owned() { install -m 600 -o "$USER_NAME" -g "$USER_NAME" /dev/null "$1"; }
base_failed() {
  rm -f "${KEY_FILE:-}"
  owned "$BOOT/base-failed.log"
  echo "$1" > "$BOOT/base-failed.log"
  mark base-failed
}
trap 'base_failed "line $LINENO: exit $?"; say "base-failed line $LINENO"' ERR

hostnamectl set-hostname "$NAME"

# The user's SSH public key, for the ordinary SSH user only.
install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" "$HOME_DIR/.ssh"
base64 -d > "$HOME_DIR/.ssh/authorized_keys" <<'FLEET_KEY'
__FLEET_PUBLIC_KEY_B64__
FLEET_KEY
chown "$USER_NAME:$USER_NAME" "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q tmux curl
curl -fsSL https://tailscale.com/install.sh | sh

# The one-off auth key lives in a root-only file for the length of one command.
umask 077
KEY_FILE=$(mktemp /run/fleet-ts.XXXXXX)
base64 -d > "$KEY_FILE" <<'FLEET_AUTH'
__FLEET_AUTH_KEY_B64__
FLEET_AUTH
# Tailscale's error names the key, so it goes to a root-only file and never to the console.
if ! tailscale up --auth-key="file:$KEY_FILE" --hostname="$NAME" > "$BOOT/tailscale.log" 2>&1; then
  if grep -qiE 'invalid key|not valid|expired' "$BOOT/tailscale.log"; then
    base_failed "tailscale rejected the auth key"
    say tailscale-key-rejected
  else
    base_failed "tailscale up failed; root can read $BOOT/tailscale.log"
    say tailscale-failed
  fi
  exit 1
fi
rm -f "$KEY_FILE" "$BOOT/tailscale.log"
umask 022
# Cloud-init keeps a root-only copy of this script; remove it now that the key is spent.
rm -f /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i \
  /var/lib/cloud/instance/scripts/part-001
mark base-done
say base-done
trap - ERR

if [ '__FLEET_HAS_SETUP__' = yes ]; then
  base64 -d > "$BOOT/setup.sh" <<'FLEET_SETUP'
__FLEET_SETUP_B64__
FLEET_SETUP
  chown "$USER_NAME:$USER_NAME" "$BOOT/setup.sh"
  chmod 700 "$BOOT/setup.sh"
  owned "$BOOT/setup.log"
  if sudo -u "$USER_NAME" -H bash -l "$BOOT/setup.sh" > "$BOOT/setup.log" 2>&1; then
    mark setup-done
    say setup-done
  else
    mark setup-failed
    say setup-failed
  fi
fi
