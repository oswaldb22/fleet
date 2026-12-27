#!/usr/bin/env bash
# Install or upgrade Fleet:
#
#   curl -fsSL https://raw.githubusercontent.com/oswaldb22/fleet/main/install.sh | bash
#
# It fetches the source, compiles it with the Bun version Fleet pins, and installs one
# binary at ~/.local/bin/fleet. Running it again upgrades. It never uses sudo.
#
#   FLEET_INSTALL_DIR  where the binary goes          (default ~/.local/bin)
#   FLEET_HOME         source and private Bun         (default ~/.local/share/fleet)
#   FLEET_REF          branch, tag or commit to build (default main)
#   FLEET_REPO         repository to fetch            (default the GitHub repository)
set -euo pipefail

say() { printf '%s\n' "$*" >&2; }
fail() {
  say "fleet install: $*"
  exit 1
}
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is required and was not found. $2"; }

sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    sha256sum "$1" | cut -d' ' -f1
  fi
}

# Print the path of a Bun at exactly version $1: the one on PATH when it matches,
# otherwise a private copy downloaded from Bun's releases and checked against their checksums.
pinned_bun() {
  local version=$1 dir=$2 os arch asset tmp want got
  if command -v bun >/dev/null 2>&1 && [ "$(bun --version 2>/dev/null)" = "$version" ]; then
    command -v bun
    return
  fi
  if [ -x "$dir/$version/bun" ]; then
    printf '%s\n' "$dir/$version/bun"
    return
  fi
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "unsupported system $(uname -s). Fleet runs on macOS and Linux." ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=aarch64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "unsupported processor $(uname -m)." ;;
  esac
  need curl "Install curl, or install Bun $version yourself."
  need unzip "Install unzip, or install Bun $version yourself."
  asset="bun-$os-$arch"
  tmp=$(mktemp -d)
  say "Downloading Bun $version (kept in $dir, your own Bun is left alone)"
  curl -fsSL -o "$tmp/$asset.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$version/$asset.zip"
  curl -fsSL -o "$tmp/SHASUMS256.txt" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$version/SHASUMS256.txt"
  want=$(awk -v f="$asset.zip" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt")
  got=$(sha256 "$tmp/$asset.zip")
  [ -n "$want" ] && [ "$want" = "$got" ] || fail "the Bun download does not match its checksum."
  unzip -q "$tmp/$asset.zip" -d "$tmp"
  mkdir -p "$dir/$version"
  mv "$tmp/$asset/bun" "$dir/$version/bun"
  chmod 755 "$dir/$version/bun"
  rm -rf "$tmp"
  printf '%s\n' "$dir/$version/bun"
}

main() {
  local repo=${FLEET_REPO:-https://github.com/oswaldb22/fleet.git}
  local ref=${FLEET_REF:-main}
  local home=${FLEET_HOME:-$HOME/.local/share/fleet}
  local bin_dir=${FLEET_INSTALL_DIR:-$HOME/.local/bin}
  local src=$home/src version bun

  need git "On macOS: xcode-select --install"

  say "Fetching Fleet ($ref) into $src"
  mkdir -p "$src"
  [ -d "$src/.git" ] || git -C "$src" init -q
  git -C "$src" fetch -q --depth 1 "$repo" "$ref"
  git -C "$src" checkout -q --force --detach FETCH_HEAD

  version=$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' "$src/package.json")
  [ -n "$version" ] || fail "could not read the pinned Bun version from package.json."
  bun=$(pinned_bun "$version" "$home/bun")

  say "Building with Bun $version"
  (
    cd "$src"
    "$bun" install --frozen-lockfile --production >/dev/null
    # Not "bun run install:bin": that would look for a bun on PATH.
    FLEET_INSTALL_DIR=$bin_dir "$bun" scripts/install.ts
  )

  say ""
  say "$("$bin_dir/fleet" --version) is installed at $bin_dir/fleet"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) say "Add it to your PATH: export PATH=\"$bin_dir:\$PATH\"" ;;
  esac
  say "Next: fleet init"
}

main "$@"
