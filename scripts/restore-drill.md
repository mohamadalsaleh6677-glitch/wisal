# Restore drill (S6)

`scripts/restore-drill.sh` proves that a SOCIA database backup can be restored and verified, using
only local PostgreSQL. It never touches production/staging: remote hosts, production-looking database
names, a target equal to the source, and non-temporary target names are all refused before anything runs.

## Usage

```bash
# Dry-run (default): validates guards and prints the plan, changes nothing
scripts/restore-drill.sh \
  --source-url  "postgres://socia_test:***@127.0.0.1:5432/socia_drill_src" \
  --admin-url   "postgres://socia_test:***@127.0.0.1:5432/postgres"

# Real drill against local PostgreSQL; optionally drop the temp DB created by this run and check /health
scripts/restore-drill.sh \
  --source-url  "..." --admin-url "..." \
  --health-url http://127.0.0.1:3000/health \
  --execute --cleanup
```

Options: `--target-db socia_restore_drill_<suffix>` (default timestamped), `--execute` (actually
dump/restore; without it, dry-run), `--cleanup` (drop ONLY the temporary database created by this
run), `--keep-dump` (keep the temporary dump file; removed otherwise).

## What it does when executed

1. `pg_dump --format=custom` of the local source database into a temp file.
2. `CREATE DATABASE` for the validated temporary target (fails, and drops nothing, if it already exists).
3. `pg_restore --exit-on-error` into the target.
4. Compares `count(*)` for every table in schema `public` between source and target; any mismatch fails.
5. Optional local `--health-url` check (HTTP 200).
6. With `--cleanup`, drops the temporary database created in step 2 only.

Passwords are never printed: all URL output is redacted (`user:***@host`).

## Limits

- Local PostgreSQL only; it cannot be pointed at Neon/Render or any remote host.
- Whole-database logical dump; for large production databases use provider PITR plus a plan-specific runbook.
- No secrets are stored by the script; pass connection URLs through your shell or environment at run time.
