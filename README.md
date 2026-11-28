# UDP Server / Portal Bootstrap

One script that installs **a UDP tunnel server**, **the web portal that manages it**, or **both on one
machine** — on a fresh Ubuntu 20.04+ / Debian 11+ box.

```bash
curl -fsSL https://raw.githubusercontent.com/maddix123/udp-server-bootstrap/main/install.sh -o install.sh
sudo bash install.sh
```

With no arguments it asks which mode you want. Or be explicit:

| Command | What you get |
|---|---|
| `sudo bash install.sh --role server` | tunnel + agent + device & time limits + traffic accounting. **No token, no portal needed.** |
| `sudo bash install.sh --role portal` | the web portal, on port 3000, with its own SSH key for managing servers |
| `sudo bash install.sh --role both` | both on this machine; the portal manages it as the *local* server |

**Installing a server never requires an access token.** A token is only used when you want the new
server to appear in an *existing* portal in the same run — that portal generates it in
*Servers & Deployment → ➕ Link a new server*:

```bash
sudo bash install.sh --role server --portal https://your-portal.example --token <link token>
```

Nothing in this repo points at any particular domain: the portal URL is always something you pass in,
and a portal built with `--role portal`/`both` generates its own install commands using whatever
address you opened it on.

## What gets installed

### `--role server`
| Piece | Path | What it does |
|---|---|---|
| `udp-custom` | `/root/udp/udp-custom` | the tunnel (static x86-64, UDP 36712 by default) |
| `udp-agent` | `/usr/local/bin/udp-agent` | creates/renews/blocks clients; driven over SSH by a portal |
| `udp-usage` | `/usr/local/bin/udp-usage` | per-client traffic accounting in `/var/lib/udp-usage/` |
| `udp-connlimit` | `/usr/local/bin/udp-connlimit` | per-account **device limit** and **expiry** enforcement |
| firewall | `/usr/local/sbin/udp-firewall.sh` | DNAT `1:65535 → 36712` + accounting chains |
| services | `udp-custom`, `udp-connlimit`, `udp-firewall`, `udp-usage-sync.timer` | enabled at boot |

Clients are plain system users whose GECOS field carries the device limit, so a portal manages them
over SSH without any API being exposed on the server.

### `--role portal`
Node 20 is installed if missing, then the app goes to `/opt/udp-portal`:

```
/opt/udp-portal/
  server.js              the portal (Express)
  frontend/              the UI
  config.json            0600 — admin login, session secret, brand, SMTP (generated, never committed)
  udp-servers.json       the server registry
  keys/udp_portal_key    SSH key the portal uses to manage servers
  setup/                 install.sh + bundle + tunnel binary served to new servers
```

Add SMTP credentials to `config.json` if you want the portal's email features; without them the portal
runs fine with mail disabled. Serve it over HTTPS with your own reverse proxy (Caddy/nginx) or put it
behind Cloudflare — it honours `X-Forwarded-Proto`, and you can pin the canonical address with
`"public_url": "https://portal.example.com"`.

### `--role both`
Everything above, and the registry starts with a `local` entry so the portal manages this machine
directly (no SSH hop).


## Terminal control panel — `maddix`

Once the server role is installed, type:

```bash
maddix          # or: udp
```

and you get an interactive, colour panel with live IP / RAM / CPU and tunnel state:

```
  ==============================================================
   MADDIX PRO - UDP MANAGER
   v1.0  ·  WhatsApp +256 752 972 945
  ==============================================================
   IP  203.0.113.10     ONLINE
   RAM 28%   CPU 2%     tunnel up
  ==============================================================

    CHOOSE AN OPTION

   [1] Install / repair server     [6] Block / unblock client
   [2] Create client               [7] Device limit
   [3] Client list + configs       [8] Server info
   [4] Renew client                [9] Speed tweak (BBR)
   [5] Delete client              [10] Uninstall
   [0]  Exit
```

Every client config is handed out as:

```
203.0.113.10:1-65535@USER:PASSWORD
```

i.e. **`IP:port@user:passwd`** — host first, credentials after the `@`.

Scriptable too (nothing waits for a keypress when stdin is not a terminal):

```bash
maddix list                        # clients, expiry, device count and config string
maddix add ahmed secret 30 1       # user pass days devices
maddix config ahmed                # just: 203.0.113.10:1-65535@ahmed:secret
maddix del ahmed
maddix info                        # IP, uptime, load, RAM, disk, service states
```

Support contact shown to users: **WhatsApp +256 752 972 945**.

## Options

```
--role server|portal|both     what this machine is
--port N                      tunnel UDP port                (default 36712)
--portal URL                  portal to link to (server mode, optional)
--token TOKEN                 single-use link token from that portal (optional)
--portal-port N               portal listen port             (default 3000)
--admin-user U / --admin-pass P   portal login (password generated if omitted)
--brand NAME                  name shown in the portal and in emails
--support-email E             reply-to / unsubscribe address
--name NAME                   server name shown in the portal
--source DIR                  install from a local checkout
--tunnel-url URL              use a different udp-custom build (e.g. arm64)
--dry-run                     detect the system, print the plan, change nothing
--yes                         never prompt
--help                        full text
```

Every option also has an environment variable (`PORTAL_URL`, `ENROLL_TOKEN`, `ADMIN_PASS`, `BRAND_NAME`, …).

## Re-running

Safe and idempotent: an existing `/root/udp/config.json`, tunnel binary, portal `config.json`,
`udp-servers.json`, SSH key and client accounts are all left alone. Re-running upgrades code and
units only.

## After a reboot

`udp-firewall.service` re-applies the DNAT rule, `udp-custom` and `udp-connlimit` start on their own,
`udp-portal` comes back up, and the usage timer resumes folding counters every minute. No manual step.

## Troubleshooting

```bash
systemctl status udp-custom udp-connlimit udp-portal
ss -lunp | grep 36712                # tunnel listening
ss -ltnp | grep 3000                 # portal listening
iptables -S INPUT | head -3          # UDPLIMIT_IN must be first
iptables -t nat -S PREROUTING | head -3
/usr/local/bin/udp-agent list        # accounts (device limit lives in the GECOS field)
journalctl -u udp-portal -f          # portal log
```

Portal shows a server as **offline** when it cannot SSH in: check TCP 22, that
`/opt/udp-portal/keys/udp_portal_key.pub` is in that server's `/root/.ssh/authorized_keys`, and that
no firewall is dropping the portal's address.

## Checks

```bash
./scripts/check.sh     # bash + python syntax, systemd units, installer guards
```

## Layout

```
install.sh              the bootstrap (3 modes)
firewall.sh             idempotent DNAT + accounting chains
scripts/check.sh        local sanity checks
bin/udp-agent           account manager used by the portal
bin/udp-usage           traffic accounting
bin/udp-connlimit       device + time limiter
portal/                 the web portal (white-label, config-driven, no secrets)
systemd/                units installed to /etc/systemd/system
config/config.json      reference tunnel config
```

MIT.
