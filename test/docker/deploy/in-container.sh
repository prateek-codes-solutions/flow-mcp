#!/usr/bin/env bash
# TEST ONLY: runs inside the test container (run.sh starts it). Installs with setup-ubuntu.sh from a local git repo made
# of the mounted worktree (/work), then checks the result, backup.sh, update.sh and a second, idempotent setup run.
#   in-container.sh instabox | vps
set -uo pipefail
MODE=${1:-instabox}
if [ "$MODE" = instabox ]; then
  APP=/data/ugc-cloud-app DATA=/data/ugc-cloud BK=/data/backups/ugc-cloud URL=https://8900-test.instabox.example
  ARGS=(--instabox --public-url "$URL")
else
  APP=/opt/ugc-cloud DATA=/var/lib/ugc-cloud BK=/var/backups/ugc-cloud URL=http://127.0.0.1:8900
  ARGS=(--no-caddy)
fi
if [ -d /run/systemd/system ]; then SYSTEMD=1; else SYSTEMD=0; fi
pass=0 fail=0
check() {
  local name=$1
  shift
  if out=$("$@" 2>&1); then echo "PASS  $name"; pass=$((pass + 1)); else echo "FAIL  $name"; fail=$((fail + 1)); fi
  [ -n "$out" ] && printf '%s\n' "$out" | tail -n 25 | sed 's/^/      | /'
  return 0
}
section() { printf '\n===== %s\n' "$1"; }
xvfb_pid() { if [ "$SYSTEMD" = 1 ]; then systemctl show -p MainPID --value ugc-xvfb; else pgrep -u ugc -x Xvfb; fi; }
setup() {
  local t0=$SECONDS rc
  bash -s -- "$@" </src/deploy/cloud/setup-ubuntu.sh
  rc=$?
  echo "(setup exit $rc after $((SECONDS - t0)) s)"
  return $rc
}

section "Test repo /src: worktree files + fake dist/cloud/server.js and admin.js (mode $MODE, systemd $SYSTEMD)"
rm -rf /src && mkdir /src
tar -C /work --exclude=./node_modules --exclude=./dist --exclude=./.git -cf - . | tar -C /src -xf -
mkdir -p /src/dist/cloud
cp /src/test/docker/deploy/fake-server.js /src/dist/cloud/server.js
echo 'console.log(JSON.stringify({home: process.env.UGC_CLOUD_HOME, url: process.env.UGC_CLOUD_PUBLIC_URL, uid: process.getuid(), args: process.argv.slice(2)}));' >/src/dist/cloud/admin.js
command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends git >/dev/null; }
git -C /src init -q -b cloud/d-deploy
git -C /src add -A && git -C /src add -f dist/cloud/server.js dist/cloud/admin.js
git -C /src -c user.email=t@t -c user.name=t commit -qm "test snapshot" && echo "commit $(git -C /src rev-parse --short HEAD)"

section "Setup, first run: ${ARGS[*]}"
setup "${ARGS[@]}" --repo /src --branch cloud/d-deploy
check "first setup run exits 0" test "$?" = 0

section "Checks"
if [ "$SYSTEMD" = 1 ]; then
  check "services active" systemctl is-active ugc-xvfb ugc-cloud ugc-backup.timer
else
  check "supervise.sh running" "$APP/deploy/cloud/supervise.sh" status
fi
check "health on 127.0.0.1:8900" curl -fsS http://127.0.0.1:8900/api/health
if [ "$MODE" = instabox ]; then
  ip=$(hostname -I | awk '{print $1}')
  check "health on the machine's own address $ip (what the Instabox proxy reaches)" curl -fsS "http://$ip:8900/api/health"
fi
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:9400/json/version >/dev/null && break; sleep 1; done
check "Chrome (headful, DISPLAY=:99) answers on CDP 9400" curl -fsS http://127.0.0.1:9400/json/version
check "every Chrome process runs as ugc" bash -c '[ "$(ps -C chrome -o user= | sort -u)" = ugc ] && ps -C chrome -o pid=,user=,args= | cut -c1-150 | head -n 4'
check "no Chrome process has --no-sandbox" bash -c '! ps -C chrome -o args= | grep -q -- --no-sandbox'
check "Chrome runs with NoNewPrivs (the service hardening applies)" bash -c 'grep NoNewPrivs /proc/$(pgrep -u ugc -o -x chrome)/status | grep -q 1 && grep NoNewPrivs /proc/$(pgrep -u ugc -o -x chrome)/status'
check "chrome://sandbox: adequately sandboxed" node /src/test/docker/deploy/check-sandbox.mjs
check "node >= 24 in /usr/bin/node" bash -c '/usr/bin/node --version; [ "$(/usr/bin/node -p "process.versions.node.split(\".\")[0]")" -ge 24 ]'
check "ffmpeg and ffprobe" bash -c 'ffmpeg -version | head -n 1 && ffprobe -version | head -n 1'
check "fonts: Devanagari, CJK, emoji" bash -c 'fc-list | grep -i -m1 devanagari && fc-list | grep -i -m1 "cjk" && fc-list | grep -i -m1 "color emoji"'
check "accounts/ and agy/ are 0700 ugc" bash -c "stat -c '%a %U %n' $DATA/accounts $DATA/agy; [ \"\$(stat -c %a%U $DATA/accounts $DATA/agy | sort -u)\" = 700ugc ]"
check "/etc/ugc-cloud.env is 0600 root" bash -c "stat -c '%a %U' /etc/ugc-cloud.env; [ \"\$(stat -c %a%U /etc/ugc-cloud.env)\" = 600root ]"
check "env file values" bash -c "cat /etc/ugc-cloud.env; grep -qx 'UGC_CLOUD_HOME=$DATA' /etc/ugc-cloud.env && grep -qx 'UGC_CLOUD_PUBLIC_URL=$URL' /etc/ugc-cloud.env"
check "code is read-only for ugc" bash -c "! runuser -u ugc -- touch $APP/x 2>/dev/null"
check "Antigravity CLI: /usr/local/bin/agy, root-owned, runs as ugc with a friend's HOME" bash -c "ls -l /usr/local/bin/agy && [ \"\$(stat -c %U%a /usr/local/bin/agy)\" = root755 ] && runuser -u ugc -- install -d -m 700 $DATA/agy/probe && cd / && runuser -u ugc -- env HOME=$DATA/agy/probe /usr/local/bin/agy --version"
check "agy is not writable by ugc" bash -c "! runuser -u ugc -- test -w /usr/local/bin/agy"
check "ugc-admin runs admin.js as ugc with the settings" bash -c "out=\$(ugc-admin code create --ads 5); echo \"\$out\"; echo \"\$out\" | grep -q '\"uid\":'\$(id -u ugc) && echo \"\$out\" | grep -q '\"home\":\"$DATA\"' && echo \"\$out\" | grep -q '\"args\":\[\"code\",\"create\",\"--ads\",\"5\"\]'"
if [ "$MODE" = instabox ]; then
  check "keepalive command reaches the app without quotes" bash -c "grep -m1 'keepalive=' $DATA/server.log; grep -q 'keepalive=curl -fsS -o /dev/null --max-time 20 $URL/api/health' $DATA/server.log"
fi
if [ "$MODE" = vps ]; then check "ufw firewall (may not work in a container)" ufw status verbose; fi

section "backup.sh"
runuser -u ugc -- sqlite3 "$DATA/db.sqlite" "create table if not exists t(x); insert into t values (42);"
check "backup.sh runs" "$APP/deploy/cloud/backup.sh"
f=$(find "$BK" -name 'ugc-cloud-*.tar.gz' | sort | tail -n 1)
check "backup is 0600 root in a 0700 folder" bash -c "stat -c '%a %U %n' $BK $f; [ \"\$(stat -c %a%U $f)\" = 600root ] && [ \"\$(stat -c %a $BK)\" = 700 ]"
check "backup holds db.sqlite, accounts/, agy/" bash -c "tar -tzf $f | grep -E '^(\./)?(db\.sqlite|accounts/|agy/)$'; tar -tzf $f | grep -qx db.sqlite && tar -tzf $f | grep -qx accounts/ && tar -tzf $f | grep -qx agy/"
check "the database copy is readable" bash -c "d=\$(mktemp -d); tar -xzf $f -C \$d db.sqlite && sqlite3 \$d/db.sqlite 'select x from t' | grep -qx 42"
for _ in $(seq 1 8); do sleep 1.1; "$APP/deploy/cloud/backup.sh" >/dev/null; done
check "only the newest 7 backups are kept" bash -c "ls $BK; [ \$(find $BK -name 'ugc-cloud-*.tar.gz' | wc -l) = 7 ]"

section "update.sh"
echo "update test" >/src/UPDATE-TEST.txt
git -C /src add UPDATE-TEST.txt && git -C /src -c user.email=t@t -c user.name=t commit -qm "update test"
before=$(xvfb_pid)
check "update.sh runs and the app answers" "$APP/deploy/cloud/update.sh"
check "update.sh moved to the new commit" bash -c "[ \"\$(git -C $APP rev-parse HEAD)\" = \"\$(git -C /src rev-parse HEAD)\" ] && test -f $APP/UPDATE-TEST.txt"
check "update.sh left Xvfb running (pid $before)" test "$(xvfb_pid)" = "$before"

section "Setup, second run (no options: must keep mode, repo, branch and settings)"
sed -i 's/^UGC_CLOUD_MAX_JOBS=.*/UGC_CLOUD_MAX_JOBS=3/' /etc/ugc-cloud.env
runuser -u ugc -- touch "$DATA/accounts/marker"
before=$(xvfb_pid)
if [ "$MODE" = instabox ]; then setup; else setup --no-caddy; fi
check "second setup run exits 0" test "$?" = 0
check "edited value kept (MAX_JOBS=3)" grep -qx UGC_CLOUD_MAX_JOBS=3 /etc/ugc-cloud.env
check "public URL kept" grep -qx "UGC_CLOUD_PUBLIC_URL=$URL" /etc/ugc-cloud.env
check "no duplicate keys in the env file" bash -c '! cut -d= -f1 /etc/ugc-cloud.env | sort | uniq -d | grep .'
check "sign-in data untouched" test -f "$DATA/accounts/marker"
check "still on branch cloud/d-deploy and the update commit" bash -c "git -C $APP rev-parse --abbrev-ref HEAD | grep -qx cloud/d-deploy && test -f $APP/UPDATE-TEST.txt"
[ "$SYSTEMD" = 1 ] && check "Xvfb not restarted (unit unchanged)" test "$(xvfb_pid)" = "$before"
check "apt has no duplicate/conflicting sources" bash -c '! apt-get update 2>&1 | grep -Ei "configured multiple times|conflicting|signed-by"; ls /etc/apt/sources.list.d/'
check "health after the second run" curl -fsS http://127.0.0.1:8900/api/health
check "backups kept" bash -c "[ \$(find $BK -name 'ugc-cloud-*.tar.gz' | wc -l) -ge 7 ]"

section "Result: $pass passed, $fail failed"
[ "$fail" = 0 ]
