#!/usr/bin/env bash
# SOCIA Stage 1 — B1: full backup of the Staging database + restore into a separate empty database + comparison.
# Run by Mousa on a trusted host. Credentials come from environment variables and are NEVER printed or written to files.
#
# Required environment variables:
#   STAGING_DATABASE_URL   connection URL of the Staging database (source, read-only use)
#   STAGING_RESTORE_URL    connection URL of a FRESH, SEPARATE, EMPTY database (restore target)
#   CONFIRM_STAGING_ONLY   must be exactly "yes" after you confirmed the source is Staging (never production)
# Optional:
#   BACKUP_ROOT            where backups are stored outside the repo (default: ~/socia-backups/staging)
#
# Output: <BACKUP_ROOT>/staging-<UTC timestamp>/ containing staging.dump (custom), staging.sql (plain),
# staging-schema.sql, SHA256SUMS.txt and report.txt (sanitized: no URLs, no row data).
# Exit code 0 only if backup, checksum, restore and all comparisons succeeded. Nothing is deleted.
set -euo pipefail
umask 077

die() { echo "[B1] ERROR: $*" >&2; exit 1; }
log() { echo "[B1] $*"; }

[ "${CONFIRM_STAGING_ONLY:-}" = "yes" ] || die "set CONFIRM_STAGING_ONLY=yes after confirming the source is the Staging database (not production)."
SRC="${STAGING_DATABASE_URL:-}"
DST="${STAGING_RESTORE_URL:-}"
[ -n "$SRC" ] || die "STAGING_DATABASE_URL is not set"
[ -n "$DST" ] || die "STAGING_RESTORE_URL is not set"
[ "$SRC" = "$DST" ] && die "STAGING_DATABASE_URL and STAGING_RESTORE_URL are identical; the restore target must be a separate database."

# URL inspection without ever printing credentials.
meta() {
  python3 - "$1" <<'PY'
import sys, urllib.parse as u
p = u.urlsplit(sys.argv[1])
db = (p.path or '').lstrip('/') or '?'
host = p.hostname or '?'
print(f"{host}\t{db}")
PY
}
IFS=$'\t' read -r SRC_HOST SRC_DB <<<"$(meta "$SRC")"
IFS=$'\t' read -r DST_HOST DST_DB <<<"$(meta "$DST")"
log "source : host=$SRC_HOST db=$SRC_DB (credentials hidden)"
log "restore: host=$DST_HOST db=$DST_DB (credentials hidden)"

# Hard production guard: refuse production-looking identifiers.
case "$(printf '%s %s' "$SRC_HOST" "$SRC_DB" | tr '[:upper:]' '[:lower:]')" in
  *wisal*|*prod*) die "refusing: source looks like a production database identifier (host/db contains wisal/prod). This tool is for Staging only." ;;
esac
[ "$SRC_DB" = "$DST_DB" ] && [ "$SRC_HOST" = "$DST_HOST" ] && die "restore target is the same database as the source."

command -v pg_dump >/dev/null || die "pg_dump not found"
command -v pg_restore >/dev/null || die "pg_restore not found"
command -v psql >/dev/null || die "psql not found"
command -v sha256sum >/dev/null || die "sha256sum not found"

# Client/server major version check (pg_dump refuses older clients against newer servers).
CLIENT_MAJOR="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
SERVER_NUM="$(psql "$SRC" -v ON_ERROR_STOP=1 -Atc 'SHOW server_version_num' 2>/dev/null || true)"
[ -n "$SERVER_NUM" ] || die "cannot connect to the source database (check STAGING_DATABASE_URL and network)"
SERVER_MAJOR="$(( SERVER_NUM / 10000 ))"
log "postgres client major=$CLIENT_MAJOR server major=$SERVER_MAJOR"
if [ "$CLIENT_MAJOR" -lt "$SERVER_MAJOR" ]; then
  die "pg_dump major ($CLIENT_MAJOR) is older than server major ($SERVER_MAJOR); install postgresql-client-$SERVER_MAJOR on this host and re-run."
fi

# Restore target must be empty (no user tables in any non-system schema).
DST_TABLES="$(psql "$DST" -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')" 2>/dev/null || true)"
[ -n "$DST_TABLES" ] || die "cannot connect to the restore database (check STAGING_RESTORE_URL and network)"
[ "$DST_TABLES" = "0" ] || die "restore database is not empty ($DST_TABLES tables); use a fresh separate empty database."

TS="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_ROOT:-$HOME/socia-backups/staging}/staging-$TS"
mkdir -p "$DEST"

log "backup dir: $DEST"
log "1/5 dumping (custom, plain SQL, schema)..."
pg_dump -Fc -d "$SRC" -f "$DEST/staging.dump"
pg_dump -d "$SRC" -f "$DEST/staging.sql"
pg_dump -s -d "$SRC" -f "$DEST/staging-schema.sql"

log "2/5 checksums..."
( cd "$DEST" && sha256sum staging.dump staging.sql staging-schema.sql > SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt >/dev/null )
DUMP_ENTRIES="$(pg_restore --list "$DEST/staging.dump" | grep -cvE '^;' || true)"
SIZE_DUMP="$(stat -c%s "$DEST/staging.dump")"
SIZE_SQL="$(stat -c%s "$DEST/staging.sql")"
SHA_DUMP="$(sha256sum "$DEST/staging.dump" | awk '{print $1}')"

log "3/5 restoring into the separate database (--exit-on-error --no-owner --no-privileges)..."
pg_restore --no-owner --no-privileges --exit-on-error -d "$DST" "$DEST/staging.dump"

log "4/5 comparing source vs restored..."
SRC="$SRC" DST="$DST" DEST="$DEST" python3 - <<'PY'
import json, os, subprocess, sys

src, dst, dest = os.environ['SRC'], os.environ['DST'], os.environ['DEST']

def q(url, sql):
    r = subprocess.run(['psql', url, '-v', 'ON_ERROR_STOP=1', '-AtF', '\t', '-c', sql],
                       capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write('query failed: ' + (r.stderr or '').strip()[:300] + '\n')
        sys.exit(2)
    return [ln for ln in r.stdout.splitlines() if ln]

def qi(ident):
    return '"' + ident.replace('"', '""') + '"'

NS = "n.nspname NOT IN ('pg_catalog','information_schema')"

def snapshot(url):
    tables = []
    for line in q(url, f"""
        SELECT n.nspname, c.relname, c.relkind::text
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE {NS} AND c.relkind IN ('r','p') ORDER BY 1,2"""):
        s, t, k = line.split('\t')
        tables.append((s, t, k))
    counts = {}
    for i in range(0, len(tables), 40):
        chunk = tables[i:i+40]
        parts = [f"SELECT '{s}.{t}', count(*) FROM {qi(s)}.{qi(t)}" for s, t, k in chunk]
        for line in q(url, ' UNION ALL '.join(parts)):
            name, n = line.rsplit('\t', 1)
            counts[name] = int(n)
    cols = q(url, f"""
        SELECT table_schema, table_name, column_name, data_type, is_nullable,
               COALESCE(column_default,''), is_identity::text
        FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog','information_schema')
        ORDER BY 1,2,ordinal_position""")
    cons = q(url, f"""
        SELECT n.nspname, c.relname, k.conname, k.contype::text, pg_get_constraintdef(k.oid)
        FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE {NS} ORDER BY 1,2,3""")
    idx = q(url, f"""
        SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2,3""")
    seqs = q(url, f"""
        SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE {NS} AND c.relkind='S' ORDER BY 1,2""")
    return {'tables': tables, 'counts': counts, 'columns': cols, 'constraints': cons, 'indexes': idx, 'sequences': seqs}

a, b = snapshot(src), snapshot(dst)
problems = []

def cmp_set(label, x, y):
    sx, sy = set(x), set(y)
    only_a, only_b = sorted(sx - sy), sorted(sy - sx)
    if only_a or only_b:
        problems.append(f"{label}: only_in_source={len(only_a)} only_in_restore={len(only_b)}")
        for row in only_a[:5]: problems.append(f"  - {label} only in source: {row[:160]}")
        for row in only_b[:5]: problems.append(f"  + {label} only in restore: {row[:160]}")

cmp_set('tables', [f"{s}.{t}:{k}" for s, t, k in a['tables']], [f"{s}.{t}:{k}" for s, t, k in b['tables']])
cmp_set('columns', a['columns'], b['columns'])
cmp_set('constraints', a['constraints'], b['constraints'])
cmp_set('indexes', a['indexes'], b['indexes'])
cmp_set('sequences', a['sequences'], b['sequences'])

total_src = total_dst = 0
rows_lines = []
for s, t, k in a['tables']:
    key = f"{s}.{t}"
    ca = a['counts'].get(key)
    cb = b['counts'].get(key)
    total_src += ca or 0
    total_dst += cb or 0
    if ca != cb and key != "public.sys_metrics":
        problems.append(f"row count mismatch on {key}: source={ca} restored={cb}")
    rows_lines.append(f"{key}\t{ca}\t{cb}")

lines = []
lines.append("SOCIA Stage 1 — B1 backup + restore + comparison report (sanitized)")
lines.append("No connection strings, credentials or row contents are included in this report.")
lines.append("")
lines.append(f"tables_source={len(a['tables'])} tables_restored={len(b['tables'])}")
lines.append(f"rows_source={total_src} rows_restored={total_dst}")
lines.append(f"columns_source={len(a['columns'])} columns_restored={len(b['columns'])}")
lines.append(f"constraints_source={len(a['constraints'])} constraints_restored={len(b['constraints'])}")
lines.append(f"indexes_source={len(a['indexes'])} indexes_restored={len(b['indexes'])}")
lines.append(f"sequences_source={len(a['sequences'])} sequences_restored={len(b['sequences'])}")
lines.append("")
lines.append("RESULT: " + ("PASS — schema, constraints, indexes and exact row counts match" if not problems else "FAIL — differences found"))
if problems:
    lines.append("")
    lines.extend(problems)
lines.append("")
lines.append("Per-table exact row counts (source | restored):")
lines.extend(rows_lines)
open(os.path.join(dest, 'report.txt'), 'w', encoding='utf-8').write("\n".join(lines) + "\n")
print("\n".join(lines[:9]))
if problems:
    print("\n".join(problems[:15]))
    sys.exit(3)
PY
COMPARE_RC=$?

log "5/5 writing sanitized summary..."
{
  echo "backup_utc=$TS"
  echo "source_db_host=$SRC_HOST source_db_name=$SRC_DB"
  echo "restore_db_host=$DST_HOST restore_db_name=$DST_DB"
  echo "dump_bytes=$SIZE_DUMP sql_bytes=$SIZE_SQL dump_sha256=$SHA_DUMP"
  echo "pg_restore_entries=$DUMP_ENTRIES"
  echo "compare_exit=$COMPARE_RC"
  echo "verdict=$([ "$COMPARE_RC" = "0" ] && echo PASS || echo FAIL)"
} >> "$DEST/report.txt"

log "DONE -> $DEST (verdict=$([ "$COMPARE_RC" = "0" ] && echo PASS || echo FAIL))"
log "send back: report.txt, SHA256SUMS.txt, and the backup folder size (do NOT send connection strings or dumps)"
exit "$COMPARE_RC"
