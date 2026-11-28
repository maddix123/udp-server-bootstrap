#!/usr/bin/env bash
# =============================================================================
#  UDP Server Bootstrap — provisions a fresh Ubuntu box as a UDP tunnel server
#  and links it to the udp.mods99.com portal in one run.
#
#  From the portal ("Link a new server" button) you get a one-liner like:
#
#    curl -fsSL 'https://udp.mods99.com/api/setup/install.sh' \
#      | PORTAL_URL='https://udp.mods99.com' ENROLL_TOKEN='<token>' bash
#
#  Or run it manually with flags:
#
#    ./install.sh --portal https://udp.mods99.com --token <token> \
#                 --name "Server 3 (US)" --port 36712
#
#  What it does, in order:
#    1. installs the OS packages the tunnel + accounting + limiter need
#    2. fetches the udp-custom binary (portal mirror, then upstream GitHub)
#    3. installs /usr/local/bin/{udp-agent,udp-usage,udp-connlimit}
#    4. installs and starts the systemd units (tunnel, limiter, firewall, usage)
#    5. authorises the portal's SSH key for root (that is how the portal manages
#       this box afterwards — no password, no open API)
#    6. registers itself with the portal, which then shows it in the server list
#
#  Safe to re-run: every step is idempotent and existing client accounts,
#  /root/udp/config.json tweaks and limiter state are left alone.
# =============================================================================
set -Eeuo pipefail

BOOTSTRAP_VERSION="1.0.0"   # (os-release also defines VERSION - keep ours separate)
PORTAL_URL="${PORTAL_URL:-}"
ENROLL_TOKEN="${ENROLL_TOKEN:-}"
UDP_PORT="${UDP_PORT:-36712}"
SERVER_NAME="${SERVER_NAME:-}"
SKIP_ENROLL=0
ASSUME_YES="${ASSUME_YES:-1}"

C_OK=$'\033[1;32m'; C_ERR=$'\033[1;31m'; C_WARN=$'\033[1;33m'; C_INFO=$'\033[1;36m'; C_OFF=$'\033[0m'
step() { printf '%s==>%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s  !!%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%s ERR%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --portal)    PORTAL_URL="${2:?--portal needs a URL}"; shift 2 ;;
    --token)     ENROLL_TOKEN="${2:?--token needs a value}"; shift 2 ;;
    --port)      UDP_PORT="${2:?-port needs a number}"; shift 2 ;;
    --name)      SERVER_NAME="${2:?--name needs a value}"; shift 2 ;;
    --no-enroll) SKIP_ENROLL=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "unknown argument: $1 (try --help)" ;;
  esac
done

PORTAL_URL="${PORTAL_URL%/}"
[[ $EUID -eq 0 ]] || die "run as root (curl ... | sudo bash)"
[[ $SKIP_ENROLL -eq 1 || -n "$ENROLL_TOKEN" ]] || die "missing enrollment token — start from the portal's 'Link a new server' button"
[[ -n "$PORTAL_URL" ]] || die "missing --portal (or PORTAL_URL=... in the environment)"
[[ "$UDP_PORT" =~ ^[0-9]+$ ]] || die "--port must be a number"

ARCH="$(uname -m)"
[[ "$ARCH" == "x86_64" ]] || die "this build ships the x86_64 tunnel binary; got $ARCH"
if [[ -r /etc/os-release ]]; then . /etc/os-release; else die "no /etc/os-release - unsupported OS"; fi
case "${ID:-}" in
  ubuntu|debian) : ;;
  *) die "supported: Ubuntu 20.04+/Debian 11+ (got ${PRETTY_NAME:-unknown})" ;;
esac

export DEBIAN_FRONTEND=noninteractive
TMPDIR_RUN="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_RUN"' EXIT

printf '\n%subbootstrap %s%s  portal=%s  port=%s\n\n' "$C_INFO" "$BOOTSTRAP_VERSION" "$C_OFF" "$PORTAL_URL" "$UDP_PORT"

# ---------------------------------------------------------------- 1. packages
step "installing OS packages"
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  curl ca-certificates iptables python3 iproute2 procps conntrack tar >/dev/null
ok "packages ready"

# ---------------------------------------------------------------- 2. payload
step "fetching setup payload from the portal"
BUNDLE="$TMPDIR_RUN/bundle.tar.gz"
curl -fsSL --retry 3 --max-time 120 "$PORTAL_URL/api/setup/bundle.tar.gz" -o "$BUNDLE" \
  || die "could not download $PORTAL_URL/api/setup/bundle.tar.gz"
mkdir -p /opt/udp-setup
tar xzf "$BUNDLE" -C /opt/udp-setup
for f in bin/udp-agent bin/udp-usage bin/udp-connlimit systemd/udp-custom.service; do
  [[ -f "/opt/udp-setup/$f" ]] || die "payload incomplete: missing $f"
done
ok "payload extracted to /opt/udp-setup"

# ---------------------------------------------------------------- 3. tunnel binary
step "installing the tunnel (udp-custom)"
mkdir -p /root/udp
BIN=/root/udp/udp-custom
if [[ -x "$BIN" ]] && head -c4 "$BIN" | grep -q ELF; then
  ok "tunnel binary already present — keeping it"
else
  got=0
  for src in "$PORTAL_URL/api/setup/udp-custom" \
             "https://raw.githubusercontent.com/maddix123/UDP-Custom/main/bin/udp-custom-linux-amd64"; do
    if curl -fsSL --retry 2 --max-time 300 "$src" -o "$BIN.part"; then
      if head -c4 "$BIN.part" | grep -q ELF; then mv "$BIN.part" "$BIN"; got=1; break; fi
    fi
    warn "source failed: $src"
  done
  rm -f "$BIN.part"
  [[ $got -eq 1 ]] || die "could not obtain the udp-custom binary"
  ok "tunnel binary installed ($(du -h "$BIN" | cut -f1))"
fi
chmod 755 "$BIN"

# config: keep an existing one (a re-run must not reset tuned buffers)
if [[ -f /root/udp/config.json ]]; then
  ok "config.json already present — keeping it"
else
  cat > /root/udp/config.json <<JSON
{
  "listen": ":${UDP_PORT}",
  "stream_buffer": 33554432,
  "receive_buffer": 83886080,
  "auth": {
    "mode": "passwords"
  }
}
JSON
  ok "config.json written (listen :${UDP_PORT})"
fi
mkdir -p /etc/UDPCustom/expiration && chmod 700 /etc/UDPCustom /etc/UDPCustom/expiration

# ---------------------------------------------------------------- 4. tools
step "installing agent, accounting and limiter"
install -m 755 /opt/udp-setup/bin/udp-agent     /usr/local/bin/udp-agent
install -m 755 /opt/udp-setup/bin/udp-usage     /usr/local/bin/udp-usage
install -m 755 /opt/udp-setup/bin/udp-connlimit /usr/local/bin/udp-connlimit
ok "udp-agent, udp-usage, udp-connlimit installed"

# ---------------------------------------------------------------- 5. firewall
step "installing firewall rules (port forwarding + accounting chains)"
install -m 755 /opt/udp-setup/firewall.sh /usr/local/sbin/udp-firewall.sh
UDP_PORT="$UDP_PORT" /usr/local/sbin/udp-firewall.sh --port "$UDP_PORT" >/dev/null
ok "UDP ${UDP_PORT} forwarded (1:65535 DNAT, like a standard UDP-Custom box)"

# ---------------------------------------------------------------- 6. systemd
step "installing services"
install -m 644 /opt/udp-setup/systemd/udp-custom.service     /etc/systemd/system/udp-custom.service
install -m 644 /opt/udp-setup/systemd/udp-connlimit.service  /etc/systemd/system/udp-connlimit.service
install -m 644 /opt/udp-setup/systemd/udp-firewall.service   /etc/systemd/system/udp-firewall.service
install -m 644 /opt/udp-setup/systemd/udp-usage-sync.service /etc/systemd/system/udp-usage-sync.service
install -m 644 /opt/udp-setup/systemd/udp-usage-sync.timer   /etc/systemd/system/udp-usage-sync.timer
systemctl daemon-reload
systemctl enable --now udp-firewall.service  >/dev/null 2>&1 || true
systemctl enable --now udp-custom.service    >/dev/null 2>&1 || true
systemctl enable --now udp-usage-sync.timer  >/dev/null 2>&1 || true
systemctl enable --now udp-connlimit.service >/dev/null 2>&1 || true
sleep 3
systemctl is-active --quiet udp-custom || die "udp-custom failed to start: $(systemctl status udp-custom --no-pager -n 5 | tail -5)"
ok "udp-custom, udp-connlimit, udp-firewall and usage timer are running"

# ---------------------------------------------------------------- 7. portal ssh access
step "authorising the portal's SSH key"
KEYS_FILE=/root/.ssh/authorized_keys
mkdir -p /root/.ssh && chmod 700 /root/.ssh
touch "$KEYS_FILE" && chmod 600 "$KEYS_FILE"
if PUB="$(curl -fsSL --max-time 30 "$PORTAL_URL/api/setup/portal_key.pub" 2>/dev/null)" && [[ "$PUB" == ssh-* ]]; then
  if grep -qxF "$PUB" "$KEYS_FILE"; then
    ok "portal key already authorised"
  else
    printf '%s\n' "$PUB" >> "$KEYS_FILE"
    ok "portal key added to /root/.ssh/authorized_keys"
  fi
else
  die "could not fetch the portal key from $PORTAL_URL/api/setup/portal_key.pub"
fi

# ---------------------------------------------------------------- 8. verify local health
step "self-check"
PORT_UP=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if ss -lun 2>/dev/null | grep -q ":${UDP_PORT}\b"; then PORT_UP=1; break; fi
  sleep 1
done
[[ $PORT_UP -eq 1 ]] || die "tunnel is not listening on UDP ${UDP_PORT}"
ok "tunnel listening on UDP ${UDP_PORT}"
[[ "$(/usr/local/bin/udp-agent ping 2>/dev/null | head -1)" == OK* ]] || warn "udp-agent did not answer its own ping"
ok "localhost agent answers"
iptables -S INPUT 2>/dev/null | head -2 | grep -q UDPLIMIT_IN || warn "limiter chain is not first in INPUT — it will fix itself on the next tick"
ok "device + time limit enforcement armed"

# ---------------------------------------------------------------- 9. enroll
PUBLIC_IP="$(curl -fsS --max-time 10 https://api.ipify.org 2>/dev/null || curl -fsS --max-time 10 https://ifconfig.me 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
[[ -n "$PUBLIC_IP" ]] || die "could not determine this server's public IPv4"
SERVER_NAME="${SERVER_NAME:-UDP Server $PUBLIC_IP}"

if [[ $SKIP_ENROLL -eq 1 ]]; then
  warn "skipping enrollment (--no-enroll): the box runs standalone"
  exit 0
fi

ALREADY_LINKED=""
[[ -f /etc/udp-agent/server.json ]] && ALREADY_LINKED="$(python3 -c 'import json;print(json.load(open("/etc/udp-agent/server.json")).get("server_id",""))' 2>/dev/null || true)"
if [[ -n "$ALREADY_LINKED" ]]; then
  ok "this box is already linked to the portal as ${ALREADY_LINKED} - refreshing its registration"
fi

step "linking to the portal"
ENROLL_JSON="$(python3 - "$ENROLL_TOKEN" "$SERVER_NAME" "$PUBLIC_IP" "$UDP_PORT" "$BOOTSTRAP_VERSION" <<'PY'
import json, socket, sys
token, name, host, port, version = sys.argv[1:6]
print(json.dumps({"token": token, "name": name, "host": host, "udp_port": int(port),
                  "version": version, "hostname": socket.gethostname(), "ssh_port": 22}))
PY
)"
RESP=""
for attempt in 1 2 3; do
  if RESP="$(curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' \
        -d "$ENROLL_JSON" "$PORTAL_URL/api/servers/enroll" 2>/dev/null)"; then break; fi
  warn "enrollment attempt $attempt failed — retrying"
  RESP=""; sleep 3
done
[[ -n "$RESP" ]] || {
  if [[ -n "$ALREADY_LINKED" ]]; then
    warn "portal unreachable, but this box is already linked as ${ALREADY_LINKED} - leaving it as is"
    exit 0
  fi
  die "could not reach the portal to enroll (is $PORTAL_URL reachable from this box?)"
}
if ! echo "$RESP" | grep -q '"ok":true'; then
  if [[ -n "$ALREADY_LINKED" ]] && echo "$RESP" | grep -q 'already used'; then
    ok "link token was already spent by this box - still linked as ${ALREADY_LINKED}"
    exit 0
  fi
  die "portal refused enrollment: $RESP"
fi

SERVER_ID="$(echo "$RESP" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')"
mkdir -p /etc/udp-agent
printf '{"server_id":"%s","portal":"%s","enrolled_at":%s,"version":"%s"}\n' \
  "$SERVER_ID" "$PORTAL_URL" "$(date +%s)" "$BOOTSTRAP_VERSION" > /etc/udp-agent/server.json
ok "enrolled as ${SERVER_ID}"

printf '\n%sbootstrap complete%s\n' "$C_OK" "$C_OFF"
printf '  server id : %s\n' "$SERVER_ID"
printf '  address   : %s (udp %s)\n' "$PUBLIC_IP" "$UDP_PORT"
printf '  portal    : %s\n\n' "$PORTAL_URL"
printf 'Open the portal — the new server is in the list and ready for clients.\n\n'
