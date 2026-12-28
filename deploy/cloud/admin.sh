#!/usr/bin/env bash
# ugc-admin: the owner's admin commands for UGC Ad Maker Cloud, from anywhere on the server (setup links it into
# /usr/local/bin). Runs dist/cloud/admin.js as user ugc with the settings from /etc/ugc-cloud.env. Examples:
#   sudo ugc-admin user add Priya          sudo ugc-admin brand assign "Ancient Remedy" 1
#   sudo ugc-admin code create --ads 5     sudo ugc-admin jobs --active

set -euo pipefail
[ "$(id -u)" -eq 0 ] || exec sudo -- "$0" "$@"
APP=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)
mapfile -t vars < <(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' /etc/ugc-cloud.env)
cd /
exec runuser -u ugc -- env "${vars[@]}" /usr/bin/node "$APP/dist/cloud/admin.js" "$@"
