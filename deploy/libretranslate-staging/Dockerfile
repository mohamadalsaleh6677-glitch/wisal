# SOCIA Staging — wrapper image for socia-staging-libretranslate.
#
# Render's free plan has an ephemeral filesystem: the SQLite API-key database
# (db/api_keys.db, see LibreTranslate libretranslate/api_keys.py) is empty after every deploy,
# restart or spin-down. This wrapper keeps the official image untouched except for a small
# entrypoint that re-seeds that database from the secret env var LT_API_KEY_SEED on every start,
# then hands off to the original /app/scripts/entrypoint.sh.
#
# Base image is pinned to the exact LibreTranslate release audited for Staging (v1.11.0).
FROM docker.io/libretranslate/libretranslate:v1.11.0

USER root
COPY deploy/libretranslate-staging/seed_key.py /usr/local/bin/socia-lt-seed-key.py
COPY deploy/libretranslate-staging/entrypoint.sh /usr/local/bin/socia-lt-entrypoint.sh
RUN chmod 0755 /usr/local/bin/socia-lt-entrypoint.sh /usr/local/bin/socia-lt-seed-key.py \
 && chown root:root /usr/local/bin/socia-lt-entrypoint.sh /usr/local/bin/socia-lt-seed-key.py
USER libretranslate

# Same working directory and user as the official image (WORKDIR /app, USER libretranslate).
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/socia-lt-entrypoint.sh"]
