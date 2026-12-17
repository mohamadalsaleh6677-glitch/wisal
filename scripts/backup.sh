#!/usr/bin/env bash
# SOCIA — full backup (coherent tree + uncommitted workspace changes + docs/artifacts + databases + uploads)
# Usage: scripts/backup.sh [OUT_ROOT]
# Writes a timestamped folder with ZIP archives, pg_dump (custom + plain SQL), git patch and SHA256SUMS.txt
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_ROOT="${1:-${SOCIA_BACKUP_ROOT:-$HOME/socia-backups}}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$OUT_ROOT/$TS"
COH="${COHERENT_TREE:-/tmp/socia-coh}"
DB_URL="${DATABASE_URL:-postgres://ubuntu:ubuntu@127.0.0.1:5432}"
DBS="${BACKUP_DBS:-socia_preview socia_coh}"
mkdir -p "$DEST"

echo "[backup] $DEST"

# 1) ZIP archives via python3 zipfile (no zip binary required)
COH="$COH" PROJECT_DIR="$PROJECT_DIR" DEST="$DEST" python3 - <<'PY'
import os, sys, zipfile, pathlib
coh = os.environ['COH']; proj = os.environ['PROJECT_DIR']; dest = os.environ['DEST']

def zip_dir(src, zpath, exclude_names=(), exclude_rel=()):
    n = 0
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for root, dirs, files in os.walk(src):
            dirs[:] = sorted(d for d in dirs if d not in exclude_names)
            for f in sorted(files):
                full = os.path.join(root, f)
                rel = os.path.relpath(full, src)
                if any(rel == e or rel.startswith(e.rstrip('/') + '/') for e in exclude_rel):
                    continue
                if os.path.islink(full) and not os.path.exists(full):
                    continue
                zf.write(full, rel); n += 1
    print(f'[zip] {os.path.basename(zpath)}: {n} files, {os.path.getsize(zpath)} bytes')

if os.path.isdir(coh):
    zip_dir(coh, os.path.join(dest, 'coherent-tree.zip'), exclude_names={'node_modules', '.git', 'test-results', 'uploads'})
else:
    print('[warn] coherent tree not found at', coh, file=sys.stderr)

# workspace source + docs + public/test + deliverables + artifacts (exclude node_modules, .git, backups)
zip_dir(proj, os.path.join(dest, 'workspace-source.zip'),
        exclude_names={'node_modules', '.git', 'backups', 'test-results', 'uploads', 'artifacts'},
        exclude_rel=('deliverables/socia-program/backups',))
# artifacts (screenshots/reports) stay in the workspace; record a manifest instead of duplicating ~50MB
art = os.path.join(proj, 'artifacts')
with open(os.path.join(dest, 'artifacts-manifest.txt'), 'w') as fh:
    for root, _, files in os.walk(art):
        for f in sorted(files):
            full = os.path.join(root, f)
            fh.write(f'{os.path.getsize(full)}\t{os.path.relpath(full, proj)}\n')

# uploads (workspace + preview upload dir if present)
up_dirs = [d for d in [os.path.join(proj, 'uploads'), os.environ.get('UPLOAD_DIR', ''), '/tmp/socia-pv-up'] if d and os.path.isdir(d)]
with zipfile.ZipFile(os.path.join(dest, 'uploads.zip'), 'w', zipfile.ZIP_DEFLATED) as zf:
    n = 0
    for d in up_dirs:
        for root, _, files in os.walk(d):
            for f in sorted(files):
                full = os.path.join(root, f); rel = os.path.relpath(full, d)
                arc = rel if len(up_dirs) == 1 else (os.path.basename(d.rstrip('/')) + '/' + rel)
                zf.write(full, arc); n += 1
    print(f'[zip] uploads.zip: {n} files, {os.path.getsize(zf.filename)} bytes')
PY

# 2) git snapshot of uncommitted changes (does not commit anything)
cd "$PROJECT_DIR"
git status --short > "$DEST/git-status.txt" 2>/dev/null || true
git log --oneline -5 > "$DEST/git-log.txt" 2>/dev/null || true
git rev-parse HEAD > "$DEST/git-head.txt" 2>/dev/null || true
git diff > "$DEST/uncommitted.patch" 2>/dev/null || true
# include untracked files list
git ls-files --others --exclude-standard > "$DEST/git-untracked.txt" 2>/dev/null || true

# 3) database dumps (schema + data): custom format for restore + plain SQL for auditing
for DB in $DBS; do
  pg_dump -Fc -d "$DB_URL/$DB" -f "$DEST/db-$DB.dump"
  pg_dump -d "$DB_URL/$DB" -f "$DEST/db-$DB.sql"
  pg_dump -s -d "$DB_URL/$DB" -f "$DEST/db-$DB-schema.sql"
  echo "[db] $DB: $(stat -c%s "$DEST/db-$DB.dump") bytes custom, $(stat -c%s "$DEST/db-$DB.sql") bytes sql"
done

# 4) checksums
cd "$DEST"
find . -type f ! -name SHA256SUMS.txt -printf '%P\n' | sort | xargs -d '\n' sha256sum > SHA256SUMS.txt
sha256sum -c SHA256SUMS.txt > /dev/null && echo "[backup] SHA256SUMS verified ($(wc -l < SHA256SUMS.txt) files)"
echo "[backup] DONE -> $DEST"
