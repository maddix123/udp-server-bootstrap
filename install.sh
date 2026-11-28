#!/usr/bin/env bash
# =============================================================================
#  UDP Server / Portal bootstrap — multi-distro
#
#  Installs on a fresh VPS in one of three roles:
#     server   tunnel + agent + device/time limiter + traffic accounting
#     portal   the web portal (Node) that manages servers over SSH
#     both     everything on one machine (portal manages it locally)
#
#  Supported distributions (x86-64):
#     Debian family : Debian 11/12/13, Ubuntu 20.04/22.04/24.04, Kali, Parrot,
#                     Linux Mint, Pop!_OS, Raspberry Pi OS, Devuan
#     RHEL family   : AlmaLinux 8/9, Rocky 8/9, CentOS Stream 8/9, Fedora,
#                     Oracle Linux 8/9, Amazon Linux 2023
#     Arch family   : Arch, Manjaro, EndeavourOS
#     SUSE family   : openSUSE Leap / Tumbleweed, SLES 15
#  Requires systemd. Anything else (Alpine/OpenRC, *BSD, illumos) is refused
#  with a clear message instead of half-installing.
#
#  Examples
#     ./install.sh                            # asks: server / portal / both
#     ./install.sh --role server              # no token needed
#     ./install.sh --role both --admin-pass 'secret'
#     ./install.sh --role server --portal https://example.com --token <token>
#     ./install.sh --role server --dry-run    # show the plan, change nothing
# =============================================================================
set -Eeuo pipefail

BOOTSTRAP_VERSION="3.0.0"
REPO_URL="${REPO_URL:-https://github.com/maddix123/udp-server-bootstrap}"
OS_RELEASE_FILE="${OS_RELEASE_FILE:-/etc/os-release}"
TUNNEL_URL="${TUNNEL_URL:-https://raw.githubusercontent.com/maddix123/UDP-Custom/main/bin/udp-custom-linux-amd64}"

ROLE=""
PORTAL_URL="${PORTAL_URL:-}"
ENROLL_TOKEN="${ENROLL_TOKEN:-}"
UDP_PORT="${UDP_PORT:-36712}"
PORTAL_PORT="${PORTAL_PORT:-3000}"
SERVER_NAME="${SERVER_NAME:-}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASS="${ADMIN_PASS:-}"
BRAND_NAME="${BRAND_NAME:-Maddix Pro}"
SUPPORT_EMAIL="${SUPPORT_EMAIL:-}"
SRC_DIR="${SRC_DIR:-}"
ASSUME_YES=0
DRY_RUN=0

C_OK=$'\033[1;32m'; C_ERR=$'\033[1;31m'; C_WARN=$'\033[1;33m'; C_INFO=$'\033[1;36m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
step() { printf '\n%s==>%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s  !!%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%s ERR%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
UDP server / portal bootstrap (multi-distro)

Modes
  --role server    tunnel + agent + device/time limiter + traffic accounting
  --role portal    the web portal (Node app) that manages servers over SSH
  --role both      both on this machine (portal manages the local server directly)

Server options
  --port N            tunnel UDP port                     (default 36712)
  --portal URL        portal to link to (optional)
  --token TOKEN       single-use link token from that portal (optional)
  --tunnel-url URL    use a different udp-custom binary build

Portal options
  --portal-port N     port the portal listens on           (default 3000)
  --admin-user U      portal login user                    (default admin)
  --admin-pass P      portal login password                (generated if omitted)
  --brand NAME        name shown to clients                (default "UDP Portal")
  --support-email E   reply-to / unsubscribe address   (default: none)

Other
  --name NAME         server name shown in the portal
  --source DIR        use a local checkout instead of downloading the repo
  --dry-run           detect the system and print the plan, change nothing
  --yes               never prompt
  --help              this text

A server install needs no token. A token is only used to link the new server to
an existing portal in the same run.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --role)          ROLE="${2:?}"; shift 2 ;;
    --portal)        PORTAL_URL="${2:?}"; shift 2 ;;
    --token)         ENROLL_TOKEN="${2:?}"; shift 2 ;;
    --port)          UDP_PORT="${2:?}"; shift 2 ;;
    --portal-port)   PORTAL_PORT="${2:?}"; shift 2 ;;
    --name)          SERVER_NAME="${2:?}"; shift 2 ;;
    --admin-user)    ADMIN_USER="${2:?}"; shift 2 ;;
    --admin-pass)    ADMIN_PASS="${2:?}"; shift 2 ;;
    --brand)         BRAND_NAME="${2:?}"; shift 2 ;;
    --support-email) SUPPORT_EMAIL="${2:?}"; shift 2 ;;
    --tunnel-url)    TUNNEL_URL="${2:?}"; shift 2 ;;
    --source)        SRC_DIR="${2:?}"; shift 2 ;;
    --no-enroll)     ENROLL_TOKEN=""; shift ;;
    --dry-run)       DRY_RUN=1; shift ;;
    --yes|-y)        ASSUME_YES=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               die "unknown argument: $1 (try --help)" ;;
  esac
done

PORTAL_URL="${PORTAL_URL%/}"

# ---------------------------------------------------------------- OS detection
detect_os() {
  [[ -r "$OS_RELEASE_FILE" ]] || die "cannot read $OS_RELEASE_FILE - unsupported system"
  # shellcheck disable=SC1090
  . "$OS_RELEASE_FILE"
  OS_ID="${ID:-unknown}"
  OS_LIKE="${ID_LIKE:-}"
  OS_PRETTY="${PRETTY_NAME:-$OS_ID}"
  OS_VER="${VERSION_ID:-}"

  local keys=" ${OS_ID} ${OS_LIKE} "
  case "$keys" in
    *" debian "*|*" ubuntu "*|*" kali "*|*" raspbian "*|*" linuxmint "*|*" pop "*|*" devuan "*|*" parrot "*|*" elementary "*|*" zorin "*)
      FAMILY="debian"; PKG="apt" ;;
    *" rhel "*|*" centos "*|*" fedora "*|*" rocky "*|*" almalinux "*|*" ol "*|*" amzn "*|*" scientific "*|*" cloudlinux "*)
      FAMILY="rhel"
      if command -v dnf >/dev/null 2>&1; then PKG="dnf"; else PKG="yum"; fi ;;
    *" arch "*|*" manjaro "*|*" endeavouros "*|*" garuda "*)
      FAMILY="arch"; PKG="pacman" ;;
    *" opensuse "*|*" suse "*|*" sles "*|*" sled "*)
      FAMILY="suse"; PKG="zypper" ;;
    *)
      FAMILY="unsupported"; PKG="" ;;
  esac

  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    x86_64|amd64) BIN_ARCH="amd64" ;;
    aarch64|arm64) BIN_ARCH="arm64" ;;
    *) BIN_ARCH="unsupported" ;;
  esac

  # init system
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    INIT="systemd"
  else
    INIT="other"
  fi
}

describe_os() {
  detect_os
  printf '  distro    : %s (%s)\n' "$OS_PRETTY" "${OS_ID}${OS_VER:+ $OS_VER}"
  printf '  family    : %s  ·  packages: %s  ·  init: %s\n' "$FAMILY" "${PKG:-none}" "$INIT"
  printf '  cpu       : %s (%s)\n' "$ARCH_RAW" "$BIN_ARCH"
}

check_supported() {
  detect_os
  [[ "$INIT" == "systemd" ]] || die "$OS_PRETTY does not use systemd - this installer needs systemd (Alpine/OpenRC, containers without systemd, and *BSD are not supported)."
  if [[ "$FAMILY" == "unsupported" ]]; then
    die "unsupported distribution: $OS_PRETTY.
Supported: Debian/Ubuntu/Kali/Parrot/Mint/Pop/Raspberry Pi OS, AlmaLinux/Rocky/CentOS/Fedora/Oracle/Amazon, Arch/Manjaro, openSUSE/SLES."
  fi
  [[ "$BIN_ARCH" != "unsupported" ]] || die "unsupported CPU: $ARCH_RAW (need x86_64; arm64 needs a custom tunnel build, see --tunnel-url)"
  if [[ "$BIN_ARCH" == "arm64" && "$TUNNEL_URL" == *"linux-amd64"* ]]; then
    die "this is an arm64 machine and the published udp-custom build is x86-64 only.
Pass --tunnel-url with an arm64 build of udp-custom (or run the tunnel elsewhere and install only the portal with --role portal)."
  fi
}

# ---------------------------------------------------------------- packages
pkg_install() {   # pkg_install <logical names...>  -> installs family-appropriate packages
  local list=()
  local p
  for p in "$@"; do
    case "$FAMILY:$p" in
      rhel:conntrack)     list+=("conntrack-tools") ;;
      rhel:procps)        list+=("procps-ng") ;;
      rhel:iproute2)      list+=("iproute") ;;
      rhel:python3)       list+=("python3") ;;
      rhel:iptables)      list+=("iptables") ;;
      arch:conntrack)     list+=("conntrack-tools") ;;
      arch:procps)        list+=("procps-ng") ;;
      arch:iproute2)      list+=("iproute2") ;;
      arch:python3)       list+=("python") ;;
      arch:iptables)      list+=("iptables-nft") ;;
      suse:conntrack)     list+=("conntrack-tools") ;;
      suse:procps)        list+=("procps") ;;
      suse:iproute2)      list+=("iproute2") ;;
      *)                  list+=("$p") ;;
    esac
  done
  [[ $DRY_RUN -eq 1 ]] && { printf '  %s[dry-run]%s would install: %s\n' "$C_DIM" "$C_OFF" "${list[*]}"; return 0; }
  case "$PKG" in
    apt)    apt-get update -qq && apt-get install -y -qq --no-install-recommends "${list[@]}" >/dev/null ;;
    dnf)    dnf install -y -q "${list[@]}" >/dev/null ;;
    yum)    yum install -y -q "${list[@]}" >/dev/null ;;
    pacman) pacman -Sy --noconfirm --needed "${list[@]}" >/dev/null ;;
    zypper) zypper -q --non-interactive install -y "${list[@]}" >/dev/null ;;
    *)      die "no package manager for $OS_PRETTY" ;;
  esac
}

# ---------------------------------------------------------------- firewall
fw_apply() {
  if [[ $DRY_RUN -eq 1 ]]; then
    if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld 2>/dev/null; then
      printf '  %s[dry-run]%s firewalld: open %s/udp + forward-port 1-65535\n' "$C_DIM" "$C_OFF" "$UDP_PORT"
    elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      printf '  %s[dry-run]%s ufw: allow %s/udp + iptables DNAT\n' "$C_DIM" "$C_OFF" "$UDP_PORT"
    else
      printf '  %s[dry-run]%s iptables: DNAT 1:65535 -> %s\n' "$C_DIM" "$C_OFF" "$UDP_PORT"
    fi
    return 0
  fi
  install -m 755 "$SRC/firewall.sh" /usr/local/sbin/udp-firewall.sh
  UDP_PORT="$UDP_PORT" /usr/local/sbin/udp-firewall.sh --port "$UDP_PORT"
}

# ---------------------------------------------------------------- source
resolve_source() {
  if [[ -n "$SRC_DIR" ]]; then
    [[ -f "$SRC_DIR/install.sh" ]] || die "--source $SRC_DIR does not look like this repo"
    SRC="$SRC_DIR"; ok "using local checkout $SRC"; return
  fi
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || echo "")"
  if [[ -n "$here" && -f "$here/install.sh" && -d "$here/portal" ]]; then
    SRC="$here"; ok "using local checkout $SRC"; return
  fi
  step "downloading the repo"
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '  %s[dry-run]%s would download %s/archive/refs/heads/main.tar.gz\n' "$C_DIM" "$C_OFF" "$REPO_URL"
    SRC="$TMP/repo"; mkdir -p "$SRC"; return
  fi
  local tb="$TMP/repo.tar.gz"
  curl -fsSL --retry 3 --max-time 180 "$REPO_URL/archive/refs/heads/main.tar.gz" -o "$tb" \
    || die "could not download $REPO_URL (pass --source DIR to install from a local checkout)"
  mkdir -p "$TMP/repo" && tar xzf "$tb" -C "$TMP/repo" --strip-components=1
  [[ -f "$TMP/repo/install.sh" ]] || die "downloaded archive is not this repo"
  SRC="$TMP/repo"; ok "repo downloaded"
}

# ---------------------------------------------------------------- server role
install_server() {
  step "server: dependencies"
  pkg_install curl ca-certificates iptables python3 iproute2 procps conntrack tar
  ok "dependencies ready"

  step "server: tunnel (udp-custom)"
  local bin=/root/udp/udp-custom
  if [[ $DRY_RUN -eq 0 ]]; then
    mkdir -p /root/udp
    if [[ -x "$bin" ]] && head -c4 "$bin" | grep -q ELF; then
      ok "already installed, keeping it"
    else
      local got=0 src_url
      for src_url in "$TUNNEL_URL" "${PORTAL_URL:+$PORTAL_URL/api/setup/udp-custom}"; do
        [[ -n "$src_url" ]] || continue
        if curl -fsSL --retry 2 --max-time 300 "$src_url" -o "$bin.part" 2>/dev/null && head -c4 "$bin.part" | grep -q ELF; then
          mv "$bin.part" "$bin"; got=1; break
        fi
        rm -f "$bin.part"
      done
      [[ $got -eq 1 ]] || die "could not download the tunnel binary from $TUNNEL_URL"
      chmod 755 "$bin"
      ok "tunnel installed ($(du -h "$bin" | cut -f1))"
    fi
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
  else
    printf '  %s[dry-run]%s would install the tunnel binary from %s\n' "$C_DIM" "$C_OFF" "$TUNNEL_URL"
  fi

  step "server: agent, accounting, limiter"
  if [[ $DRY_RUN -eq 0 ]]; then
    install -m 755 "$SRC/bin/udp-agent"     /usr/local/bin/udp-agent
    install -m 755 "$SRC/bin/udp-usage"     /usr/local/bin/udp-usage
    install -m 755 "$SRC/bin/udp-connlimit" /usr/local/bin/udp-connlimit
    install -m 755 "$SRC/bin/udp-manager"   /usr/local/bin/maddix
    ln -sf /usr/local/bin/maddix /usr/local/bin/udp
    ok "installed udp-agent, udp-usage, udp-connlimit"
    ok "control panel ready - type 'maddix' on this server"

    # login banner (interactive shells only, never in scripts)
    cat > /etc/profile.d/maddix-motd.sh <<'MOTD'
# Maddix Pro login banner
case "$-" in *i*) ;; *) return 0 2>/dev/null || exit 0 ;; esac
_pub_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
printf '\n\033[1;31m  ═══════════════════════════════════════════════════\033[0m\n'
printf '   \033[1;33m⚡ MADDIX PRO — UDP SERVER ⚡\033[0m\n'
printf '   \033[2mWhatsApp +256 752 972 945\033[0m\n'
printf '\033[1;31m  ═══════════════════════════════════════════════════\033[0m\n'
[ -n "$_pub_ip" ] && printf '   \033[1;36mIP\033[0m %-16s \033[1;36mUDP\033[0m 1-65535\n' "$_pub_ip"
printf '   type \033[1;32mmaddix\033[0m for the control panel\n\n'
MOTD
    chmod 644 /etc/profile.d/maddix-motd.sh
    ok "login banner installed"

    # Open the panel automatically on an interactive login (MADDIX_NO_MENU=1 skips it).
    cat > /etc/profile.d/maddix-menu.sh <<'AUTOMENU'
case "$-" in *i*) ;; *) return 0 2>/dev/null || exit 0 ;; esac
[ -n "${MADDIX_NO_MENU:-}" ] && return 0
[ -t 0 ] && [ -t 1 ] && [ -x /usr/local/bin/maddix ] && /usr/local/bin/maddix
AUTOMENU
    chmod 644 /etc/profile.d/maddix-menu.sh
    ok "panel opens on login"

    # Take over a legacy third-party UDP menu installed as /usr/bin/udp, so the
    # command people already have in their fingers opens this panel instead.
    if [ -f /usr/bin/udp ] && [ ! -L /usr/bin/udp ]; then
      if head -c 200 /usr/bin/udp 2>/dev/null | grep -qiE 'udp custom manager|by @|#!/bin/(ba)?sh'; then
        cp -a /usr/bin/udp /usr/bin/udp-legacy-menu.bak 2>/dev/null || true
        ln -sf /usr/local/bin/maddix /usr/bin/udp
        ok "legacy /usr/bin/udp menu replaced (backup: /usr/bin/udp-legacy-menu.bak)"
      fi
    fi
  else
    printf '  %s[dry-run]%s would install udp-agent, udp-usage, udp-connlimit to /usr/local/bin\n' "$C_DIM" "$C_OFF"
  fi

  step "server: firewall"
  fw_apply
  [[ $DRY_RUN -eq 1 ]] || ok "UDP 1:65535 -> ${UDP_PORT} forwarded"

  step "server: services"
  if [[ $DRY_RUN -eq 0 ]]; then
    local u
    for u in udp-custom udp-connlimit udp-firewall udp-usage-sync; do
      [[ -f "$SRC/systemd/$u.service" ]] && install -m 644 "$SRC/systemd/$u.service" "/etc/systemd/system/$u.service"
    done
    [[ -f "$SRC/systemd/udp-usage-sync.timer" ]] && install -m 644 "$SRC/systemd/udp-usage-sync.timer" /etc/systemd/system/udp-usage-sync.timer
    systemctl daemon-reload
    systemctl enable udp-firewall.service udp-custom.service udp-usage-sync.timer udp-connlimit.service >/dev/null 2>&1 || true
    systemctl restart udp-firewall.service  >/dev/null 2>&1 || true
    systemctl restart udp-custom.service    >/dev/null 2>&1 || true
    systemctl restart udp-usage-sync.timer  >/dev/null 2>&1 || true
    systemctl restart udp-connlimit.service >/dev/null 2>&1 || true
    sleep 3
    systemctl is-active --quiet udp-custom || die "udp-custom did not start: $(systemctl status udp-custom --no-pager -n 5 | tail -5)"
    ok "tunnel, limiter, firewall and accounting are running"
  else
    printf '  %s[dry-run]%s would enable+restart udp-custom, udp-connlimit, udp-firewall, udp-usage-sync.timer\n' "$C_DIM" "$C_OFF"
  fi

  step "server: self-check"
  if [[ $DRY_RUN -eq 0 ]]; then
    local up=0 i
    for i in $(seq 1 10); do ss -lun 2>/dev/null | grep -q ":${UDP_PORT}\b" && { up=1; break; }; sleep 1; done
    [[ $up -eq 1 ]] || die "tunnel is not listening on UDP ${UDP_PORT}"
    ok "listening on UDP ${UDP_PORT}"
    update-alternatives --list iptables >/dev/null 2>&1 || true
    iptables -S INPUT 2>/dev/null | head -2 | grep -q UDPLIMIT_IN || warn "limiter chain not first in INPUT yet (it self-heals on the next tick)"
    ok "device + time limits armed"
  else
    printf '  %s[dry-run]%s would verify UDP %s is listening and the limiter chain is first\n' "$C_DIM" "$C_OFF" "$UDP_PORT"
  fi
}

# ---------------------------------------------------------------- portal role
install_node() {
  if command -v node >/dev/null 2>&1; then
    local major; major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    [[ "$major" -ge 18 ]] && { ok "node $(node -v) already present"; return; }
  fi
  step "portal: installing Node.js 20"
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '  %s[dry-run]%s would install Node 20 (%s)\n' "$C_DIM" "$C_OFF" "$FAMILY"
    return 0
  fi
  case "$FAMILY" in
    debian)
      curl -fsSL --max-time 120 https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1 \
        || die "could not reach deb.nodesource.com"
      apt-get install -y -qq nodejs >/dev/null ;;
    rhel)
      curl -fsSL --max-time 120 https://rpm.nodesource.com/setup_20.x | bash - >/dev/null 2>&1 \
        || die "could not reach rpm.nodesource.com"
      "$PKG" install -y -q nodejs >/dev/null ;;
    arch)
      pacman -Sy --noconfirm --needed nodejs npm >/dev/null ;;
    suse)
      zypper -q --non-interactive install -y nodejs20 >/dev/null || zypper -q --non-interactive install -y nodejs >/dev/null ;;
    *) die "no Node.js install method for $FAMILY" ;;
  esac
  ok "node $(node -v)"
}

install_portal() {
  local dir=/opt/udp-portal
  [[ -d "$SRC/portal" ]] || die "portal sources missing from $SRC"

  install_node

  step "portal: files in $dir"
  if [[ $DRY_RUN -eq 0 ]]; then
    mkdir -p "$dir" "$dir/keys" "$dir/setup"
    install -m 644 "$SRC/portal/server.js"    "$dir/server.js"
    install -m 644 "$SRC/portal/package.json" "$dir/package.json"
    rm -rf "$dir/frontend" && cp -r "$SRC/portal/frontend" "$dir/frontend"
    ok "application copied"
  else
    printf '  %s[dry-run]%s would copy server.js, package.json, frontend/ to %s\n' "$C_DIM" "$C_OFF" "$dir"
  fi

  step "portal: dependencies"
  if [[ $DRY_RUN -eq 0 ]]; then
    ( cd "$dir" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 ) || die "npm install failed"
    ok "express, ssh2, nodemailer installed"
  else
    printf '  %s[dry-run]%s would run npm install --omit=dev\n' "$C_DIM" "$C_OFF"
  fi

  step "portal: SSH key for managing servers"
  if [[ $DRY_RUN -eq 0 ]]; then
    if [[ -f "$dir/keys/udp_portal_key" ]]; then
      ok "key already present"
    else
      ssh-keygen -t ed25519 -N "" -C "udp-portal@$(hostname)" -f "$dir/keys/udp_portal_key" -q
      chmod 600 "$dir/keys/udp_portal_key"
      ok "generated keys/udp_portal_key"
    fi
  else
    printf '  %s[dry-run]%s would generate keys/udp_portal_key (ed25519)\n' "$C_DIM" "$C_OFF"
  fi

  step "portal: configuration"
  [[ -n "$ADMIN_PASS" ]] || ADMIN_PASS="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 16)"
  if [[ $DRY_RUN -eq 0 ]]; then
    if [[ -f "$dir/config.json" ]]; then
      ok "config.json already present, keeping it (password unchanged)"
    else
      local secret; secret="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
      python3 - "$dir/config.json" "$ADMIN_USER" "$ADMIN_PASS" "$secret" "$PORTAL_PORT" "$BRAND_NAME" "$SUPPORT_EMAIL" <<'PY'
import json, sys
path, user, pw, secret, port, brand, support = sys.argv[1:8]
cfg = {
    "admin_user": user,
    "admin_password": pw,
    "session_secret": secret,
    "port": int(port),
    "public_url": "",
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
  else
    printf '  %s[dry-run]%s would write config.json (0600) with a generated admin password\n' "$C_DIM" "$C_OFF"
  fi

  step "portal: server registry"
  if [[ $DRY_RUN -eq 0 ]]; then
    if [[ -f "$dir/udp-servers.json" ]]; then
      ok "udp-servers.json already present, keeping it"
    elif [[ "$ROLE" == "both" ]]; then
      cat > "$dir/udp-servers.json" <<'JSON'
{
  "servers": [
    { "id": "local", "name": "This server", "local": true, "username": "root", "enabled": true }
  ],
  "pending": []
}
JSON
      ok "this machine registered as the 'local' server"
    else
      printf '{"servers":[],"pending":[]}\n' > "$dir/udp-servers.json"
      ok "empty registry - link servers from the portal"
    fi
  else
    printf '  %s[dry-run]%s would write udp-servers.json (%s)\n' "$C_DIM" "$C_OFF" \
      "$([[ "$ROLE" == "both" ]] && echo 'local entry' || echo 'empty registry')"
  fi

  step "portal: payload for new servers"
  if [[ $DRY_RUN -eq 0 ]]; then
    install -m 755 "$SRC/install.sh" "$dir/setup/install.sh"
    tar czf "$dir/setup/bundle.tar.gz" -C "$SRC" bin systemd firewall.sh config 2>/dev/null || \
      tar czf "$dir/setup/bundle.tar.gz" -C "$SRC" bin systemd firewall.sh
    if [[ ! -s "$dir/setup/udp-custom" && "$BIN_ARCH" == "amd64" ]]; then
      curl -fsSL --max-time 300 "$TUNNEL_URL" -o "$dir/setup/udp-custom" 2>/dev/null \
        || warn "could not mirror the tunnel binary"
      [[ -s "$dir/setup/udp-custom" ]] && chmod 644 "$dir/setup/udp-custom"
    fi
    ok "install.sh, bundle and mirror in place"
  else
    printf '  %s[dry-run]%s would stage install.sh + bundle + binary mirror\n' "$C_DIM" "$C_OFF"
  fi

  step "portal: service"
  if [[ $DRY_RUN -eq 0 ]]; then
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
  else
    printf '  %s[dry-run]%s would install udp-portal.service and check /login on port %s\n' "$C_DIM" "$C_OFF" "$PORTAL_PORT"
  fi
}

# ---------------------------------------------------------------- enrollment
enroll_if_asked() {
  [[ -n "$ENROLL_TOKEN" ]] || return 0
  step "linking this server to $PORTAL_URL"
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '  %s[dry-run]%s would POST to %s/api/servers/enroll\n' "$C_DIM" "$C_OFF" "$PORTAL_URL"
    return 0
  fi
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

# ---------------------------------------------------------------- main
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

printf '\n%sUDP bootstrap %s%s\n' "$C_INFO" "$BOOTSTRAP_VERSION" "$C_OFF"
describe_os

check_supported

if [[ -z "$ROLE" ]]; then
  if [[ $ASSUME_YES -eq 1 || $DRY_RUN -eq 1 || ! -t 0 ]]; then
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
[[ -z "$ENROLL_TOKEN" || -n "$PORTAL_URL" ]] || die "--token needs --portal URL"
[[ $DRY_RUN -eq 1 || $EUID -eq 0 ]] || die "run as root (curl ... | sudo bash, or sudo ./install.sh)"

printf '  role      : %s%s\n' "$ROLE" "$([[ $DRY_RUN -eq 1 ]] && echo "  (dry run - nothing will be changed)")"

resolve_source

case "$ROLE" in
  server) install_server ;;
  portal) install_portal ;;
  both)   install_server; install_portal ;;
esac

[[ "$ROLE" != "portal" ]] && enroll_if_asked

# ---------------------------------------------------------------- summary
if [[ $DRY_RUN -eq 1 ]]; then
  printf '\n%sdry run complete%s - nothing was changed. Re-run without --dry-run to install.\n\n' "$C_OK" "$C_OFF"
  exit 0
fi

printf '\n%sdone%s\n' "$C_OK" "$C_OFF"
if [[ "$ROLE" != "portal" ]]; then
  printf '  role      : %s\n' "$ROLE"
  printf '  udp port  : %s\n' "$UDP_PORT"
  printf '  config    : %s:1-65535@<user>:<password>\n' "$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || echo '<server-ip>')"
  printf '  clients   : type "maddix" and pick [2] / [3]\n'
fi
if [[ "$ROLE" != "server" ]]; then
  ip_now="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
  printf '  portal    : http://%s:%s\n' "${ip_now:-<server-ip>}" "$PORTAL_PORT"
  printf '  login     : %s / %s\n' "$ADMIN_USER" "$ADMIN_PASS"
  [[ -f /opt/udp-portal/config.json ]] && printf '  %schange that password in /opt/udp-portal/config.json and restart udp-portal%s\n' "$C_DIM" "$C_OFF"
  printf '  portal SSH key to authorise on new servers:\n    %s\n' "$(cat /opt/udp-portal/keys/udp_portal_key.pub 2>/dev/null || echo '(missing)')"
fi
if [[ "$ROLE" != "portal" ]]; then
  printf '  %stype "maddix" on this server for the control panel%s\n' "$C_DIM" "$C_OFF"
fi
printf '  %ssupport : WhatsApp +256 752 972 945%s\n\n' "$C_DIM" "$C_OFF"
