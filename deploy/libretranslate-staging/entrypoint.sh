#!/bin/sh
# SOCIA Staging — entrypoint for socia-staging-libretranslate.
#
# Runs at every container start (deploy, restart, and wake-up after Render Free spin-down).
# When LT_API_KEYS=true it (re)seeds the ephemeral API-key SQLite database from LT_API_KEY_SEED,
# then execs the official LibreTranslate entrypoint unchanged. If seeding fails the container exits
# non-zero on purpose: the service must never come up accepting unauthenticated requests.
set -eu

# Defaults are the paths inside the official LibreTranslate image; the SOCIA_LT_* overrides exist
# only so the bootstrap can be exercised locally by tests.
PYTHON_BIN="${SOCIA_LT_PYTHON:-/app/venv/bin/python}"
SEED_SCRIPT="${SOCIA_LT_SEED_SCRIPT:-/usr/local/bin/socia-lt-seed-key.py}"
LT_ENTRYPOINT="${SOCIA_LT_ENTRYPOINT:-/app/scripts/entrypoint.sh}"

if [ "${LT_API_KEYS:-false}" = "true" ]; then
  "$PYTHON_BIN" "$SEED_SCRIPT"
fi

exec "$LT_ENTRYPOINT"
