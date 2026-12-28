#!/usr/bin/env bash
# UGC Ad Maker Cloud: one-command server setup. Paste this on the server:
#
#   VPS (Ubuntu 22.04/24.04, x86_64), with your own domain:
#     curl -fsSL https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/deploy/cloud/setup-ubuntu.sh | sudo bash -s -- --domain ugc.example.com
#   Instabox Linux machine (Debian 13), after publishing port 8900:
#     curl -fsSL https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/deploy/cloud/setup-ubuntu.sh | sudo bash -s -- --instabox --public-url https://8900-xxxx.instabox.dev
#
# It installs Node 24, Google Chrome, FFmpeg, Xvfb, fonts (Hindi included), automatic security updates, the
# Antigravity CLI and the app itself, then keeps it running with systemd. On a VPS it also sets up Caddy (automatic
# HTTPS) and the firewall; on Instabox their proxy does HTTPS and the data lives on the persistent /data disk.
# Running it again repairs and updates the install; settings in /etc/ugc-cloud.env are kept.
# Log: /var/log/ugc-cloud-setup.log
#
# Options:
#   --domain NAME      VPS: the domain whose A record points at this server (the HTTPS certificate comes automatically)
#   --sslip            VPS without a domain: use <server-ip>.sslip.io instead
#   --instabox         Instabox machine: no Caddy/firewall/SSH changes, app on 0.0.0.0:8900, everything under /data
#   --public-url URL   the address friends open (Instabox: the published port's URL)
#   --repo URL         git repo to install from (default: the GitHub fork; a re-run keeps the current one)
#   --branch NAME      branch to install (default: main; a re-run keeps the current one)
#   --no-caddy         VPS without Caddy and HTTPS (tests)
#   --sandbox          Azure Container Apps sandbox: like --instabox (its proxy gives the port an HTTPS address)
#   --gemini           scripts are written through the Gemini API; the Antigravity CLI is not installed

set -euo pipefail
umask 022

DEFAULT_REPO=https://github.com/prateek-codes-solutions/flow-mcp.git
ENVF=/etc/ugc-cloud.env
LOG=/var/log/ugc-cloud-setup.log
STEPS=11

REPO="" BRANCH="" DOMAIN="" SSLIP=0 CADDY=1 INSTABOX=0 GEMINI=0 URL_ARG="" URL_GIVEN=0
WARNINGS=()

if [ -t 1 ]; then C=$'\e[36m' G=$'\e[32m' Y=$'\e[33m' R=$'\e[31m' N=$'\e[0m'; else C="" G="" Y="" R="" N=""; fi
n=0
step() { n=$((n + 1)); printf '\n%s[%d/%d] %s%s\n' "$C" "$n" "$STEPS" "$1" "$N"; }
ok() { printf '  %sOK%s  %s\n' "$G" "$N" "$1"; }
busy() { printf '  %s...%s %s\n' "$Y" "$N" "$1"; }
warn() { printf '  %s!!%s  %s\n' "$R" "$N" "$1"; WARNINGS+=("$1"); }
say() { printf '      %s\n' "$1"; }
die() { printf '\n  %s!!  %s%s\n      Log: %s\n' "$R" "$1" "$N" "$LOG" >&2; exit 1; }

# Runs a command with its output going to the log only. On failure: show the end of the log and stop.
quiet() {
  echo "+ $*" >>"$LOG"
  if ! "$@" >>"$LOG" 2>&1; then
    tail -n 15 "$LOG" | sed 's/^/      /' >&2
    die "This step failed: $*"
  fi
}

get_env() { [ -f "$ENVF" ] && sed -n "s/^$1=//p" "$ENVF" | tail -n 1; return 0; }
# set_env KEY VALUE [force]: adds a missing key; replaces an existing value only when forced.
set_env() {
  if grep -q "^$1=" "$ENVF"; then
    if [ "${3:-}" = force ]; then sed -i "s|^$1=.*|$1=$2|" "$ENVF"; fi
  else
    echo "$1=$2" >>"$ENVF"
  fi
}

# install_file SRC DST MODE: copies only when the content differs; returns 0 when it changed DST.
install_file() {
  if [ -f "$2" ] && cmp -s "$1" "$2"; then return 1; fi
  install -m "$3" -o root -g root "$1" "$2"
}

add_key() { curl -fsSL "$1" | gpg --dearmor --yes -o "$2"; chmod 0644 "$2"; }

# use_source FILE PATTERN LINE: our apt source for a repo; other files for the same repo (a template's own, maybe with a
# different key or Node version) are set aside, because two entries with different keys make apt refuse to work.
use_source() {
  local f
  for f in $(grep -lsE "$2" /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources || true); do
    [ "$f" = "$1" ] || { mv "$f" "$f.disabled-by-ugc"; echo "set aside $f" >>"$LOG"; }
  done
  echo "$3" >"$1"
}

health() {
  local port i
  port=$(get_env UGC_CLOUD_PORT)
  for i in $(seq 1 30); do
    [[ $(curl -fsS "http://127.0.0.1:${port:-8900}/api/health" 2>/dev/null) == *'"ok":true'* ]] && return 0
    [ "$i" -lt 30 ] && sleep 2
  done
  return 1
}

# ---------------------------------------------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case $1 in
    --domain | --repo | --branch | --public-url)
      [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value."
      case $1 in --domain) DOMAIN=$2 ;; --repo) REPO=$2 ;; --branch) BRANCH=$2 ;; --public-url) URL_ARG=${2%/} URL_GIVEN=1 ;; esac
      shift 2
      ;;
    --sslip) SSLIP=1; shift ;;
    --no-caddy) CADDY=0; shift ;;
    --instabox) INSTABOX=1; shift ;;
    --sandbox) INSTABOX=1; mkdir -p /data; shift ;;
    --gemini) GEMINI=1; shift ;;
    -h | --help)
      echo "Usage: setup-ubuntu.sh --domain NAME | --sslip | --instabox | --sandbox [--gemini] [--public-url URL] [--repo URL] [--branch NAME] [--no-caddy]"
      exit 0
      ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Run this as root: put sudo in front (… | sudo bash -s -- ...)."
[ "$(uname -m)" = x86_64 ] || die "This server is $(uname -m). UGC Ad Maker Cloud needs an x86_64 (Intel/AMD) server: Google Chrome has no Linux build for ARM."
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
  ubuntu:22.04 | ubuntu:24.04 | ubuntu:26.04 | debian:13) ;;
  *) die "This is ${PRETTY_NAME:-an unknown system}. The setup supports Ubuntu 22.04 and 24.04, and Debian 13 (Instabox)." ;;
esac
echo "=== $(date -Is) setup-ubuntu.sh $*" >>"$LOG"
chmod 0600 "$LOG"

# A re-run without --instabox on an Instabox machine stays in Instabox mode.
if [ -d /usr/local/lib/instabox ] || [ "$(get_env UGC_CLOUD_HOME)" = /data/ugc-cloud ]; then INSTABOX=1; fi

if [ "$INSTABOX" = 1 ]; then
  [ -d /data ] || die "--instabox needs the persistent /data disk, and this machine has none."
  APP=/data/ugc-cloud-app DATA=/data/ugc-cloud BACKUPS=/data/backups/ugc-cloud CADDY=0
else
  APP=/opt/ugc-cloud DATA=/var/lib/ugc-cloud BACKUPS=/var/backups/ugc-cloud
fi
AGY=/usr/local/bin/agy
# systemd as PID 1 (what sd_booted() checks); otherwise supervise.sh keeps the app running.
if [ -d /run/systemd/system ]; then SYSTEMD=1; else SYSTEMD=0; fi

# The public address: --public-url, --domain, --sslip, or the one this server already uses.
if [ "$INSTABOX" = 0 ] && [ -z "$DOMAIN" ] && [ "$SSLIP" = 1 ]; then
  ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  case "$ip" in
    "" | 10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*)
      die "This server has no public IPv4 address of its own (it found '${ip:-none}'), so sslip.io cannot work. Point a domain at the server and use --domain." ;;
  esac
  DOMAIN="$ip.sslip.io"
fi
if [ -n "$DOMAIN" ]; then
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] ||
    die "'$DOMAIN' is not a domain name. Use just the name, for example: --domain ugc.example.com"
  [ "$URL_GIVEN" = 1 ] || URL_ARG="https://$DOMAIN" URL_GIVEN=1
fi
if [ -n "$URL_ARG" ] && ! [[ "$URL_ARG" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  die "'$URL_ARG' is not a plain web address. Use the form https://name.example.com (no path)."
fi
OLD_URL=$(get_env UGC_CLOUD_PUBLIC_URL)
if [ "$CADDY" = 1 ] && [ -z "$DOMAIN" ]; then
  case "$OLD_URL" in https://*) DOMAIN=${OLD_URL#https://} ;; esac
  [ -n "$DOMAIN" ] || die "Tell the setup which domain to use, for example: --domain ugc.example.com
      First point that domain's A record at this server's IP address, then run the command again.
      No domain? Add --sslip instead to use <server-ip>.sslip.io (works, but looks less trustworthy to friends)."
fi

echo
echo "UGC Ad Maker Cloud setup on ${PRETTY_NAME}$([ "$INSTABOX" = 1 ] && echo ' (Instabox)'). This takes about 5-10 minutes. Log: $LOG"

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
APT=(apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

# ---------------------------------------------------------------------------------------------------------------
step "Updating the package lists and installing the basic tools"
quiet "${APT[@]}" update
# A VPS gets a full upgrade. An Instabox template is left as it is: only our own packages get updated.
[ "$INSTABOX" = 1 ] || quiet "${APT[@]}" upgrade
base=(curl ca-certificates gnupg git unattended-upgrades sqlite3 jq iproute2 util-linux)
[ "$INSTABOX" = 1 ] || base+=(ufw)
quiet "${APT[@]}" install --no-install-recommends "${base[@]}"
ok "Basic tools ready"

step "Adding the official software sources (Node.js, Google Chrome$([ "$CADDY" = 1 ] && echo ', Caddy'))"
install -d -m 0755 /etc/apt/keyrings
quiet add_key https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key /etc/apt/keyrings/nodesource.gpg
use_source /etc/apt/sources.list.d/nodesource.list 'deb\.nodesource\.com' \
  "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main"
# Same file name the Chrome package itself uses, so its own repo setup updates this file instead of adding a second one.
quiet add_key https://dl.google.com/linux/linux_signing_key.pub /etc/apt/keyrings/google-chrome.gpg
use_source /etc/apt/sources.list.d/google-chrome.list 'dl\.google\.com/linux/chrome' \
  "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main"
if [ "$CADDY" = 1 ]; then
  quiet add_key https://dl.cloudsmith.io/public/caddy/stable/gpg.key /etc/apt/keyrings/caddy-stable.gpg
  use_source /etc/apt/sources.list.d/caddy-stable.list 'dl\.cloudsmith\.io/public/caddy' \
    "deb [signed-by=/etc/apt/keyrings/caddy-stable.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main"
fi
quiet "${APT[@]}" update
ok "Software sources ready"

step "Installing Node.js 24, Google Chrome, FFmpeg, the virtual screen and fonts"
pkgs=(nodejs google-chrome-stable ffmpeg xvfb fontconfig fonts-noto fonts-noto-cjk fonts-noto-color-emoji)
[ "$CADDY" = 1 ] && pkgs+=(caddy)
busy "downloading about 500 MB, this is the slow part..."
# install also upgrades these packages when a newer version is out, so a re-run updates Chrome and Node 24.x.
quiet "${APT[@]}" install --no-install-recommends "${pkgs[@]}"
node_major=$(/usr/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$node_major" -ge 24 ] || die "Node.js 24 or newer is needed in /usr/bin/node, but $(/usr/bin/node --version 2>/dev/null || echo 'none') is installed."
ok "Node.js $(/usr/bin/node --version)"
ok "$(google-chrome --version)"
command -v ffprobe >/dev/null || die "FFmpeg installed without ffprobe."
ok "FFmpeg $(ffmpeg -version | sed -n '1s/^ffmpeg version \([^ ]*\).*/\1/p')"
[[ $(fc-list) == *[Dd]evanagari* ]] || die "The Hindi (Devanagari) font did not install (fonts-noto)."
ok "Fonts: Hindi (Devanagari), Chinese/Japanese/Korean and emoji"

step "Creating the app user 'ugc' and its folders"
if ! id ugc >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$DATA" --shell /usr/sbin/nologin ugc
fi
install -d -o ugc -g ugc -m 0750 "$DATA" "$DATA/uploads" "$DATA/jobs"
# Google sign-ins (Chrome profiles) and Antigravity sign-ins live here: secrets, user ugc only.
install -d -o ugc -g ugc -m 0700 "$DATA/accounts" "$DATA/agy"
# ugc must be able to pass through /data to reach its folder (Instabox).
[ "$INSTABOX" = 0 ] || runuser -u ugc -- test -x "$DATA" || chmod o+x /data
ok "User ugc, data in $DATA (accounts/ and agy/ are private to ugc)"

step "Downloading and building the app in $APP"
if [ -d "$APP/.git" ]; then
  [ -n "$REPO" ] && quiet git -C "$APP" remote set-url origin "$REPO"
  BRANCH=${BRANCH:-$(git -C "$APP" rev-parse --abbrev-ref HEAD)}
  quiet git -C "$APP" fetch --prune origin
  quiet git -C "$APP" checkout -f -B "$BRANCH" "origin/$BRANCH"
else
  BRANCH=${BRANCH:-main}
  quiet git clone --branch "$BRANCH" "${REPO:-$DEFAULT_REPO}" "$APP"
fi
# Built as root, run as ugc: the app cannot change its own code.
cd "$APP"
quiet npm ci --no-audit --no-fund
quiet npm run build
chown -R root:root "$APP"
chmod -R go-w "$APP"
ok "Branch $BRANCH at $(git -C "$APP" log -1 --format='%h %s')"
[ -f "$APP/dist/cloud/server.js" ] || warn "The build has no dist/cloud/server.js: this branch does not contain the cloud server yet."

step "Installing the Antigravity CLI (it writes the ad scripts)"
# One root-owned binary in /usr/local/bin that every friend's agy HOME shares; ugc cannot change it.
# update.sh refreshes it (agy's own background self-update cannot write there).
if [ "$GEMINI" = 1 ] || [ "$(get_env UGC_CLOUD_SCRIPTS)" = gemini ]; then GEMINI=1; ok "Not needed: scripts come from the Gemini API"
elif out=$("$APP/deploy/cloud/update.sh" agy 2>&1); then ok "$out"; else
  echo "$out" >>"$LOG"
  if [ -x "$AGY" ]; then warn "Could not refresh the Antigravity CLI (see the log); keeping $AGY."
  else warn "The Antigravity CLI did not install (see the log). Script writing will not work until it does: run this setup again later."; fi
fi

step "Installing the Claude CLI (optional backup script writer)"
if command -v claude >/dev/null 2>&1; then ok "Claude CLI already installed: $(command -v claude)"
elif quiet npm install -g @anthropic-ai/claude-code; then ok "Claude CLI installed: $(command -v claude || echo /usr/bin/claude)"
else warn "Could not install @anthropic-ai/claude-code (see the log). Backup script writing will stay unavailable until it is installed."; fi

step "Writing the settings file $ENVF"
[ -f "$ENVF" ] || : >"$ENVF"
chown root:root "$ENVF"
chmod 0600 "$ENVF"
set_env UGC_CLOUD_HOME "$DATA"
set_env UGC_CLOUD_PORT 8900
if [ "$URL_GIVEN" = 1 ]; then set_env UGC_CLOUD_PUBLIC_URL "$URL_ARG" force; else set_env UGC_CLOUD_PUBLIC_URL "http://127.0.0.1:8900"; fi
set_env UGC_CLOUD_MAX_JOBS 2
set_env DISPLAY :99
set_env UGC_BACKUP_DIR "$BACKUPS"
# Instabox's proxy cannot reach a server that listens on 127.0.0.1 only; on a VPS Caddy is in front, so 127.0.0.1.
[ "$INSTABOX" = 1 ] && set_env UGC_CLOUD_HOST 0.0.0.0
[ "$GEMINI" = 1 ] && set_env UGC_CLOUD_SCRIPTS gemini force
[ -x "$AGY" ] && set_env UGC_AGY "$AGY" force
PUBLIC_URL=$(get_env UGC_CLOUD_PUBLIC_URL)
# Instabox pauses a machine after 30 idle minutes. The app runs this every 60 s while a job is active. An activity lease
# would need the Instabox account API key on the machine, so instead: a request to our own public URL, which Instabox
# counts as activity. Derived from the public URL on every run.
if [ "$INSTABOX" = 1 ] && [[ $PUBLIC_URL == https://* ]]; then
  set_env UGC_CLOUD_KEEPALIVE_CMD "\"curl -fsS -o /dev/null --max-time 20 $PUBLIC_URL/api/health\"" force
fi
ok "Settings kept from earlier runs; missing ones added (address: $PUBLIC_URL)"
case "$PUBLIC_URL" in http://127.0.0.1*)
  if [ "$INSTABOX" = 1 ]; then
    warn "No public address yet, so invite links would not work. Publish port 8900 (inside the machine: instabox-port publish 8900), then run this setup again with --instabox --public-url <the URL it prints>."
  fi ;;
esac

step "Starting the virtual screen and the app"
# Ubuntu 24.04 lets a program create user namespaces (Chrome's sandbox) only if an AppArmor profile allows it.
# Ubuntu ships one for /opt/google/chrome/chrome; if it is missing, add our own. Never --no-sandbox.
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
  prof=$(grep -ls 'opt/google/chrome/chrome' /etc/apparmor.d/* | head -n 1 || true)
  if [ -z "$prof" ]; then
    prof=/etc/apparmor.d/ugc-chrome
    cat >"$prof" <<'EOF'
# Added by UGC Ad Maker Cloud setup: lets Google Chrome create the user namespaces its sandbox needs.
abi <abi/4.0>,
include <tunables/global>

profile ugc-chrome /opt/google/chrome/chrome flags=(unconfined) {
  userns,
  include if exists <local/ugc-chrome>
}
EOF
  fi
  quiet apparmor_parser -r "$prof"
  ok "AppArmor lets Chrome use its sandbox ($prof)"
fi
# Chrome as ugc under the app's restrictions: proves its sandbox starts (Chrome refuses to run without one).
if [ "$SYSTEMD" = 1 ]; then
  run_as_app=(systemd-run --quiet --wait --pipe --collect -p User=ugc -p NoNewPrivileges=yes -p ProtectSystem=strict
    -p ProtectHome=yes -p PrivateTmp=yes -p ReadWritePaths="$DATA" -E HOME="$DATA")
else
  run_as_app=(setpriv --reuid ugc --regid ugc --init-groups --no-new-privs env HOME="$DATA")
fi
check_dir=/tmp/ugc-sandbox-check
[ "$SYSTEMD" = 1 ] || check_dir="$DATA/.sandbox-check"
dom=$(timeout 90 "${run_as_app[@]}" /usr/bin/google-chrome --headless=new --user-data-dir="$check_dir" --no-first-run \
  --dump-dom about:blank 2>>"$LOG" || true)
if [[ $dom == *"<body"* ]]; then
  ok "Chrome starts with its sandbox under the app's restrictions"
else
  warn "Chrome could not start with its sandbox as user ugc (details in the log). Sign-in and ad making will fail until this is fixed."
fi
[ "$SYSTEMD" = 1 ] || rm -rf "$check_dir"

if [ "$SYSTEMD" = 1 ]; then
  render() { sed "s|/opt/ugc-cloud|$APP|g; s|/var/lib/ugc-cloud|$DATA|g" "$APP/deploy/cloud/$1" >"/tmp/$1"; }
  render ugc-xvfb.service
  render ugc-cloud.service
  xvfb_changed=0
  install_file /tmp/ugc-xvfb.service /etc/systemd/system/ugc-xvfb.service 0644 && xvfb_changed=1
  install_file /tmp/ugc-cloud.service /etc/systemd/system/ugc-cloud.service 0644 || true
  rm -f /tmp/ugc-xvfb.service /tmp/ugc-cloud.service
  systemctl daemon-reload
  systemctl enable --quiet ugc-xvfb.service ugc-cloud.service
  if [ "$xvfb_changed" = 1 ]; then systemctl restart ugc-xvfb.service; else systemctl start ugc-xvfb.service; fi
  systemctl restart ugc-cloud.service
else
  # No systemd: supervise.sh restarts Xvfb and the app when they stop. On Instabox, a boot hook starts it again
  # after a stop/start (the hook returns at once, so it can never block the boot).
  "$APP/deploy/cloud/supervise.sh" stop >/dev/null 2>&1 || true
  "$APP/deploy/cloud/supervise.sh" start
  if [ -d /usr/local/lib/instabox/data-init.d ]; then
    printf '#!/bin/sh\n# UGC Ad Maker Cloud: start the app at boot (returns at once).\n%s start >/dev/null 2>&1 || true\nexit 0\n' \
      "$APP/deploy/cloud/supervise.sh" >/usr/local/lib/instabox/data-init.d/ugc-cloud
    chmod 0755 /usr/local/lib/instabox/data-init.d/ugc-cloud
  else
    warn "No systemd here: after a restart of the machine, start the app with: sudo $APP/deploy/cloud/supervise.sh start"
  fi
fi
if health; then ok "The app answers on port $(get_env UGC_CLOUD_PORT)"; else
  if [ "$SYSTEMD" = 1 ]; then warn "The app is not answering. Its log: journalctl -u ugc-cloud -n 50"
  else warn "The app is not answering. Its log: $DATA/supervise.log"; fi
  HEALTH_FAILED=1
fi

step "HTTPS"
if [ "$CADDY" = 1 ]; then
  sed "s/__DOMAIN__/$DOMAIN/g" "$APP/deploy/cloud/Caddyfile.tmpl" >/etc/caddy/Caddyfile.new
  quiet caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile
  if install_file /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile 0644; then caddy_changed=1; else caddy_changed=0; fi
  rm -f /etc/caddy/Caddyfile.new
  systemctl enable --quiet caddy
  if [ "$caddy_changed" = 1 ]; then systemctl reload-or-restart caddy; else systemctl start caddy; fi
  ok "Caddy serves https://$DOMAIN (the certificate arrives on the first visit once DNS points here)"
elif [ "$INSTABOX" = 1 ]; then
  say "Instabox's proxy gives the published port its HTTPS address; no Caddy needed."
else
  say "Skipped (--no-caddy)."
fi

step "Firewall and automatic security updates"
if [ "$INSTABOX" = 1 ]; then
  say "Firewall and SSH left as Instabox set them up."
else
  ssh_ports=$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' | sort -u || true)
  if {
    for p in ${ssh_ports:-22}; do ufw allow "$p/tcp" comment ssh; done
    ufw allow 80/tcp comment http
    ufw allow 443/tcp comment https
    ufw allow 443/udp comment http3
    ufw default deny incoming
    ufw default allow outgoing
    ufw --force enable
  } >>"$LOG" 2>&1; then
    ok "Firewall on: only SSH (port ${ssh_ports:-22}), 80 and 443 are open"
  else
    warn "The firewall (ufw) could not be switched on (see the log). Run: sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable"
  fi
fi
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
[ "$SYSTEMD" = 0 ] || systemctl enable --quiet --now unattended-upgrades.service 2>>"$LOG" || true
ok "Security updates install by themselves"

step "Nightly backup and the ugc-admin command"
if [ "$SYSTEMD" = 1 ]; then
  cat >/etc/systemd/system/ugc-backup.service <<EOF
[Unit]
Description=UGC Ad Maker Cloud backup (database and sign-ins)

[Service]
Type=oneshot
ExecStart=$APP/deploy/cloud/backup.sh
EOF
  cat >/etc/systemd/system/ugc-backup.timer <<'EOF'
[Unit]
Description=Nightly UGC Ad Maker Cloud backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --quiet --now ugc-backup.timer
fi
ln -sfn "$APP/deploy/cloud/admin.sh" /usr/local/bin/ugc-admin
ok "Backups every $([ "$SYSTEMD" = 1 ] && echo night || echo '24 h') to $(get_env UGC_BACKUP_DIR) (newest 7 kept)"
ok "Admin command: sudo ugc-admin"

# ---------------------------------------------------------------------------------------------------------------
echo
echo "${C}=== Summary ===${N}"
if [ "$SYSTEMD" = 1 ]; then
  for s in ugc-xvfb ugc-cloud ugc-backup.timer $([ "$CADDY" = 1 ] && echo caddy); do
    printf '  %-18s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null || true)"
  done
else
  printf '  %-18s %s\n' supervise.sh "$("$APP/deploy/cloud/supervise.sh" status 2>/dev/null || true)"
fi
if [ "$GEMINI" = 1 ]; then echo "  Scripts            Gemini API (key: $DATA/.flow-mcp/gemini-key)"
elif [ -x "$AGY" ]; then echo "  Antigravity CLI    $AGY"; else echo "  Antigravity CLI    ${R}MISSING: script writing will not work${N}"; fi
echo
echo "  Address:     $PUBLIC_URL"
echo "  First steps: sudo ugc-admin user add Priya          (prints Priya's invite link)"
echo "               sudo ugc-admin brand add \"Ancient Remedy\""
echo "               sudo ugc-admin brand assign \"Ancient Remedy\" 1"
echo "               sudo ugc-admin code create --ads 5"
if [ "$SYSTEMD" = 1 ]; then echo "  Logs:        journalctl -u ugc-cloud -f      and  $DATA/server.log"
else echo "  Logs:        $DATA/supervise.log      and  $DATA/server.log"; fi
echo "  Update:      sudo $APP/deploy/cloud/update.sh"
if [ -f /var/run/reboot-required ]; then echo "  ${Y}Updates need a restart of the server: run 'sudo reboot' when convenient.${N}"; fi
if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo
  echo "${R}  Problems to fix:${N}"
  for w in "${WARNINGS[@]}"; do echo "   - $w"; done
fi
[ "${HEALTH_FAILED:-0}" = 0 ] || exit 1
