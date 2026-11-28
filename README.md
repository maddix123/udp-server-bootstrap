# UDP Server Bootstrap

One-command setup for a **UDP tunnel server** (udp-custom) that plugs itself into the
[udp.mods99.com](https://udp.mods99.com) portal — clients, device limits, time limits and
traffic accounting included.

```bash
curl -fsSL 'https://udp.mods99.com/api/setup/install.sh' \
  | PORTAL_URL='https://udp.mods99.com' ENROLL_TOKEN='<token from the portal>' bash
```

Get the token from the portal: **Servers & Deployment → ➕ Link a new server**. The command is
single-use and expires after 24 hours.

## What it installs

| Piece | Path | What it does |
|---|---|---|
| `udp-custom` | `/root/udp/udp-custom` | the tunnel itself (static x86-64, listens on UDP 36712) |
| `udp-agent` | `/usr/local/bin/udp-agent` | creates/renews/blocks client accounts; driven by the portal over SSH |
| `udp-usage` | `/usr/local/bin/udp-usage` | per-client traffic accounting into `/var/lib/udp-usage/state.json` |
| `udp-connlimit` | `/usr/local/bin/udp-connlimit` | per-account device limit + expiry enforcement |
| firewall | `/usr/local/sbin/udp-firewall.sh` | DNAT `1:65535 → 36712`, accounting chains |
| services | `udp-custom`, `udp-connlimit`, `udp-firewall`, `udp-usage-sync.timer` | all enabled at boot |

Clients are created as system users whose GECOS field carries the device limit, so the portal can
manage them over plain SSH without exposing any API on the server.

## Requirements

* Ubuntu 20.04 / 22.04 / 24.04 or Debian 11+ (x86-64)
* root access (the script is normally run as `curl … | bash` straight after a fresh install)
* outbound HTTPS to the portal, and the portal able to reach **TCP 22** on the server

## Manual run

```bash
git clone https://github.com/maddix123/udp-server-bootstrap.git
cd udp-server-bootstrap
sudo ./install.sh --portal https://udp.mods99.com --token <token> \
                  --name "Server 3 (US East)" --port 36712
```

Flags: `--portal`, `--token`, `--name`, `--port`, `--no-enroll`, `--help`.
Every flag also has an environment variable (`PORTAL_URL`, `ENROLL_TOKEN`, `SERVER_NAME`, `UDP_PORT`).

`--no-enroll` installs everything but skips registration — useful for a rebuild of an existing box.

## What it deliberately does *not* do

* it never touches `/root/udp/config.json` if one already exists (a re-run won't reset tuned buffers)
* it never deletes client accounts or limiter state
* it does not open SSH to passwords — the portal key is the only credential added

## After a reboot

`udp-firewall.service` re-applies the DNAT rule, `udp-custom` and `udp-connlimit` start on their own,
and the usage timer resumes folding counters every minute. No manual step.

## Troubleshooting

```bash
systemctl status udp-custom udp-connlimit           # services
ss -lunp | grep 36712                               # listener
iptables -S INPUT | head -3                         # UDPLIMIT_IN must be first
iptables -t nat -S PREROUTING | head -3             # DNAT 1:65535 -> 36712
/usr/local/bin/udp-agent list                       # accounts (limit is in the GECOS field)
tail -f /var/log/syslog | grep udp                  # or: journalctl -u udp-custom -f
```

If the portal shows the server as **offline**, it means the portal cannot SSH in: check TCP 22,
`/root/.ssh/authorized_keys`, and that `ufw`/`iptables` isn't dropping the portal's address.

## Checks

```bash
./scripts/check.sh     # bash syntax, python syntax, systemd units, installer guards
```

## Layout

```
install.sh              # the bootstrap (this is what the portal serves)
scripts/check.sh        # local sanity checks
firewall.sh             # idempotent DNAT + accounting chains
bin/udp-agent           # account manager used by the portal
bin/udp-usage           # traffic accounting
bin/udp-connlimit       # device + time limiter
systemd/*.service|timer # units installed to /etc/systemd/system
config/config.json      # reference tunnel config (the installer writes a fresh copy)
```

MIT.
