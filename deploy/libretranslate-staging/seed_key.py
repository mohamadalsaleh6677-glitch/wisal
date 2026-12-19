#!/usr/bin/env python3
"""SOCIA Staging — seed the LibreTranslate API-key database from a secret environment variable.

LibreTranslate v1.11.0 stores API keys in a small SQLite table (libretranslate/api_keys.py):

    CREATE TABLE IF NOT EXISTS api_keys (
        api_key    TEXT NOT NULL,
        req_limit  INTEGER NOT NULL,
        char_limit INTEGER DEFAULT NULL,
        PRIMARY KEY(api_key)
    )

Render's free plan has an ephemeral filesystem, so this database is empty after every deploy,
restart or spin-down. The wrapper image runs this script at container start to recreate it from
LT_API_KEY_SEED (a Render secret; sync:false in render.staging.yaml).

Security notes:
  * The key is read from the environment only — never from argv, so it does not show up in the
    process list or in Render's start-command logs.
  * The key is never printed; only counts and limits are logged.
  * The script replaces the whole table, so rotating LT_API_KEY_SEED (followed by a deploy or
    restart, which Render always performs for an env change) revokes the previous key.
  * The database file is created with mode 0600.

Env vars:
  LT_API_KEY_SEED        required secret (>= 16 chars, no whitespace)
  LT_API_KEYS_DB_PATH    optional, default /app/db/api_keys.db
  LT_API_KEY_REQ_LIMIT   optional requests/minute for the key, default 60
  LT_API_KEY_CHAR_LIMIT  optional characters/request for the key, default 2000
"""
import os
import sqlite3
import sys

DEFAULT_DB_PATH = "/app/db/api_keys.db"
MIN_SEED_LEN = 16

CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS api_keys (
    api_key    TEXT NOT NULL,
    req_limit  INTEGER NOT NULL,
    char_limit INTEGER DEFAULT NULL,
    PRIMARY KEY(api_key)
)
"""


def fail(message):
    # Messages here never include the seed or any environment value.
    print("[lt-seed] " + message, file=sys.stderr)
    return 1


def positive_int(name, default):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(name + " must be an integer")
    if value < 1:
        raise ValueError(name + " must be >= 1")
    return value


def main():
    seed = (os.environ.get("LT_API_KEY_SEED") or "").strip()
    if len(seed) < MIN_SEED_LEN or any(ch.isspace() for ch in seed):
        return fail("LT_API_KEY_SEED is missing, shorter than %d characters, or contains whitespace" % MIN_SEED_LEN)

    try:
        req_limit = positive_int("LT_API_KEY_REQ_LIMIT", 60)
        char_limit = positive_int("LT_API_KEY_CHAR_LIMIT", 2000)
    except ValueError as exc:
        return fail(str(exc))

    db_path = (os.environ.get("LT_API_KEYS_DB_PATH") or "").strip() or DEFAULT_DB_PATH
    db_dir = os.path.dirname(db_path)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)

    conn = None
    try:
        conn = sqlite3.connect(db_path)
        conn.execute(CREATE_TABLE_SQL)
        # Replace any previous key so a rotated seed revokes the old key after restart/deploy.
        conn.execute("DELETE FROM api_keys")
        conn.execute(
            "INSERT INTO api_keys(api_key, req_limit, char_limit) VALUES(?, ?, ?)",
            (seed, req_limit, char_limit),
        )
        conn.commit()
    except sqlite3.Error as exc:
        return fail("could not write %s: %s" % (db_path, exc.__class__.__name__))
    finally:
        if conn is not None:
            conn.close()

    try:
        os.chmod(db_path, 0o600)
    except OSError:
        pass
    print("[lt-seed] stored 1 API key (req_limit=%d, char_limit=%d) in %s" % (req_limit, char_limit, db_path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
