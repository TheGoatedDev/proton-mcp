#!/bin/sh
# First run: make a GPG key and a pass store so Bridge can encrypt its vault (Bridge picks
# "pass-app" when pass works). The key has no passphrase because nobody is there to type one;
# it lives on the /data volume next to the vault, so protect that volume.
set -eu
mkdir -p "$HOME"
export GNUPGHOME="$HOME/.gnupg"
mkdir -p "$GNUPGHOME"
chmod 700 "$GNUPGHOME"
if [ ! -f "$HOME/.password-store/.gpg-id" ]; then
  gpg --batch --pinentry-mode loopback --passphrase '' \
    --quick-gen-key "proton-mcp bridge vault <bridge@localhost>" default default never >/dev/null 2>&1
  fingerprint=$(gpg --batch --list-secret-keys --with-colons | awk -F: '/^fpr/ { print $10; exit }')
  pass init "$fingerprint" >/dev/null
  echo "entrypoint: created GPG key and pass store for Bridge's vault"
fi
exec "$@"
