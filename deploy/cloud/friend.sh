#!/usr/bin/env bash
# One friend's own sandbox (src/cloud/friends.ts calls this from the owner's server; the arguments after the command are base64).
#   friend.sh boot              the sandbox's entrypoint, at every cold start: waits for setup, then runs the app
#   friend.sh <setup> <url> <name> <app page>    once: addresses, Gemini key, the friend's ID and password
#   friend.sh <password|on|off|show>
# The last line printed is JSON.
set -euo pipefail
HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
READY=/etc/ugc-cloud.ready
ENVF=/etc/ugc-cloud.env

if [ "${1:-}" = boot ]; then
  mount -o remount,size=1g /dev/shm || true # Chrome needs more than the default 64 MB
  until [ -f "$READY" ]; do sleep 0.2; done
  rm -f /run/ugc-cloud-supervise.pid
  exec "$HERE/supervise.sh" run
fi

args=()
for a in "$@"; do args+=("$(printf %s "$a" | base64 -d)"); done
set -- "${args[@]}"

if [ "$1" = setup ]; then
  [[ "$2" =~ ^https://[a-z0-9.-]+$ ]] || { echo "bad address" >&2; exit 2; }
  sed -i "s|https://example.invalid|$2|g; s|^UGC_CLOUD_MAX_JOBS=.*|UGC_CLOUD_MAX_JOBS=1|" "$ENVF"
  printf 'UGC_CLOUD_ONE_CHROME=1\nTZ=Asia/Kolkata\n' >>"$ENVF"
  if [ -n "${4:-}" ]; then
    [[ "$4" =~ ^https://[a-z0-9.-]+$ ]] || { echo "bad app address" >&2; exit 2; }
    printf 'UGC_CLOUD_APP_URL=%s\n' "$4" >>"$ENVF"
  fi
  install -d -m 700 -o ugc -g ugc /data/ugc-cloud/.flow-mcp
  install -m 600 -o ugc -g ugc /root/gemini-key /data/ugc-cloud/.flow-mcp/gemini-key
  rm -f /root/gemini-key
  touch "$READY"
  for _ in $(seq 60); do curl -fsS -o /dev/null http://127.0.0.1:8900/api/health 2>/dev/null && break; sleep 0.5; done
  set -- new "$3"
fi
exec "$HERE/admin.sh" person "$@"
