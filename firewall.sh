#!/usr/bin/env bash
# UDP tunnel firewall rules — distro neutral, idempotent, safe to run on every boot.
#
# The tunnel listens on a single UDP port, but clients are handed the whole range
# (1-65535) in their config string, exactly like a stock UDP-Custom server. All of
# that traffic is redirected onto the real listener port.
#
# Chooses the right mechanism for the machine:
#   firewalld active  -> firewall-cmd port + forward-port (+ masquerade)
#   ufw active        -> allow the port, then iptables DNAT for the range
#   otherwise         -> plain iptables DNAT (works on iptables-nft and iptables-legacy)
set -Eeuo pipefail

PORT="${UDP_PORT:-36712}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo "invalid port" >&2; exit 1; }

have() { command -v "$1" >/dev/null 2>&1; }

ensure() {   # ensure <table> <rule...>
  local table="$1"; shift
  if ! iptables -t "$table" -C "$@" 2>/dev/null; then
    iptables -t "$table" -A "$@"
  fi
}

accounting_chains() {
  local ch
  for ch in UDPACCT_IN UDPACCT_OUT; do
    iptables -n -L "$ch" >/dev/null 2>&1 || iptables -N "$ch"
  done
  ensure filter INPUT  -j UDPACCT_IN
  ensure filter OUTPUT -j UDPACCT_OUT
}

iptables_dnat() {
  ensure nat PREROUTING -p udp --dport 1:65535 -j DNAT --to-destination ":${PORT}"
}

if have firewall-cmd && systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd --permanent --add-port="${PORT}"/udp >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-masquerade >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-forward-port=port=1-65535:proto=udp:toport="${PORT}" >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
  accounting_chains
  echo "firewall: firewalld -> udp ${PORT} open, 1-65535 forwarded"
  exit 0
fi

if have ufw && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "${PORT}"/udp >/dev/null 2>&1 || true
  iptables_dnat
  accounting_chains
  echo "firewall: ufw -> udp ${PORT} allowed, 1:65535 -> ${PORT} (iptables DNAT)"
  exit 0
fi

if have iptables; then
  iptables_dnat
  accounting_chains
  echo "firewall: iptables -> udp 1:65535 -> ${PORT} forwarded, accounting chains hooked"
else
  echo "firewall: no iptables/firewalld/ufw found - forwarding not configured" >&2
  exit 1
fi
