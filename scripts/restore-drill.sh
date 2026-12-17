#!/usr/bin/env bash
# SOCIA — local restore drill (S6).
#
# Dumps a LOCAL source database, restores it into a brand-new temporary LOCAL database,
# compares row counts (count(*)) for every table in schema `public`, optionally checks a
# health URL, and optionally drops the temporary database it created when --cleanup is given.
#
# Safety guards (refuse with exit code 2, before touching anything):
#   - source/admin URLs must be local (localhost / 127.0.0.1 / ::1) and postgres:// or postgresql://
#   - source database name must not look like production/staging (prod, production, live, staging)
#   - target database name must start with "socia_restore_drill_" and differ from the source
#   - --cleanup only ever drops the temporary database created by THIS run (never an existing one)
#   - passwords are never printed (URLs are redacted in output)
#
# Usage:
#   scripts/restore-drill.sh --source-url postgres://user:pw@127.0.0.1:5432/db \
#       --admin-url postgres://user:pw@127.0.0.1:5432/postgres \
#       [--target-db socia_restore_drill_<suffix>] [--health-url http://127.0.0.1:3000/health]
#       [--execute] [--cleanup] [--keep-dump]
# Default is a dry-run: validates guards, prints the plan, exits 0 without touching the DB.
set -euo pipefail

SOURCE_URL=""; ADMIN_URL=""; TARGET_DB=""; HEALTH_URL=""; EXECUTE=0; CLEANUP=0; KEEP_DUMP=0

die_guard() { echo "REFUSED: $*" >&2; exit 2; }
die_run() { echo "FAILED: $*" >&2; exit 1; }

redact() { printf '%s' "$1" | sed -E 's#(://[^:@/]+):[^@/]*@#\1:***@#g'; }

usage() { sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --source-url) [ $# -ge 2 ] || die_guard "--source-url needs a value"; SOURCE_URL="$2"; shift 2 ;;
    --source-url=*) SOURCE_URL="${1#*=}"; shift ;;
    --admin-url) [ $# -ge 2 ] || die_guard "--admin-url needs a value"; ADMIN_URL="$2"; shift 2 ;;
    --admin-url=*) ADMIN_URL="${1#*=}"; shift ;;
    --target-db) [ $# -ge 2 ] || die_guard "--target-db needs a value"; TARGET_DB="$2"; shift 2 ;;
    --target-db=*) TARGET_DB="${1#*=}"; shift ;;
    --health-url) [ $# -ge 2 ] || die_guard "--health-url needs a value"; HEALTH_URL="$2"; shift 2 ;;
    --health-url=*) HEALTH_URL="${1#*=}"; shift ;;
    --execute) EXECUTE=1; shift ;;
    --cleanup) CLEANUP=1; shift ;;
    --keep-dump) KEEP_DUMP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die_guard "unknown argument: $1" ;;
  esac
done

# Parse a postgres URL without ever printing credentials. Output: scheme host dbname
parse_url() {
  python3 - "$1" <<'PY'
import sys, urllib.parse as u
try:
    p = u.urlsplit(sys.argv[1])
except Exception:
    print("ERR"); sys.exit(0)
if p.scheme not in ("postgres", "postgresql") or not p.hostname or not (p.path or "").strip("/"):
    print("ERR"); sys.exit(0)
print("OK|%s|%s|%s" % (p.scheme, p.hostname.lower(), u.unquote(p.path.lstrip("/"))))
PY
}

rewrite_dbname() {
  python3 - "$1" "$2" <<'PY'
import sys, urllib.parse as u
p = u.urlsplit(sys.argv[1])
netloc = p.netloc
print(u.urlunsplit((p.scheme, netloc, "/" + u.quote(sys.argv[2], safe=""), p.query, p.fragment)))
PY
}

is_local_host() { case "$1" in localhost|127.0.0.1|::1) return 0 ;; *) return 1 ;; esac; }

looks_like_prod() {
  local n; n="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$n" in *prod*|*staging*|*live*) return 0 ;; esac
  case "$n" in *_live|*-live|live_*|live-*) return 0 ;; esac
  return 1
}

[ -n "$SOURCE_URL" ] || die_guard "--source-url is required"
[ -n "$ADMIN_URL" ] || die_guard "--admin-url is required"
command -v pg_dump >/dev/null 2>&1 || die_guard "pg_dump not found in PATH"
command -v pg_restore >/dev/null 2>&1 || die_guard "pg_restore not found in PATH"
command -v psql >/dev/null 2>&1 || die_guard "psql not found in PATH"

SRC_PARSED="$(parse_url "$SOURCE_URL")"; [ "${SRC_PARSED%%|*}" = "OK" ] || die_guard "invalid --source-url (must be postgres:// or postgresql:// with host and database)"
ADM_PARSED="$(parse_url "$ADMIN_URL")"; [ "${ADM_PARSED%%|*}" = "OK" ] || die_guard "invalid --admin-url (must be postgres:// or postgresql:// with host and database)"
IFS='|' read -r _ SRC_SCHEME SRC_HOST SRC_DB <<<"$SRC_PARSED"
IFS='|' read -r _ ADM_SCHEME ADM_HOST ADM_DB <<<"$ADM_PARSED"

is_local_host "$SRC_HOST" || die_guard "source host '$SRC_HOST' is not local (only localhost/127.0.0.1/::1 allowed)"
is_local_host "$ADM_HOST" || die_guard "admin host '$ADM_HOST' is not local (only localhost/127.0.0.1/::1 allowed)"
looks_like_prod "$SRC_DB"  && die_guard "source database '$SRC_DB' looks like production/staging; refusing"
looks_like_prod "$ADM_DB"  && die_guard "admin database '$ADM_DB' looks like production/staging; refusing"
[ -n "$TARGET_DB" ] || TARGET_DB="socia_restore_drill_$(date -u +%Y%m%d%H%M%S)_$$"
case "$TARGET_DB" in
  socia_restore_drill_*) ;;
  *) die_guard "target database '$TARGET_DB' must start with 'socia_restore_drill_' (explicit temporary name)" ;;
esac
if ! printf '%s' "$TARGET_DB" | grep -Eq '^socia_restore_drill_[a-z0-9_]+$'; then
  die_guard "target database '$TARGET_DB' may only contain lowercase letters, digits and underscores after the prefix"
fi
[ "$TARGET_DB" != "$SRC_DB" ] || die_guard "target database must differ from the source database"
if [ -n "$HEALTH_URL" ]; then
  case "$HEALTH_URL" in http://localhost:*|http://127.0.0.1:*|http://\[::1\]:*) ;; *) die_guard "--health-url must be a local http URL (localhost/127.0.0.1)" ;; esac
fi

DUMP="$(mktemp "${TMPDIR:-/tmp}/socia-restore-drill.XXXXXX.dump")"
CREATED_TARGET=0
cleanup_dump() { if [ "$KEEP_DUMP" = "0" ] && [ -f "$DUMP" ]; then rm -f "$DUMP"; fi; }
trap cleanup_dump EXIT

echo "== SOCIA restore drill (S6) =="
echo "mode        : $([ "$EXECUTE" = "1" ] && echo EXECUTE || echo DRY-RUN)"
echo "source      : $(redact "$SOURCE_URL") (db=$SRC_DB host=$SRC_HOST)"
echo "admin       : $(redact "$ADMIN_URL") (db=$ADM_DB host=$ADM_HOST)"
echo "target      : $TARGET_DB (new temporary local database; different from source)"
echo "cleanup     : $([ "$CLEANUP" = "1" ] && echo 'drop the temporary DB created by this run' || echo 'keep the temporary DB (no deletion)')"
echo "health check: ${HEALTH_URL:-none}"

if [ "$EXECUTE" != "1" ]; then
  echo "DRY-RUN: guards passed. Nothing was dumped, created, modified or deleted."
  echo "Re-run with --execute (and optionally --cleanup) to perform the drill."
  exit 0
fi

echo "-- 1/5 dump source (pg_dump custom format, local)"
pg_dump --no-owner --no-privileges --format=custom --file "$DUMP" "$SOURCE_URL" || die_run "pg_dump failed for $(redact "$SOURCE_URL")"

echo "-- 2/5 create temporary target database '$TARGET_DB'"
if psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE \"$TARGET_DB\"" >/dev/null 2>"${DUMP}.err"; then
  CREATED_TARGET=1
else
  err="$(tr '\n' ' ' < "${DUMP}.err" | sed -E 's#(://[^:@/]+):[^@/]*@#\1:***@#g')"; rm -f "${DUMP}.err"
  die_run "could not create temporary database '$TARGET_DB' (it may already exist); nothing was dropped: $err"
fi
rm -f "${DUMP}.err"
TARGET_URL="$(rewrite_dbname "$ADMIN_URL" "$TARGET_DB")"

if [ "$CLEANUP" = "1" ]; then
  # Only ever drop the database created above in this run.
  cleanup_target() {
    if [ "$CREATED_TARGET" = "1" ]; then
      echo "-- cleanup: dropping temporary database '$TARGET_DB' created by this run"
      psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$TARGET_DB\"" >/dev/null 2>&1 || echo "WARN: could not drop '$TARGET_DB' (connections still open?)" >&2
      CREATED_TARGET=0
    fi
  }
  trap 'cleanup_dump; cleanup_target' EXIT
fi

echo "-- 3/5 restore into '$TARGET_DB'"
pg_restore --no-owner --no-privileges --exit-on-error --dbname "$TARGET_URL" "$DUMP" || die_run "pg_restore failed"

echo "-- 4/5 compare count(*) for every table in schema public"
TABLES="$(psql "$SOURCE_URL" -At -v ON_ERROR_STOP=1 -c "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")" || die_run "could not list source tables"
MISMATCH=0; CHECKED=0
while IFS= read -r tbl; do
  [ -n "$tbl" ] || continue
  safe="${tbl//\"/\"\"}"
  s="$(psql "$SOURCE_URL" -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM \"$safe\"")"
  d="$(psql "$TARGET_URL" -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM \"$safe\"")"
  CHECKED=$((CHECKED + 1))
  if [ "$s" != "$d" ]; then MISMATCH=$((MISMATCH + 1)); echo "  MISMATCH $tbl: source=$s target=$d"; fi
done <<<"$TABLES"
echo "tables checked: $CHECKED, mismatches: $MISMATCH"
[ "$MISMATCH" = "0" ] || die_run "row-count mismatch after restore ($MISMATCH tables)"

if [ -n "$HEALTH_URL" ]; then
  echo "-- 5/5 health check $HEALTH_URL"
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$HEALTH_URL" || echo 000)"
  echo "health HTTP status: $code"
  [ "$code" = "200" ] || die_run "health check returned $code"
else
  echo "-- 5/5 health check skipped (no --health-url)"
fi

echo "RESTORE_DRILL_OK source_db=$SRC_DB target_db=$TARGET_DB tables=$CHECKED mismatches=0"
if [ "$CLEANUP" != "1" ]; then echo "note: temporary database '$TARGET_DB' was kept (pass --cleanup to drop it)."; fi
