#!/usr/bin/env node
'use strict';
// Applies the bucket CORS policy for direct B2 uploads/playback (Staging ONLY).
// Dry-run by default: prints the validated rules and exits without any network call or credentials.
// Apply explicitly with:  node scripts/b2/apply-cors.js --apply   (B2_KEY_ID/B2_APP_KEY must be set)
// Safety: every origin must be an https Staging origin from the fixed allow-list below; wildcards and
// production/other hosts are refused before anything is sent to B2.
require('dotenv').config();
const fs = require('fs');
const path = require('path');

// The only origins this script will ever put in the bucket CORS policy.
const STAGING_ALLOWED_ORIGINS = ['https://socia-staging-api.onrender.com'];
const STAGING_BUCKET = 'mohamadalsaleh6677-test-bucket';
const STAGING_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';
const STAGING_REGION = 'us-east-005';
const ALLOWED_METHODS = ['PUT', 'GET', 'HEAD'];

function validateCorsConfig(cfg) {
  const errors = [];
  const rules = cfg && Array.isArray(cfg.CORSRules) ? cfg.CORSRules : [];
  if (!rules.length) errors.push('no CORSRules');
  rules.forEach((r, i) => {
    const origins = Array.isArray(r.AllowedOrigins) ? r.AllowedOrigins : [];
    if (!origins.length) errors.push(`rule ${i}: no AllowedOrigins`);
    for (const o of origins) {
      if (typeof o !== 'string' || o.includes('*')) errors.push(`rule ${i}: wildcard origin refused`);
      else if (!STAGING_ALLOWED_ORIGINS.includes(o)) errors.push(`rule ${i}: origin not in Staging allow-list: ${o}`);
    }
    const methods = Array.isArray(r.AllowedMethods) ? r.AllowedMethods : [];
    if (!methods.length) errors.push(`rule ${i}: no AllowedMethods`);
    for (const m of methods) if (!ALLOWED_METHODS.includes(m)) errors.push(`rule ${i}: method not allowed: ${m}`);
    if (methods.includes('GET') && !origins.length) errors.push(`rule ${i}: GET without origins`);
  });
  return errors;
}

function buildBucketCorsConfig() {
  const file = path.join(__dirname, 'cors-staging.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function main() {
  const apply = process.argv.includes('--apply');
  const cfg = buildBucketCorsConfig();
  const errors = validateCorsConfig(cfg);
  if (errors.length) {
    console.error('CORS config refused:\n - ' + errors.join('\n - '));
    process.exit(2);
  }
  const bucket = String(process.env.B2_BUCKET || STAGING_BUCKET).trim();
  if (bucket !== STAGING_BUCKET) {
    console.error(`Refusing: this script is Staging-only and may only touch ${STAGING_BUCKET} (got ${bucket}).`);
    process.exit(2);
  }
  if (!apply) {
    console.log('[dry-run] No request sent. Bucket CORS that WOULD be applied to ' + bucket + ':');
    console.log(JSON.stringify(cfg, null, 2));
    console.log('Run with --apply (and B2_KEY_ID/B2_APP_KEY in the environment) to apply.');
    return;
  }
  const keyId = String(process.env.B2_KEY_ID || '').trim();
  const appKey = String(process.env.B2_APP_KEY || '').trim();
  if (!keyId || !appKey) { console.error('B2_KEY_ID and B2_APP_KEY must be set (Render Staging secrets) to apply.'); process.exit(2); }
  const { S3Client, PutBucketCorsCommand, GetBucketCorsCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({
    region: String(process.env.B2_REGION || STAGING_REGION).trim(),
    endpoint: String(process.env.B2_ENDPOINT || STAGING_ENDPOINT).trim(),
    forcePathStyle: /^(1|true)$/i.test(String(process.env.B2_FORCE_PATH_STYLE || '')),
    credentials: { accessKeyId: keyId, secretAccessKey: appKey },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  });
  await client.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: cfg }));
  const got = await client.send(new GetBucketCorsCommand({ Bucket: bucket }));
  console.log('Applied. Current bucket CORS:');
  console.log(JSON.stringify(got.CORSRules || [], null, 2));
}

module.exports = { validateCorsConfig, STAGING_ALLOWED_ORIGINS, STAGING_BUCKET };
if (require.main === module) main().catch(e => { console.error('apply-cors failed:', (e && e.name) || 'error', (e && e.message) || ''); process.exit(1); });
