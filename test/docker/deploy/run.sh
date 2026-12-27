#!/usr/bin/env bash
# TEST ONLY: tests deploy/cloud/setup-ubuntu.sh in Docker. Needs Docker (Docker Desktop with WSL2 works).
#   bash test/docker/deploy/run.sh instabox [out.txt]   Debian 13 + systemd, --instabox (an Instabox machine)
#   bash test/docker/deploy/run.sh nosystemd [out.txt]  Debian 13 without systemd, --instabox (supervise.sh)
#   bash test/docker/deploy/run.sh vps [out.txt]        Ubuntu 24.04 + systemd, --no-caddy (a VPS)
# The container is removed afterwards; the images ugc-deploy-test:debian13 / :ubuntu2404 stay (small, no app inside).
set -euo pipefail
case=${1:-instabox}
out=${2:-/dev/null}
here=$(cd "$(dirname "$0")" && { pwd -W 2>/dev/null || pwd; })
root=$(cd "$here/../../.." && { pwd -W 2>/dev/null || pwd; })
export MSYS_NO_PATHCONV=1
name=ugc-deploy-test-$case

case $case in
  instabox | nosystemd) tag=debian13 base=debian:13 mode=instabox ;;
  vps) tag=ubuntu2404 base=ubuntu:24.04 mode=vps ;;
  *) echo "usage: run.sh instabox|nosystemd|vps [out.txt]" >&2; exit 2 ;;
esac
docker build -q --build-arg BASE=$base -t ugc-deploy-test:$tag "$here" >/dev/null
docker rm -f "$name" >/dev/null 2>&1 || true
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

common=(--name "$name" --shm-size=1g -v "$root:/work:ro")
if [ "$case" = nosystemd ]; then
  # Chrome's sandbox needs unshare(CLONE_NEWUSER), which Docker's default seccomp profile blocks. --init: a PID 1 that
  # reaps orphans, as any real init does.
  docker run -d "${common[@]}" --init --security-opt seccomp=unconfined ugc-deploy-test:$tag sleep infinity >/dev/null
else
  docker run -d "${common[@]}" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /run/lock ugc-deploy-test:$tag >/dev/null
  docker exec "$name" bash -c 'for i in $(seq 1 60); do s=$(systemctl is-system-running 2>/dev/null); case $s in running|degraded) exit 0;; esac; sleep 1; done; exit 1'
fi
docker exec "$name" bash /work/test/docker/deploy/in-container.sh "$mode" 2>&1 | tee "$out"
