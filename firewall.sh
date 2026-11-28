#!/usr/bin/env bash
# UDP tunnel firewall rules — idempotent, safe to run on every boot.
#
# The tunnel listens on a single UDP port, but clients are given the whole range
# (1-65535) in their config string, exactly like a stock UDP-Custom server. All of
# that traffic is DNAT'ed onto the real listener port.
set -Eeuo pipefail

PORT="${UDP_PORT:-36712}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo "invalid port" >&2; exit 1; }

ensure() {  # ensure <table> <rule...>
  local table="$1"; shift
  if ! iptables -t "$table" -C "$@" 2>/dev/null; then
    iptables -t "$table" -A "$@"
  fi
}

# 1:65535 -> real listener (any client port works)
ensure nat PREROUTING -p udp --dport 1:65535 -j DNAT --to-destination ":${PORT}"

# make sure our own accounting / limiter chains can hook in early
for ch in UDPACCT_IN UDPACCT_OUT; do
  iptables -n -L "$ch" >/dev/null 2>&1 || { iptables -N "$ch"; }
done
ensure filter INPUT  -j UDPACCT_IN
ensure filter OUTPUT -j UDPACCT_OUT

# unexpected reboot with a firewall front-end: keep the tunnel reachable
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "${PORT}"/udp >/dev/null 2>&1 || true
  ufw allow 1:65535/udp >/dev/null 2>&1 || true
fi

echo "firewall: udp 1:65535 -> ${PORT} forwarded, accounting chains hooked"
