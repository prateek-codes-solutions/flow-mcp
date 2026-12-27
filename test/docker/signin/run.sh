#!/bin/sh
# Runs inside the container: Xvfb on :99, then the harness. dist/ and this folder are mounted read-only, /out is writable.
set -e
Xvfb :99 -screen 0 1280x960x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
sleep 1
exec node /harness/harness.mjs
