"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const serverSource = fs.readFileSync(
  path.join(__dirname, "..", "src", "server.js"),
  "utf8"
);

// Neon pooled endpoints (PgBouncer) reject statement_timeout as a
// startup parameter, so it must never be passed via Pool options.
test("statement_timeout is not a startup parameter", () => {
  assert.doesNotMatch(serverSource, /-c\s+statement_timeout/);
  assert.doesNotMatch(
    serverSource,
    /options\s*:[^\n]*statement_timeout/
  );
});

test("statement_timeout is applied with SET after connect", () => {
  assert.match(serverSource, /onConnect/);
  assert.match(serverSource, /SET statement_timeout = /);
});
