#!/usr/bin/env bash
# UGC Ad Maker Cloud backup: the database plus the Google sign-ins (accounts/) and the Antigravity sign-ins (agy/),
# in one .tar.gz per run. These files are SECRETS: root-only (0600) in UGC_BACKUP_DIR (default /var/backups/ugc-cloud),
# newest 7 kept. Runs nightly (systemd timer, or supervise.sh); run it by hand any time: sudo backup.sh
# Restore: see deploy/cloud/README.md.

set -euo pipefail
umask 077
[ "$(id -u)" -eq 0 ] || exec sudo -- "$0" "$@"
get_env() { sed -n "s/^$1=//p" /etc/ugc-cloud.env 2>/dev/null | tail -n 1; }
DATA=$(get_env UGC_CLOUD_HOME)
DATA=${DATA:-/var/lib/ugc-cloud}
DEST=$(get_env UGC_BACKUP_DIR)
DEST=${DEST:-/var/backups/ugc-cloud}
KEEP=7

install -d -m 0700 -o root -g root "$DEST"
work=$(mktemp -d "$DEST/.work-XXXXXX")
trap 'rm -rf "$work"' EXIT
out="$DEST/ugc-cloud-$(date +%Y%m%d-%H%M%S).tar.gz"

# A consistent copy of the live database (sqlite's online backup), not a raw file copy.
items=()
if [ -f "$DATA/db.sqlite" ]; then
  sqlite3 "$DATA/db.sqlite" ".backup '$work/db.sqlite'"
  items+=(-C "$work" db.sqlite)
fi
items+=(-C "$DATA" accounts agy)

# Chrome caches are big and rebuild themselves. Chrome keeps writing while it runs, so "file changed" (exit 1) is fine.
rc=0
tar -czf "$out.part" --warning=no-file-changed --ignore-failed-read \
  --exclude='Cache' --exclude='Code Cache' --exclude='GPUCache' --exclude='CacheStorage' --exclude='ScriptCache' \
  --exclude='Crashpad' --exclude='Singleton*' --exclude='.cache' \
  "${items[@]}" || rc=$?
[ "$rc" -le 1 ] || { rm -f "$out.part"; echo "Backup failed (tar exit $rc)." >&2; exit "$rc"; }
chmod 0600 "$out.part"
mv "$out.part" "$out"

# Newest first (the names sort by date); delete all but $KEEP.
find "$DEST" -maxdepth 1 -name 'ugc-cloud-*.tar.gz' | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -f --
echo "Backup: $out ($(du -h "$out" | cut -f1))"
