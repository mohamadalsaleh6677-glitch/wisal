'use strict';
// Wave4: open-loop load-generator pacing helpers — pure unit tests (no server, no database, no network).
// These pin the behaviour the wave3 results were missing: the generator must keep its arrival rate
// when the server slows down, count anything it drops, and fail a stage that did not deliver 100%.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advanceOpenLoop, completionRps, rpsGate, finalGate } = require('../scripts/load/pacing');

test('wave4 pacing: open-loop schedule launches at the target rate and spaces due times by 1/rate', () => {
  let next = 1000; const due = [];
  // 20 ms ticks at 500 ops/s -> 10 ops per tick, 25 ticks = 0.5 s -> ~250 ops.
  for (let i = 0; i < 25; i++) {
    const r = advanceOpenLoop({ nextDueMs: next, nowMs: 1000 + (i + 1) * 20, ratePerSec: 500, inflight: 0, maxInflight: 10000 });
    due.push(...r.dueAt); next = r.nextDueMs;
    assert.equal(r.missed, 0);
  }
  assert.ok(due.length >= 249 && due.length <= 251, 'offered operations match rate × time, got ' + due.length);
  for (let i = 1; i < due.length; i++) assert.ok(Math.abs((due[i] - due[i - 1]) - 2) < 1e-6, '2 ms spacing at 500/s');
});

test('wave4 pacing: hitting the safety cap drops due operations and counts them instead of bursting later', () => {
  const r = advanceOpenLoop({ nextDueMs: 0, nowMs: 100, ratePerSec: 100, inflight: 45, maxInflight: 50 });
  assert.equal(r.dueAt.length, 5, 'only the free 5 slots are launched');
  assert.ok(r.missed >= 5, 'the remaining due operations are reported as missed, got ' + r.missed);
  assert.ok(r.nextDueMs > 100, 'schedule moves past now so missed operations are not replayed as a burst');
});

test('wave4 pacing: a slow generator tick catches up on the same schedule (arrival rate is independent of server speed)', () => {
  // One 200 ms tick at 100/s = due operations with distinct due times inside the tick (inclusive).
  const r = advanceOpenLoop({ nextDueMs: 0, nowMs: 200, ratePerSec: 100, inflight: 0, maxInflight: 1000 });
  assert.equal(r.dueAt.length, 21, 'due times 0,10,…,200 are all ≤ now');
  assert.equal(r.dueAt[0], 0);
  assert.equal(r.dueAt[20], 200);
  assert.ok(r.nextDueMs > 200);
});

test('wave4 pacing: delivered RPS is completion-to-completion over the busy period', () => {
  assert.equal(completionRps({ count: 4000, firstMs: 1000, lastMs: 21000 }), 200);
  assert.equal(completionRps({ count: 100, firstMs: 5000, lastMs: 5100 }), 1000);
  assert.equal(completionRps({ count: 0, firstMs: null, lastMs: null }), 0);
});

test('wave4 pacing: RPS gate rejects the wave3 5000 result and accepts a delivered target', () => {
  const fail = rpsGate({ achievedRps: 385.3, targetRps: 1000, minRatio: 1 });
  assert.equal(fail.ok, false);
  assert.match(fail.reason, /RPS gate failed: achieved 385\.3 RPS < required 1000/);
  assert.equal(rpsGate({ achievedRps: 1000, targetRps: 1000, minRatio: 1 }).ok, true);
  assert.equal(rpsGate({ achievedRps: 999.6, targetRps: 1000, minRatio: 1 }).ok, true, '0.5 RPS rounding tolerance only');
  assert.equal(rpsGate({ achievedRps: 999, targetRps: 1000, minRatio: 1 }).ok, false);
  assert.equal(rpsGate({ achievedRps: 900, targetRps: 1000, minRatio: 0.9 }).ok, true, 'ratio is configurable');
  assert.equal(rpsGate({ achievedRps: 0, targetRps: 0, minRatio: 1 }).ok, true);
});

test('wave4 pacing: the 10-minute catch-up guard counts exactly the skipped due points (floor, not ceil)', () => {
  // rate 0.1/s -> step 10 s; guard allows 60 ops (600 s). now = 615 s -> due points 600 s and 610 s remain.
  const r = advanceOpenLoop({ nextDueMs: 0, nowMs: 615000, ratePerSec: 0.1, inflight: 0, maxInflight: Infinity });
  assert.equal(r.dueAt.length, 60);
  assert.equal(r.missed, 2, 'remaining due points are 600000 and 610000');
  assert.equal(r.nextDueMs, 625000, 'schedule resumes one step after the last due point');
});

test('wave4 pacing: completionRps returns null (not the raw count) when the time span is missing or zero', () => {
  assert.equal(completionRps({ count: 5, firstMs: 1000, lastMs: 1000 }), null);
  assert.equal(completionRps({ count: 5, firstMs: null, lastMs: 2000 }), null);
  assert.equal(completionRps({ count: 5, firstMs: 1000, lastMs: 500 }), null);
  // A null throughput never passes a positive target, but an empty stage with target 0 still passes.
  assert.equal(rpsGate({ achievedRps: completionRps({ count: 5, firstMs: null, lastMs: null }), targetRps: 10, minRatio: 1 }).ok, false);
  assert.equal(rpsGate({ achievedRps: completionRps({ count: 0, firstMs: null, lastMs: null }), targetRps: 0, minRatio: 1 }).ok, true);
});

test('wave4 pacing: an out-of-range min-rps-ratio cannot disable the throughput gate', () => {
  assert.equal(rpsGate({ achievedRps: 5, targetRps: 10, minRatio: 0 }).ok, false, 'ratio 0 falls back to 1');
  assert.equal(rpsGate({ achievedRps: 5, targetRps: 10, minRatio: -2 }).ok, false, 'negative ratio falls back to 1');
  assert.equal(rpsGate({ achievedRps: 5, targetRps: 10, minRatio: NaN }).ok, false, 'NaN ratio falls back to 1');
  assert.equal(rpsGate({ achievedRps: 5, targetRps: 10, minRatio: 50 }).ok, false, 'ratio above 10 falls back to 1');
  assert.equal(rpsGate({ achievedRps: 100, targetRps: 10, minRatio: 50 }).ok, true, 'fallback to 1 means 10x target passes');
  assert.equal(rpsGate({ achievedRps: 1500, targetRps: 1000, minRatio: 1.5 }).ok, true, 'ratio 1.5 is valid');
});

test('wave4 pacing: finalGate fails a stage that dropped ops, left requests in flight, or exceeded final error rates', () => {
  const base = { achievedRps: 1000, targetRps: 1000, minRatio: 1, missed: 0, inflightLeft: 0, s5xx: 0, netErr: 0, total: 1000 };
  assert.equal(finalGate(base).ok, true);
  const dropped = finalGate({ ...base, missed: 900 });
  assert.equal(dropped.ok, false);
  assert.match(dropped.reason, /safety cap dropped 900 due operations/);
  const left = finalGate({ ...base, inflightLeft: 3 });
  assert.equal(left.ok, false);
  assert.match(left.reason, /drain timeout: 3 requests still in flight/);
  const err5 = finalGate({ ...base, s5xx: 30 });
  assert.equal(err5.ok, false);
  assert.match(err5.reason, /5xx rate 3\.00% > 2\.00%/);
  const net = finalGate({ ...base, netErr: 25 });
  assert.equal(net.ok, false);
  assert.match(net.reason, /network error rate 2\.50% > 2\.00%/);
  assert.equal(finalGate({ ...base, s5xx: 20, netErr: 20 }).ok, true, 'exactly at the 2% thresholds still passes');
  const slow = finalGate({ ...base, achievedRps: 385.3, targetRps: 1000 });
  assert.equal(slow.ok, false);
  assert.match(slow.reason, /RPS gate failed/);
  assert.equal(finalGate({ ...base, total: 0, achievedRps: 0 }).ok, false, 'no traffic fails a positive target');
});
