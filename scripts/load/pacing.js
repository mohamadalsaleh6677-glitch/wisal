'use strict';
// Wave4 load-generator pacing helpers (pure functions, no I/O — unit-tested by test/wave4-loadgen.test.js).
//
// Why this file exists: the wave1–wave3 generator was closed-loop. It capped in-flight requests at
// MAX_INFLIGHT (128 per shard × 4 = 512) and only logged request latency from the moment a request
// was actually sent. When the server slowed down, the generator simply sent fewer requests, so the
// measured RPS stopped at ~385–400 and the latency never showed the queue a real user would see
// (coordinated omission). The helpers below implement an open-loop schedule: every operation has a
// due time derived from the target arrival rate; latency is measured from that due time; anything
// dropped because a safety cap was hit is counted as `missed`, and the stage fails unless the
// completed throughput reaches the target.

/**
 * Advance an open-loop schedule up to `nowMs`.
 * - ratePerSec: operations per second this worker should offer (fractional allowed).
 * - inflight / maxInflight: safety cap so a broken target cannot exhaust memory/sockets.
 *   Operations that are due while the cap is reached are DROPPED and counted in `missed`
 *   (the schedule still advances past them so the generator does not burst later).
 * Returns the due timestamps to launch now, the next due timestamp, and how many were missed.
 */
function advanceOpenLoop({ nextDueMs, nowMs, ratePerSec, inflight = 0, maxInflight = Infinity }) {
  const rate = Number(ratePerSec);
  const now = Number(nowMs);
  let next = Number.isFinite(nextDueMs) ? Number(nextDueMs) : now;
  if (!(rate > 0) || !Number.isFinite(now)) return { dueAt: [], nextDueMs: next, missed: 0 };
  const step = 1000 / rate;
  const dueAt = [];
  let missed = 0;
  let room = Math.max(0, Math.floor((Number.isFinite(maxInflight) ? maxInflight : Infinity) - inflight));
  // Hard loop guard: never schedule more than ~10 minutes worth of ops in one call even if `now`
  // jumped far ahead (e.g. the event loop of the generator itself was blocked).
  const maxOps = Math.max(1, Math.ceil(rate * 600));
  let ops = 0;
  while (next <= now && ops < maxOps) {
    if (room > 0) { dueAt.push(next); room--; } else { missed++; }
    next += step;
    ops++;
  }
  if (next <= now) {
    // Still behind after the guard: skip straight to now to avoid an unbounded catch-up burst.
    // Number of due points strictly in [next, now] = floor((now - next) / step) + 1.
    const behind = Math.floor((now - next) / step) + 1;
    missed += behind; next = now + step;
  }
  return { dueAt, nextDueMs: next, missed };
}

/**
 * Completed throughput over the busy period [firstMs, lastMs] (completion-to-completion).
 * This is the honest "delivered RPS": it does not depend on how long the stage ran before the
 * first completion, and it includes the drain of requests that were due inside the window.
 */
function completionRps({ count, firstMs, lastMs }) {
  const n = Number(count) || 0;
  if (n <= 0) return 0;
  // Missing or non-positive time span cannot demonstrate any rate: return null (a positive target
  // then fails the gate) instead of reporting the raw count as RPS.
  if (firstMs == null || lastMs == null) return null;
  const span = (Number(lastMs) - Number(firstMs)) / 1000;
  if (!(span > 0)) return null;
  return Math.round((n / span) * 10) / 10;
}

/**
 * Success gate: a stage only passes when it actually delivered the target throughput.
 * `toleranceRps` (default 0.5) only absorbs rounding of the one-decimal RPS figure.
 */
function rpsGate({ achievedRps, targetRps, minRatio = 1, toleranceRps = 0.5 }) {
  const target = Number(targetRps) || 0;
  const achieved = Number(achievedRps) || 0;
  // ratio must be in (0, 10]; anything else (0, negative, NaN) falls back to 1 — never disables the gate.
  const rawRatio = Number(minRatio);
  const ratio = Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 10 ? rawRatio : 1;
  if (!(target > 0)) return { ok: true, ratio: 1, required: 0, reason: null };
  const required = target * ratio;
  const ok = achieved + toleranceRps >= required;
  return {
    ok,
    ratio: Math.round((achieved / target) * 1000) / 1000,
    required: Math.round(required * 10) / 10,
    reason: ok ? null : `RPS gate failed: achieved ${achieved} RPS < required ${Math.round(required * 10) / 10} (target ${target} x ${ratio})`,
  };
}

/**
 * Final (post-drain) verdict for a stage. The per-second gates run while the stage is measuring;
 * completions that land during the drain after the measure window are merged into the stage totals
 * afterwards, so the final totals must be checked again here:
 *  - open-loop safety cap dropped operations (`missed > 0`) => the offered load was not served;
 *  - requests still in flight after the drain timeout;
 *  - final 5xx / network error rates (same thresholds as the live gates);
 *  - delivered throughput gate (rpsGate).
 */
function finalGate({ achievedRps, targetRps, minRatio = 1, missed = 0, inflightLeft = 0,
  s5xx = 0, netErr = 0, total = 0, max5xxRate = 0.02, maxNetErrRate = 0.02 }) {
  const n = Math.max(0, Number(total) || 0);
  if (Number(missed) > 0) return { ok: false, reason: `open-loop safety cap dropped ${missed} due operations` };
  if (Number(inflightLeft) > 0) return { ok: false, reason: `drain timeout: ${inflightLeft} requests still in flight` };
  if (n > 0 && Number(netErr) / n > Number(maxNetErrRate)) return { ok: false, reason: `network error rate ${(Number(netErr) / n * 100).toFixed(2)}% > ${(Number(maxNetErrRate) * 100).toFixed(2)}%` };
  if (n > 0 && Number(s5xx) / n > Number(max5xxRate)) return { ok: false, reason: `5xx rate ${(Number(s5xx) / n * 100).toFixed(2)}% > ${(Number(max5xxRate) * 100).toFixed(2)}%` };
  const gate = rpsGate({ achievedRps, targetRps, minRatio });
  return { ok: gate.ok, reason: gate.reason };
}

module.exports = { advanceOpenLoop, completionRps, rpsGate, finalGate };
