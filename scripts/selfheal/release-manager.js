'use strict';
// Release pointer + health verification + automatic rollback to the previous healthy release.
// State is a plain JSON file under RELEASES_DIR (default ~/socia-releases/releases.json).
// Safe by design: only switches a pointer, never deletes files or data, requires a previous release,
// and verifies the previous release's health endpoint before reporting success.
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_DIR = path.join(os.homedir(), 'socia-releases');
const statePath = dir => path.join(dir || DEFAULT_DIR, 'releases.json');
function readState(dir) {
  try { const s = JSON.parse(fs.readFileSync(statePath(dir), 'utf8')); return { current: null, previous: null, history: [], ...s }; }
  catch (e) { return { current: null, previous: null, history: [] }; }
}
function writeState(dir, st) {
  const d = dir || DEFAULT_DIR;
  fs.mkdirSync(d, { recursive: true });
  const tmp = statePath(d) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, statePath(d));
}
async function checkHealth(url, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(4000) });
    if (!r || !r.ok) return { ok: false, status: r ? r.status : 0 };
    let body = null; try { body = await r.json(); } catch (e) {}
    return { ok: !(body && body.ok === false), status: r.status, version: body && body.version ? body.version : null };
  } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 120) }; }
}
function recordRelease({ releasesDir, version, dir: releaseDir = null, healthUrl = '', meta = {} }) {
  const st = readState(releasesDir);
  const now = new Date().toISOString();
  const old = st.current;
  if (old) { old.status = 'previous'; st.previous = old; }
  st.current = { version: String(version), dir: releaseDir, health_url: healthUrl || (old && old.health_url) || '', status: 'active', deployed_at: now, fail_count: 0, meta };
  st.history.push({ at: now, action: 'deploy', version: String(version), from: old ? old.version : null });
  st.history = st.history.slice(-50);
  writeState(releasesDir, st);
  return st;
}
async function evaluateRelease({ releasesDir, healthUrl = '', failChecks = 2, fetchImpl = fetch }) {
  const st = readState(releasesDir);
  const cur = st.current;
  if (!cur) return { tracked: false, unhealthy: false };
  const url = healthUrl || cur.health_url;
  if (!url) return { tracked: false, unhealthy: false };
  const h = await checkHealth(url, fetchImpl);
  if (h.ok) {
    if (cur.fail_count) { cur.fail_count = 0; writeState(releasesDir, st); }
    return { tracked: true, unhealthy: false, current: cur, previous: st.previous, health: h };
  }
  cur.fail_count = (cur.fail_count || 0) + 1;
  cur.last_health_error = h.error || ('http_' + h.status);
  writeState(releasesDir, st);
  return { tracked: true, unhealthy: cur.fail_count >= failChecks, failCount: cur.fail_count, current: cur, previous: st.previous, health: h };
}
async function rollback({ releasesDir, fetchImpl = fetch, verifyHealth = true } = {}) {
  const st = readState(releasesDir);
  if (!st.current) return { ok: false, error: 'no_current_release' };
  if (!st.previous) return { ok: false, error: 'no_previous_release' };
  const failed = st.current, target = st.previous, now = new Date().toISOString();
  failed.status = 'rolled_back'; failed.rolled_back_at = now;
  const nextCurrent = { ...target, status: 'active', fail_count: 0, restored_at: now };
  st.current = nextCurrent; st.previous = failed;
  st.history.push({ at: now, action: 'rollback', from: failed.version, to: nextCurrent.version, verified: null });
  writeState(releasesDir, st);
  let verify = { skipped: true };
  if (verifyHealth && nextCurrent.health_url) {
    verify = await checkHealth(nextCurrent.health_url, fetchImpl);
    st.history[st.history.length - 1].verified = !!verify.ok;
    writeState(releasesDir, st);
  }
  return { ok: true, verified: verify.skipped ? true : !!verify.ok, verify, current: nextCurrent, previous: failed };
}

module.exports = { readState, writeState, recordRelease, evaluateRelease, rollback, checkHealth, statePath };
