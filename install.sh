#!/usr/bin/env bash
# =============================================================================
#  UDP Server / Portal bootstrap
#
#  Installs on a fresh Ubuntu 20.04+ / Debian 11+ box, in one of three modes:
#
#    server   the tunnel + agent + device/time limiter + traffic accounting
#    portal   the web portal (Node) that manages servers over SSH
#    both     everything on one machine (the portal then manages it locally)
#
#  Examples
#    ./install.sh --role server                       # no token, no account needed
#    ./install.sh --role portal --admin-pass 'secret'
#    ./install.sh --role both
#    ./install.sh --role server --portal https://my-portal.example --token <link token>
#
#  Run with no arguments and it asks which mode you want.
#  A server install needs no token: pass --portal + --token only if you want it
#  linked to an existing portal straight away (get the token from that portal's
#  "Link a new server" button).
# =============================================================================
set -Eeuo pipefail

BOOTSTRAP_VERSION="2.0.0"
REPO_URL="${REPO_URL:-https://github.com/maddix123/udp-server-bootstrap}"

ROLE=""
PORTAL_URL="${PORTAL_URL:-}"
ENROLL_TOKEN="${ENROLL_TOKEN:-}"
UDP_PORT="${UDP_PORT:-36712}"
PORTAL_PORT="${PORTAL_PORT:-3000}"
SERVER_NAME="${SERVER_NAME:-}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASS="${ADMIN_PASS:-}"
BRAND_NAME="${BRAND_NAME:-UDP Portal}"
SUPPORT_EMAIL="${SUPPORT_EMAIL:-}"
SRC_DIR="${SRC_DIR:-}"
ASSUME_YES=0

C_OK=$'\033[1;32m'; C_ERR=$'\033[1;31m'; C_WARN=$'\033[1;33m'; C_INFO=$'\033[1;36m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
step() { printf '\n%s==>%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s  !!%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%s ERR%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
UDP server / portal bootstrap

Modes
  --role server    tunnel + agent + device/time limiter + traffic accounting
  --role portal    the web portal (Node app) that manages servers over SSH
  --role both      both on this machine (portal manages the local server directly)

Server options
  --port N            tunnel UDP port                     (default 36712)
  --portal URL        portal to link to (optional)
  --token TOKEN       single-use link token from that portal (optional)

Portal options
  --portal-port N     port the portal listens on           (default 3000)
  --admin-user U      portal login user                    (default admin)
  --admin-pass P      portal login password                (generated if omitted)
  --brand NAME        portal/brand name shown to clients   (default "UDP Portal")
  --support-email E   reply-to / unsubscribe address   (default: none)

Other
  --name NAME         server name shown in the portal
  --source DIR        use a local checkout instead of downloading the repo
  --yes               never prompt
  --help              this text

A server install needs no token. A token is only used to link the new server to
an existing portal in the same run.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --role)         ROLE="${2:?}"; shift 2 ;;
    --portal)       PORTAL_URL="${2:?}"; shift 2 ;;
    --token)        ENROLL_TOKEN="${2:?}"; shift 2 ;;
    --port)         UDP_PORT="${2:?}"; shift 2 ;;
    --portal-port)  PORTAL_PORT="${2:?}"; shift 2 ;;
    --name)         SERVER_NAME="${2:?}"; shift 2 ;;
    --admin-user)   ADMIN_USER="${2:?}"; shift 2 ;;
    --admin-pass)   ADMIN_PASS="${2:?}"; shift 2 ;;
    --brand)        BRAND_NAME="${2:?}"; shift 2 ;;
    --support-email) SUPPORT_EMAIL="${2:?}"; shift 2 ;;
    --source)       SRC_DIR="${2:?}"; shift 2 ;;
    --no-enroll)    ENROLL_TOKEN=""; shift ;;
    --yes|-y)       ASSUME_YES=1; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)              die "unknown argument: $1 (try --help)" ;;
  esac
done

PORTAL_URL="${PORTAL_URL%/}"
[[ $EUID -eq 0 ]] || die "run as root (curl ... | sudo bash, or sudo ./install.sh)"

if [[ -z "$ROLE" ]]; then
  if [[ $ASSUME_YES -eq 1 || ! -t 0 ]]; then
    ROLE="server"
  else
    cat <<'MENU'

  What should this machine be?

    1) UDP server only          (tunnel + clients + limits + accounting)
    2) Portal only              (web panel that manages servers over SSH)
    3) Both on this machine     (portal + server, managed locally)

MENU
    read -r -p "  Choose [1-3, default 1]: " answer
    case "${answer:-1}" in
      1) ROLE="server" ;; 2) ROLE="portal" ;; 3) ROLE="both" ;;
      *) die "invalid choice" ;;
    esac
  fi
fi
case "$ROLE" in
  server|portal|both) : ;;
  *) die "--role must be server, portal or both (got '$ROLE')" ;;
esac
[[ "$UDP_PORT" =~ ^[0-9]+$ ]] || die "--port must be a number"
[[ "$PORTAL_PORT" =~ ^[0-9]+$ ]] || die "--portal-port must be a number"

if [[ -n "$ENROLL_TOKEN" && -z "$PORTAL_URL" ]]; then
  die "--token needs --portal URL"
fi

[[ "$(uname -m)" == "x86_64" ]] || die "this build ships the x86_64 tunnel binary; got $(uname -m)"
if [[ -r /etc/os-release ]]; then . /etc/os-release; else die "no /etc/os-release - unsupported OS"; fi
case "${ID:-}" in
  ubuntu|debian) : ;;
  *) die "supported: Ubuntu 20.04+/Debian 11+ (got ${PRETTY_NAME:-unknown})" ;;
esac

export DEBIAN_FRONTEND=noninteractive
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

printf '\n%subootstrap %s%s   role=%s%s\n' "$C_INFO" "$BOOTSTRAP_VERSION" "$C_OFF" "$ROLE" "$C_OFF"

# =============================================================== source
resolve_source() {
  if [[ -n "$SRC_DIR" ]]; then
    [[ -f "$SRC_DIR/install.sh" ]] || die "--source $SRC_DIR does not look like this repo"
    SRC="$SRC_DIR"
    ok "using local checkout $SRC"
    return
  fi
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || echo "")"
  if [[ -n "$here" && -f "$here/install.sh" && -d "$here/portal" ]]; then
    SRC="$here"; ok "using local checkout $SRC"; return
  fi
  step "downloading the repo"
  local tb="$TMP/repo.tar.gz"
  curl -fsSL --retry 3 --max-time 180 "$REPO_URL/archive/refs/heads/main.tar.gz" -o "$tb" \
    || die "could not download $REPO_URL (pass --source DIR to install from a local checkout)"
  mkdir -p "$TMP/repo" && tar xzf "$tb" -C "$TMP/repo" --strip-components=1
  [[ -f "$TMP/repo/install.sh" ]] || die "downloaded archive is not this repo"
  SRC="$TMP/repo"
  ok "repo downloaded"
}

need_pkgs() { apt-get update -qq && apt-get install -y -qq --no-install-recommends "$@" >/dev/null; }

# =============================================================== server
install_server() {
  step "server: OS packages"
  need_pkgs curl ca-certificates iptables python3 iproute2 procps conntrack tar
  ok "packages ready"

  step "server: tunnel (udp-custom)"
  mkdir -p /root/udp
  local bin=/root/udp/udp-custom
  if [[ -x "$bin" ]] && head -c4 "$bin" | grep -q ELF; then
    ok "already installed, keeping it"
  else
    local got=0 src
    for src in "https://raw.githubusercontent.com/maddix123/UDP-Custom/main/bin/udp-custom-linux-amd64" \
               "${PORTAL_URL:+$PORTAL_URL/api/setup/udp-custom}"; do
      [[ -n "$src" ]] || continue
      if curl -fsSL --retry 2 --max-time 300 "$src" -o "$bin.part" 2>/dev/null && head -c4 "$bin.part" | grep -q ELF; then
        mv "$bin.part" "$bin"; got=1; break
      fi
      rm -f "$bin.part"
    done
    [[ $got -eq 1 ]] || die "could not download the tunnel binary"
    ok "tunnel installed ($(du -h "$bin" | cut -f1))"
  fi
  chmod 755 "$bin"

  if [[ -f /root/udp/config.json ]]; then
    ok "config.json present, keeping it"
  else
    cat > /root/udp/config.json <<JSON
{
  "listen": ":${UDP_PORT}",
  "stream_buffer": 33554432,
  "receive_buffer": 83886080,
  "auth": { "mode": "passwords" }
}
JSON
    ok "config.json written (listen :${UDP_PORT})"
  fi
  mkdir -p /etc/UDPCustom/expiration && chmod 700 /etc/UDPCustom /etc/UDPCustom/expiration

  step "server: agent, accounting, limiter"
  install -m 755 "$SRC/bin/udp-agent"     /usr/local/bin/udp-agent
  install -m 755 "$SRC/bin/udp-usage"     /usr/local/bin/udp-usage
  install -m 755 "$SRC/bin/udp-connlimit" /usr/local/bin/udp-connlimit
  ok "installed udp-agent, udp-usage, udp-connlimit"

  step "server: firewall"
  install -m 755 "$SRC/firewall.sh" /usr/local/sbin/udp-firewall.sh
  UDP_PORT="$UDP_PORT" /usr/local/sbin/udp-firewall.sh --port "$UDP_PORT" >/dev/null
  ok "UDP 1:65535 -> ${UDP_PORT} forwarded"

  step "server: services"
  local u
  for u in udp-custom udp-connlimit udp-firewall udp-usage-sync; do
    [[ -f "$SRC/systemd/$u.service" ]] && install -m 644 "$SRC/systemd/$u.service" "/etc/systemd/system/$u.service"
  done
  [[ -f "$SRC/systemd/udp-usage-sync.timer" ]] && install -m 644 "$SRC/systemd/udp-usage-sync.timer" /etc/systemd/system/udp-usage-sync.timer
  systemctl daemon-reload
  # enable *and restart*: on a re-run the running process would otherwise keep the old code in memory
  systemctl enable udp-firewall.service udp-custom.service udp-usage-sync.timer udp-connlimit.service >/dev/null 2>&1 || true
  systemctl restart udp-firewall.service  >/dev/null 2>&1 || true
  systemctl restart udp-custom.service    >/dev/null 2>&1 || true
  systemctl restart udp-usage-sync.timer  >/dev/null 2>&1 || true
  systemctl restart udp-connlimit.service >/dev/null 2>&1 || true
  sleep 3
  systemctl is-active --quiet udp-custom || die "udp-custom did not start: $(systemctl status udp-custom --no-pager -n 5 | tail -5)"
  ok "tunnel, limiter, firewall and accounting are running"

  step "server: self-check"
  local up=0 i
  for i in $(seq 1 10); do ss -lun 2>/dev/null | grep -q ":${UDP_PORT}\b" && { up=1; break; }; sleep 1; done
  [[ $up -eq 1 ]] || die "tunnel is not listening on UDP ${UDP_PORT}"
  ok "listening on UDP ${UDP_PORT}"
  [[ "$(/usr/local/bin/udp-agent ping 2>/dev/null | head -1)" == OK* ]] || warn "agent did not answer its own ping"
  iptables -S INPUT 2>/dev/null | head -2 | grep -q UDPLIMIT_IN || warn "limiter chain not first in INPUT yet (self-heals on the next tick)"
  ok "device + time limits armed"
}

# =============================================================== portal
install_node() {
  if command -v node >/dev/null 2>&1; then
    local major; major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    [[ "$major" -ge 18 ]] && { ok "node $(node -v) already present"; return; }
  fi
  step "portal: installing Node.js 20"
  curl -fsSL --max-time 120 https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1 \
    || die "could not reach deb.nodesource.com"
  apt-get install -y -qq nodejs >/dev/null || die "nodejs install failed"
  ok "node $(node -v)"
}

install_portal() {
  local dir=/opt/udp-portal
  [[ -d "$SRC/portal" ]] || die "portal sources missing from $SRC"

  install_node
  step "portal: files in $dir"
  mkdir -p "$dir" "$dir/keys" "$dir/setup"
  install -m 644 "$SRC/portal/server.js"    "$dir/server.js"
  install -m 644 "$SRC/portal/package.json" "$dir/package.json"
  rm -rf "$dir/frontend" && cp -r "$SRC/portal/frontend" "$dir/frontend"
  ok "application copied"

  step "portal: dependencies"
  ( cd "$dir" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 ) || die "npm install failed"
  ok "express, ssh2, nodemailer installed"

  step "portal: SSH key for managing servers"
  if [[ -f "$dir/keys/udp_portal_key" ]]; then
    ok "key already present"
  else
    ssh-keygen -t ed25519 -N "" -C "udp-portal@$(hostname)" -f "$dir/keys/udp_portal_key" -q
    chmod 600 "$dir/keys/udp_portal_key"
    ok "generated keys/udp_portal_key"
  fi

  step "portal: configuration"
  [[ -n "$ADMIN_PASS" ]] || ADMIN_PASS="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 16)"
  local secret; secret="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  if [[ -f "$dir/config.json" ]]; then
    ok "config.json already present, keeping it (password unchanged)"
  else
    python3 - "$dir/config.json" "$ADMIN_USER" "$ADMIN_PASS" "$secret" "$PORTAL_PORT" "$BRAND_NAME" "$SUPPORT_EMAIL" <<'PY'
import json, sys
path, user, pw, secret, port, brand, support = sys.argv[1:8]
cfg = {
    "admin_user": user,
    "admin_password": pw,
    "session_secret": secret,
    "port": int(port),
    "brand": {"name": brand, "support_email": support},
    "smtp": {"host": "", "port": 587, "secure": False, "user": "", "pass": ""},
    "admin_emails": [],
}
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
PY
    chmod 600 "$dir/config.json"
    ok "config.json written (0600)"
  fi

  step "portal: server registry"
  if [[ -f "$dir/udp-servers.json" ]]; then
    ok "udp-servers.json already present, keeping it"
  else
    if [[ "$ROLE" == "both" ]]; then
      cat > "$dir/udp-servers.json" <<JSON
{
  "servers": [
    {
      "id": "local",
      "name": "This server",
      "local": true,
      "username": "root",
      "enabled": true
    }
  ],
  "pending": []
}
JSON
      ok "this machine registered as the 'local' server"
    else
      printf '{"servers":[],"pending":[]}\n' > "$dir/udp-servers.json"
      ok "empty registry - link servers from the portal"
    fi
  fi

  step "portal: payload for new servers"
  install -m 755 "$SRC/install.sh" "$dir/setup/install.sh"
  tar czf "$dir/setup/bundle.tar.gz" -C "$SRC" bin systemd firewall.sh config 2>/dev/null || \
    tar czf "$dir/setup/bundle.tar.gz" -C "$SRC" bin systemd firewall.sh
  if [[ ! -s "$dir/setup/udp-custom" ]]; then
    curl -fsSL --max-time 300 "https://raw.githubusercontent.com/maddix123/UDP-Custom/main/bin/udp-custom-linux-amd64" \
      -o "$dir/setup/udp-custom" 2>/dev/null || warn "could not mirror the tunnel binary (new servers will fetch it from GitHub)"
    [[ -s "$dir/setup/udp-custom" ]] && chmod 644 "$dir/setup/udp-custom"
  fi
  ok "install.sh, bundle and mirror in place"

  step "portal: service"
  cat > /etc/systemd/system/udp-portal.service <<UNIT
[Unit]
Description=UDP web portal
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$dir
Environment=NODE_ENV=production
Environment=PORT=$PORTAL_PORT
ExecStart=/usr/bin/env node $dir/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable udp-portal.service >/dev/null 2>&1 || true
  systemctl restart udp-portal.service >/dev/null 2>&1 || true
  sleep 4
  systemctl is-active --quiet udp-portal || die "portal did not start: $(journalctl -u udp-portal -n 8 --no-pager -o cat | tail -6)"
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:${PORTAL_PORT}/login" || true)"
  [[ "$code" == "200" ]] || die "portal is running but /login returned $code"
  ok "portal answering on port ${PORTAL_PORT}"
}

# =============================================================== enroll
enroll_if_asked() {
  [[ -n "$ENROLL_TOKEN" ]] || return 0
  step "linking this server to $PORTAL_URL"

  local ip; ip="$(curl -fsS --max-time 10 https://api.ipify.org 2>/dev/null || true)"
  [[ -n "$ip" ]] || ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
  [[ -n "$ip" ]] || die "could not determine the public IPv4 of this box"
  SERVER_NAME="${SERVER_NAME:-UDP Server $ip}"

  local payload; payload="$(python3 - "$ENROLL_TOKEN" "$SERVER_NAME" "$ip" "$UDP_PORT" "$BOOTSTRAP_VERSION" <<'PY'
import json, socket, sys
token, name, host, port, version = sys.argv[1:6]
print(json.dumps({"token": token, "name": name, "host": host, "udp_port": int(port),
                  "version": version, "hostname": socket.gethostname(), "ssh_port": 22}))
PY
)"
  local resp="" attempt
  for attempt in 1 2 3; do
    if resp="$(curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' -d "$payload" \
         "$PORTAL_URL/api/servers/enroll" 2>/dev/null)"; then break; fi
    resp=""; warn "enrollment attempt $attempt failed, retrying"; sleep 3
  done
  [[ -n "$resp" ]] || die "the portal did not answer (is $PORTAL_URL reachable from here?)"
  echo "$resp" | grep -q '"ok":true' || die "portal refused the enrollment: $resp"

  local id; id="$(echo "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')"
  mkdir -p /etc/udp-agent
  printf '{"server_id":"%s","portal":"%s","enrolled_at":%s,"version":"%s"}\n' \
    "$id" "$PORTAL_URL" "$(date +%s)" "$BOOTSTRAP_VERSION" > /etc/udp-agent/server.json
  ok "linked as $id"
}

# =============================================================== run
resolve_source

case "$ROLE" in
  server) install_server ;;
  portal) install_portal ;;
  both)   install_server; install_portal ;;
esac

if [[ "$ROLE" != "portal" ]]; then
  enroll_if_asked
fi

# ---------------------------------------------------------------- summary
printf '\n%sdone%s\n' "$C_OK" "$C_OFF"
if [[ "$ROLE" != "portal" ]]; then
  printf '  role      : %s\n' "$ROLE"
  printf '  udp port  : %s\n' "$UDP_PORT"
  printf '  client id : <any-name>:<password>@%s:1-65535\n' "$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || echo '<server-ip>')"
fi
if [[ "$ROLE" != "server" ]]; then
  ip_now="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
  printf '  portal    : http://%s:%s\n' "${ip_now:-<server-ip>}" "$PORTAL_PORT"
  printf '  login     : %s / %s\n' "$ADMIN_USER" "$ADMIN_PASS"
  [[ -f /opt/udp-portal/config.json ]] && printf '  %schange that password in /opt/udp-portal/config.json and restart udp-portal%s\n' "$C_DIM" "$C_OFF"
  printf '  portal SSH key to authorise on new servers:\n    %s\n' "$(cat /opt/udp-portal/keys/udp_portal_key.pub 2>/dev/null || echo '(missing)')"
fi
printf '\n'
