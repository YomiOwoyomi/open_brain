#!/bin/sh
# Nightly backup example for Open Brain (task H3).
#
# It writes one pg_dump file (custom format) of the Compose database each
# night, with mode 600, and removes the files that are older than 14 days.
# A dump holds real rows: keep the dump folder out of the repository (it is in
# .gitignore and .dockerignore) and copy it to a second disk each week.
#
# Install:
#   1. Copy this file to a folder outside the repository, for example
#      /usr/local/bin/open-brain-backup.sh, and make it executable.
#   2. Replace the two placeholder paths below.
#   3. Add a cron line for root, for example:
#        15 3 * * * /usr/local/bin/open-brain-backup.sh
#   4. Add a weekly job that copies DUMP_DIR to a second disk, for example:
#        30 4 * * 0 rsync -a /path/to/dumps/ /path/to/second-disk/open-brain-dumps/
#
# Restore test (Phase 1 owner task), in a scratch container, never in the real one:
#   docker run -d --rm --name ob_restore -e POSTGRES_PASSWORD=scratch pgvector/pgvector:pg17
#   docker exec -i ob_restore sh -c 'until pg_isready -U postgres; do sleep 1; done'
#   docker exec -i ob_restore createdb -U postgres open_brain
#   docker exec -i ob_restore pg_restore -U postgres -d open_brain --no-owner < /path/to/dumps/<file>.dump
#   docker exec -i ob_restore psql -U postgres -d open_brain -c "SELECT count(*) FROM thoughts"
#   docker rm -f ob_restore
# The row count must agree with brain_stats on the private door.
set -eu

# The folder of the repository (where compose.yaml is).
REPO_DIR=/path/to/open_brain
# The folder for the dump files.
DUMP_DIR=/path/to/dumps
# The number of days to keep a dump.
KEEP_DAYS=14

# New files get mode 600: only the owner can read a dump.
umask 077
mkdir -p "$DUMP_DIR"
cd "$REPO_DIR"

file="$DUMP_DIR/open_brain-$(date +%Y%m%d-%H%M%S).dump"
# Write to a temporary name first, so a failed dump never looks complete.
# A partial file holds real rows, so the trap removes it when the dump fails.
trap 'rm -f "$file.tmp"' EXIT
docker compose exec -T postgres pg_dump -U open_brain -d open_brain -Fc > "$file.tmp"
mv "$file.tmp" "$file"

# Remove the old dumps, and any partial file that an earlier run left.
find "$DUMP_DIR" -name 'open_brain-*.dump' -type f -mtime +"$KEEP_DAYS" -delete
find "$DUMP_DIR" -name 'open_brain-*.dump.tmp' -type f -delete
