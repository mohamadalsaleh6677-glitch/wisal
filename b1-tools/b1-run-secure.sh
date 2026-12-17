#!/usr/bin/env bash
# SOCIA — B1 secure runner (Staging only).
#
# Lets Mousa run the already-tested backup + restore + comparison script (stage1-backup-verify.sh)
# WITHOUT ever putting connection strings or passwords into chat, tickets, shell history or project files.
#
# How the two URLs are supplied (never as command-line arguments):
#   A) Already present in the environment of THIS process — e.g. injected at runtime by a Secret Manager
#      (`op run --env-file=... -- bash mousa-tools/b1-run-secure.sh`, `doppler run -- ...`, Vault agent ...).
#      If the variables are set, the script does not prompt and never displays them.
#   B) Otherwise the script asks for each URL at a hidden prompt (`read -s`: not echoed, not stored in
#      shell history, not written to disk). They live only in this process's memory.
#
# Extra guards wrapped around the tested script (which itself also refuses production-like names,
# a non-empty restore database and identical source/target):
#   - The restore database name MUST be exactly "socia_restore_verify" (no override).
#   - The source database must NOT be "socia_restore_verify".
#   - Neither side's host/db may contain "wisal" or "prod".
#   - Source and restore target must not be the same host+db.
#   - Both URLs must be postgres:// or postgresql:// URLs.
#
# Output: the tested script writes <BACKUP_ROOT>/staging-<UTC>/ (default ~/socia-backups/staging/).
# This wrapper adds report.sanitized.txt (hostnames and any URL removed) next to report.txt and prints
# exactly which files to send back. Dumps are never printed or uploaded.
#
# Run on Linux or WSL with GNU tools. Needs: bash, psql, pg_dump, pg_restore, python3, sha256sum, stat.
set -uo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE="$HERE/stage1-backup-verify.sh"
EXPECTED_RESTORE_DB="socia_restore_verify"
die() { echo "[B1-secure] ERROR: $*" >&2; exit 1; }
log() { echo "[B1-secure] $*"; }

[ -f "$CORE" ] || die "missing tested script: $CORE"

# ---- 1) obtain URLs without echoing them ----
if [ -n "${STAGING_DATABASE_URL:-}" ]; then
  log "source URL: supplied via environment (hidden)"
else
  printf '[B1-secure] Paste the Staging DATABASE_URL (direct/non-pooled) and press Enter (hidden): ' >&2
  IFS= read -rs STAGING_DATABASE_URL; printf '\n' >&2
  STAGING_DATABASE_URL="${STAGING_DATABASE_URL%$'\r'}"
  [ -n "$STAGING_DATABASE_URL" ] || die "empty source URL"
  export STAGING_DATABASE_URL
fi
if [ -n "${STAGING_RESTORE_URL:-}" ]; then
  log "restore URL: supplied via environment (hidden)"
else
  printf '[B1-secure] Paste the %s URL (direct/non-pooled) and press Enter (hidden): ' "$EXPECTED_RESTORE_DB" >&2
  IFS= read -rs STAGING_RESTORE_URL; printf '\n' >&2
  STAGING_RESTORE_URL="${STAGING_RESTORE_URL%$'\r'}"
  [ -n "$STAGING_RESTORE_URL" ] || die "empty restore URL"
  export STAGING_RESTORE_URL
fi

# ---- 2) parse + hard guards (URLs are never printed) ----
PARSED="$(EXPECTED_DB="$EXPECTED_RESTORE_DB" python3 - <<'PY'
import os, sys, urllib.parse as u
src = os.environ.get('STAGING_DATABASE_URL', '')
dst = os.environ.get('STAGING_RESTORE_URL', '')
exp = os.environ['EXPECTED_DB']
def parse(url, label):
    p = u.urlsplit(url.strip())
    if p.scheme not in ('postgres', 'postgresql'): sys.exit(f'{label} URL is not a postgres:// or postgresql:// URL')
    host = (p.hostname or '').lower(); db = (p.path or '').lstrip('/')
    if not host or not db: sys.exit(f'{label} URL is missing a host or database name')
    return host, db
sh, sd = parse(src, 'source')
dh, dd = parse(dst, 'restore')
def bad(h, d): 
    s = (h + ' ' + d).lower()
    return 'wisal' in s or 'prod' in s
if bad(sh, sd): sys.exit('refusing: source host/db looks like production (contains wisal/prod)')
if bad(dh, dd): sys.exit('refusing: restore host/db looks like production (contains wisal/prod)')
if dd != exp: sys.exit(f"refusing: restore target database is '{dd}' but must be exactly '{exp}'")
if sd == exp: sys.exit(f"refusing: source URL points to '{exp}' — source must be the Staging database")
if sh == dh and sd == dd: sys.exit('refusing: restore target is the same database as the source')
print(f'{sh}\t{sd}\t{dh}\t{dd}')
PY
)" || exit 1
IFS=$'\t' read -r SRC_HOST SRC_DB DST_HOST DST_DB <<<"$PARSED"
log "guards passed: source db=$SRC_DB  ->  restore db=$DST_DB  (hosts hidden)"
case "$SRC_HOST$DST_HOST" in *-pooler.*) log "NOTE: a Neon pooled (-pooler) endpoint was detected; if pg_dump/pg_restore fails, use the direct (non-pooler) connection string from Neon → Connect." ;; esac

# ---- 3) run the tested B1 script (it re-checks emptiness of the restore DB and compares everything) ----
export CONFIRM_STAGING_ONLY=yes
export BACKUP_ROOT="${BACKUP_ROOT:-$HOME/socia-backups/staging}"
log "running tested B1 script; this may take a minute on Neon ..."
bash "$CORE"
RC=$?
if [ "$RC" -ne 0 ]; then
  log "B1 FAILED (exit $RC). Do not retry blindly — send the last ~20 lines of this output (they contain no URLs) to the auditor."
  exit "$RC"
fi

# ---- 4) create the sanitized copy of the comparison report (hosts + any URL removed) ----
DEST="$(ls -dt "$BACKUP_ROOT"/staging-* 2>/dev/null | head -1 || true)"
[ -n "$DEST" ] && [ -f "$DEST/report.txt" ] || die "B1 reported success but report.txt was not found under $BACKUP_ROOT"
SRC_HOST="$SRC_HOST" DST_HOST="$DST_HOST" python3 - "$DEST/report.txt" "$DEST/report.sanitized.txt" <<'PY' || die "could not write sanitized report"
import os, re, sys
src, out = sys.argv[1], sys.argv[2]
t = open(src, encoding='utf-8').read()
t = re.sub(r'^source_db_host=\S+', 'source_db_host=<staging-host>', t, flags=re.M)
t = re.sub(r'^restore_db_host=\S+', 'restore_db_host=<restore-host>', t, flags=re.M)
for host, tag in ((os.environ['SRC_HOST'], '<staging-host>'), (os.environ['DST_HOST'], '<restore-host>')):
    if host: t = t.replace(host, tag)
t = re.sub(r'postgres(?:ql)?://\S+', '<redacted-url>', t)
open(out, 'w', encoding='utf-8').write(t)
PY

log "==================== SANITIZED COMPARISON REPORT (safe to send) ===================="
cat "$DEST/report.sanitized.txt"
log "==================================================================================="
log "B1 PASSED. Send back ONLY these (never the .dump/.sql files):"
log "  1) $DEST/report.sanitized.txt"
log "  2) $DEST/SHA256SUMS.txt"
log "  3) the output of: du -sh '$DEST'"
log "If you exported the URLs in this shell by hand, clear them now:  unset STAGING_DATABASE_URL STAGING_RESTORE_URL"
