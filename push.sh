#!/usr/bin/env bash
# Publish this repo to GitHub. Needs a credential: either a private key that is
# already authorised on the GitHub account (ssh), or a token (https).
#
#   ./push.sh ssh  /root/.ssh/id_ed25519      # or wherever the private key lives
#   ./push.sh token ghp_xxxxxxxxxxxxxxxx
set -Eeuo pipefail
REMOTE="git@github.com:maddix123/udp-server-bootstrap.git"
MODE="${1:-}"
case "$MODE" in
  ssh)
    KEY="${2:-$HOME/.ssh/id_ed25519}"
    [[ -f "$KEY" ]] || { echo "no such key: $KEY" >&2; exit 1; }
    git remote remove origin 2>/dev/null || true
    GIT_SSH_COMMAND="ssh -i '$KEY' -o IdentitiesOnly=yes" git remote add origin "$REMOTE"
    GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes" git push -u origin main
    ;;
  token)
    TOK="${2:?usage: ./push.sh token <token>}"
    git remote remove origin 2>/dev/null || true
    git remote add origin "https://x-access-token:${TOK}@github.com/maddix123/udp-server-bootstrap.git"
    git push -u origin main
    git remote set-url origin "https://github.com/maddix123/udp-server-bootstrap.git"
    ;;
  *)
    echo "usage: $0 ssh <private-key-path> | $0 token <github-token>" >&2; exit 2 ;;
esac
git remote set-url origin "https://github.com/maddix123/udp-server-bootstrap.git" 2>/dev/null || true
echo "pushed. https://github.com/maddix123/udp-server-bootstrap"
