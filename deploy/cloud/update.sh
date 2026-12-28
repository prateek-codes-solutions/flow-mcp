#!/usr/bin/env bash
# UGC Ad Maker Cloud update: newest code of the installed branch, rebuild, restart the app (not the virtual screen),
# then check that it answers.   sudo /opt/ugc-cloud/deploy/cloud/update.sh   (Instabox: /data/ugc-cloud-app/...)
# Changes to the setup itself (system packages, services) need the setup command again instead.
#   update.sh agy   only install or refresh the Antigravity CLI (/usr/local/bin/agy)

set -euo pipefail
[ "$(id -u)" -eq 0 ] || exec sudo -- "$0" "$@"
APP=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)

# Google's official installer (https://antigravity.google/cli/install.sh) downloads the Linux build from Google and
# checks its SHA-512. It skips a binary that already exists, so it installs into an empty folder, and the result
# replaces /usr/local/bin/agy (root-owned, shared by every friend's agy HOME) when it differs.
refresh_agy() {
  local tmp rc=0
  tmp=$(mktemp -d)
  if curl -fsSL https://antigravity.google/cli/install.sh -o "$tmp/install.sh" &&
    (cd "$tmp" && HOME="$tmp" bash install.sh --dir "$tmp/bin") >"$tmp/log" 2>&1 && [ -x "$tmp/bin/agy" ]; then
    if cmp -s "$tmp/bin/agy" /usr/local/bin/agy; then
      echo "Antigravity CLI is current: /usr/local/bin/agy"
    else
      install -m 0755 -o root -g root "$tmp/bin/agy" /usr/local/bin/agy
      echo "Antigravity CLI installed: /usr/local/bin/agy"
    fi
  else
    cat "$tmp/log" 2>/dev/null
    echo "Could not download the Antigravity CLI."
    rc=1
  fi
  rm -rf "$tmp"
  return $rc
}
if [ "${1:-}" = agy ]; then refresh_agy; exit; fi

cd "$APP"
branch=$(git rev-parse --abbrev-ref HEAD)

echo "[1/4] Getting the newest code ($branch)"
git fetch --prune origin
git checkout -f -B "$branch" "origin/$branch"
git log -1 --format='      %h %s'
echo "[2/4] Installing packages"
npm ci --no-audit --no-fund --loglevel=error
echo "[3/4] Building, and updating the Antigravity CLI"
npm run build --silent
chown -R root:root "$APP"
chmod -R go-w "$APP"

refresh_agy | sed 's/^/      /' || echo "      (keeping the Antigravity CLI that is installed)"
if ! command -v claude >/dev/null 2>&1; then
  npm install -g @anthropic-ai/claude-code --no-audit --no-fund --loglevel=error >/dev/null 2>&1 \
    && echo "      Claude CLI installed: $(command -v claude || echo /usr/bin/claude)" \
    || echo "      (could not install the Claude CLI; continuing)"
fi

echo "[4/4] Restarting the app"
if [ -d /run/systemd/system ]; then
  systemctl restart ugc-cloud
else
  pkill -u ugc -f "$APP/dist/cloud/server.js" || true   # supervise.sh starts it again within 5 s
fi
port=$(sed -n 's/^UGC_CLOUD_PORT=//p' /etc/ugc-cloud.env | tail -n 1)
for _ in $(seq 1 30); do
  if [[ $(curl -fsS "http://127.0.0.1:${port:-8900}/api/health" 2>/dev/null) == *'"ok":true'* ]]; then
    echo "  OK  Updated, and the app answers."
    exit 0
  fi
  sleep 2
done
echo "  !!  The app does not answer after the update. Its last log lines:"
if [ -d /run/systemd/system ]; then journalctl -u ugc-cloud -n 30 --no-pager; else tail -n 30 "$(sed -n 's/^UGC_CLOUD_HOME=//p' /etc/ugc-cloud.env | tail -n 1)/supervise.log"; fi
exit 1
