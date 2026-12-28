#!/usr/bin/env bash
# UGC Ad Maker Cloud on a machine without systemd: keeps the virtual screen (Xvfb :99) and the app running as user
# ugc (no new privileges, like the systemd unit), restarts either one when it stops, and backs up once a day.
# setup-ubuntu.sh starts it; on systemd machines the ugc-*.service units do this job instead.
#
#   sudo supervise.sh start    start in the background, unless it already runs
#   sudo supervise.sh stop     stop it, the app and everything the app started (Chrome, agy)
#   sudo supervise.sh status   running / stopped
#   sudo supervise.sh run      run in the foreground

set -uo pipefail
APP=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)
PIDF=/run/ugc-cloud-supervise.pid
set -a
# shellcheck disable=SC1091
. /etc/ugc-cloud.env
set +a
DATA=${UGC_CLOUD_HOME:-/var/lib/ugc-cloud}

running() { [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; }
as_ugc() { setpriv --reuid ugc --regid ugc --init-groups --no-new-privs env HOME="$DATA" DISPLAY=:99 NODE_ENV=production "$@"; }
# keep NAME CMD...: runs CMD again 5 s after it stops, forever.
keep() {
  local name=$1
  shift
  while true; do
    "$@"
    echo "$(date -Is) $name stopped (exit $?), starting it again in 5 s"
    sleep 5
  done
}

case ${1:-} in
  start)
    if running; then echo "already running"; exit 0; fi
    setsid -f "$0" run >>"$DATA/supervise.log" 2>&1 </dev/null
    exit 0
    ;;
  stop)
    if running; then kill "$(cat "$PIDF")"; fi
    sleep 1
    pkill -u ugc 2>/dev/null
    rm -f "$PIDF"
    exit 0
    ;;
  status)
    if running; then echo running; exit 0; fi
    echo stopped
    exit 3
    ;;
  run) ;;
  *) echo "Usage: supervise.sh start|stop|status|run" >&2; exit 2 ;;
esac

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
if running; then echo "supervise.sh already runs (pid $(cat "$PIDF"))." >&2; exit 1; fi
echo $$ >"$PIDF"
echo "$(date -Is) supervise.sh starting (app in $APP, data in $DATA)"
cd "$APP" || exit 1
# systemd's tmpfiles normally makes this; Xvfb running as ugc may not create it itself.
install -d -m 1777 /tmp/.X11-unix
keep Xvfb as_ugc /usr/bin/Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &
sleep 1
keep app as_ugc /usr/bin/node "$APP/dist/cloud/server.js" &
( while sleep 86400; do "$APP/deploy/cloud/backup.sh"; done ) &
# On stop: end the loops first (so nothing restarts), then everything ugc runs.
trap 'pkill -P $$; pkill -u ugc; rm -f "$PIDF"; exit 0' TERM INT
wait
