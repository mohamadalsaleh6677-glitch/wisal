#!/usr/bin/env node
'use strict';
// SOCIA supervised entrypoint — runs the server under src/supervisor.js (crash restart with exponential
// backoff, health watchdog for hung processes, restart circuit breaker, state file read by System Health).
// Used by the STAGING service only (render.staging.yaml dockerCommand); the shared Dockerfile and the
// production render.yaml are untouched. Set SOCIA_SUPERVISED=1 in the environment.
//
// Env (all optional, defaults live in src/supervisor.js):
//   PORT (default 3000)             — health URL is http://127.0.0.1:$PORT/health
//   SUPERVISOR_*                    — see src/supervisor.js
//   ALERT_LOG_FILE, ALERT_WEBHOOK_URL, ALERT_WEBHOOK_TOKEN, ALERT_WEBHOOK_FORMAT
//   SERVER_ENTRY (default src/server.js)
const path = require('path');
const { createSupervisor } = require('../../src/supervisor');

function makeOptions(env = process.env, cwd = path.resolve(__dirname, '..', '..')) {
  const port = Number(env.PORT || 3000);
  const entry = env.SERVER_ENTRY || 'src/server.js';
  return {
    cmd: process.execPath,
    args: [path.resolve(cwd, entry)],
    cwd,
    env: { ...env, SOCIA_SUPERVISED: '1' },
    healthUrl: env.SUPERVISOR_HEALTH_URL || `http://127.0.0.1:${port}/health`,
    alertLogFile: env.ALERT_LOG_FILE || path.join(require('os').tmpdir(), 'socia-alerts.log'),
    webhookUrl: env.ALERT_WEBHOOK_URL || '',
    webhookToken: env.ALERT_WEBHOOK_TOKEN || '',
    webhookFormat: env.ALERT_WEBHOOK_FORMAT || '',
  };
}

module.exports = { makeOptions };

if (require.main === module) {
  const sup = createSupervisor(makeOptions());
  const shutdown = (sig) => {
    try { console.log(`[supervised] ${sig} received — stopping child`); } catch (e) {}
    sup.stop();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  sup.start();
}
